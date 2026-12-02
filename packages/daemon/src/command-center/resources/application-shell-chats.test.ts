import { describe, expect, it } from "vitest";
import { projectApplicationShellResource } from "./application-shell.ts";

/**
 * S6 (#896): a chat's pane, stamped by the chat runtime, is a sidebar agent
 * like any other. A client that asks with `chats: true` also gets the chat's
 * status text; without it the resource is byte-identical to before, because
 * the app decodes sidebar agents with `deny_unknown_fields`.
 */

const NOW = 1_000_000;

function session(chatPane: Record<string, unknown>) {
  return {
    name: "product",
    runtimeSessionId: "$4",
    dir: "/Users/example/product",
    catalogIssue: "missing-semantic-stamp" as const,
    panes: [
      {
        runtimePaneId: "%11",
        semanticPaneId: "pane.shell",
        index: 0,
        title: "zsh",
        currentCommand: "zsh",
        active: true,
        windowPaneCount: 1,
        role: null,
        name: null,
        type: null,
        agentStateRaw: null,
        agentScrapeState: "idle" as const,
      },
      {
        runtimePaneId: "%12",
        semanticPaneId: "pane.claude",
        index: 1,
        title: "claude",
        currentCommand: "claude",
        active: false,
        windowPaneCount: 1,
        role: null,
        name: null,
        type: null,
        agentStateRaw: `working:${NOW}`,
        agentScrapeState: null,
      },
      {
        runtimePaneId: "%13",
        semanticPaneId: "pane.chat",
        index: 2,
        title: "host.local",
        currentCommand: "node",
        active: false,
        windowPaneCount: 1,
        role: null,
        name: null,
        type: null,
        chatHarness: "claude-code" as const,
        agentStateRaw: `blocked:${NOW}`,
        agentDisplayNameRaw: "Fix the flaky test",
        agentStatusTextRaw: "Run rm -rf build",
        agentScrapeState: null,
        ...chatPane,
      },
    ],
  };
}

describe("a stamped chat pane in the sidebar (S6)", () => {
  it("lists the chat with its title, its badge's harness, the stamp's state and the permission title", () => {
    const agents = projectApplicationShellResource(session({}), { nowSec: NOW, chats: true })
      .workspace.sidebar.agents;
    expect(agents).toHaveLength(2);
    expect(agents[1]).toMatchObject({
      name: "Fix the flaky test",
      harness: "claude-code",
      activity: "waiting",
      attention: true,
      chat: { statusText: "Run rm -rf build" },
    });
    // A terminal agent is not a chat, and gets no chat field.
    expect(agents[0]).not.toHaveProperty("chat");
  });

  it("gives a chat with no status text a null one, and a done chat its state", () => {
    const agents = projectApplicationShellResource(
      session({ agentStateRaw: `done:${NOW}`, agentStatusTextRaw: null }),
      { nowSec: NOW, chats: true },
    ).workspace.sidebar.agents;
    expect(agents[1]).toMatchObject({
      activity: "complete",
      attention: false,
      chat: { statusText: null },
    });
  });

  it("leaves the resource byte-identical without chats: true", () => {
    const facts = session({});
    const before = JSON.stringify(projectApplicationShellResource(facts, { nowSec: NOW }));
    expect(before).not.toContain('"chat"');
    expect(
      JSON.stringify(projectApplicationShellResource(facts, { nowSec: NOW, chats: false })),
    ).toBe(before);
    const withChats = JSON.stringify(
      projectApplicationShellResource(facts, { nowSec: NOW, chats: true }),
    );
    expect(withChats.replace(',"chat":{"statusText":"Run rm -rf build"}', "")).toBe(before);
  });
});
