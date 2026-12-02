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
}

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
 * offered only where the new-pane list is offered.
 */
export function runInTerminalCommands(
  offered: readonly unknown[],
  query: string,
): ApplicationNewPanePaletteCommand[] {
  const text = query.trim();
  if (!text || !offered.some(isNewPaneCommand)) return [];
  return (["right", "down"] as const).map((direction) => ({
    kind: "new-pane",
    pane: "run",
    direction,
    text,
  }));
}
