import { describe, expect, it } from "vitest";
import type { WorkspaceChatCreateArguments } from "@tmux-ide/contracts";
import { ActionError } from "../errors.ts";
import {
  ChatPaneCreateError,
  workspaceChatCreateHandler,
  type ChatPaneBackend,
} from "./workspace-chat-create.ts";

const INPUT: WorkspaceChatCreateArguments = {
  target: { pane: "%3" },
  harness: "claude-code",
  placement: "right",
};
const RESULT = {
  chatId: "chat_AbCdEf012_-9",
  pane: "%9",
  session: "$1",
  window: "@2",
  semanticPaneId: "pane.chat",
};

function backend(answer: () => Promise<typeof RESULT>) {
  const calls: Array<Parameters<ChatPaneBackend["create"]>[0]> = [];
  const value: ChatPaneBackend = {
    create: (request) => {
      calls.push(request);
      return answer();
    },
  };
  return { value, calls };
}

async function codeOf(work: Promise<unknown>): Promise<string> {
  try {
    await work;
  } catch (error) {
    if (error instanceof ActionError) return error.code;
    throw error;
  }
  return "resolved";
}

describe("workspace.chat.create", () => {
  it("hands the intent and operation id to the daemon's chat panes", async () => {
    const chats = backend(async () => RESULT);
    await expect(
      workspaceChatCreateHandler(INPUT, { operationId: "op-1", chatPaneBackend: chats.value }),
    ).resolves.toEqual(RESULT);
    expect(chats.calls).toEqual([{ operationId: "op-1", intent: INPUT }]);
  });

  it("is unavailable on a daemon without chat panes", async () => {
    expect(await codeOf(workspaceChatCreateHandler(INPUT, { operationId: "op-1" }))).toBe(
      "workspace_unavailable",
    );
  });

  it("refuses a request without an operation id and starts nothing", async () => {
    const chats = backend(async () => RESULT);
    expect(await codeOf(workspaceChatCreateHandler(INPUT, { chatPaneBackend: chats.value }))).toBe(
      "bad_request",
    );
    expect(chats.calls).toEqual([]);
  });

  it("maps a chat pane failure to its wire code", async () => {
    const chats = backend(async () => {
      throw new ChatPaneCreateError("harness_unavailable", "claude-agent-acp is not installed");
    });
    expect(
      await codeOf(
        workspaceChatCreateHandler(INPUT, { operationId: "op-2", chatPaneBackend: chats.value }),
      ),
    ).toBe("harness_unavailable");
  });
});
