import {
  changeTmux,
  openTmux,
  readTmux,
  sanitizeTmuxClientEnvironment,
  SESSION_NAMES,
  sessionPresence,
  type SessionPresence,
  TmuxError,
  type TmuxServer,
  listPanes,
  withTmuxLimit,
} from "@tmux-ide/tmux-bridge";
import {
  exactName,
  exactTarget,
  needsId,
  type SessionName,
} from "@tmux-ide/tmux-bridge/session-target";
import { resolveRuntimeNamespace } from "./runtime-namespace.ts";
import { listTmuxHere, sessionRunsHere } from "./tmux-here.ts";
import { newSession, onSurroundingTmux, surroundingTmuxServer } from "./tmux-client-execution.ts";

/** For the commands that always told tmux that the terminal shows true colour. */
export const withTrueColour = (server: TmuxServer): TmuxServer => ({
  ...server,
  environment: sanitizeTmuxClientEnvironment(server.environment),
});

/** What follows a new session uses `runTmux`, which doesn't work in development. */
function refuseDevelopment(): void {
  if (resolveRuntimeNamespace().development)
    throw new Error("Development tmux operations require an explicitly pinned namespace runner");
}

/** A new session, and the id of its pane. Starts a server only when there is none. */
export function createDetachedSession(
  session: SessionName,
  cwd: string,
  { cols = 200, lines = 50 }: { cols?: number; lines?: number } = {},
): string {
  refuseDevelopment();
  const args = ["new-session", "-d", "-P", "-F", "#{pane_id}", "-s", session, "-c", cwd];
  args.push("-x", String(cols), "-y", String(lines));
  args.push("exec env -u NO_COLOR COLORTERM=truecolor COLORFGBG='15;0' \"${SHELL:-/bin/sh}\" -l");
  return onSurroundingTmux((around, toStart) => {
    const start = () => withTrueColour(toStart());
    const { server, output } = newSession(withTrueColour(around), start, args);
    // new-session cannot express removal with `-e`; persist tmux's removal
    // tombstone immediately after the first shell has cleared it itself.
    const target = exactTarget((question) => readTmux(server, question), session);
    changeTmux(server, ["set-environment", "-r", "-t", target, "NO_COLOR"]);
    changeTmux(server, ["set-environment", "-t", target, "COLORTERM", "truecolor"]);
    changeTmux(server, ["set-environment", "-t", target, "COLORFGBG", "15;0"]);
    return output.trim();
  });
}

/** Whether the session runs. Throws when tmux doesn't say it: the session can still be there. */
export function sessionRuns(session: SessionName): boolean {
  refuseDevelopment();
  return sessionRunsHere(session);
}

/**
 * Whether a session runs, for a command that tells the person: null, and why,
 * when nobody knows. A tmux that is too old for the rest can still answer this.
 * Throws when there is no tmux at all.
 */
export function askSessionPresence(session: SessionName): SessionPresence {
  refuseDevelopment();
  surroundingTmuxServer();
  return presence(session);
}

function presence(session: SessionName): SessionPresence {
  try {
    const output = listTmuxHere(SESSION_NAMES, { anyTmux: true });
    return sessionPresence(session, { answer: "output", output });
  } catch (error) {
    if (!(error instanceof TmuxError)) throw error;
    return sessionPresence(session, { answer: "unknown", error });
  }
}

/** {@link askSessionPresence} with the panes, which are a second question. */
export function askSessionPanes(
  session: SessionName,
): SessionPresence & { panes: ReturnType<typeof listPanes> } {
  const known = askSessionPresence(session);
  if (!known.running) return { ...known, panes: [] };
  try {
    return { ...known, panes: withTmuxLimit(10_000, () => listPanes(session)) };
  } catch (error) {
    if (!(error instanceof TmuxError) || error.code !== "TMUX_TIMEOUT") throw error;
    return { running: null, error, panes: [] };
  }
}

/**
 * The same for a command that does nothing when nobody knows: that is an error.
 * With `anyTmux`, no session runs where no tmux is installed.
 */
export function sessionRunsOrStop(session: SessionName, { anyTmux = false } = {}): boolean {
  if (anyTmux) refuseDevelopment();
  const { running, error } = anyTmux ? presence(session) : askSessionPresence(session);
  if (running !== null) return running;
  const { message, code, cause } = error;
  throw new TmuxError(`Nobody knows whether session "${session}" runs: ${message}`, code, {
    cause,
  });
}

/** How a person ends this very session. tmux takes some names only by their id. */
export function howToEnd(session: SessionName): string {
  if (needsId(session))
    return "  tmux list-sessions -F '#{session_id} #{session_name}'   (gives its id, such as $3)\n  tmux kill-session -t '<id>:'";
  return `  tmux kill-session -t '${exactName(session.replaceAll("'", "'\\''"))}'`;
}

/** A new session, until everything in it is there. `made` when tmux said so. */
export interface Unfinished {
  session?: string;
  made?: boolean;
}

/** The error to show for one that stopped the making of a session: also says what is left. */
export function unfinishedSession(error: unknown, { session, made }: Unfinished): unknown {
  if (!session || !(error instanceof TmuxError)) return error;
  if (!made && error.code !== "TMUX_TIMEOUT") return error;
  const { told, code, exitCode, cause } = error;
  const next = `Session "${session}" ${made ? "is" : "can be"} there, but not complete. To make it again, first end it when tmux answers:\n${howToEnd(session)}`;
  return new TmuxError(`${told}\n${next}`, code, { cause, exitCode });
}

/** Shows the session in this terminal until the person leaves it. */
export function attachSession(session: SessionName): void {
  refuseDevelopment();
  onSurroundingTmux((around) => {
    const server = withTrueColour(around);
    const target = exactTarget((question) => readTmux(server, question), session);
    openTmux(server, ["attach", "-t", target], { terminal: true });
  });
}
