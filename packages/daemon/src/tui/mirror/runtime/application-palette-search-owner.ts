import { createMemo, createSignal, untrack } from "solid-js";
import {
  applicationCommandDescription,
  filterApplicationCommands,
} from "../workspace/application-command-description.ts";
import {
  applicationPaletteKeyboardDisposition,
  type ApplicationPaletteCommand,
} from "./application-palette-input.ts";
import {
  isNewPaneCommand,
  newPaneRowsMatching,
  RUN_SEVERAL_LINES,
  RUN_TOO_LONG,
  runInTerminalCommands,
  type ApplicationNewPanePaletteCommand,
  type NewPaneDirection,
} from "../workspace/new-pane-commands.ts";
import {
  APPLICATION_PANE_NAME_MAX_LENGTH,
  applicationPaneRenameKeyAction,
  applicationPaneRenamePaste,
  applicationPaneRenamePasteOverflows,
} from "./application-pane-rename-input.ts";

/** Query/selection/input only. No physical listeners or terminal subscriptions. */
export function createApplicationPaletteSearchOwner(options: {
  commands: () => readonly ApplicationPaletteCommand[];
  open: () => boolean;
  activate: (command: ApplicationPaletteCommand, source: "keyboard" | "mouse") => void;
  close: () => void;
  pageSize?: () => number;
  onChange: () => void;
}) {
  const [localOnly, setLocalOnly] = createSignal(false);
  const [viewport, setViewport] = createSignal(10);
  const pageSize = () => options.pageSize?.() ?? viewport();
  const [normal, setNormal] = createSignal(false);
  const [help, setHelp] = createSignal(false);
  const [query, setQuery] = createSignal("");
  // Why the query must never run as a command (#922), or null: the length cap
  // dropped typed or pasted characters, or a paste's lines were joined.
  // Cleared only when the query is emptied.
  const [refused, setRefused] = createSignal<string | null>(null);
  // Opened from a pane's split (#922 PM): the list is that split's new-pane
  // choices, and typed text that matches none of them runs there. Elsewhere
  // only a query that starts with ">" offers to run its text.
  const [split, setSplit] = createSignal<NewPaneDirection | null>(null);
  const [selectedId, setSelectedId] = createSignal<string | null>(null);
  const readCommands = (): readonly ApplicationPaletteCommand[] => {
    const offered = options
      .commands()
      .filter(
        (c) => !localOnly() || typeof c === "string" || !c.fleet || c.fleet.machineId === "local",
      );
    const direction = split();
    const typed = query();
    if (direction) {
      const rows = offered.filter(
        (c): c is ApplicationNewPanePaletteCommand =>
          isNewPaneCommand(c) && c.direction === direction,
      );
      const command = typed.startsWith(">") ? typed.slice(1) : typed;
      const matched = typed.startsWith(">") ? [] : newPaneRowsMatching(rows, typed);
      return matched.length > 0
        ? matched
        : runInTerminalCommands(rows, command, refused(), [direction]);
    }
    if (typed.startsWith(">")) return runInTerminalCommands(offered, typed.slice(1), refused());
    return filterApplicationCommands(offered, typed);
  };
  // Closed overlays must not subscribe to catalog churn. Explicit reads still
  // resolve current commands, including reset() before the open action commits.
  const activeCommands = createMemo(() => (options.open() ? readCommands() : null));
  const commands = () => activeCommands() ?? untrack(readCommands);
  const selection = () =>
    Math.max(
      0,
      commands().findIndex((command) => applicationCommandDescription(command).id === selectedId()),
    );
  const select = (index: number) => {
    const command = commands()[index];
    if (!command) return;
    const id = applicationCommandDescription(command).id;
    if (id !== selectedId()) options.onChange();
    setSelectedId(id);
  };
  const edit = (value: string, reason: string | null) => {
    setRefused(value === "" ? null : (refused() ?? reason));
    updateQuery(value);
  };
  const updateQuery = (value: string) => {
    if (value === query()) return;
    options.onChange();
    setQuery(value);
    select(0);
  };
  return {
    query,
    setViewport,
    setQuery: (value: string) => edit(value, null),
    keyboardHint: () =>
      (localOnly() ? "LOCAL ONLY · ^H all hosts · " : "") +
      (help()
        ? "j/k g/G ^U/D · i search · ^N new · ^X close · ^F favorite · ^←/→ windows · ^P hide · ^E expand"
        : normal()
          ? "NORMAL · i search · ? help · Ctrl-Space mode"
          : "SEARCH · ^Space navigation · ^H local/all hosts"),
    commands,
    selection,
    select,
    reset(index: number) {
      setNormal(false);
      setHelp(false);
      setQuery("");
      setRefused(null);
      setSplit(null);
      setSelectedId(null);
      select(index);
    },
    /** Show one split's new-pane choices, Terminal selected, with an empty query. */
    openSplit(direction: NewPaneDirection) {
      setQuery("");
      setRefused(null);
      setSplit(direction);
      setSelectedId(null);
      select(0);
    },
    handleKey(event: Parameters<typeof applicationPaneRenameKeyAction>[0]) {
      if (!options.open()) return false;
      if (event.eventType === "release") return true;
      const name = event.name.toLowerCase();
      if (event.ctrl && name === "h") {
        setLocalOnly(!localOnly());
        return true;
      }
      if (event.ctrl && name === "space") {
        setNormal(!normal());
        return true;
      }
      if (normal()) {
        if (name === "i" || (name === "/" && !event.shift)) {
          setNormal(false);
          return true;
        }
        if (name === "?" || (name === "/" && event.shift)) {
          setHelp(!help());
          return true;
        }
        if (name === "escape") {
          options.close();
          return true;
        }
        const last = Math.max(0, commands().length - 1);
        const halfPage = Math.max(1, Math.floor(pageSize() / 2));
        const delta =
          name === "j"
            ? 1
            : name === "k"
              ? -1
              : event.ctrl && name === "d"
                ? halfPage
                : event.ctrl && name === "u"
                  ? -halfPage
                  : 0;
        if (name === "g") {
          select(event.shift ? last : 0);
          return true;
        }
        if (delta) {
          select(Math.max(0, Math.min(last, selection() + delta)));
          return true;
        }
        if (!["up", "down", "enter", "return", "home", "end", "pageup", "pagedown"].includes(name))
          return true;
      }
      if (["home", "end", "pageup", "pagedown"].includes(name)) {
        const last = Math.max(0, commands().length - 1);
        select(
          name === "home"
            ? 0
            : name === "end"
              ? last
              : Math.max(
                  0,
                  Math.min(
                    last,
                    selection() + (name === "pageup" ? -1 : 1) * Math.max(1, pageSize()),
                  ),
                ),
        );
        return true;
      }
      const action =
        !event.ctrl && !event.meta
          ? applicationPaletteKeyboardDisposition(event, true, selection(), commands())
          : null;
      if (action?.kind === "close") options.close();
      else if (action?.kind === "select") select(action.index);
      else if (action?.kind === "activate") {
        if (!event.repeated && event.eventType !== "repeat")
          options.activate(action.command, "keyboard");
      } else {
        const change = applicationPaneRenameKeyAction(event, query());
        // An unchanged update at the cap is a typed character the cap dropped.
        if (change.kind === "update")
          edit(
            change.value,
            change.value === query() && [...query()].length >= APPLICATION_PANE_NAME_MAX_LENGTH
              ? RUN_TOO_LONG
              : null,
          );
      }
      return true;
    },
    handlePaste(bytes: Uint8Array) {
      if (!options.open()) return false;
      // One trailing line break ends a paste; any other one would join lines
      // into a single command, so it refuses Run. A tab reads as a space.
      const text = Buffer.from(bytes)
        .toString("utf8")
        .replace(/(?:\r\n|\r|\n)$/u, "");
      const pasted = Buffer.from(text.replaceAll("\t", " "));
      edit(
        applicationPaneRenamePaste(query(), pasted),
        applicationPaneRenamePasteOverflows(query(), pasted)
          ? RUN_TOO_LONG
          : /[\r\n]/u.test(text)
            ? RUN_SEVERAL_LINES
            : null,
      );
      return true;
    },
  };
}
