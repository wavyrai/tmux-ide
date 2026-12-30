import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import {
  DaemonIdentitySchema,
  DaemonInstanceIdentitySchemaZ,
  PaneStreamIssueMutationRequestSchemaZ,
  PaneStreamIssueResultSchemaZ,
  SavedMachineRegistryReadSchema,
  SavedMachineRegistrySchema,
  TERMINAL_ISSUE_ERROR_CODES,
  TmuxServerSessionsResourceSchemaZ,
  TmuxServerSessionsResourceV2SchemaZ,
  TmuxServerSessionsResourceV3SchemaZ,
  WorkspacePaneCreateMutationRequestSchemaZ,
  WorkspacePaneCreateMutationResultSchemaZ,
  WorkspaceSessionCreateResultSchemaZ,
  isDaemonWireProtocolCompatible,
  type DaemonInstanceIdentity,
  type SavedMachineRegistry,
  type TmuxServerScope,
  type WorkspacePaneCreateArguments,
} from "@tmux-ide/contracts";
import { createTmuxServerClient, listTmuxServers } from "@tmux-ide/daemon-client";
import {
  readingProblems,
  sharedExamples,
  sharedMessage,
  sharedMessages,
  type SharedMessage,
} from "../../test-support/shared-messages.ts";
import { probeSshDaemonIdentity } from "../lib/ssh-daemon-transport.ts";
import { mountSavedMachineRoute } from "./resources/saved-machine-route.ts";
import { createApp } from "./server.ts";
import { mountTmuxServerRoutes } from "./tmux-servers.ts";

/**
 * The daemon sends the messages of today in the shared examples, and the
 * TypeScript readers do with a later version's what the examples say (#1197).
 * `herdr-client` has the Rust side. When one of these fails because a message
 * changed, change the example: then the Rust tests show what the app does.
 *
 * Where an example says "#1245", the test records what happens today, not
 * what we want.
 */
const OWNER = "example-token";
const FILES = ["identity", "capabilities", "sessions", "saved-machines", "actions"];
const daemon = sharedMessage("identity", "identity in an answer").now as DaemonInstanceIdentity;
const scope = sharedMessage("sessions", "version 1").now.server as TmuxServerScope;
const owner = { Authorization: `Bearer ${OWNER}`, "Content-Type": "application/json" };

/** Paths of the fields the schema has and the message lacks. */
function missing(schema: unknown, value: unknown, path = ""): string[] {
  const { def } = (schema as { _zod: { def: Record<string, unknown> } })._zod;
  if (value === null) return [];
  switch (def.type) {
    case "optional":
    case "nullable":
    case "default":
      return missing(def.innerType, value, path);
    case "array":
      return (value as unknown[]).flatMap((item, at) =>
        missing(def.element, item, `${path}/${at}`),
      );
    case "union": {
      const options = def.options as { safeParse(value: unknown): { success: boolean } }[];
      return missing(
        options.find((option) => option.safeParse(value).success),
        value,
        path,
      );
    }
    case "object":
      return Object.entries(def.shape as Record<string, unknown>).flatMap(([key, field]) =>
        key in (value as object)
          ? missing(field, (value as Record<string, unknown>)[key], `${path}/${key}`)
          : [`${path}/${key}`],
      );
    default:
      return [];
  }
}

describe("the shared examples", () => {
  it.each(FILES)("%s.json names its readers and says why one refuses", (file) => {
    for (const { name, readers, later } of sharedMessages(file).messages) {
      expect(later.length, name).toBeGreaterThan(0);
      for (const { adds, refusedBy, because } of later) {
        expect(readers, `${name}: ${adds}`).toEqual(expect.arrayContaining([...refusedBy]));
        expect(Boolean(because), `${name}: ${adds}`).toBe(refusedBy.length > 0);
      }
    }
  });
});

describe("the daemon sends the example of today", () => {
  const app = createApp({
    remoteAccess: { ownerToken: OWNER },
    daemonIdentity: daemon,
    paneStreamIssueBackend: { issue: () => Promise.reject(new Error("not called")) },
    nativeSurfaceProviderAvailable: () => true,
    nativeSurfaceProviderSupported: () => true,
    chatLaneAvailable: () => true,
    remoteBridgeAvailable: () => true,
    portForwardAvailable: () => true,
    uploads: { dir: "/nonexistent/tmux-ide-uploads" },
  });
  const capabilities = async (query: string) =>
    (
      await app.request(`/api/v2/capabilities${query}`, {
        method: "POST",
        headers: owner,
        body: "{}",
      })
    ).json();

  it("for who it is", async () => {
    const probe = sharedMessage("identity", "identity probe").now;
    expect(await (await app.request("/identity")).json()).toEqual({ ...probe, pid: process.pid });
  });

  it("for what it offers", async () => {
    const none = sharedMessage("capabilities", "no offer asked for").now;
    const all = sharedMessage("capabilities", "every offer");
    const daemonNow = { ...daemon, protocolVersion: 4 };
    expect(await capabilities("")).toEqual({ ...none, daemon: daemonNow });
    const query = all.readers.map((offer) => `${offer}=1`).join("&");
    expect(await capabilities(`?${query}`)).toEqual({ ...all.now, daemon: daemonNow });
  });

  it("for the saved machines", async () => {
    const { now } = sharedMessage("saved-machines", "the daemon's answer");
    const routes = new Hono();
    mountSavedMachineRoute(routes, {
      daemon,
      ownerToken: OWNER,
      read: () => now.registry as SavedMachineRegistry,
    });
    const response = await routes.request("/api/resources/saved-machines", { headers: owner });
    expect(await response.json()).toEqual(now);
    expect(SavedMachineRegistrySchema.parse(now.registry)).toEqual(now.registry);
    expect(missing(SavedMachineRegistrySchema, now.registry)).toEqual([]);
  });

  it("for an opened session", async () => {
    const { now } = sharedMessage("actions", "session opened");
    const routes = new Hono();
    const openSession = async (liveSessionId: string) => ({ workspaceName: "one", liveSessionId });
    mountTmuxServerRoutes(routes, {
      ownerToken: OWNER,
      owners: {
        withOwner: (_scope: unknown, act: (value: unknown) => unknown) => act({ openSession }),
      },
    } as unknown as Parameters<typeof mountTmuxServerRoutes>[1]);
    const response = await routes.request(
      `/api/v1/tmux-servers/${scope.serverId}/${scope.generation}/sessions/${now.liveSessionId}/open`,
      { method: "POST", headers: owner, body: "{}" },
    );
    expect(await response.json()).toEqual(now);
  });

  /** These routes send what the schema lets through, so the schema stands for them. */
  it.each([
    // The proof is sent only to a client that asks for it.
    ["identity", "identity probe", DaemonIdentitySchema, ["/tmuxServerProof"]],
    ["identity", "identity in an answer", DaemonInstanceIdentitySchemaZ, []],
    ["sessions", "version 1", TmuxServerSessionsResourceSchemaZ, []],
    ["sessions", "version 2", TmuxServerSessionsResourceV2SchemaZ, []],
    ["sessions", "version 3", TmuxServerSessionsResourceV3SchemaZ, []],
    ["actions", "session created", WorkspaceSessionCreateResultSchemaZ, []],
    ["actions", "terminal created", WorkspacePaneCreateMutationResultSchemaZ, []],
    ["actions", "agent created", WorkspacePaneCreateMutationResultSchemaZ, []],
    ["actions", "stream refused", PaneStreamIssueResultSchemaZ, []],
  ] as const)("%s: %s has exactly the fields of today", (file, name, schema, unsent) => {
    const { now } = sharedMessage(file, name);
    expect(schema.parse(now)).toEqual(now);
    expect(missing(schema, now)).toEqual(unsent);
  });

  it("for every reason to refuse a stream", () => {
    expect(sharedMessages("actions").streamRefusalCodes).toEqual([...TERMINAL_ISSUE_ERROR_CODES]);
  });
});

describe("TypeScript reads a later version's message as the example says", () => {
  /** A schema that leaves out fields it does not know, compared by what it read. */
  const parsed = (schema: { safeParse(value: unknown): { data?: unknown } }) => (value: unknown) =>
    schema.safeParse(value).data ?? null;
  const problems = (
    [file, name]: readonly [string, string],
    reader: string,
    read: (frame: Record<string, unknown>) => unknown,
  ) => readingProblems(sharedMessage(file, name), reader, read);
  /** The real client, answered with `frame`; null when it does not take the answer. */
  const clientOptions = (frame: unknown) => ({
    baseUrl: "http://127.0.0.1:1",
    ownerToken: OWNER,
    hostClientId: "test",
    origin: "tmux-ide://app",
    fetch: (async () => Response.json(frame)) as typeof fetch,
  });
  const client = (frame: unknown) => createTmuxServerClient(clientOptions(frame), scope);
  const taken = (answer: Promise<unknown>) => answer.catch(() => null);

  it("who the daemon is", async () => {
    const read = (frame: unknown) => {
      const identity = DaemonIdentitySchema.safeParse(frame).data;
      return identity && isDaemonWireProtocolCompatible(identity.protocolVersion) ? identity : null;
    };
    expect(await problems(["identity", "identity probe"], "typescript", read)).toEqual([]);
    const answer = parsed(DaemonInstanceIdentitySchemaZ);
    expect(await problems(["identity", "identity in an answer"], "typescript", answer)).toEqual([]);
  });

  it("the capabilities answer of a machine over SSH", async () => {
    const identity = sharedMessage("identity", "identity probe").now;
    const probe = async (capabilities: unknown) => {
      const answers = (async (url: string) =>
        Response.json(url.endsWith("/identity") ? identity : capabilities)) as typeof fetch;
      const expected = { ...identity, authToken: OWNER } as unknown as Parameters<
        typeof probeSshDaemonIdentity
      >[1];
      const signal = new AbortController().signal;
      return (
        (await probeSshDaemonIdentity("http://127.0.0.1:1", expected, signal, answers)) || null
      );
    };
    expect(await problems(["capabilities", "no offer asked for"], "typescript", probe)).toEqual([]);
  });

  it("the sessions", async () => {
    const read = (frame: unknown) => taken(client(frame).sessions());
    expect(await problems(["sessions", "version 1"], "typescript", read)).toEqual([]);
  });

  it("the servers, where one unknown state costs no other server and has no address", async () => {
    const [{ frame }] = sharedExamples("servers") as [{ frame: { servers: object[] } }];
    const [known, later] = frame.servers as [object, { serverId: string; label: string }];
    const { serverId, label } = later;
    expect((await listTmuxServers(clientOptions(frame))).servers).toEqual([
      known,
      { serverId, label, state: "unknown", generation: null },
    ]);
  });

  it("the saved machines", async () => {
    const read = ({ registry }: Record<string, unknown>) =>
      parsed(SavedMachineRegistryReadSchema)(registry);
    const message = ["saved-machines", "the daemon's answer"] as const;
    expect(await problems(message, "typescript", read)).toEqual([]);
  });

  it("the answers to actions", async () => {
    const request = (name: string) => sharedMessage("actions", name).now;
    const created = request("session created");
    const operationId = created.operationId as string;
    const live = created.liveSessionId as string;
    const pane = (name: string) => (frame: unknown) =>
      taken(
        client(frame).createPane(
          operationId,
          request(name).intent as WorkspacePaneCreateArguments,
          live,
        ),
      );
    const readers: Record<string, (frame: unknown) => Promise<unknown>> = {
      "session created": (frame) =>
        taken(client(frame).createSession(operationId, { displayName: "One" })),
      "session opened": (frame) => taken(client(frame).openSession(live)),
      "terminal created": pane("terminal asked for"),
      "agent created": pane("agent asked for"),
      "stream refused": (frame) => {
        const { requestId, stream } = PaneStreamIssueMutationRequestSchemaZ.parse(
          request("stream asked for"),
        );
        return client(frame)
          .issuePaneStream(requestId, stream)
          .then((result) => result.status === "error" && { retryable: result.error.retryable })
          .catch(() => null);
      },
    };
    const read = sharedMessages("actions").messages.filter(({ readers: all }: SharedMessage) =>
      all.includes("typescript"),
    );
    expect(read.map(({ name }) => name).sort()).toEqual(Object.keys(readers).sort());
    for (const { name } of read)
      expect(await problems(["actions", name], "typescript", readers[name]!), name).toEqual([]);
  });
});

describe("the daemon takes what the app asks", () => {
  it.each([
    ["terminal asked for", WorkspacePaneCreateMutationRequestSchemaZ],
    ["agent asked for", WorkspacePaneCreateMutationRequestSchemaZ],
    ["stream asked for", PaneStreamIssueMutationRequestSchemaZ],
  ] as const)("%s, and refuses a field it does not know", async (name, schema) => {
    const message = sharedMessage("actions", name);
    const read = (frame: unknown) => schema.safeParse(frame).data ?? null;
    expect(read(message.now)).toEqual(message.now);
    expect(await readingProblems(message, "daemon", read)).toEqual([]);
  });
});
