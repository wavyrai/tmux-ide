/**
 * What `adopt` overrides, and how `unadopt` puts it back.
 *
 * tmux keeps no history of an option, so the value a session or window had of
 * its own is written beside the override, in a `@tmux_ide_saved_*` option of
 * the same session or window. It lives in the tmux server because it has to
 * outlast every tmux-ide process, and dies with what it describes.
 */
import { PANE_CHROME_BORDER_FORMAT } from "../../lib/pane-chrome.ts";

/** Per-session user option holding the pre-rendered status-bar string. */
export const STATUS_OPTION = "@tmux_ide_status";

/**
 * Whether a session shows tmux-ide's status bar, as a tmux format: `1` or `0`.
 * `@tmux_ide_adopted` cannot answer that. The app sets it on every session
 * it opens or creates, to have it watched; only `adopt` draws in the session.
 */
export const SHOWS_CHROME_FORMAT = `#{m:*${STATUS_OPTION}*,#{status-format[1]}}`;

/**
 * `value` is what adopt writes. Every release since `adopt` exists wrote these
 * same values, so only an exact match is tmux-ide's: a format of the user's
 * may well mention `@tmux_ide_status` or `@tmux_ide_chip`.
 */
interface Override {
  readonly option: string;
  readonly value: string;
  readonly saved: string;
}

const statusRow: Override = {
  option: "status-format[1]",
  value: `#[align=left]#{${STATUS_OPTION}}`,
  saved: "@tmux_ide_saved_status_format_1",
};

export const SESSION_OVERRIDES: readonly Override[] = [
  { option: "status", value: "2", saved: "@tmux_ide_saved_status" },
  { option: "status-interval", value: "2", saved: "@tmux_ide_saved_status_interval" },
  statusRow,
  // Status-line clicks need mouse mode ON. NOTE: this also changes scroll
  // behavior (the wheel enters copy-mode / scrolls pane history instead of the
  // terminal's native scrollback).
  { option: "mouse", value: "on", saved: "@tmux_ide_saved_mouse" },
];

const borderFormat: Override = {
  option: "pane-border-format",
  value: PANE_CHROME_BORDER_FORMAT,
  saved: "@tmux_ide_saved_pane_border_format",
};

export const WINDOW_OVERRIDES: readonly Override[] = [
  { option: "pane-border-status", value: "top", saved: "@tmux_ide_saved_pane_border_status" },
  borderFormat,
];

/** The caller's tmux runner. */
export type RunTmux = (args: string[]) => string | Buffer;

/**
 * Read from tmux as UTF-8. Without `-u`, a client outside tmux with no UTF-8
 * locale (a service, a bare SSH command) prints every tab and every character
 * outside ASCII as `_`. Writes need no flag: tmux takes their bytes as sent.
 */
export const readTmux = (run: RunTmux, args: string[]): string => run(["-u", ...args]).toString();

type Scope = readonly ["-t" | "-wt", string];
const sessionScope = (session: string): Scope => ["-t", session];
const windowScope = (windowId: string): Scope => ["-wt", windowId];

/** The value set on exactly this session or window, or null when it inherits. */
function readOwn(run: RunTmux, scope: Scope, option: string): string | null {
  // `-v` prints an empty value and no value alike, so ask for the name first.
  if (!readTmux(run, ["show-options", "-q", ...scope, option])) return null;
  return readTmux(run, ["show-options", "-qv", ...scope, option]).replace(/\n$/u, "");
}

function write(run: RunTmux, scope: Scope, option: string, value: string): void {
  // tmux reads a trailing `;` of an argument as its command separator.
  run(["set-option", ...scope, option, value.replace(/;$/u, "\\;")]);
}

function unset(run: RunTmux, scope: Scope, option: string): void {
  run(["set-option", "-u", ...scope, option]);
  // Unsetting the last entry of an array leaves an empty array, which hides
  // the inherited one: for `status-format`, a status bar with nothing in it.
  const array = /^(.+)\[\d+\]$/u.exec(option)?.[1];
  if (!array) return;
  if (readTmux(run, ["show-options", "-q", ...scope, array]).trim() === array)
    run(["set-option", "-u", ...scope, array]);
}

/**
 * Remember each value about to be overridden. `marker` is the override whose
 * value only tmux-ide writes: while it is in place, a value like tmux-ide's
 * that has no record was written by a release that kept none, so it is not the
 * user's. Any other value is, also one set since the last adopt.
 */
function save(run: RunTmux, scope: Scope, overrides: readonly Override[], marker: Override): void {
  const drawn = readOwn(run, scope, marker.option) === marker.value;
  for (const { option, value, saved } of overrides) {
    const own = readOwn(run, scope, option);
    if (own === value && (drawn || readOwn(run, scope, saved) !== null)) continue;
    write(run, scope, saved, own === null ? "inherited" : `own:${own}`);
  }
}

/** Put back each value that is still the one adopt wrote; a later change stays. */
function restore(
  run: RunTmux,
  scope: Scope,
  overrides: readonly Override[],
  marker: Override,
): void {
  const drawn = readOwn(run, scope, marker.option) === marker.value;
  for (const { option, value, saved } of overrides) {
    const record = readOwn(run, scope, saved);
    if (record !== null) unset(run, scope, saved);
    if (record === null && !drawn) continue;
    if (readOwn(run, scope, option) !== value) continue;
    if (record?.startsWith("own:")) write(run, scope, option, record.slice("own:".length));
    else unset(run, scope, option);
  }
}

export const saveSessionOptions = (run: RunTmux, session: string): void =>
  save(run, sessionScope(session), SESSION_OVERRIDES, statusRow);
export const restoreSessionOptions = (run: RunTmux, session: string): void =>
  restore(run, sessionScope(session), SESSION_OVERRIDES, statusRow);

/**
 * A window as `list-windows -F` fields: its border position, `1` once adopt or
 * the updater drew it and recorded that, and its border format.
 */
export const WINDOW_BORDER_FIELDS = [
  "#{pane-border-status}",
  "#{?@tmux_ide_saved_pane_border_status,1,0}",
  "#{pane-border-format}",
] as const;

/**
 * Whether a window was drawn before, given the last two of those fields.
 * Releases up to 2.9.32 left no record, only the format.
 */
export const windowWasDrawn = (recorded: string, format: string): boolean =>
  recorded === "1" || format === borderFormat.value;

/** Draw the pane title strip on one window, remembering what it had. */
export function overrideWindowOptions(run: RunTmux, windowId: string): void {
  const scope = windowScope(windowId);
  save(run, scope, WINDOW_OVERRIDES, borderFormat);
  for (const { option, value } of WINDOW_OVERRIDES) write(run, scope, option, value);
}
export const restoreWindowOptions = (run: RunTmux, windowId: string): void =>
  restore(run, windowScope(windowId), WINDOW_OVERRIDES, borderFormat);
