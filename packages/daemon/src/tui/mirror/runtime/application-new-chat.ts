import { randomUUID } from "node:crypto";
import type { Accessor } from "solid-js";
import {
  WORKSPACE_CHAT_CREATE_COMMAND_ID,
  type ActionInput,
  type ActionName,
} from "@tmux-ide/contracts";
import { DaemonActionInvocationError } from "@tmux-ide/daemon-client/owner-action-client";
import type { WorkspaceClientOwnerActionPort } from "@tmux-ide/daemon-client/workspace-client-types";

import type { OpenTuiApplicationShellConnection } from "../application-shell-daemon-connection.ts";
import type { OpenTuiGenerationHostSnapshot } from "./open-tui-generation-host.ts";

/** Starting the agent can take several seconds; the 2 s action default is too short. */
export const NEW_CHAT_TIMEOUT_MS = 60_000;

/** The request timeout an owner action needs; empty keeps the client's default. */
export function ownerActionTimeout(name: ActionName): { timeoutMs?: number } {
  return name === WORKSPACE_CHAT_CREATE_COMMAND_ID ? { timeoutMs: NEW_CHAT_TIMEOUT_MS } : {};
}

/**
 * A tmux-server scope sends owner actions through its own port, which does not
 * carry chats. New chat goes to the daemon itself when the scope is the
 * daemon's own server, and is refused on any other server.
 */
export function routeNewChatOwnerAction(
  connection: Pick<OpenTuiApplicationShellConnection, "ownerActions" | "server">,
  canonical: WorkspaceClientOwnerActionPort,
  readDaemon: () => { readonly instanceId: string } | null,
): WorkspaceClientOwnerActionPort {
  const scoped = connection.ownerActions;
  if (!scoped) return canonical;
  return {
    dispatch(request) {
      if (request.name !== WORKSPACE_CHAT_CREATE_COMMAND_ID) return scoped.dispatch(request);
      if (connection.server?.generation !== readDaemon()?.instanceId)
        return Promise.reject(new Error("New chat runs only on the daemon's own tmux server."));
      return canonical.dispatch(request);
    },
  };
}

/** The pane target the TUI can name: its own semantic pane id in the workspace. */
interface NewChatInput {
  readonly target: { readonly workspaceName: string; readonly semanticPaneId: string };
  readonly harness: "claude-code";
  readonly placement: "right";
}

function createdSemanticPaneId(result: unknown): string | null {
  return typeof result === "object" &&
    result !== null &&
    "semanticPaneId" in result &&
    typeof result.semanticPaneId === "string"
    ? result.semanticPaneId
    : null;
}

function refusalNote(error: unknown): string {
  if (error instanceof DaemonActionInvocationError) {
    return error.code === "harness_unavailable"
      ? `${error.message} Run tmux-ide doctor --agents.`
      : error.message;
  }
  return `New chat failed: ${error instanceof Error ? error.message : String(error)}`;
}

/**
 * "New chat": a Claude Code chat pane to the right of the focused pane, then
 * the focus on it so its line input has the keys. Returns the status note.
 */
export function createApplicationNewChat(options: {
  readonly generation: Accessor<OpenTuiGenerationHostSnapshot | null>;
  readonly focusedPane: Accessor<string | null>;
  readonly selectPane: (semanticPaneId: string) => void;
  readonly createOperationId?: () => string;
}): () => Promise<string> {
  const createOperationId = options.createOperationId ?? randomUUID;
  return async () => {
    const active = options.generation();
    const workspaceName = active?.connection?.workspaceName ?? null;
    if (active?.status !== "live" || !active.client || !workspaceName)
      return "New chat: open a live session first.";
    const semanticPaneId = options.focusedPane();
    if (!semanticPaneId) return "New chat: select a pane first.";
    const input: NewChatInput = {
      target: { workspaceName, semanticPaneId },
      harness: "claude-code",
      placement: "right",
    };
    let result: unknown;
    try {
      const response = await active.client.dispatch({
        kind: "owner-action",
        name: WORKSPACE_CHAT_CREATE_COMMAND_ID,
        // The semantic pane target joins the contract with #922's daemon change.
        input: input as unknown as ActionInput<typeof WORKSPACE_CHAT_CREATE_COMMAND_ID>,
        operationId: createOperationId(),
      });
      result = response.kind === "owner-action" ? response.result : null;
    } catch (error) {
      return refusalNote(error);
    }
    if (result === null || result === undefined)
      return "The daemon did not answer. The chat may have started; check the session.";
    const created = createdSemanticPaneId(result);
    if (!created) return "Started a chat. Its pane could not be focused.";
    options.selectPane(created);
    return "Started a chat";
  };
}
