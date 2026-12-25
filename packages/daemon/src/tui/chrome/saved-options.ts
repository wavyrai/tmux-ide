/**
 * What `adopt` overrides, and how `unadopt` puts it back.
 *
 * tmux keeps no history of an option, so the value a session or window had of
 * its own is written beside the override, in a `@tmux_ide_saved_*` option of
 * the same session or window. It lives in the tmux server because it has to
 * outlast every tmux-ide process, and dies with what it describes.
 */
import { command, commands, when } from "../../lib/chrome-updater-owner.ts";
import {
  DRAWN_FORMAT,
  SAVED_STATUS_OPTION,
  SHOWS_CHROME_FORMAT,
  STATUS_OPTION,
} from "../../lib/chrome-front-door.ts";
import { PANE_CHROME_BORDER_FORMAT } from "../../lib/pane-chrome.ts";

export { SHOWS_CHROME_FORMAT, STATUS_OPTION };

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
  { option: "status", value: "2", saved: SAVED_STATUS_OPTION },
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

/** The entries of a tmux array option set on exactly this scope, by index. */
const ownEntries = (run: RunTmux, scope: Scope, array: string): string[] =>
  readTmux(run, ["show-options", "-q", ...scope, array])
    .split("\n")
    .flatMap((line) => (line.startsWith(`${array}[`) ? [/\[(\d+)\]/u.exec(line)![1]!] : []));

/** The value set on exactly this session or window, or null when it inherits. */
function readOwn(run: RunTmux, scope: Scope, option: string): string | null {
  // `-v` prints an empty value and no value alike, so ask for the name first.
  // For an entry of an array that lacks it, tmux also prints an empty value.
  const entry = /^(.+)\[(\d+)\]$/u.exec(option);
  const set = entry
    ? ownEntries(run, scope, entry[1]!).includes(entry[2]!)
    : readTmux(run, ["show-options", "-q", ...scope, option]) !== "";
  if (!set) return null;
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
 * What to remember of each value about to be overridden. `marker` is the
 * override whose value only tmux-ide writes: while it is in place, a value like
 * tmux-ide's that has no record was written by a release that kept none, so it
 * is not the user's. Any other value is, also one set since the last adopt.
 */
function recordsToSave(
  run: RunTmux,
  scope: Scope,
  overrides: readonly Override[],
  marker: Override,
): (readonly [option: string, record: string])[] {
  const records: (readonly [string, string])[] = [];
  const drawn = readOwn(run, scope, marker.option) === marker.value;
  for (const { option, value, saved } of overrides) {
    const own = readOwn(run, scope, option);
    if (own === value && (drawn || readOwn(run, scope, saved) !== null)) continue;
    records.push([saved, own === null ? "inherited" : `own:${own}`]);
  }
  return records;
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

/**
 * A session with any `status-format` entry of its own inherits none, so our
 * second row alone would blank the first. Adopt therefore sets the first row
 * too: a copy of the inherited one, itself recorded to tell it from the user's.
 */
const FIRST_ROW = "status-format[0]";
const FIRST_ROW_COPY = "@tmux_ide_saved_status_format_0";
const copyRecord = (value: string | null): string => `copy:${value}`;

/** Runs after the records are written, before the second row is written. */
function keepFirstRow(run: RunTmux, scope: Scope): void {
  const own = readOwn(run, scope, FIRST_ROW);
  if (own !== null) {
    if (readOwn(run, scope, FIRST_ROW_COPY) !== copyRecord(own)) return;
  } else {
    // The session's own rows, and with them a blank first one, are the user's.
    if (readOwn(run, scope, statusRow.saved)?.startsWith("own:")) return;
    if (ownEntries(run, scope, "status-format").some((index) => index !== "1")) return;
  }
  const inherited = readTmux(run, ["show-options", "-gqv", FIRST_ROW]).replace(/\n$/u, "");
  write(run, scope, FIRST_ROW_COPY, copyRecord(inherited));
  write(run, scope, FIRST_ROW, inherited);
}

/** Runs after {@link restore}: with other rows left, the copy is still needed. */
function dropFirstRow(run: RunTmux, scope: Scope): void {
  const record = readOwn(run, scope, FIRST_ROW_COPY);
  if (record === null) return;
  unset(run, scope, FIRST_ROW_COPY);
  if (record !== copyRecord(readOwn(run, scope, FIRST_ROW))) return;
  if (ownEntries(run, scope, "status-format").every((index) => index === "0"))
    unset(run, scope, FIRST_ROW);
}

/** Remember what adopt is about to override in a session. */
export function saveSessionOptions(run: RunTmux, session: string): void {
  const scope = sessionScope(session);
  for (const [option, record] of recordsToSave(run, scope, SESSION_OVERRIDES, statusRow))
    write(run, scope, option, record);
  keepFirstRow(run, scope);
}
export function restoreSessionOptions(run: RunTmux, session: string): void {
  const scope = sessionScope(session);
  restore(run, scope, SESSION_OVERRIDES, statusRow);
  dropFirstRow(run, scope);
}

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

/**
 * Draw the pane title strip on one window, remembering what it had. `target`
 * is `=session:@id`: the session has to be adopted still, and the window not
 * drawn by another process since its values were read. tmux checks that and
 * writes everything in one command, so `adopt`, `unadopt` and the updater
 * can meet here without losing a value.
 */
export function overrideWindowOptions(run: RunTmux, target: string): void {
  const scope = windowScope(target);
  const recorded = readOwn(run, scope, WINDOW_OVERRIDES[0]!.saved) !== null;
  const records = recordsToSave(run, scope, WINDOW_OVERRIDES, borderFormat);
  const writes = [
    ...records,
    ...WINDOW_OVERRIDES.map(({ option, value }) => [option, value] as const),
  ].map(([option, value]) => command(["set-option", ...scope, option, value]));
  run(
    when(
      `#{&&:${DRAWN_FORMAT},#{==:#{?${WINDOW_OVERRIDES[0]!.saved},1,0},${recorded ? 1 : 0}}}`,
      commands(...writes),
      target,
    ),
  );
}
export const restoreWindowOptions = (run: RunTmux, windowId: string): void =>
  restore(run, windowScope(windowId), WINDOW_OVERRIDES, borderFormat);
