/**
 * What `adopt` overrides, and how `unadopt` puts it back.
 *
 * tmux keeps no history of an option, so the value a session or window had of
 * its own is written beside the override, in a `@tmux_ide_saved_*` option of
 * the same session or window. It lives in the tmux server because it has to
 * outlast every tmux-ide process, and dies with what it describes.
 */
import { PANE_CHROME_BORDER_FORMAT, PANE_CHROME_CHIP_OPTION } from "../../lib/pane-chrome.ts";

/** Per-session user option holding the pre-rendered status-bar string. */
export const STATUS_OPTION = "@tmux_ide_status";

/**
 * Whether a session shows tmux-ide's status bar, as a tmux format: `1` or `0`.
 * `@tmux_ide_adopted` cannot answer that. The app sets it on every session
 * it opens or creates, to have it watched; only `adopt` draws in the session.
 */
export const SHOWS_CHROME_FORMAT = `#{m:*${STATUS_OPTION}*,#{status-format[1]}}`;

interface Override {
  readonly option: string;
  readonly value: string;
  readonly saved: string;
  /** Whether a value is one adopt wrote; default: exactly {@link value}. */
  readonly isOurs?: (value: string) => boolean;
}

const statusRow: Override = {
  option: "status-format[1]",
  value: `#[align=left]#{${STATUS_OPTION}}`,
  saved: "@tmux_ide_saved_status_format_1",
  isOurs: (value) => value.includes(STATUS_OPTION),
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
  isOurs: (value) => value.includes(PANE_CHROME_CHIP_OPTION),
};

export const WINDOW_OVERRIDES: readonly Override[] = [
  { option: "pane-border-status", value: "top", saved: "@tmux_ide_saved_pane_border_status" },
  borderFormat,
];

/** The caller's tmux runner. */
export type RunTmux = (args: string[]) => string | Buffer;

type Scope = readonly ["-t" | "-wt", string];
const sessionScope = (session: string): Scope => ["-t", session];
const windowScope = (windowId: string): Scope => ["-wt", windowId];

/** The value set on exactly this session or window, or null when it inherits. */
function readOwn(run: RunTmux, scope: Scope, option: string): string | null {
  // `-v` prints an empty value and no value alike, so ask for the name first.
  if (!run(["show-options", "-q", ...scope, option]).toString()) return null;
  return run(["show-options", "-qv", ...scope, option])
    .toString()
    .replace(/\n$/u, "");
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
  const left = run(["show-options", "-q", ...scope, array])
    .toString()
    .trim();
  if (left === array) run(["set-option", "-u", ...scope, array]);
}

const isOurs = (override: Override, value: string | null): boolean =>
  value !== null && (override.isOurs?.(value) ?? value === override.value);

/**
 * Remember each value about to be overridden. `marker` is the override whose
 * value only tmux-ide writes: where it is already in place, the values beside
 * it are tmux-ide's own (adopted before this record existed), not the user's.
 */
function save(run: RunTmux, scope: Scope, overrides: readonly Override[], marker: Override): void {
  if (isOurs(marker, readOwn(run, scope, marker.option))) return;
  for (const override of overrides) {
    const { option, saved } = override;
    const own = readOwn(run, scope, option);
    // Recorded earlier and not changed since: `own` is tmux-ide's value.
    if (readOwn(run, scope, saved) !== null && isOurs(override, own)) continue;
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
  const unrecorded = isOurs(marker, readOwn(run, scope, marker.option));
  for (const override of overrides) {
    const record = readOwn(run, scope, override.saved);
    if (record !== null) unset(run, scope, override.saved);
    if (record === null && !unrecorded) continue;
    if (!isOurs(override, readOwn(run, scope, override.option))) continue;
    if (record?.startsWith("own:")) write(run, scope, override.option, record.slice("own:".length));
    else unset(run, scope, override.option);
  }
}

export const saveSessionOptions = (run: RunTmux, session: string): void =>
  save(run, sessionScope(session), SESSION_OVERRIDES, statusRow);
export const restoreSessionOptions = (run: RunTmux, session: string): void =>
  restore(run, sessionScope(session), SESSION_OVERRIDES, statusRow);

/** Draw the pane title strip on one window, remembering what it had. */
export function overrideWindowOptions(run: RunTmux, windowId: string): void {
  const scope = windowScope(windowId);
  save(run, scope, WINDOW_OVERRIDES, borderFormat);
  for (const { option, value } of WINDOW_OVERRIDES) write(run, scope, option, value);
}
export const restoreWindowOptions = (run: RunTmux, windowId: string): void =>
  restore(run, windowScope(windowId), WINDOW_OVERRIDES, borderFormat);
