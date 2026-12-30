import {
  changeTmux,
  openTmux,
  readTmux,
  sanitizeTmuxClientEnvironment,
  TmuxError,
  type TmuxServer,
} from "@tmux-ide/tmux-bridge";
import { exactTarget, type SessionName } from "@tmux-ide/tmux-bridge/session-target";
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

export type SessionPresence =
  | { readonly running: boolean; readonly error?: undefined }
  | { readonly running: null; readonly error: TmuxError };

/**
 * Whether a session runs, for a command that tells the person: null, and why,
 * when nobody knows. A tmux that is too old for the rest can still answer this.
 * Throws when there is no tmux at all.
 */
export function sessionPresence(session: SessionName): SessionPresence {
  refuseDevelopment();
  surroundingTmuxServer();
  try {
    const names = listTmuxHere(["list-sessions", "-F", "#{session_name}"], { anyTmux: true });
    return { running: names.split("\n").includes(session) };
  } catch (error) {
    if (!(error instanceof TmuxError)) throw error;
    return { running: null, error };
  }
}

/** The same for a command that does nothing when nobody knows: that is an error. */
export function sessionRunsOrStop(session: SessionName): boolean {
  const { running, error } = sessionPresence(session);
  if (running !== null) return running;
  const { message, code, cause } = error;
  throw new TmuxError(`Nobody knows whether session "${session}" runs: ${message}`, code, {
    cause,
  });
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
