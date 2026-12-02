import { terminalSafe } from "@tmux-ide/contracts";

/** What a new pane runs: a shell, a chat, claude in a shell, or the typed text. */
export type NewPaneKind = "terminal" | "chat" | "agent" | "run";
export type NewPaneDirection = "right" | "down";

/** One row of the palette's "New pane" list (#922). */
export interface ApplicationNewPanePaletteCommand {
  readonly kind: "new-pane";
  readonly fleet?: undefined;
  readonly pane: NewPaneKind;
  readonly direction: NewPaneDirection;
  /** The command a "Run <text> in a terminal" row types into the new pane. */
  readonly text?: string;
  /** Set on the row shown instead of Run when the typed text was cut short. */
  readonly disabledReason?: string;
}

export const RUN_TOO_LONG = "Too long to run from here; paste it into a terminal";

const PICKED: readonly Exclude<NewPaneKind, "run">[] = ["terminal", "chat", "agent"];

/** The list, right first then below, Terminal first in each. */
export const NEW_PANE_COMMANDS: readonly ApplicationNewPanePaletteCommand[] = (
  ["right", "down"] as const
).flatMap((direction) => PICKED.map((pane) => ({ kind: "new-pane" as const, pane, direction })));

const TITLE: Readonly<Record<Exclude<NewPaneKind, "run">, string>> = {
  terminal: "Terminal",
  chat: "Chat with an agent",
  agent: "Agent in a terminal",
};

const DETAIL: Readonly<Record<NewPaneKind, string>> = {
  terminal: "A shell in the new pane",
  chat: "Claude Code chat with a line input",
  agent: "claude in a shell",
  run: "The typed command in a new shell",
};

export function isNewPaneCommand(command: unknown): command is ApplicationNewPanePaletteCommand {
  return (
    typeof command === "object" &&
    command !== null &&
    "kind" in command &&
    command.kind === "new-pane"
  );
}

/** The palette query that narrows the list to one direction's choices. */
export function newPanePickerQuery(direction: NewPaneDirection): string {
  return `split ${direction}`;
}

export function newPaneDescription(command: ApplicationNewPanePaletteCommand): {
  id: string;
  label: string;
  detail: string;
} {
  if (command.disabledReason)
    return {
      id: JSON.stringify([command.kind, command.pane, command.direction, command.disabledReason]),
      label: command.disabledReason,
      detail: DETAIL[command.pane],
    };
  const what =
    command.pane === "run"
      ? `Run ${terminalSafe(command.text ?? "", 200)} in a terminal`
      : TITLE[command.pane];
  return {
    id: JSON.stringify([command.kind, command.pane, command.direction, command.text ?? null]),
    label: `${what} · ${newPanePickerQuery(command.direction)}`,
    detail: DETAIL[command.pane],
  };
}

/**
 * Typed text that matches no command can still be run: one row per direction,
 * offered only where the new-pane list is offered. Text the query's length cap
 * cut short never runs; one disabled row says why instead. The palette asks
 * only when it was opened from a split or the query starts with ">" (#922 PM).
 */
export function runInTerminalCommands(
  offered: readonly unknown[],
  query: string,
  cut = false,
  directions: readonly NewPaneDirection[] = ["right", "down"],
): ApplicationNewPanePaletteCommand[] {
  const text = query.trim();
  const first = directions[0];
  if (!text || !first || !offered.some(isNewPaneCommand)) return [];
  if (cut)
    return [{ kind: "new-pane", pane: "run", direction: first, disabledReason: RUN_TOO_LONG }];
  return directions.map((direction) => ({
    kind: "new-pane",
    pane: "run",
    direction,
    text,
  }));
}
