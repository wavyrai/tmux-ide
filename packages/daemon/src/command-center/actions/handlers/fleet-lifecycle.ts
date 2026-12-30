import type {
  FleetAgentMutateArguments,
  FleetAgentMutateResult,
  FleetAgentProvisionArguments,
  FleetAgentProvisionResult,
  WorkspaceSessionCreateArguments,
  WorkspaceSessionCreateResult,
} from "@tmux-ide/contracts";

import { FleetLifecycleAuthorityError } from "../../../lib/fleet-lifecycle-authority.ts";
import { TmuxNotAnsweringError } from "../../../lib/session-creation-server.ts";
import { ActionError } from "../errors.ts";
import type { ActionExecutionContext } from "../registry.ts";

export interface FleetLifecycleBackend {
  createSession(
    operationId: string,
    generation: string,
    input: WorkspaceSessionCreateArguments,
  ): Promise<WorkspaceSessionCreateResult>;
  mutateAgent(
    operationId: string,
    generation: string,
    input: FleetAgentMutateArguments,
  ): Promise<FleetAgentMutateResult>;
  provisionAgent(
    operationId: string,
    generation: string,
    input: FleetAgentProvisionArguments,
  ): Promise<FleetAgentProvisionResult>;
}

function authorityContext(context: ActionExecutionContext): [string, string] {
  if (
    !context.operationId ||
    !context.daemonInstanceId ||
    !context.hostClientId ||
    !context.ownerAuthorized
  ) {
    throw new ActionError({
      code: "bad_request",
      message: "Fleet lifecycle requires owner, operation, generation, and client identity.",
    });
  }
  return [context.operationId, context.daemonInstanceId];
}

async function mapAuthority<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    const code =
      error instanceof TmuxNotAnsweringError
        ? "tmux_not_answering"
        : error instanceof FleetLifecycleAuthorityError && error.code;
    if (!code) throw error;
    throw new ActionError({
      code: "workspace_unavailable",
      message: (error as Error).message,
      details: { lifecycleCode: code },
      cause: error,
    });
  }
}

export async function workspaceSessionCreateHandler(
  input: WorkspaceSessionCreateArguments,
  context: ActionExecutionContext,
): Promise<WorkspaceSessionCreateResult> {
  if (!context.fleetLifecycleBackend)
    throw new ActionError({
      code: "workspace_unavailable",
      message: "Fleet lifecycle is unavailable.",
    });
  const [operation, generation] = authorityContext(context);
  if (input.expectedDaemonInstanceId && input.expectedDaemonInstanceId !== generation)
    throw new ActionError({
      code: "bad_request",
      message: "The selected daemon has been replaced.",
    });
  return await mapAuthority(() =>
    context.fleetLifecycleBackend!.createSession(operation, generation, input),
  );
}

export async function fleetAgentMutateHandler(
  input: FleetAgentMutateArguments,
  context: ActionExecutionContext,
): Promise<FleetAgentMutateResult> {
  if (!context.fleetLifecycleBackend)
    throw new ActionError({
      code: "workspace_unavailable",
      message: "Fleet lifecycle is unavailable.",
    });
  const [operation, generation] = authorityContext(context);
  return await mapAuthority(() =>
    context.fleetLifecycleBackend!.mutateAgent(operation, generation, input),
  );
}

export async function fleetAgentProvisionHandler(
  input: FleetAgentProvisionArguments,
  context: ActionExecutionContext,
): Promise<FleetAgentProvisionResult> {
  if (!context.fleetLifecycleBackend)
    throw new ActionError({
      code: "workspace_unavailable",
      message: "Fleet lifecycle is unavailable.",
    });
  const [operation, generation] = authorityContext(context);
  return await mapAuthority(() =>
    context.fleetLifecycleBackend!.provisionAgent(operation, generation, input),
  );
}
