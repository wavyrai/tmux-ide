import { describe, expect, it } from "vitest";
import {
  WorkspaceChatCreateArgumentsSchemaZ,
  WorkspaceChatCreateResultSchemaZ,
} from "./chat-actions.ts";

const RESULT = {
  chatId: "chat_AbCdEf012_-9",
  pane: "%9",
  session: "$1",
  window: "@2",
  semanticPaneId: "pane-chat-1",
};

describe("workspace.chat.create's contract (#922)", () => {
  it("takes a tmux pane id or a workspace's semantic pane, and defaults to the right", () => {
    expect(
      WorkspaceChatCreateArgumentsSchemaZ.parse({ target: { pane: "%3" }, harness: "claude-code" }),
    ).toEqual({ target: { pane: "%3" }, harness: "claude-code", placement: "right" });
    expect(
      WorkspaceChatCreateArgumentsSchemaZ.parse({
        target: { workspaceName: "tmux-ide", semanticPaneId: "pane-7" },
        harness: "claude-code",
        placement: "right",
      }).target,
    ).toEqual({ workspaceName: "tmux-ide", semanticPaneId: "pane-7" });
  });

  it("can ask for the chat in the target pane itself, for the new-pane picker", () => {
    expect(
      WorkspaceChatCreateArgumentsSchemaZ.parse({
        target: { workspaceName: "tmux-ide", semanticPaneId: "pane-7" },
        harness: "claude-code",
        placement: "here",
      }).placement,
    ).toBe("here");
    expect(
      WorkspaceChatCreateArgumentsSchemaZ.safeParse({
        target: { pane: "%3" },
        harness: "claude-code",
        placement: "over",
      }).success,
    ).toBe(false);
  });

  it("refuses a target that mixes the two, or names only half of a semantic pane", () => {
    for (const target of [
      { pane: "%3", semanticPaneId: "pane-7" },
      { pane: "%3", workspaceName: "tmux-ide" },
      { semanticPaneId: "pane-7" },
      { workspaceName: "tmux-ide" },
      { workspaceName: "tmux-ide", semanticPaneId: "terminal.discovered.%3" },
      { workspaceName: "tmux-ide", semanticPaneId: "pane-7", pane: "%3" },
      {},
    ]) {
      expect(
        WorkspaceChatCreateArgumentsSchemaZ.safeParse({ target, harness: "claude-code" }).success,
        JSON.stringify(target),
      ).toBe(false);
    }
  });

  it("answers with the chat pane's semantic id, so a client can focus it", () => {
    expect(WorkspaceChatCreateResultSchemaZ.parse(RESULT)).toEqual(RESULT);
    const withoutId: Partial<typeof RESULT> = { ...RESULT };
    delete withoutId.semanticPaneId;
    expect(WorkspaceChatCreateResultSchemaZ.safeParse(withoutId).success).toBe(false);
  });
});
