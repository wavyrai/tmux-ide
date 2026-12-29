import type { SessionState } from "@tmux-ide/contracts";
import { TmuxError } from "./errors.ts";
import { runTmux } from "./runner.ts";
import { exactTarget, type ExactTarget, type SessionName } from "./session-target.ts";

/** The target of the session named exactly `session`. */
const exact = (session: SessionName): ExactTarget => exactTarget(runTmux, session);

export function getSessionState(session: SessionName): SessionState {
  try {
    runTmux(["has-session", "-t", exact(session)]);
    return { running: true, reason: null };
  } catch (error) {
    if (error instanceof TmuxError) {
      if (error.code === "SESSION_NOT_FOUND") {
        return { running: false, reason: "SESSION_NOT_FOUND" };
      }
      if (error.code === "TMUX_UNAVAILABLE") {
        return { running: false, reason: "TMUX_UNAVAILABLE" };
      }
    }
    throw error;
  }
}

export function attachSession(session: SessionName): void {
  runTmux(["attach", "-t", exact(session)], { stdio: "inherit" });
}

export function hasSession(session: SessionName): boolean {
  try {
    runTmux(["has-session", "-t", exact(session)]);
    return true;
  } catch (error) {
    if (
      error instanceof TmuxError &&
      (error.code === "SESSION_NOT_FOUND" || error.code === "TMUX_UNAVAILABLE")
    ) {
      return false;
    }
    throw error;
  }
}

/**
 * Resolve the cwd of a tmux session by reading its first pane's
 * `pane_current_path`. Used as a fallback when looking up a project that
 * isn't in the registry but does have a live tmux session — e.g. when
 * the user opens the dashboard against tmux sessions they spawned by
 * other means. Returns null if the session has no panes or tmux can't
 * resolve the path.
 */
export function getSessionCwd(session: SessionName): string | null {
  try {
    const raw = runTmux(["display-message", "-p", "-t", exact(session), "#{pane_current_path}"], {
      encoding: "utf-8",
    }) as string;
    const trimmed = raw.trim();
    return trimmed.length > 0 ? trimmed : null;
  } catch {
    return null;
  }
}

export function killSession(session: SessionName): { stopped: boolean; reason: string | null } {
  try {
    runTmux(["kill-session", "-t", exact(session)]);
    return { stopped: true, reason: null };
  } catch (error) {
    if (error instanceof TmuxError) {
      if (error.code === "SESSION_NOT_FOUND") {
        return { stopped: false, reason: "SESSION_NOT_FOUND" };
      }
      if (error.code === "TMUX_UNAVAILABLE") {
        return { stopped: false, reason: "TMUX_UNAVAILABLE" };
      }
    }
    throw error;
  }
}

export function createDetachedSession(
  session: SessionName,
  cwd: string,
  { cols, lines }: { cols?: number; lines?: number } = {},
): string {
  const paneId = (
    runTmux(
      [
        "new-session",
        "-d",
        "-P",
        "-F",
        "#{pane_id}",
        "-s",
        session,
        "-c",
        cwd,
        "-x",
        String(cols ?? 200),
        "-y",
        String(lines ?? 50),
        "exec env -u NO_COLOR COLORTERM=truecolor COLORFGBG='15;0' \"${SHELL:-/bin/sh}\" -l",
      ],
      { encoding: "utf-8" },
    ) as string
  ).trim();
  // new-session cannot express removal with `-e`; persist tmux's removal
  // tombstone immediately after the first shell has cleared it itself.
  const target = exact(session);
  runTmux(["set-environment", "-r", "-t", target, "NO_COLOR"]);
  runTmux(["set-environment", "-t", target, "COLORTERM", "truecolor"]);
  runTmux(["set-environment", "-t", target, "COLORFGBG", "15;0"]);
  return paneId;
}

export function setSessionEnvironment(
  session: SessionName,
  key: string,
  value: string | number,
): void {
  runTmux(["set-environment", "-t", exact(session), key, String(value)]);
}

export function getSessionVariable(session: SessionName, name: string): string | null {
  try {
    const raw = runTmux(["show-option", "-qvt", exact(session), name], {
      encoding: "utf-8",
    }) as string;
    return raw.trim() || null;
  } catch {
    return null;
  }
}

export function setSessionVariable(session: SessionName, name: string, value: string): void {
  runTmux(["set-option", "-t", exact(session), name, value]);
}

export function runSessionCommand(args: string[]): void {
  runTmux(args, { stdio: "inherit" });
}
