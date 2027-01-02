/**
 * What tmux keeps about a pane that the daemon makes, so that a request whose
 * answer never came doesn't make a second one (#1238). tmux sets the marks in
 * the command that makes the pane, so a pane is never there without them.
 */
import { createHash } from "node:crypto";
import type { ExactTarget } from "@tmux-ide/tmux-bridge/session-target";
import { tmuxWord } from "./tmux-word.ts";

/** The operation that made the pane. It stays. */
export const CREATION_OPTION = "@tmux_ide_creation_id";
/** What was asked for and when, as long as the pane isn't finished. */
export const UNFINISHED_OPTION = "@tmux_ide_unfinished";
export const SEMANTIC_PANE_OPTION = "@tmux_ide_pane_id";

export interface PaneMarks {
  readonly creationId: string;
  readonly unfinished: string;
  readonly semanticPaneId: string;
}

/** The same for two requests that ask for the same. */
export const askedFor = (request: unknown): string =>
  createHash("sha256").update(JSON.stringify(request), "utf8").digest("hex").slice(0, 32);

/** How long another request for the same agent gets one that nobody knows of. */
const JUST_NOW_MS = 2 * 60_000;

/** The value of the mark that a pane isn't finished. */
export const unfinishedMark = (asked: string): string => `${asked}.${Date.now()}`;

/**
 * Whether a pane with this mark was made for the same, a moment ago. Later a
 * person can be at work in it. Without a time, or with one to come, nobody
 * knows how old it is.
 */
export function madeJustNow(mark: string, asked: string): boolean {
  const [what, at = ""] = mark.split(".");
  const age = /^\d+$/u.test(at) ? Date.now() - Number(at) : -1;
  return what === asked && age >= 0 && age <= JUST_NOW_MS;
}

/** Commands that mark the pane `target`, or without one the pane that tmux just went to. */
export const markCommands = (marks: PaneMarks, target?: string): string[][] =>
  [
    [CREATION_OPTION, marks.creationId],
    [UNFINISHED_OPTION, marks.unfinished],
    [SEMANTIC_PANE_OPTION, marks.semanticPaneId],
  ].map((mark) => ["set-option", "-p", ...(target ? ["-t", target] : []), ...mark]);

const text = (commands: readonly (readonly string[])[]) =>
  commands.map((command) => command.map(tmuxWord).join(" ")).join(" ; ");

/** Behind a `new-window` or `split-window` without `-d`, in the same command line. */
export const markCurrent = (marks: PaneMarks): string[] =>
  markCommands(marks).flatMap((command) => [";", ...command]);

/**
 * Behind a `new-window -d` with a name that nobody else uses. A hook can have
 * given the window another name already. Then it isn't marked here, and making
 * it doesn't fail.
 */
export function markWindow(session: ExactTarget, name: string, marks: PaneMarks): string[] {
  const target = `${session}=${name}`;
  const named = `#{==:#{window_name},${name}}`;
  return [";", "if-shell", "-F", "-t", target, named, text(markCommands(marks, target))];
}

/** Where a pane is in its window. */
export interface PanePlace {
  readonly windowId: string;
  readonly index: number;
}
/** What tmux prints when the pane to split isn't at its place any more. Then it did nothing. */
export const PANE_MOVED = "tmux-ide-pane-moved";

/**
 * A `split-window -d` of `sourcePaneId`, with the marks. The new pane comes right
 * after its source, so that has to be at `place` still. `{next}` isn't the new
 * pane: tmux looks for that in the window that somebody used last. And
 * `run-shell` does nothing once the client has gone. A pane with marks is
 * another one, and stays as it is.
 */
export function markedSplit(
  split: readonly string[],
  sourcePaneId: string,
  { windowId, index }: PanePlace,
  marks: PaneMarks,
): string[] {
  const target = `${windowId}.${index + 1}`;
  const unmarked = `#{==:#{${CREATION_OPTION}}#{${SEMANTIC_PANE_OPTION}},}`;
  return [
    ...[
      "if-shell",
      "-F",
      "-t",
      sourcePaneId,
      `#{==:#{window_id}.#{pane_index},${windowId}.${index}}`,
    ],
    text([split, ["if-shell", "-F", "-t", target, unmarked, text(markCommands(marks, target))]]),
    `display-message -p ${PANE_MOVED}`,
  ];
}
