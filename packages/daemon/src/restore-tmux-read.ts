/**
 * How a restore asks tmux what runs (#1236), and changes it (#1198). Only a
 * server that is surely not there has no sessions. After an answer that proves
 * nothing they may all still run, so the restore stops. It also stops at the
 * first change without an answer: tmux can still carry that out.
 */
import {
  askTmux,
  changeTmux,
  sanitizeTmuxClientEnvironment,
  TmuxError,
  type TmuxAnswer,
  type TmuxServer,
} from "@tmux-ide/tmux-bridge";
import { IdeError } from "./lib/errors.ts";
import { onSurroundingTmux } from "./lib/tmux-client-execution.ts";
import { processGone, processStart } from "./lib/process-identity.ts";

/** Far more than a busy server takes; a frozen one never answers. */
export const TMUX_ANSWER_MS = 10_000;
/** A start also loads the user's config. */
const TMUX_START_MS = 30_000;

/** After this nobody knows what runs, so nothing more may be done. */
export const restoreStopped = (error: unknown): error is IdeError =>
  error instanceof IdeError && error.code === "TMUX_UNKNOWN";

/** First in a `catch` that goes on after a failed step. */
export function unlessStopped(error: unknown): void {
  if (restoreStopped(error)) throw error;
}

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
    throw stopped(`tmux doesn't say which sessions run.\n${error.message}`, error);
  }
}

const stopped = (why: string, cause: Error) =>
  new IdeError(`Restore stopped: ${why}`, { code: "TMUX_UNKNOWN", exitCode: 1, cause });

/** The error to go on with after a change: a stop when tmux didn't answer it. */
export const afterChange = (error: unknown): unknown =>
  error instanceof TmuxError && error.code === "TMUX_TIMEOUT"
    ? stopped(
        `${error.message.replace(/\. Nobody knows.*$/su, "")}. Nobody knows whether tmux still does this step.`,
        error,
      )
    : error;

/** A tmux from before 3.2: it refuses `-N`, and then did nothing. */
let withoutN = "";

/** `mayStart` only when there surely is no server. */
function change(server: TmuxServer, args: readonly string[], mayStart: boolean): string {
  const limitMs = mayStart ? TMUX_START_MS : TMUX_ANSWER_MS;
  const environment = sanitizeTmuxClientEnvironment(server.environment);
  const run = (mayStartServer: boolean) =>
    changeTmux({ ...server, environment }, args, { limitMs, mayStartServer });
  // Only an upgrade that goes back to the user's own tmux comes here with such an old one.
  const old = () => chosen !== null && withoutN === server.executable;
  try {
    return run(mayStart || old());
  } catch (error) {
    if (!(error instanceof TmuxError) || error.code !== "TMUX_TOO_OLD" || !chosen) throw error;
    withoutN = server.executable;
    return run(true);
  }
}

/**
 * Changes something on the server that the questions go to, and gives what tmux
 * printed. Never starts a server. A refusal is a `TmuxError`.
 */
export function changeForRestore(args: readonly string[]): string {
  try {
    return chosen
      ? change(chosen.server, args, false)
      : onSurroundingTmux((server) => change(server, args, false));
  } catch (error) {
    throw afterChange(error);
  }
}

/** {@link changeForRestore} on the chosen server, which this starts when there surely is none. */
export function startForRestore(args: readonly string[], env: NodeJS.ProcessEnv = {}): string {
  if (!chosen) throw new Error("A restore starts a server only on a chosen socket");
  const now = chosen;
  const running: TmuxAnswer = askTmux(now.server, ["list-sessions"], undefined, {
    limitMs: TMUX_ANSWER_MS,
    deletedSocket: true,
    beforeNoStart: true,
    serverEnded: () => lastServerEnded(now.server.select[1], now.serverEnded),
  });
  if (running.answer === "unknown")
    throw stopped(
      `tmux doesn't say whether a server runs.\n${running.error.message}`,
      running.error,
    );
  const server = { ...now.server, environment: { ...now.server.environment, ...env } };
  try {
    return change(server, args, running.answer === "no-server");
  } catch (error) {
    throw afterChange(error);
  }
}
