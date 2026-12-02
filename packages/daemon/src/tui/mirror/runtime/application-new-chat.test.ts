import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { DaemonActionInvocationError } from "@tmux-ide/daemon-client/owner-action-client";

import {
  NEW_CHAT_TIMEOUT_MS,
  createApplicationNewChat,
  ownerActionTimeout,
  routeNewChatOwnerAction,
} from "./application-new-chat.ts";
import { productionOwnerActions } from "./open-tui-generation-host.ts";

const CREATED = {
  chatId: "chat_abcdefghijkl",
  pane: "%9",
  session: "$1",
  window: "@2",
  semanticPaneId: "pane.chat",
};

function fixture(
  options: {
    focused?: string | null;
    status?: string;
    reply?: (command: { operationId?: string }) => Promise<unknown>;
  } = {},
) {
  const dispatch = vi.fn(
    options.reply ??
      (async (command: { operationId?: string }) => ({
        kind: "owner-action",
        operationId: command.operationId,
        result: CREATED,
      })),
  );
  const generation = {
    status: options.status ?? "live",
    connection: { workspaceName: "workspace.alpha" },
    client: { dispatch },
  };
  const selectPane = vi.fn();
  let next = 0;
  const newChat = createApplicationNewChat({
    generation: () => generation as never,
    focusedPane: () => (options.focused === undefined ? "pane.main" : options.focused),
    selectPane,
    createOperationId: () => `op-${++next}`,
  });
  return { dispatch, selectPane, newChat };
}

const refusal = (code: string, message: string) => async () => {
  throw new DaemonActionInvocationError({ code, message });
};

describe("New chat", () => {
  it("asks the daemon for a Claude Code chat to the right of the focused pane, with an operation id", async () => {
    const f = fixture();
    await f.newChat("right");
    expect(f.dispatch).toHaveBeenCalledTimes(1);
    expect(f.dispatch).toHaveBeenCalledWith({
      kind: "owner-action",
      name: "workspace.chat.create",
      input: {
        target: { workspaceName: "workspace.alpha", semanticPaneId: "pane.main" },
        harness: "claude-code",
        placement: "right",
      },
      operationId: "op-1",
    });
  });

  it.each(["down", "here"] as const)("asks for the %s placement it is given", async (placement) => {
    const f = fixture();
    await f.newChat(placement);
    expect(f.dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "workspace.chat.create",
        input: {
          target: { workspaceName: "workspace.alpha", semanticPaneId: "pane.main" },
          harness: "claude-code",
          placement,
        },
      }),
    );
  });

  it("sends a fresh operation id on each New chat", async () => {
    const f = fixture();
    await f.newChat("right");
    await f.newChat("right");
    const ids = f.dispatch.mock.calls.map(([command]) => command.operationId);
    expect(ids).toEqual(["op-1", "op-2"]);
  });

  it("uses a random UUID as the operation id by default", async () => {
    const dispatch = vi.fn(async () => ({ kind: "owner-action", result: CREATED }));
    const newChat = createApplicationNewChat({
      generation: () =>
        ({
          status: "live",
          connection: { workspaceName: "workspace.alpha" },
          client: { dispatch },
        }) as never,
      focusedPane: () => "pane.main",
      selectPane: () => undefined,
    });
    await newChat("right");
    await newChat("right");
    const ids = dispatch.mock.calls.map(
      ([command]) => (command as { operationId: string }).operationId,
    );
    expect(ids[0]).toMatch(/^[0-9a-f-]{36}$/u);
    expect(ids[1]).toMatch(/^[0-9a-f-]{36}$/u);
    expect(ids[0]).not.toBe(ids[1]);
  });

  it("focuses the new chat pane after the daemon creates it", async () => {
    const f = fixture();
    await expect(f.newChat("right")).resolves.toBe("Started a chat");
    expect(f.selectPane).toHaveBeenCalledWith("pane.chat");
  });

  it("sends nothing without a focused pane", async () => {
    const f = fixture({ focused: null });
    await expect(f.newChat("right")).resolves.toBe("New chat: select a pane first.");
    expect(f.dispatch).not.toHaveBeenCalled();
  });

  it("sends nothing while the session is not live", async () => {
    const f = fixture({ status: "connecting" });
    await expect(f.newChat("right")).resolves.toBe("New chat: open a live session first.");
    expect(f.dispatch).not.toHaveBeenCalled();
  });

  it("adds the doctor hint when no agent is installed", async () => {
    const f = fixture({ reply: refusal("harness_unavailable", "Claude Code is not installed.") });
    await expect(f.newChat("right")).resolves.toBe(
      "Claude Code is not installed. Run tmux-ide doctor --agents.",
    );
    expect(f.selectPane).not.toHaveBeenCalled();
  });

  it.each([
    ["workspace_unavailable", "This daemon does not run agent chats."],
    ["bad_request", "Creating a chat requires an operation id."],
    ["pane_creation_failed", "tmux did not return the created chat pane."],
  ])("shows the daemon's %s message as it is", async (code, message) => {
    const f = fixture({ reply: refusal(code, message) });
    await expect(f.newChat("right")).resolves.toBe(message);
    expect(f.selectPane).not.toHaveBeenCalled();
  });

  it("shows a transport failure instead of swallowing it", async () => {
    const f = fixture({
      reply: async () => {
        throw new Error("socket closed");
      },
    });
    await expect(f.newChat("right")).resolves.toBe("New chat failed: socket closed");
  });

  it("says the chat may have started when the daemon gives no answer", async () => {
    const f = fixture({ reply: async () => ({ kind: "owner-action", result: null }) });
    await expect(f.newChat("right")).resolves.toBe(
      "The daemon did not answer. The chat may have started; check the session.",
    );
    expect(f.selectPane).not.toHaveBeenCalled();
  });
});

describe("New chat transport", () => {
  it("gives workspace.chat.create a 60 s timeout and leaves other actions on the default", () => {
    expect(NEW_CHAT_TIMEOUT_MS).toBe(60_000);
    expect(ownerActionTimeout("workspace.chat.create")).toEqual({ timeoutMs: 60_000 });
    expect(ownerActionTimeout("workspace.window.split")).toEqual({});
  });

  it("passes the 60 s timeout to the daemon request for New chat only", async () => {
    const dispatch = vi.fn(async () => null);
    const port = productionOwnerActions(
      () =>
        ({
          instanceId: "daemon-a",
          bindHostname: "127.0.0.1",
          port: 7000,
          authToken: "t",
        }) as never,
      dispatch as never,
    );
    const target = { daemon: { instanceId: "daemon-a" } };
    await port.dispatch({
      target,
      name: "workspace.chat.create",
      input: {} as never,
      operationId: "op-1",
    } as never);
    await port.dispatch({
      target,
      name: "workspace.window.split",
      input: {} as never,
      operationId: "op-2",
    } as never);
    const calls = dispatch.mock.calls as unknown as [{ name: string; timeoutMs?: number }][];
    expect(calls[0]![0]).toMatchObject({ name: "workspace.chat.create", timeoutMs: 60_000 });
    expect(calls[1]![0].timeoutMs).toBeUndefined();
  });

  it("sends New chat to the daemon itself when a tmux-server scope borrows the default server", async () => {
    const scoped = { dispatch: vi.fn(async () => "scoped") };
    const canonical = { dispatch: vi.fn(async () => "canonical") };
    const port = routeNewChatOwnerAction(
      { ownerActions: scoped as never, server: { generation: "daemon-a" } as never },
      canonical as never,
      () => ({ instanceId: "daemon-a" }),
    );
    await expect(port.dispatch({ name: "workspace.chat.create" } as never)).resolves.toBe(
      "canonical",
    );
    await expect(port.dispatch({ name: "workspace.window.split" } as never)).resolves.toBe(
      "scoped",
    );
    expect(scoped.dispatch).toHaveBeenCalledTimes(1);
  });

  it("refuses New chat on another tmux server", async () => {
    const scoped = { dispatch: vi.fn(async () => "scoped") };
    const canonical = { dispatch: vi.fn(async () => "canonical") };
    const port = routeNewChatOwnerAction(
      { ownerActions: scoped as never, server: { generation: "other-server" } as never },
      canonical as never,
      () => ({ instanceId: "daemon-a" }),
    );
    await expect(port.dispatch({ name: "workspace.chat.create" } as never)).rejects.toThrow(
      "New chat runs only on the daemon's own tmux server.",
    );
    expect(scoped.dispatch).not.toHaveBeenCalled();
    expect(canonical.dispatch).not.toHaveBeenCalled();
  });

  it("installs the New chat route in the production generation bundle", () => {
    // buildProductionBundle starts the real client, terminal lane and renderer
    // adapter, and no test drives it; this pins its one owner-action line.
    const source = readFileSync(new URL("./open-tui-generation-host.ts", import.meta.url), "utf8");
    expect(source).toMatch(
      /actions: routeNewChatOwnerAction\(\s*connection,\s*productionOwnerActions\(readDaemon\),\s*readDaemon,?\s*\)/u,
    );
  });

  it("keeps the daemon port when there is no tmux-server scope", () => {
    const canonical = { dispatch: vi.fn() };
    expect(
      routeNewChatOwnerAction({}, canonical as never, () => ({ instanceId: "daemon-a" })),
    ).toBe(canonical);
  });
});
