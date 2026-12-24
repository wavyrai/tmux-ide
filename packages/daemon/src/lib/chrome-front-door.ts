import { existsSync } from "node:fs";
import { resolveCliCommand } from "./cli-command.ts";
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

/** Hidden internal session that hosts the updater loop. */
export const UPDATER_SESSION = "_tmux-ide-chrome";

export function adoptMarkArgv(session: string): string[] {
  return ["set-option", "-t", session, ADOPTED_OPTION, "1"];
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
