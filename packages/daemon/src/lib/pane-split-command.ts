import { randomUUID } from "node:crypto";
import { tmuxArgumentText, tmuxCommandText } from "./pane-tmux.ts";

/** The panes that the window already had, so that a split never marks one of those. */
const KNOWN_PANES_OPTION = "@tmux_ide_known_panes";

export interface SplitPaneStamps {
  /** Kept when the pane already has one: whoever shows the pane uses it by then. */
  readonly semanticId: readonly [option: string, value: string];
  readonly others: readonly (readonly [option: string, value: string])[];
}

/** Marks a pane and prints `<tag> <pane id>\t<semantic id>\t<other values…>`. */
export function stampPaneCommands(
  tag: string,
  target: string,
  { semanticId: [option, value], others }: SplitPaneStamps,
): readonly (readonly string[])[] {
  const setOption = (name: string, to: string) => ["set-option", "-p", "-t", target, name, to];
  return [
    ...others.map(([name, to]) => setOption(name, to)),
    [
      "if-shell",
      "-F",
      "-t",
      target,
      `#{==:#{${option}},}`,
      tmuxCommandText([setOption(option, value)]),
    ],
    [
      ...["display-message", "-p", "-t", target],
      `${tag} ${["pane_id", option, ...others.map(([name]) => name)].map((name) => `#{${name}}`).join("\t")}`,
    ],
  ];
}

/**
 * Split a pane and mark the new one in the same tmux command. Otherwise a
 * mirror of the session can see it without an id, and give it one of its own.
 *
 * tmux can't refer to "the pane I just made", but it always puts it right after
 * its source. A hook can still move it: then this marks nothing, and the caller
 * has the printed id. Prints `<tag> <pane id>`, before any hook runs.
 */
export function splitPaneCommands(options: {
  readonly tag: string;
  readonly source: string;
  readonly direction: "right" | "down";
  readonly directory: string;
  readonly stamps: SplitPaneStamps;
}): readonly (readonly string[])[] {
  const { tag, source } = options;
  const created = "#{window_id}.#{e|+|:#{pane_index},1}";
  const isNew = `#{?#{m:* #{pane_id} *,#{${KNOWN_PANES_OPTION}}},0,1}`;
  // `run-shell -C` expands its text once, and only `created` is meant for that.
  const placeholder = randomUUID();
  const marks = tmuxCommandText([
    [
      ...["if-shell", "-F", "-t", placeholder, isNew],
      tmuxCommandText(stampPaneCommands(tag, placeholder, options.stamps)),
    ],
  ]);
  return [
    ["set-option", "-w", "-F", "-t", source, KNOWN_PANES_OPTION, " #{P:#{pane_id} }"],
    [
      ...["split-window", options.direction === "right" ? "-h" : "-v", "-d"],
      ...["-P", "-F", `${tag} #{pane_id}`, "-t", source, "-c", options.directory],
    ],
    ["run-shell", "-C", "-t", source, tmuxArgumentText(marks).replaceAll(placeholder, created)],
    ["set-option", "-w", "-u", "-t", source, KNOWN_PANES_OPTION],
  ];
}
