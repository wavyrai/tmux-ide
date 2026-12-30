import {
  askTmux,
  changeTmux,
  openTmux,
  readTmux,
  sanitizeTmuxClientEnvironment,
  TmuxError,
  type TmuxServer,
} from "@tmux-ide/tmux-bridge";
import { exactTarget, type SessionName } from "@tmux-ide/tmux-bridge/session-target";
import { resolveRuntimeNamespace } from "./runtime-namespace.ts";
import { newSession, onSurroundingTmux } from "./tmux-client-execution.ts";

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
  return onSurroundingTmux((server) => {
    try {
      const target = exactTarget((question) => readTmux(server, question), session);
      readTmux(server, ["has-session", "-t", target]);
      return true;
    } catch (error) {
      if (!(error instanceof TmuxError)) throw error;
      if (error.code === "SESSION_NOT_FOUND") return false;
      if (error.code !== "TMUX_UNAVAILABLE") throw error;
      const now = askTmux(server, ["list-sessions"]);
      if (now.answer === "no-server") return false;
      throw now.answer === "unknown" ? now.error : error;
    }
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
