import type {
  WorkspaceMultiplexerMutationRequest,
  WorkspaceMultiplexerMutationResult,
} from "@tmux-ide/contracts";
import { TmuxReadStopped } from "./bounded-tmux-read.ts";
import { PaneCommandRefused } from "./pane-tmux.ts";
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

const isRename = ({ intent }: WorkspaceMultiplexerMutationRequest) =>
  intent.verb === "workspace.rename" && intent.scope === "session";
const isClose = ({ intent }: WorkspaceMultiplexerMutationRequest) =>
  intent.verb === "workspace.session.kill";
/** It carries the id of the session, so it needs no name. */
const hasOwnTarget = ({ intent }: WorkspaceMultiplexerMutationRequest) =>
  intent.verb === "workspace.session.kill" && intent.fleetTarget !== undefined;

/**
 * Read the names of the sessions before an action that depends on one.
 *
 * An action finds its session by name, and that can be out of date: a person
 * renamed it in tmux, or tmux finished a rename after we stopped waiting. Then
 * "Close session" would say that nothing had to change, or close another
 * session with the old name. So closing and renaming always read the names
 * first. Every other action does so only after a rename without an answer.
 */
export function withSessionNames<Rest extends unknown[]>(
  mutate: Mutate<Rest>,
  /** Reads the list of sessions; the workspaces follow it. */
  readSessions: () => Promise<unknown>,
): Mutate<Rest> {
  let renames = 0;
  let uncertain: number | null = null;
  return async (request, ...rest) => {
    if (!hasOwnTarget(request) && (isRename(request) || isClose(request) || uncertain !== null)) {
      const seen = uncertain;
      try {
        await readSessions();
      } catch (cause) {
        throw new WorkspaceMultiplexerError(
          cause instanceof TmuxReadStopped ? "busy" : "workspace_unavailable",
          { operationId: request.operationId, reason: "session_unreachable" },
          cause,
        );
      }
      // Another rename may have become uncertain in the meantime.
      if (uncertain === seen) uncertain = null;
    }
    try {
      return await mutate(request, ...rest);
    } catch (error) {
      const refused =
        error instanceof WorkspaceMultiplexerError &&
        error.code !== "mutation_unverified" &&
        error.code !== "outcome_unknown";
      if (isRename(request) && !refused && !(error instanceof PaneCommandRefused))
        uncertain = renames += 1;
      throw error;
    }
  };
}
