import {
  createTmuxServerClient,
  listTmuxServers,
  TmuxServerClientError,
} from "@tmux-ide/daemon-client/tmux-server-client";
import type { TmuxServerScope } from "@tmux-ide/contracts";
import type { ApplicationMachineAuthorityHandle } from "./application-machine-authority.ts";
import type { ActionResult, WorkspaceSessionKillArguments } from "@tmux-ide/contracts";
import {
  applicationDaemonEndpoint,
  readApplicationDaemonInfo as readCanonicalDaemonInfo,
} from "./application-daemon-authority.ts";
import { randomUUID } from "node:crypto";
import type {
  FleetAgentMutateArguments,
  FleetAgentMutateResult,
  FleetAgentProvisionArguments,
  FleetAgentProvisionResult,
  WorkspaceSessionCreateArguments,
  WorkspaceSessionCreateResult,
} from "@tmux-ide/contracts";
import { dispatchOwnerAction } from "@tmux-ide/daemon-client/owner-action-client";

import { hasUnknownServer, UNKNOWN_SERVER_NOTE } from "../../../lib/home-catalog.ts";
import { canonicalDaemonUrl } from "../../../lib/canonical-daemon.ts";

const HOST_CLIENT_ID = `opentui:${process.pid}`;

/**
 * Before a new session without a server: the daemon chooses one, and it could
 * be one whose state this version cannot read (#1245). The screen may be some
 * seconds old, so ask now.
 */
async function requireKnownServers(baseUrl: string, ownerToken: string): Promise<void> {
  const servers = await listTmuxServers({
    baseUrl,
    ownerToken,
    hostClientId: HOST_CLIENT_ID,
    origin: baseUrl,
  }).catch((error: unknown) => {
    // A daemon from before the list has one server, and no states.
    if (error instanceof TmuxServerClientError && error.status === 404) return null;
    throw new Error("The tmux servers could not be read, so no session was started.");
  });
  if (hasUnknownServer(servers?.servers)) throw new Error(UNKNOWN_SERVER_NOTE);
}

async function dispatch<
  Name extends "workspace.session.create" | "fleet.agent.mutate" | "fleet.agent.provision",
>(
  name: Name,
  input: Name extends "workspace.session.create"
    ? WorkspaceSessionCreateArguments
    : Name extends "fleet.agent.mutate"
      ? FleetAgentMutateArguments
      : FleetAgentProvisionArguments,
): Promise<
  Name extends "workspace.session.create"
    ? WorkspaceSessionCreateResult | null
    : Name extends "fleet.agent.mutate"
      ? FleetAgentMutateResult | null
      : FleetAgentProvisionResult | null
> {
  const machineEpoch = applicationDaemonEndpoint().epoch;
  const daemon = readCanonicalDaemonInfo();
  if (!daemon?.authToken) return null as never;
  const baseUrl = canonicalDaemonUrl("http", daemon.bindHostname, daemon.port);
  if (name === "workspace.session.create") {
    await requireKnownServers(baseUrl, daemon.authToken);
    if (applicationDaemonEndpoint().epoch !== machineEpoch) return null as never;
  }
  const result = await dispatchOwnerAction({
    baseUrl,
    ownerToken: daemon.authToken,
    hostClientId: HOST_CLIENT_ID,
    name,
    input: input as never,
    operationId: randomUUID(),
    timeoutMs: 15_000,
  });
  return (applicationDaemonEndpoint().epoch === machineEpoch ? result : null) as never;
}

type FleetHandle = Pick<ApplicationMachineAuthorityHandle, "read" | "endpoint">;
export interface FleetSessionCloseTarget {
  readonly server?: TmuxServerScope;
  readonly daemonInstanceId: string;
  readonly liveSessionId: string;
  readonly sessionName: string;
  readonly workspaceName?: string;
}

async function dispatchOnHandle<Name extends "workspace.session.create" | "workspace.session.kill">(
  handle: FleetHandle,
  name: Name,
  input: Name extends "workspace.session.create"
    ? WorkspaceSessionCreateArguments
    : WorkspaceSessionKillArguments,
): Promise<ActionResult<Name> | null> {
  const daemon = handle.read();
  const epoch = handle.endpoint().epoch;
  if (!daemon?.authToken || handle.endpoint().state !== "ready") return null;
  const baseUrl = canonicalDaemonUrl("http", daemon.bindHostname, daemon.port);
  if (name === "workspace.session.create") {
    await requireKnownServers(baseUrl, daemon.authToken);
    if (handle.endpoint().epoch !== epoch) return null;
  }
  const result = await dispatchOwnerAction({
    baseUrl,
    ownerToken: daemon.authToken,
    // A passive close has no attached transport controller. The authenticated
    // owner lane remains responsible for serialization and idempotency.
    ...(name === "workspace.session.create" ? { hostClientId: HOST_CLIENT_ID } : {}),
    name,
    input: input as never,
    operationId: randomUUID(),
    timeoutMs: 15_000,
  });
  const current = handle.read();
  return handle.endpoint().epoch === epoch &&
    current?.instanceId === daemon.instanceId &&
    current.startedAt === daemon.startedAt &&
    result?.daemonInstanceId === daemon.instanceId
    ? result
    : null;
}

export function createFleetSession(
  input: WorkspaceSessionCreateArguments | FleetHandle,
  name?: string,
  server?: TmuxServerScope,
  options?: Pick<WorkspaceSessionCreateArguments, "includeLiveSessionId">,
): Promise<WorkspaceSessionCreateResult | null> {
  if ("read" in input) {
    const daemon = input.read();
    if (!daemon || !name) return Promise.resolve(null);
    if (server) {
      if (!daemon.authToken || input.endpoint().state !== "ready") return Promise.resolve(null);
      const epoch = input.endpoint().epoch;
      const baseUrl = canonicalDaemonUrl("http", daemon.bindHostname, daemon.port);
      const client = createTmuxServerClient(
        { baseUrl, ownerToken: daemon.authToken, hostClientId: HOST_CLIENT_ID, origin: baseUrl },
        server,
      );
      return client
        .createSession(randomUUID(), {
          displayName: name,
          ...(options?.includeLiveSessionId ? { includeLiveSessionId: true } : {}),
          expectedDaemonInstanceId: server.generation,
        })
        .then((result) =>
          input.endpoint().epoch === epoch && input.read()?.instanceId === daemon.instanceId
            ? result
            : null,
        )
        .finally(() => client.dispose());
    }
    return dispatchOnHandle(input, "workspace.session.create", {
      displayName: name,
      ...(options?.includeLiveSessionId ? { includeLiveSessionId: true } : {}),
      expectedDaemonInstanceId: daemon.instanceId,
    });
  }
  return dispatch("workspace.session.create", input);
}

/** Call only after confirmation of this exact host/session target. */
export function closeFleetSession(
  handle: FleetHandle,
  target: FleetSessionCloseTarget,
): Promise<ActionResult<"workspace.session.kill"> | null> {
  if (handle.read()?.instanceId !== target.daemonInstanceId) return Promise.resolve(null);
  if (target.server) {
    const daemon = handle.read();
    if (!daemon?.authToken || handle.endpoint().state !== "ready") return Promise.resolve(null);
    const epoch = handle.endpoint().epoch;
    const baseUrl = canonicalDaemonUrl("http", daemon.bindHostname, daemon.port);
    const client = createTmuxServerClient(
      { baseUrl, ownerToken: daemon.authToken, hostClientId: HOST_CLIENT_ID, origin: baseUrl },
      target.server,
    );
    return client
      .mutate(randomUUID(), {
        verb: "workspace.session.kill",
        workspaceName: target.workspaceName ?? target.sessionName,
        fleetTarget: {
          daemonInstanceId: target.server.generation,
          liveSessionId: target.liveSessionId,
          sessionName: target.sessionName,
        },
      })
      .then((result) =>
        handle.endpoint().epoch === epoch &&
        handle.read()?.instanceId === target.daemonInstanceId &&
        result.verb === "workspace.session.kill"
          ? result
          : null,
      )
      .finally(() => client.dispose());
  }
  return dispatchOnHandle(handle, "workspace.session.kill", {
    workspaceName: target.workspaceName ?? target.sessionName,
    fleetTarget: {
      daemonInstanceId: target.daemonInstanceId,
      liveSessionId: target.liveSessionId,
      sessionName: target.sessionName,
    },
  });
}

export function mutateFleetAgent(
  input: FleetAgentMutateArguments,
): Promise<FleetAgentMutateResult | null> {
  return dispatch("fleet.agent.mutate", input);
}

export function provisionFleetAgent(
  input: FleetAgentProvisionArguments,
): Promise<FleetAgentProvisionResult | null> {
  return dispatch("fleet.agent.provision", input);
}
