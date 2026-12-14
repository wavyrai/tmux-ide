import { randomUUID } from "node:crypto";
import type { Accessor } from "solid-js";

import type { ApplicationNewPanePaletteCommand } from "../workspace/new-pane-commands.ts";
import { createApplicationNewChat, type NewChatPlacement } from "./application-new-chat.ts";
import type { OpenTuiGenerationHostSnapshot } from "./open-tui-generation-host.ts";

/** What "Agent in a terminal" types into its new shell. */
export const AGENT_IN_A_TERMINAL_COMMAND = "claude";

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function splitPaneId(result: unknown): string | null {
  return typeof result === "object" &&
    result !== null &&
    "semanticPaneId" in result &&
    typeof result.semanticPaneId === "string"
    ? result.semanticPaneId
    : null;
}

/**
 * Whether `now` is still `before`'s workspace connection. A reconnect or a
 * session switch replaces the client and the connection; the runtime swap a
 * split's new pane inventory causes publishes new snapshot objects but keeps
 * both (#518 review 2).
 */
function sameWorkspace(
  before: OpenTuiGenerationHostSnapshot,
  now: OpenTuiGenerationHostSnapshot | null,
): boolean {
  return now?.client === before.client && now.connection === before.connection;
}

/**
 * Runs one choice of the new-pane list (#922). Terminal is a plain split of
 * the focused pane; Chat asks the daemon for a chat beside it; Agent and Run
 * split, then type their command and Enter into the new shell. The new pane
 * gets the focus. Returns the status note.
 */
export function createApplicationNewPane(options: {
  readonly generation: Accessor<OpenTuiGenerationHostSnapshot | null>;
  readonly focusedPane: Accessor<string | null>;
  readonly selectPane: (semanticPaneId: string) => void;
  readonly newChat?: (placement: NewChatPlacement) => Promise<string>;
  readonly createOperationId?: () => string;
}): (choice: ApplicationNewPanePaletteCommand) => Promise<string> {
  const createOperationId = options.createOperationId ?? randomUUID;
  const newChat = options.newChat ?? createApplicationNewChat(options);
  return async (choice) => {
    if (choice.disabledReason) return choice.disabledReason;
    const active = options.generation();
    const workspaceName = active?.connection?.workspaceName ?? null;
    if (active?.status !== "live" || !active.client || !workspaceName)
      return "New pane: open a live session first.";
    const semanticPaneId = options.focusedPane();
    if (!semanticPaneId) return "New pane: select a pane first.";
    if (choice.pane === "chat") return newChat(choice.direction);
    if (choice.pane === "run" && !choice.text?.trim()) return "New pane: type a command to run.";
    const client = active.client;
    let created: string | null;
    try {
      const response = await client.dispatch({
        kind: "owner-action",
        name: "workspace.window.split",
        input: { workspaceName, semanticPaneId, direction: choice.direction },
        operationId: createOperationId(),
      });
      created = response.kind === "owner-action" ? splitPaneId(response.result) : null;
    } catch (error) {
      return `New pane failed: ${errorText(error)}`;
    }
    // As interaction.splitPane: a reconnect during the split retires this
    // generation, so nothing is typed through it and no focus moves.
    if (!sameWorkspace(active, options.generation()))
      return "New pane not confirmed: terminal workspace reconnected";
    if (!created) return "The daemon did not confirm the split.";
    const text = choice.pane === "agent" ? AGENT_IN_A_TERMINAL_COMMAND : choice.text;
    let note = choice.pane === "terminal" ? `split pane ${choice.direction}` : "";
    if (text && choice.pane !== "terminal") {
      try {
        const response = await client.dispatch({
          kind: "owner-action",
          name: "workspace.pane.send",
          input: { workspaceName, semanticPaneId: created, text, submit: true, origin: "tui" },
          operationId: createOperationId(),
        });
        note =
          response.kind === "owner-action" && response.result !== null
            ? choice.pane === "agent"
              ? `Started ${text} in a terminal`
              : `Ran ${text} in a terminal`
            : `Opened a terminal, but ${text} was not confirmed.`;
      } catch (error) {
        note = `Opened a terminal, but ${text} was not ${choice.pane === "agent" ? "started" : "run"}: ${errorText(error)}`;
      }
      // The same check after the send: the focus never moves into a
      // workspace that replaced this one while the command was sent.
      if (!sameWorkspace(active, options.generation()))
        return `${note}; the workspace reconnected, so the focus stays`;
    }
    options.selectPane(created);
    return note;
  };
}
