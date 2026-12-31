import { lostServer } from "@tmux-ide/tmux-bridge";
import type { PaneInfo } from "@tmux-ide/contracts";
import { IdeError } from "./errors.ts";

/** What {@link parseSessionPanes} reads. Other fields can follow. */
export const SESSION_PANE_FORMAT = [
  "#{pane_id}",
  "#{pane_index}",
  "#{pane_title}",
  "#{pane_current_command}",
  "#{pane_width}",
  "#{pane_height}",
  "#{pane_active}",
  "#{@ide_role}",
  "#{@ide_name}",
  "#{@ide_type}",
].join("\t");

export const parseSessionPanes = (output: string): PaneInfo[] =>
  output
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [id, index, title, cmd, width, height, active, role, name, type] = line.split("\t");
      return {
        id: id!,
        index: parseInt(index!, 10),
        title: title!,
        currentCommand: cmd!,
        width: parseInt(width!, 10),
        height: parseInt(height!, 10),
        active: active === "1",
        role: (role || null) as PaneInfo["role"],
        name: name || null,
        type: type || null,
      };
    });

export const SHELL_COMMANDS: ReadonlySet<string> = new Set(["zsh", "bash", "sh", "fish"]);

export type PaneBusyStatus = "idle" | "busy" | "agent";

export function paneBusyStatus(pane: PaneInfo | undefined): PaneBusyStatus {
  if (!pane) return "busy";
  const cmd = pane.currentCommand.toLowerCase();
  if (cmd.startsWith("claude") || cmd.startsWith("codex")) return "agent";
  if (SHELL_COMMANDS.has(cmd)) return "idle";
  return "busy";
}

/**
 * Claude Code shows a [Pasted text] preview for long input (roughly >200 chars).
 * Short commands land directly in the prompt — just need a brief delay for the
 * TUI to register the input. Long commands trigger the paste preview which needs
 * two Enters: one to confirm the preview, one to submit the prompt.
 */
export const pausesBeforeEnter = (status: PaneBusyStatus, text: string): readonly number[] =>
  status !== "agent" ? [0] : text.length < 200 ? [150] : [5000, 2000];

/** What a failed `send-keys` means for the pane, with what did arrive. */
export function paneInputError(paneId: string, key: "text" | "Enter", error: unknown): IdeError {
  const { code } = error as { code?: unknown };
  // Also when the server went away during the call. Only a tmux that is too old never delivered it.
  const unknown = code === "TMUX_TIMEOUT" || (code !== "TMUX_TOO_OLD" && lostServer(error));
  const what =
    key === "Enter"
      ? `The text is in pane ${paneId}, but ${unknown ? "it isn't known whether Enter arrived" : "Enter was not sent"}.`
      : unknown
        ? `It isn't known whether the text arrived in pane ${paneId}. It was not sent again.`
        : `Nothing was sent to pane ${paneId}.`;
  return new IdeError(`${what}\n${(error as Error).message}`, {
    code: unknown ? "PANE_INPUT_UNKNOWN" : "PANE_INPUT_FAILED",
  });
}
