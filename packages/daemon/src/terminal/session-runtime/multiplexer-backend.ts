import type {
  SessionRuntimeSemanticIntent,
  WorkspaceMultiplexerMutationRequest,
  WorkspaceMultiplexerMutationResult,
} from "@tmux-ide/contracts";
import type { WorkspaceMultiplexerBackend } from "../../command-center/actions/handlers/workspace-multiplexer.ts";
import { WorkspaceMultiplexerError } from "../../lib/workspace-multiplexer-verbs.ts";
import {
  SessionRuntimeControllerLeaseError,
  type SessionRuntimeConsumer,
  type SessionRuntimeRegistry,
} from "./registry.ts";
import {
  type SessionRuntimeInteractionContext,
  SessionRuntimeIntentError,
} from "./semantic-mutation-executor.ts";
import { SessionRuntimeTransportBinder } from "./transport-binding.ts";

export interface SessionRuntimeMultiplexerBackendOptions {
  readonly registry: Pick<
    SessionRuntimeRegistry,
    | "connect"
    | "generation"
    | "submitAuthenticatedIntent"
    | "createExecutionHandle"
    | "bindExecutionSource"
    | "assertExecutionHandle"
    | "submitPaneCredentialIntent"
    | "submitOwnerSessionRename"
    | "verifyWindowOwnership"
  >;
  readonly resolveSession: (workspaceName: string) => string | null;
  readonly resolvePaneSourceBinding?: (
    credential: string,
    session: string,
    claimedSemanticPaneId: string | undefined,
  ) => SessionRuntimeInteractionContext["source"];
  readonly resolvePaneSourceCredential?: (
    credential: string | undefined,
    session: string,
    claimedSemanticPaneId: string | undefined,
  ) => string | null;
}

/**
 * The command center's single route into tmux mutation authority.
 *
 * Trusted GUI/TUI hosts execute through their live transport controller,
 * pane-local CLI/SDK sends use a generation-bound send-only credential, and
 * the explicit owner route remains the sole anonymous fallback. Supplying a
 * stale principal always fails closed; it never falls through to owner power.
 */
export function createSessionRuntimeMultiplexerBackend(
  options: SessionRuntimeMultiplexerBackendOptions,
): WorkspaceMultiplexerBackend {
  interface OwnerUse {
    readonly consumer: SessionRuntimeConsumer;
    active: number;
  }
  const owners = new Map<string, OwnerUse>();
  const transportBinder = new SessionRuntimeTransportBinder(options.registry);
  let ownerEpoch = 0;

  const submit = async <T>(work: () => Promise<T>): Promise<T> => {
    try {
      return await work();
    } catch (error) {
      // The executor owns lifecycle receipts, but command-center handlers still
      // need the multiplexer authority's typed refusal for stable HTTP mapping.
      if (
        error instanceof SessionRuntimeIntentError &&
        error.cause instanceof WorkspaceMultiplexerError
      ) {
        throw error.cause;
      }
      if (error instanceof SessionRuntimeIntentError && error.outcome === "busy")
        throw new WorkspaceMultiplexerError("busy", {}, error);
      if (error instanceof SessionRuntimeIntentError && error.outcome === "unknown")
        throw new WorkspaceMultiplexerError("outcome_unknown", {}, error);
      throw error;
    }
  };

  const acquireOwner = (session: string): OwnerUse => {
    let owner = owners.get(session);
    if (!owner) {
      ownerEpoch += 1;
      owner = {
        consumer: options.registry.connect(
          session,
          "command-center",
          `command-center:${options.registry.generation}:${session}:${ownerEpoch}`,
        ),
        active: 0,
      };
      owners.set(session, owner);
    }
    owner.active += 1;
    return owner;
  };

  const releaseOwner = async (session: string, owner: OwnerUse): Promise<void> => {
    owner.active -= 1;
    if (owner.active !== 0 || owners.get(session) !== owner) return;
    owners.delete(session);
    await owner.consumer.close();
  };

  return {
    mutate: async (
      request: WorkspaceMultiplexerMutationRequest,
      authenticatedHostClientId?: string,
      sourcePaneCredential?: string,
      ownerAuthorized = false,
    ): Promise<WorkspaceMultiplexerMutationResult> => {
      const fleetTarget =
        request.intent.verb === "workspace.session.kill" ? request.intent.fleetTarget : undefined;
      if (fleetTarget && (!ownerAuthorized || authenticatedHostClientId || sourcePaneCredential))
        throw new WorkspaceMultiplexerError("operation_conflict", {
          reason: "fleet_close_requires_explicit_owner",
        });
      if (fleetTarget && fleetTarget.daemonInstanceId !== options.registry.generation)
        throw new WorkspaceMultiplexerError("daemon_instance_mismatch", {
          operationId: request.operationId,
        });
      const session =
        fleetTarget && ownerAuthorized && !authenticatedHostClientId && !sourcePaneCredential
          ? fleetTarget.sessionName
          : options.resolveSession(request.intent.workspaceName);
      if (!session) {
        throw new Error(`Workspace ${request.intent.workspaceName} has no live tmux session`);
      }
      const claimedSource =
        request.intent.verb === "workspace.pane.send"
          ? request.intent.sourceSemanticPaneId
          : undefined;
      if (authenticatedHostClientId) {
        const authenticatedContext = transportBinder.resolveExecutionHandle(
          session,
          authenticatedHostClientId,
          claimedSource,
        );
        if (!authenticatedContext) {
          throw new WorkspaceMultiplexerError("operation_conflict", {
            operationId: request.operationId,
            reason: "authenticated_controller_unavailable",
          });
        }
        const result = await submit(() =>
          options.registry.submitAuthenticatedIntent(
            authenticatedContext,
            request.operationId,
            request.intent as SessionRuntimeSemanticIntent,
          ),
        );
        if (!result || result.verb === "workspace.pane.read")
          throw new Error("Session mutation completed without a mutation result");
        return result;
      }
      const credentialSource = options.resolvePaneSourceCredential?.(
        sourcePaneCredential,
        session,
        claimedSource,
      );
      if (sourcePaneCredential) {
        if (!credentialSource) throw new Error("Pane source credential is invalid or stale");
        const sourceBinding =
          options.resolvePaneSourceBinding?.(sourcePaneCredential, session, claimedSource) ?? null;
        const result = await submit(() =>
          options.registry.submitPaneCredentialIntent(
            session,
            request.operationId,
            request.intent as SessionRuntimeSemanticIntent,
            credentialSource,
            () => {
              const current = options.resolvePaneSourceCredential?.(
                sourcePaneCredential,
                session,
                claimedSource,
              );
              const currentBinding =
                options.resolvePaneSourceBinding?.(sourcePaneCredential, session, claimedSource) ??
                null;
              if (
                current !== credentialSource ||
                JSON.stringify(currentBinding) !== JSON.stringify(sourceBinding)
              ) {
                throw new Error("Pane source credential became invalid before execution");
              }
            },
            sourceBinding,
          ),
        );
        if (!result || result.verb === "workspace.pane.read")
          throw new Error("Session mutation completed without a mutation result");
        return result;
      }
      if (!ownerAuthorized) {
        throw new Error("Semantic mutation requires a live host, pane, or owner principal");
      }
      await options.registry.verifyWindowOwnership();
      const owner = acquireOwner(session);
      try {
        const intent = request.intent as SessionRuntimeSemanticIntent;
        let lease: ReturnType<SessionRuntimeConsumer["acquireController"]> | null = null;
        try {
          lease = owner.consumer.acquireController();
        } catch (error) {
          if (
            error instanceof SessionRuntimeControllerLeaseError &&
            error.code === "controller-conflict"
          ) {
            if (intent.verb !== "workspace.rename" || intent.scope !== "session")
              throw new WorkspaceMultiplexerError("operation_conflict", {
                operationId: request.operationId,
                reason: "controller_conflict",
              });
          } else throw error;
        }
        const result = await submit(() =>
          lease
            ? owner.consumer.submitIntent(lease, request.operationId, intent)
            : options.registry.submitOwnerSessionRename(session, request.operationId, intent),
        );
        if (!result || result.verb === "workspace.pane.read")
          throw new Error("Session mutation completed without a mutation result");
        return result;
      } finally {
        await releaseOwner(session, owner);
      }
    },
  };
}
