import type { SessionState } from "@tmux-ide/contracts";
import { TmuxError } from "./errors.ts";
import type { TmuxAnswer } from "./start.ts";
import { runTmux } from "./runner.ts";
import { exactTarget, type ExactTarget, type SessionName } from "./session-target.ts";

/** The target of the session named exactly `session`. */
const exact = (session: SessionName): ExactTarget => exactTarget(runTmux, session);

/** Whether a session runs. `running` is null when nobody knows, and `error` says why. */
export type SessionPresence =
  | { readonly running: boolean; readonly error?: undefined }
  | { readonly running: null; readonly error: TmuxError };

/** The question that {@link sessionPresence} reads the answer of. Ask it with `-u`, which keeps names as they are. */
export const SESSION_NAMES = ["list-sessions", "-F", "#{session_name}"] as const;

/**
 * What tmux's answer to {@link SESSION_NAMES} says about the session with exactly
 * this name. For a command and for the daemon, which ask in different ways.
 */
export function sessionPresence(session: SessionName, asked: TmuxAnswer): SessionPresence {
  if (asked.answer === "unknown") return { running: null, error: asked.error };
  return { running: asked.answer === "output" && asked.output.split("\n").includes(session) };
}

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
