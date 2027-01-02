import type { WorkspaceChatCreateArguments, WorkspaceChatCreateResult } from "@tmux-ide/contracts";

import { ActionError } from "../errors.ts";
import type { ActionExecutionContext } from "../registry.ts";

/** Why the daemon could not make the chat; each maps to one wire code. */
export class ChatPaneCreateError extends Error {
  constructor(
    readonly code:
      | "bad_request"
      | "harness_unavailable"
      | "pane_creation_failed"
      /** tmux does not answer; the message says what is known. */
      | "workspace_unavailable",
    message: string,
  ) {
    super(message);
    this.name = "ChatPaneCreateError";
  }
}

/** The daemon's chat panes (#893), as `ChatRuntime.createFromAction` implements them. */
export interface ChatPaneBackend {
  create(input: {
    readonly operationId: string;
    readonly intent: WorkspaceChatCreateArguments;
  }): Promise<WorkspaceChatCreateResult>;
}

export async function workspaceChatCreateHandler(
  input: WorkspaceChatCreateArguments,
  context: ActionExecutionContext = {},
): Promise<WorkspaceChatCreateResult> {
  const backend = context.chatPaneBackend;
  if (!backend) {
    throw new ActionError({
      code: "workspace_unavailable",
      message: "This daemon does not run agent chats.",
    });
  }
  if (!context.operationId) {
    throw new ActionError({
      code: "bad_request",
      message:
        "Creating a chat requires an operation id, so a retry does not start a second agent.",
    });
  }
  try {
    return await backend.create({ operationId: context.operationId, intent: input });
  } catch (error) {
    if (!(error instanceof ChatPaneCreateError)) throw error;
    throw new ActionError({ code: error.code, message: error.message, cause: error });
  }
}
