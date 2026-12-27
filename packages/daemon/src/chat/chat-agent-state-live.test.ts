import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { createFixtureReaper } from "./__fixtures__/fixture-reaper.js";
import type { TmuxRunAsync } from "./chat-panes.js";
import { ChatRuntime } from "./chat-runtime.js";
import { ChatService, type ChatHarness } from "./chat-service.js";
import { watchEventLoop } from "../lib/__tests__/event-loop-gap.ts";
import {
  createServerGenerationFencedTmuxAsyncRunner,
  createServerGenerationFencedTmuxRunner,
} from "../lib/tmux-server-generation-runner.ts";
import { parseAuthority } from "../tui/detect/classify.ts";

/**
 * S6 (#896) on a private tmux server: the agent options the chat runtime
 * stamps on a chat's pane are the ones tmux stores, with the placeholder
 * viewer running in the pane.
 */

const executable = spawnSync("which", ["tmux"], { encoding: "utf8" }).stdout.trim();
const hasTmux = executable !== "";
const FAKE_AGENT = fileURLToPath(new URL("./__fixtures__/fake-acp-agent.mjs", import.meta.url));
const VIEWER_MAIN = fileURLToPath(new URL("./__fixtures__/chat-viewer-main.ts", import.meta.url));
const TSX_LOADER = pathToFileURL(
  join(dirname(createRequire(import.meta.url).resolve("tsx/package.json")), "dist/loader.mjs"),
).href;

const reaper = createFixtureReaper();
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  try {
    while (cleanups.length > 0) await cleanups.pop()!();
  } finally {
    await reaper.reap();
  }
});

afterAll(() => {
  const left = reaper.alive();
  reaper.dispose();
  expect(left).toEqual([]);
});

async function waitFor(check: () => boolean, what: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

describe.skipIf(!hasTmux).sequential("a chat pane's agent stamp, live tmux", () => {
  vi.setConfig({ testTimeout: 30_000 });

  /** A chat on a private tmux server, through the runners the daemon uses. */
  async function liveChat(
    options: {
      watchIntervalMs?: number;
      through?: (run: TmuxRunAsync) => TmuxRunAsync;
      every?: (ms: number, fn: () => void) => () => void;
    } = {},
  ) {
    // Short: the chat socket's path must fit in sun_path.
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "zz-s6l-")));
    const tmuxSocket = join(dir, "t");
    const tmux = (...args: string[]) => {
      const result = spawnSync(executable, ["-S", tmuxSocket, "-f", "/dev/null", ...args], {
        encoding: "utf8",
        timeout: 5000,
      });
      if (result.status !== 0) throw new Error(result.stderr || `tmux ${args[0]} failed`);
      return result.stdout.replace(/\n$/u, "");
    };
    const format = "#{session_id}\t#{window_id}\t#{pane_id}\t#{pid}\t#{start_time}";
    const size = ["-x", "160", "-y", "50"];
    const [session, window, sourcePane, pid, startTime] = tmux(
      ...["new-session", "-d", "-s", `s6l-${randomUUID().slice(0, 8)}`, ...size, "-c", dir],
      ...["-P", "-F", format, "sleep", "600"],
    ).split("\t");
    const authority = {
      executablePath: executable,
      socketSelector: { kind: "path", path: tmuxSocket },
    } as const;
    const identity = { pid: pid!, startTime: startTime! };
    const run = createServerGenerationFencedTmuxRunner(authority, identity);
    const harness: ChatHarness = {
      id: "custom",
      launch: (env) => ({
        command: process.execPath,
        args: [FAKE_AGENT],
        env: { ...env, ...reaper.env },
      }),
    };
    const socketPath = join(dir, "c.sock");
    const newService = () =>
      new ChatService({
        root: join(dir, "chats"),
        harnesses: [harness],
        timings: { closeGraceMs: 300, termGraceMs: 300 },
      });
    const start = (chats: ChatService, through?: (run: TmuxRunAsync) => TmuxRunAsync) =>
      ChatRuntime.start({
        service: chats,
        socketPath,
        run: (args) => run(args),
        runAsync: (through ?? ((same) => same))(
          createServerGenerationFencedTmuxAsyncRunner(authority, identity),
        ),
        cli: [process.execPath, "--import", TSX_LOADER, VIEWER_MAIN, socketPath],
        paneEnv: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: dir },
        watchIntervalMs: options.watchIntervalMs ?? 100,
        ...(options.every && { agentStamps: { every: options.every } }),
      });
    const service = newService();
    const runtime = await start(service, options.through);
    const restart = async (through: (run: TmuxRunAsync) => TmuxRunAsync) => {
      const next = await start(newService(), through);
      cleanups.push(() => next.dispose());
      return next;
    };
    cleanups.push(async () => {
      await runtime.dispose();
      spawnSync("tmux", ["-S", tmuxSocket, "kill-server"], { stdio: "ignore" });
      rmSync(dir, { recursive: true, force: true });
    });

    const created = await runtime.createChat({
      harness: "custom",
      target: { session: session!, window: window!, sourcePane: sourcePane! },
      cwd: dir,
    });
    if (!created.ok) throw new Error(created.reason);
    const pane = created.pane;
    const option = (name: string) => tmux("display-message", "-p", "-t", pane, `#{${name}}`);
    const state = () => parseAuthority(option("@agent_state"), Math.floor(Date.now() / 1000));
    const chat = service.get(created.chatId)!;
    await waitFor(() => state() === "idle", "the first stamp");
    expect(option("@agent_display_name")).toBe("New chat");
    // The placeholder's viewer attaches in the pane; it is not the app looking.
    await waitFor(() => tmux("capture-pane", "-p", "-t", pane).includes("[idle]"), "the viewer");
    return { runtime, restart, chat, option, state, pane, tmux, serverPid: Number(pid) };
  }

  it("stores working, blocked with the permission title, done, and the title as typed", async () => {
    const { runtime, chat, option, state } = await liveChat();

    await chat.prompt({ viewer: "lane:app", text: "permission please;" });
    await waitFor(() => state() === "blocked", "the blocked stamp");
    expect(option("@agent_status_text")).toBe("Run rm -rf build");
    expect(option("@agent_display_name")).toBe("permission please;");

    const item = chat.snapshot().items.find((candidate) => candidate.type === "permission");
    if (item?.type !== "permission") throw new Error("no permission item");
    chat.answer({ viewer: "lane:app", key: item.key, optionId: "allow" });
    await waitFor(() => state() === "done", "the done stamp");
    expect(option("@agent_status_text")).toBe("");

    await runtime.dispose();
    expect(state()).toBe("idle");
  });

  it("never blocks the daemon while tmux is frozen, and stores the newest stamp after", async () => {
    const { runtime, chat, option, state, serverPid } = await liveChat();
    const frozen = async (work: () => Promise<void>) => {
      process.kill(serverPid, "SIGSTOP");
      const loop = watchEventLoop();
      try {
        await work();
      } finally {
        process.kill(serverPid, "SIGCONT");
      }
      expect(loop.stop()).toBeLessThan(1_000);
    };
    await frozen(async () => {
      await chat.prompt({ viewer: "lane:app", text: "stream please" });
      await chat.settled();
      await chat.prompt({ viewer: "lane:app", text: "permission please" });
      await waitFor(() => chat.status().phase === "waiting", "the permission request");
      // Longer than a write and the question after it may take.
      await new Promise((resolve) => setTimeout(resolve, 11_000));
    });
    // Soon after, not at the renewal a minute later.
    await waitFor(() => state() === "blocked", "the blocked stamp", 8_000);
    expect(option("@agent_status_text")).toBe("Run rm -rf build");

    const from = performance.now();
    await frozen(() => runtime.dispose());
    expect(performance.now() - from).toBeLessThan(5_000);
  });

  it("leaves a done chat as viewed when tmux stamped it late, and orders late writes", async () => {
    let renew = () => {};
    const calls: (readonly string[])[] = [];
    const { chat, option, state, pane, tmux, serverPid } = await liveChat({
      through: (run) => (args, signal) => {
        if (args.join(" ").includes("@tmux_ide_chat_stamp")) calls.push(args);
        return run(args, signal);
      },
      every: (_ms, fn) => ((renew = fn), () => {}),
    });
    process.kill(serverPid, "SIGSTOP");
    try {
      await chat.prompt({ viewer: "placeholder:1", text: "stream please" });
      await chat.settled();
      // The first write and the question after it both run into their limit.
      await waitFor(() => calls.length === 3, "a write and a question that time out");
      await new Promise((resolve) => setTimeout(resolve, 5_500));
    } finally {
      process.kill(serverPid, "SIGCONT");
    }
    renew();
    await waitFor(() => state() === "done", "the done stamp");
    const newest = option("@tmux_ide_chat_stamp");
    // The team view does this when the user looks at the pane.
    tmux("set-option", "-p", "-t", pane, "@agent_state", `idle:${Math.floor(Date.now() / 1000)}`);
    renew();
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(state()).toBe("idle");
    // A write from before, carried out only now, changes nothing.
    const [first] = calls;
    tmux(...first!);
    expect([state(), option("@tmux_ide_chat_stamp")]).toEqual(["idle", newest]);
  });

  it("writes a status that never reached tmux, soon and once", async () => {
    let lose = false;
    const { chat, state } = await liveChat({
      through: (run) => (args, signal) => {
        if (!lose || !args.join(" ").includes("@agent_state")) return run(args, signal);
        lose = false;
        return Promise.reject(new Error("timed out"));
      },
    });
    lose = true;
    await chat.prompt({ viewer: "lane:app", text: "permission please" });
    await waitFor(() => state() === "blocked", "the blocked stamp", 8_000);
    expect(lose).toBe(false);
  });

  it("gets a new stamp through when the clock went back, also in a new daemon, without a loop", async () => {
    const first = await liveChat();
    await waitFor(() => first.state() === "idle", "the first stamp");
    const ahead = Date.now() + 86_400_000;
    first.tmux("set-option", "-p", "-t", first.pane, "@tmux_ide_chat_stamp", String(ahead));
    await first.chat.prompt({ viewer: "lane:app", text: "permission please" });
    await waitFor(() => first.state() === "blocked", "the blocked stamp");
    expect(Number(first.option("@tmux_ide_chat_stamp"))).toBeGreaterThan(ahead);

    // A new daemon starts without the number the old one had reached.
    await first.runtime.dispose();
    expect(first.state()).toBe("idle");
    first.tmux("set-option", "-p", "-t", first.pane, "@agent_state", "working:1");
    const before = Number(first.option("@tmux_ide_chat_stamp"));
    const calls: string[] = [];
    const next = await first.restart((run) => (args, signal) => {
      if (args.join(" ").includes("@tmux_ide_chat_stamp")) calls.push(args[0]!);
      return run(args, signal);
    });
    expect(next.restored).toHaveLength(1);
    await waitFor(() => first.state() === "idle", "the new daemon's stamp");
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    expect(Number(first.option("@tmux_ide_chat_stamp"))).toBe(before + 1);
    // The refused write and the one that went on from the pane's number.
    expect(calls).toEqual(["if-shell", "if-shell"]);
  });

  it("stores a title exactly as typed", async () => {
    const { chat, option } = await liveChat();
    const title = `it's "#{pane_id}" $HOME \\ #(id) %1 ~ {x} ; y;`;
    await chat.prompt({ viewer: "lane:app", text: title });
    await waitFor(() => option("@agent_display_name") !== "New chat", "the title");
    expect(option("@agent_display_name")).toBe(title);
  });

  it("binds a placeholder that a slow tmux started after its respawn timed out", async () => {
    let freeze = () => {};
    let respawns = 0;
    const { runtime, chat, pane, tmux, serverPid } = await liveChat({
      watchIntervalMs: 3_600_000,
      through: (run) => async (args, signal) => {
        if (args[0] !== "respawn-pane") return run(args, signal);
        respawns += 1;
        freeze();
        return run(args, signal).finally(() => process.kill(serverPid, "SIGCONT"));
      },
    });
    freeze = () => process.kill(serverPid, "SIGSTOP");
    const panePid = () => Number(tmux("display-message", "-p", "-t", pane, "#{pane_pid}"));
    const first = panePid();
    expect(runtime.isBoundChatPane(chat.chatId, first)).toBe(true);
    process.kill(first, "SIGKILL");
    await waitFor(
      () => tmux("display-message", "-p", "-t", pane, "#{pane_dead}") === "1",
      "the dead pane",
    );
    expect((await runtime.panes.tick()).failed).toHaveLength(1);
    await waitFor(() => panePid() !== first && panePid() > 0, "the late placeholder");
    await waitFor(() => {
      const [stamp, now] = [
        tmux("show-options", "-p", "-v", "-t", pane, "@tmux_ide_chat"),
        panePid(),
      ];
      return stamp.includes(`"pid":${now},`);
    }, "the late placeholder's stamp");
    expect((await runtime.panes.tick()).respawned).toHaveLength(1);
    expect(runtime.isBoundChatPane(chat.chatId, panePid())).toBe(true);
    expect(respawns).toBe(1);
  });
});
