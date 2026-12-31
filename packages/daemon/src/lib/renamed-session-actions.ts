import type {
  WorkspaceMultiplexerMutationRequest,
  WorkspaceMultiplexerMutationResult,
} from "@tmux-ide/contracts";
import { TmuxReadStopped } from "./bounded-tmux-read.ts";
import { createNativeTmuxServerCatalog } from "./tmux-server-owner.ts";
import { WorkspaceMultiplexerError } from "./workspace-multiplexer-verbs.ts";
import { PINNED_SYNC_TMUX_TIMEOUT_MS } from "./workspace-pane-creation.ts";
import type { WorkspaceRegistry } from "./workspace-registry.ts";

/**
 * The names of the sessions for `withSessionNames`. An action waits for a slow
 * tmux this long, so the list before it does too.
 */
export const createSessionNameReader = (
  registry: WorkspaceRegistry,
  run: Parameters<typeof createNativeTmuxServerCatalog>[1],
  onTrouble?: Parameters<typeof createNativeTmuxServerCatalog>[3],
) =>
  createNativeTmuxServerCatalog(
    ...([registry, run, undefined, onTrouble, PINNED_SYNC_TMUX_TIMEOUT_MS] as const),
  );

type Mutate<Rest extends unknown[]> = (
  request: WorkspaceMultiplexerMutationRequest,
  ...rest: Rest
) => Promise<WorkspaceMultiplexerMutationResult>;

/** Closing by `fleetTarget` carries the id of the session, so it needs no name. */
const needsName = ({ intent }: WorkspaceMultiplexerMutationRequest) =>
  intent.verb === "workspace.rename"
    ? intent.scope === "session"
    : intent.verb === "workspace.session.kill" && !intent.fleetTarget;

/**
 * Read the names of the sessions before one is closed or renamed.
 *
 * An action finds its session by name, and that can be out of date: a person
 * renamed it in tmux, or tmux finished a rename after we stopped waiting. Then
 * "Close session" would say that nothing had to change, or close another
 * session with the old name. The other actions name a pane by its own id, so
 * they fail then, and work again after the next list.
 */
export function withSessionNames<Rest extends unknown[]>(
  mutate: Mutate<Rest>,
  /** Reads the list of sessions; the workspaces follow it. */
  readSessions: () => Promise<unknown>,
): Mutate<Rest> {
  return async (request, ...rest) => {
    if (needsName(request))
      await readSessions().catch((cause: unknown) => {
        throw new WorkspaceMultiplexerError(
          cause instanceof TmuxReadStopped ? "busy" : "workspace_unavailable",
          { operationId: request.operationId, reason: "session_unreachable" },
          cause,
        );
      });
    return mutate(request, ...rest);
  };
}
