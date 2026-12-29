import { existsSync } from "node:fs";
import type { ExactTarget, SessionName } from "@tmux-ide/tmux-bridge/session-target";
import { resolveCliCommand } from "./cli-command.ts";
import { IdeError } from "./errors.ts";
import { shellEscape } from "./shell.ts";

/** Engine-owned tmux facts used to enroll a session in chrome observation. */
export const ADOPTED_OPTION = "@tmux_ide_adopted";

/** Per-session option holding the pre-rendered status bar. */
export const STATUS_OPTION = "@tmux_ide_status";

/** The session's own `status`, saved by `adopt` for as long as it is adopted. */
export const SAVED_STATUS_OPTION = "@tmux_ide_saved_status";

/**
 * Whether `adopt` drew in a session, as a tmux format: `1` or `0`.
 * {@link ADOPTED_OPTION} cannot answer that. The app sets it on every session
 * it opens or creates, to have it watched. Releases up to 2.9.32 saved nothing,
 * so there the second row counts; the `?` stand for its `#[`, `]#{` and `}`.
 */
export const SHOWS_CHROME_FORMAT =
  `#{||:#{${SAVED_STATUS_OPTION}},` + `#{m:??align=left???${STATUS_OPTION}?,#{status-format[1]}}}`;

/** Whether a session is adopted: watched, and drawn in by `adopt`. */
export const DRAWN_FORMAT = `#{&&:#{${ADOPTED_OPTION}},${SHOWS_CHROME_FORMAT}}`;

/**
 * Per-session label on an adopted session that the app opened or created too:
 * `unadopt` ends only what `adopt` draws there. {@link KEEP_WATCHED_FORMAT}
 */
export const APP_SESSION_OPTION = "@tmux_ide_app_session";

/**
 * Whether a watched session stays watched after `unadopt`. The app labels what
 * it opens in one of two ways, except a session it had registered before. One
 * `adopt` never drew in can only be watched because of the app.
 */
export const KEEP_WATCHED_FORMAT =
  `#{&&:#{${ADOPTED_OPTION}},#{||:#{${APP_SESSION_OPTION}},` +
  `#{||:#{@tmux_ide_workspace_promoted_v1},` +
  `#{||:#{@tmux_ide_workspace_open_v1},#{!=:${SHOWS_CHROME_FORMAT},1}}}}}`;

/**
 * The tmux target of the session named exactly `name`, by its id. Given a bare
 * name, tmux also accepts the start of another session's name, or a window
 * called that in another session. `=name:` rules that out, but not for a name
 * with `:` in it or `$` before it, which tmux 3.8 allows.
 */
export function sessionTarget(
  run: (args: string[]) => string | Buffer,
  name: SessionName,
): ExactTarget {
  const line = run(["-u", "list-sessions", "-F", "#{session_id} #{session_name}"])
    .toString()
    .split("\n")
    .find((entry) => entry.slice(entry.indexOf(" ") + 1) === name);
  if (!line)
    throw new IdeError(`No tmux session is named "${name}".`, { code: "SESSION_NOT_FOUND" });
  return `${line.slice(0, line.indexOf(" "))}:` as ExactTarget;
}

/** `1` once the app needs to label nothing more in a session it opens. */
export const WATCHED_FOR_APP_FORMAT = `#{&&:#{${ADOPTED_OPTION}},#{||:#{${APP_SESSION_OPTION}},#{!=:${SHOWS_CHROME_FORMAT},1}}}`;

/** Hidden internal session that hosts the updater loop. */
export const UPDATER_SESSION = "_tmux-ide-chrome";

export function adoptMarkArgv(target: ExactTarget): string[] {
  return ["set-option", "-t", target, ADOPTED_OPTION, "1"];
}

export function updaterProbeArgv(): string[] {
  return ["has-session", "-t", `=${UPDATER_SESSION}`];
}

/**
 * Runs this tmux-ide, not the `tmux-ide` on the tmux server's PATH: that one
 * can be another version, and an older one draws in sessions it should not
 * (#548). A compiled binary has no CLI file beside it and falls back to PATH.
 */
export function updaterSpawnArgv(cli: readonly string[] = resolveCliCommand()): string[] {
  const command = existsSync(cli.at(-1)!) ? cli.map(shellEscape).join(" ") : "tmux-ide";
  return ["new-session", "-d", "-s", UPDATER_SESSION, `exec ${command} chrome-updater`];
}
