/**
 * How a restore asks tmux what runs (#1236). Only a server that is surely not
 * there has no sessions. After an answer that proves nothing they may all still
 * run, so the restore stops.
 */
import { askTmux, TmuxError, type TmuxServer } from "@tmux-ide/tmux-bridge";
import { IdeError } from "./lib/errors.ts";
import { onSurroundingTmux } from "./lib/tmux-client-execution.ts";
import { processGone, processStart } from "./lib/process-identity.ts";

/** Far more than a busy server takes; a frozen one never answers. */
export const TMUX_ANSWER_MS = 10_000;

interface Chosen {
  readonly server: TmuxServer;
  /** The process of the server that was there before was seen to end. */
  readonly serverEnded: boolean;
}
let chosen: Chosen | null = null;

/** The last server that this restore started, and its socket. */
let started: { readonly socket: string; readonly pid: number; readonly start: string } | null =
  null;

/**
 * A line of the user's config can end this server at any moment, so its process
 * is remembered. Without a pid (0 or NaN) nobody knows whether it ended. A tmux
 * before 3.2 never says it to `faultsOfNewServer`, which starts a server without
 * a session, nor to `startServer` when a hook ends the server at once.
 */
export function serverStarted(pid: number): void {
  if (chosen)
    started = { socket: chosen.server.select[1], pid, start: pid > 0 ? processStart(pid) : "" };
}

/**
 * Whether the server that was last on this socket ended, as far as this process
 * knows. `before` says it of the one that was there before a restore.
 */
export function lastServerEnded(socket: string, before: boolean): boolean {
  if (started?.socket !== socket) return before;
  return started.pid > 0 && processGone(started.pid, started.start);
}

/** Until the returned function runs, reads go to this server and not to the one around the command. */
export function readFrom(server: TmuxServer, serverEnded = false): () => void {
  const previous = chosen;
  chosen = { server, serverEnded };
  return () => {
    chosen = previous;
  };
}

function read(
  server: TmuxServer,
  args: readonly string[],
  pinned: { beforeNoStart?: boolean; serverEnded?: () => boolean } = {},
): string {
  const options = { limitMs: TMUX_ANSWER_MS, deletedSocket: true, ...pinned };
  const ask = () => askTmux(server, args, undefined, options);
  let answer = ask();
  // It ended during the question, for example by a line of the user's config.
  if (answer.answer === "unknown" && /server exited|lost server/u.test(answer.error.message))
    answer = ask();
  if (answer.answer === "output") return answer.output;
  if (answer.answer === "unknown" && answer.error.code !== "ENVIRONMENT_VARIABLE_NOT_FOUND")
    throw answer.error;
  return "";
}

/**
 * What tmux prints for a command that reads. Empty when there is no server, or
 * not the session or variable that it asks for. Throws when nobody can tell.
 */
export function readForRestore(args: readonly string[]): string {
  try {
    // An upgrade goes back to the user's own tmux when ours fails, however old that is.
    const now = chosen;
    return now
      ? read(now.server, args, {
          beforeNoStart: true,
          serverEnded: () => lastServerEnded(now.server.select[1], now.serverEnded),
        })
      : onSurroundingTmux((server) => read(server, args));
  } catch (error) {
    if (!(error instanceof TmuxError)) throw error;
    const why =
      error.code === "TMUX_TIMEOUT"
        ? `${error.message}. Run this again when tmux answers.`
        : error.message;
    throw new IdeError(`Restore stopped: tmux doesn't say which sessions run.\n${why}`, {
      code: "TMUX_UNKNOWN",
      exitCode: 1,
      cause: error,
    });
  }
}
