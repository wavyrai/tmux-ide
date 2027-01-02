import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChatId } from "./chat-model.ts";
import { formatChatOption } from "../terminal/protocol/chat-option.ts";
import { ChatPaneWatcher, createChatPane, type TmuxRun } from "./chat-panes.ts";

const CHAT = "chat_AbCdEf012_-9" as ChatId;
const OTHER = "chat_ZyXwVu987_-1" as ChatId;
const COMMAND = ["/usr/bin/node", "/opt/cli.js", "chat", CHAT] as const;

function recorder(answers: Record<string, string | Error> = {}) {
  const calls: string[][] = [];
  const run: TmuxRun = (args) => {
    calls.push([...args]);
    const answer = answers[args[0]!];
    if (answer instanceof Error) throw answer;
    return answer ?? "";
  };
  return { calls, run };
}

const stampFor = (chatId: ChatId, pid: number) =>
  formatChatOption({ pid, chatId, harness: "claude-code" });

function watcherWith(run: TmuxRun, intervalMs?: number, now?: () => number) {
  const onClosed = vi.fn();
  const watcher = new ChatPaneWatcher({
    run,
    command: () => COMMAND,
    env: () => ({ TMUX_IDE_CHAT: "1", PATH: "/usr/bin" }),
    cwd: () => "/work",
    onClosed,
    intervalMs,
    ...(now && { now }),
  });
  return { watcher, onClosed };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("createChatPane", () => {
  it("splits with direct exec, sets remain-on-exit, then stamps the pid", () => {
    const { calls, run } = recorder({ "split-window": "$1\t@2\t%7\n", "respawn-pane": "4242\n" });
    const result = createChatPane({
      run,
      chatId: CHAT,
      harness: "claude-code",
      target: { session: "$1", window: "@2", sourcePane: "%3" },
      split: "down",
      size: 40,
      cwd: "/work",
      env: { TMUX_IDE_CHAT: "1", PATH: "/usr/bin" },
      command: COMMAND,
    });
    expect(result).toEqual({ pane: "%7", session: "$1", window: "@2", pid: 4242 });
    expect(calls).toEqual([
      [
        "split-window",
        "-v",
        "-t",
        "$1:@2.%3",
        "-l",
        "40%",
        "-P",
        "-F",
        "#{session_id}\t#{window_id}\t#{pane_id}",
        "-c",
        "/work",
        "/bin/sleep",
        "2147483647",
      ],
      // remain-on-exit before the placeholder runs: one that exits at once keeps its pane.
      ["set-option", "-p", "-t", "%7", "remain-on-exit", "on"],
      [
        "respawn-pane",
        "-k",
        "-t",
        "%7",
        "-c",
        "/work",
        "-e",
        "TMUX_IDE_CHAT=1",
        "-e",
        "PATH=/usr/bin",
        ...COMMAND,
        ";",
        "display-message",
        "-p",
        "-t",
        "%7",
        "#{pane_pid}",
      ],
      ["set-option", "-p", "-t", "%7", "@tmux_ide_chat", stampFor(CHAT, 4242)],
    ]);
  });

  it("opens a new window named Chat", () => {
    const { calls, run } = recorder({ "new-window": "$1\t@9\t%8", "respawn-pane": "77" });
    createChatPane({
      run,
      chatId: CHAT,
      harness: "custom",
      target: { session: "$1", newWindow: true },
      cwd: "/work",
      env: {},
      command: COMMAND,
    });
    expect(calls[0]!.slice(0, 5)).toEqual(["new-window", "-t", "$1:", "-n", "Chat"]);
  });

  it("refuses a readback that is not the created pane, and stamps nothing", () => {
    for (const readback of ["", "$2\t@2\t%7", "$1\t@2\t7", "$1\t2\t%7", "$1\t@2"]) {
      const { calls, run } = recorder({ "split-window": readback });
      expect(() =>
        createChatPane({
          run,
          chatId: CHAT,
          harness: "claude-code",
          target: { session: "$1", window: "@2", sourcePane: "%3" },
          cwd: "/work",
          env: {},
          command: COMMAND,
        }),
      ).toThrow(/did not return the created chat pane/u);
      expect(calls).toHaveLength(1);
    }
  });

  it("closes the pane and stamps nothing when tmux reports no placeholder pid", () => {
    for (const pid of ["", "0", "x"]) {
      const { calls, run } = recorder({ "split-window": "$1\t@2\t%7", "respawn-pane": pid });
      expect(() =>
        createChatPane({
          run,
          chatId: CHAT,
          harness: "claude-code",
          target: { session: "$1", window: "@2", sourcePane: "%3" },
          cwd: "/work",
          env: {},
          command: COMMAND,
        }),
      ).toThrow(/did not start the chat placeholder/u);
      expect(calls.at(-1)).toEqual(["kill-pane", "-t", "%7"]);
      expect(calls.some((call) => call.includes("@tmux_ide_chat"))).toBe(false);
    }
  });

  it("refuses a command tmux would hand to the shell, and bad env or cwd", () => {
    const base = {
      run: recorder().run,
      chatId: CHAT,
      harness: "claude-code" as const,
      target: { session: "$1", newWindow: true as const },
      cwd: "/work",
      env: {},
      command: COMMAND,
    };
    expect(() => createChatPane({ ...base, command: ["node chat"] })).toThrow(/executable/u);
    expect(() => createChatPane({ ...base, command: [] })).toThrow(/executable/u);
    expect(() => createChatPane({ ...base, command: ["node", "-e", "run();"] })).toThrow(
      /executable/u,
    );
    expect(() => createChatPane({ ...base, env: { "A=B": "x" } })).toThrow(/environment/u);
    expect(() => createChatPane({ ...base, cwd: "work" })).toThrow(/absolute/u);
    expect(() => createChatPane({ ...base, size: 0 })).toThrow(/percentage/u);
  });
});

describe("ChatPaneWatcher", () => {
  it("respawns a dead pane with cwd, env and command, then stamps the new pid", async () => {
    const { calls, run } = recorder({
      "list-panes": `%7\t1\t4242\t${stampFor(CHAT, 4242)}\n`,
      "respawn-pane": "5151\n",
    });
    const { watcher, onClosed } = watcherWith(run);
    watcher.track(CHAT, "claude-code", "%7");
    expect(await watcher.tick()).toEqual({
      respawned: [{ chatId: CHAT, pane: "%7", pid: 5151 }],
      closed: [],
      failed: [],
    });
    expect(calls.slice(1)).toEqual([
      [
        "respawn-pane",
        "-t",
        "%7",
        "-c",
        "/work",
        "-e",
        "TMUX_IDE_CHAT=1",
        "-e",
        "PATH=/usr/bin",
        ...COMMAND,
        ";",
        "set-option",
        "-F",
        "-p",
        "-t",
        "%7",
        "@tmux_ide_chat",
        stampFor(CHAT, 5151).replace("5151", "#{pane_pid}"),
        ";",
        "display-message",
        "-p",
        "-t",
        "%7",
        "#{pane_pid}",
      ],
    ]);
    expect(onClosed).not.toHaveBeenCalled();
  });

  it("stops respawning a placeholder that keeps dying, and leaves its pane dead", async () => {
    const { calls, run } = recorder({
      "list-panes": `%7\t1\t4242\t${stampFor(CHAT, 4242)}\n`,
      "respawn-pane": "5151\n",
    });
    let now = 0;
    const { watcher, onClosed } = watcherWith(run, undefined, () => now);
    watcher.track(CHAT, "claude-code", "%7");
    const respawns = () => calls.filter((call) => call[0] === "respawn-pane").length;
    for (let tick = 0; tick < 8; tick += 1) {
      await watcher.tick();
      now += 1000;
    }
    expect(respawns()).toBe(5);
    expect((await watcher.tick()).failed).toEqual([
      { chatId: CHAT, error: expect.stringMatching(/kept exiting/u) as unknown as string },
    ]);
    expect(onClosed).not.toHaveBeenCalled();
    // Once the burst is out of the window, the watcher tries again.
    now += 30_000;
    await watcher.tick();
    expect(respawns()).toBe(6);
  });

  it("leaves a live pane alone", async () => {
    const { calls, run } = recorder({
      "list-panes": `%7\t0\t4242\t${stampFor(CHAT, 4242)}\n`,
    });
    const { watcher } = watcherWith(run);
    watcher.track(CHAT, "claude-code", "%7");
    expect(await watcher.tick()).toEqual({ respawned: [], closed: [], failed: [] });
    expect(calls).toHaveLength(1);
  });

  it("keeps a chat tracked when its respawn fails, and retries", async () => {
    const { run } = recorder({
      "list-panes": `%7\t1\t4242\t${stampFor(CHAT, 4242)}\n`,
      "respawn-pane": new Error("respawn failed"),
    });
    const { watcher, onClosed } = watcherWith(run);
    watcher.track(CHAT, "claude-code", "%7");
    expect((await watcher.tick()).failed).toEqual([
      { chatId: CHAT, error: "Error: respawn failed" },
    ]);
    expect(watcher.trackedPane(CHAT)).toBe("%7");
    expect(onClosed).not.toHaveBeenCalled();
  });

  it("binds nothing when tmux returns no pid for the respawned pane", async () => {
    const { calls, run } = recorder({
      "list-panes": `%7\t1\t4242\t${stampFor(CHAT, 4242)}\n`,
      "display-message": "\n",
    });
    const { watcher } = watcherWith(run);
    watcher.track(CHAT, "claude-code", "%7");
    const report = await watcher.tick();
    expect(report.respawned).toEqual([]);
    expect(report.failed).toEqual([{ chatId: CHAT, error: "Error: tmux returned no pid for %7" }]);
    expect(calls).toHaveLength(2);
    expect(watcher.trackedPane(CHAT)).toBe("%7");
  });

  it("closes a chat whose pane is missing, once", async () => {
    const { run } = recorder({ "list-panes": `%8\t0\t11\t\n` });
    const { watcher, onClosed } = watcherWith(run);
    watcher.track(CHAT, "claude-code", "%7");
    expect((await watcher.tick()).closed).toEqual([CHAT]);
    expect((await watcher.tick()).closed).toEqual([]);
    expect(onClosed).toHaveBeenCalledTimes(1);
    expect(onClosed).toHaveBeenCalledWith(CHAT);
    expect(watcher.trackedPane(CHAT)).toBeUndefined();
  });

  it("closes a chat whose pane id now carries another chat's stamp", async () => {
    const { run } = recorder({ "list-panes": `%7\t0\t11\t${stampFor(OTHER, 11)}\n` });
    const { watcher, onClosed } = watcherWith(run);
    watcher.track(CHAT, "claude-code", "%7");
    expect((await watcher.tick()).closed).toEqual([CHAT]);
    expect(onClosed).toHaveBeenCalledWith(CHAT);
  });

  it("closes nothing when tmux cannot be listed", async () => {
    const { run } = recorder({ "list-panes": new Error("no server running") });
    const { watcher, onClosed } = watcherWith(run);
    watcher.track(CHAT, "claude-code", "%7");
    await expect(watcher.tick()).rejects.toThrow(/no server running/u);
    expect(onClosed).not.toHaveBeenCalled();
    expect(watcher.trackedPane(CHAT)).toBe("%7");
  });

  it.each(["", "\n", "not a pane\n"])(
    "closes nothing when tmux lists no pane: %j",
    async (empty) => {
      const answers: Record<string, string> = { "list-panes": empty };
      const { watcher, onClosed } = watcherWith(recorder(answers).run);
      watcher.track(CHAT, "claude-code", "%7");
      await expect(watcher.tick()).rejects.toThrow("tmux listed no pane at all");
      expect(onClosed).not.toHaveBeenCalled();
      answers["list-panes"] = "%8\t0\t11\t\n";
      expect((await watcher.tick()).closed).toEqual([CHAT]);
    },
  );

  it("makes no tmux call while no chat is tracked", async () => {
    const { calls, run } = recorder();
    const { watcher } = watcherWith(run);
    expect(await watcher.tick()).toEqual({ respawned: [], closed: [], failed: [] });
    expect(calls).toEqual([]);
  });

  it("start() ticks on the interval, counts errors, and stop() ends it", async () => {
    vi.useFakeTimers();
    const { run } = recorder({ "list-panes": new Error("no server running") });
    const { watcher, onClosed } = watcherWith(run, 100);
    watcher.track(CHAT, "claude-code", "%7");
    watcher.start();
    await vi.advanceTimersByTimeAsync(350);
    expect(watcher.errors).toBe(3);
    watcher.stop();
    await vi.advanceTimersByTimeAsync(1000);
    expect(watcher.errors).toBe(3);
    expect(onClosed).not.toHaveBeenCalled();
  });

  it("discovers well-formed stamps, dead or alive, and parses tabs safely", () => {
    const { run } = recorder({
      "list-panes": [
        `%1\t0\t10\t${stampFor(CHAT, 10)}`,
        `%2\t1\t20\t${stampFor(OTHER, 99)}`,
        `%3\t0\t30\t`,
        `%4\t0\t40\t{"version":1}`,
        `%5\t0\t50\t${stampFor(CHAT, 50)}\textra`,
        `garbage line`,
        ``,
      ].join("\n"),
    });
    const { watcher } = watcherWith(run);
    expect(watcher.discover()).toEqual([
      { chatId: CHAT, harness: "claude-code", pane: "%1", pid: 10, dead: false },
      { chatId: OTHER, harness: "claude-code", pane: "%2", pid: null, dead: true },
    ]);
  });

  describe("with a tmux that answers later", () => {
    /** Each call waits until the test answers it. */
    function slowTmux() {
      const calls: { args: readonly string[]; answer(text: string): void; fail(): void }[] = [];
      const runAsync = (args: readonly string[]) =>
        new Promise<string>((resolve, reject) => {
          calls.push({ args, answer: resolve, fail: () => reject(new Error("timed out")) });
        });
      return { calls, runAsync };
    }
    const never: TmuxRun = () => {
      throw new Error("a blocking tmux call");
    };
    const settle = () => vi.advanceTimersByTimeAsync(0);
    function slowWatcher() {
      vi.useFakeTimers();
      const tmux = slowTmux();
      const onClosed = vi.fn();
      const onRespawned = vi.fn();
      const watcher = new ChatPaneWatcher({
        run: never,
        runAsync: tmux.runAsync,
        command: () => COMMAND,
        env: () => ({}),
        cwd: () => "/work",
        onClosed,
        onRespawned,
        intervalMs: 100,
      });
      return { ...tmux, watcher, onClosed, onRespawned };
    }

    it("asks one at a time, and closes nothing when the answer never comes", async () => {
      const { watcher, calls, onClosed } = slowWatcher();
      watcher.track(CHAT, "claude-code", "%7");
      watcher.start();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(calls).toHaveLength(1);
      calls[0]!.fail();
      await vi.advanceTimersByTimeAsync(100);
      expect(watcher.errors).toBe(1);
      expect(calls).toHaveLength(2);
      expect(onClosed).not.toHaveBeenCalled();
      expect(watcher.trackedPane(CHAT)).toBe("%7");
      watcher.stop();
    });

    it("keeps a chat that opened, or moved to another server, after the question", async () => {
      const { watcher, calls, onClosed } = slowWatcher();
      watcher.track(CHAT, "claude-code", "%7");
      const pass = watcher.tick();
      watcher.untrack(CHAT);
      watcher.track(CHAT, "claude-code", "%1");
      watcher.track(OTHER, "claude-code", "%8");
      calls[0]!.answer(`%9\t0\t11\t\n`);
      expect((await pass).closed).toEqual([]);
      expect(onClosed).not.toHaveBeenCalled();
      expect(watcher.trackedChats()).toEqual([CHAT, OTHER]);
    });

    it("does not respawn for a chat that ended after the question", async () => {
      const { watcher, calls } = slowWatcher();
      watcher.track(CHAT, "claude-code", "%7");
      const pass = watcher.tick();
      watcher.untrack(CHAT);
      calls[0]!.answer(`%7\t1\t11\t${stampFor(CHAT, 11)}\n`);
      await pass;
      expect(calls).toHaveLength(1);
    });

    it("does not stamp or bind for a chat that ended during its respawn", async () => {
      const { watcher, calls, onRespawned } = slowWatcher();
      watcher.track(CHAT, "claude-code", "%7");
      const pass = watcher.tick();
      calls[0]!.answer(`%7\t1\t11\t${stampFor(CHAT, 11)}\n`);
      await settle();
      expect(calls[1]!.args[0]).toBe("respawn-pane");
      watcher.untrack(CHAT);
      calls[1]!.answer("22");
      expect((await pass).respawned).toEqual([]);
      expect(calls).toHaveLength(2);
      expect(onRespawned).not.toHaveBeenCalled();
    });

    it("binds a placeholder that tmux started after its respawn timed out", async () => {
      const { watcher, calls, onRespawned } = slowWatcher();
      watcher.track(CHAT, "claude-code", "%7");
      let pass = watcher.tick();
      calls[0]!.answer(`%7\t1\t11\t${stampFor(CHAT, 11)}\n`);
      await settle();
      calls[1]!.fail();
      expect((await pass).failed).toHaveLength(1);
      pass = watcher.tick();
      calls[2]!.answer(`%7\t0\t22\t${stampFor(CHAT, 22)}\n`);
      expect((await pass).respawned).toEqual([{ chatId: CHAT, pane: "%7", pid: 22 }]);
      expect(onRespawned).toHaveBeenCalledExactlyOnceWith(CHAT, "%7", 22);
      pass = watcher.tick();
      calls[3]!.answer(`%7\t0\t22\t${stampFor(CHAT, 22)}\n`);
      expect((await pass).respawned).toEqual([]);
      expect(calls).toHaveLength(4);
    });

    it("does not bind another process in the pane after a respawn failed", async () => {
      const { watcher, calls, onRespawned } = slowWatcher();
      watcher.track(CHAT, "claude-code", "%7");
      let pass = watcher.tick();
      calls[0]!.answer(`%7\t1\t11\t${stampFor(CHAT, 11)}\n`);
      await settle();
      calls[1]!.fail();
      await pass;
      pass = watcher.tick();
      calls[2]!.answer(`%7\t0\t33\t${stampFor(CHAT, 11)}\n`);
      expect((await pass).respawned).toEqual([]);
      expect(onRespawned).not.toHaveBeenCalled();
    });

    it("does nothing with an answer that comes after stop()", async () => {
      const { watcher, calls, onClosed } = slowWatcher();
      watcher.track(CHAT, "claude-code", "%7");
      watcher.start();
      await vi.advanceTimersByTimeAsync(100);
      watcher.stop();
      calls[0]!.answer("%9\t0\t11\t\n");
      await vi.advanceTimersByTimeAsync(1_000);
      expect(onClosed).not.toHaveBeenCalled();
      expect(calls).toHaveLength(1);
      watcher.start();
      await vi.advanceTimersByTimeAsync(100);
      calls[1]!.answer("%9\t0\t11\t\n");
      await settle();
      expect(onClosed).toHaveBeenCalledWith(CHAT);
      watcher.stop();
    });

    it("binds nothing when a respawn ends after stop()", async () => {
      const { watcher, calls, onRespawned } = slowWatcher();
      watcher.track(CHAT, "claude-code", "%7");
      const pass = watcher.tick();
      calls[0]!.answer(`%7\t1\t11\t${stampFor(CHAT, 11)}\n`);
      await settle();
      watcher.stop();
      calls[1]!.answer("22");
      await pass;
      expect(onRespawned).not.toHaveBeenCalled();
    });
  });
});
