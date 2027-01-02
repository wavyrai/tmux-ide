import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { createFixtureReaper } from "./__fixtures__/fixture-reaper.js";
import { stampWrites } from "./__fixtures__/stamp-writes.ts";
import { chatPaneAnswer } from "./__fixtures__/fake-chat-tmux.js";
import type { ChatId } from "./chat-model.js";
import type { TmuxRun } from "./chat-panes.js";
import { ChatRuntime, RELEASE_LIMIT_MS } from "./chat-runtime.js";
import { ChatService, type ChatHarness } from "./chat-service.js";
import type { ChatSession } from "./chat-session.js";
import { formatChatOption } from "../terminal/protocol/chat-option.ts";

/**
 * S6 (#896): the chat runtime stamps each chat's pane with the standard agent
 * options, so Home and the sidebar list a chat like any agent. tmux is a fake
 * here: every call is recorded and answered, so the test reads the exact
 * `set-option` argv the daemon sends.
 */

const FIXTURE = fileURLToPath(new URL("./__fixtures__/fake-acp-agent.mjs", import.meta.url));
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

const PANE = "%7";
const PID = 4242;

interface Bench {
  readonly runtime: ChatRuntime;
  readonly calls: string[][];
  /** The pane list the fake tmux reports; `null` means the chat's pane alive with its stamp. */
  panes: string | null;
  now: number;
  readonly tick: () => void;
  readonly chatId: ChatId;
  readonly session: ChatSession;
}

async function bench(answer?: TmuxRun): Promise<Bench> {
  // Short: the chat socket's path must fit in sun_path.
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "zz-s6-")));
  const harness: ChatHarness = {
    id: "custom",
    launch: (env) => ({
      command: process.execPath,
      args: [FIXTURE],
      env: { ...env, ...reaper.env },
    }),
  };
  const service = new ChatService({
    root: join(dir, "chats"),
    harnesses: [harness],
    timings: { closeGraceMs: 300, termGraceMs: 300 },
  });
  let chatId: ChatId | null = null;
  let restamp: () => void = () => {};
  const b = { calls: [] as string[][], panes: "", now: 1000 } as {
    calls: string[][];
    panes: string | null;
    now: number;
  };
  const runtime = await ChatRuntime.start({
    service,
    socketPath: join(dir, "c.sock"),
    cli: [process.execPath, "/opt/tmux-ide/bin/cli.js"],
    paneEnv: { PATH: "/usr/bin:/bin" },
    watchIntervalMs: 3_600_000,
    run: async (args, signal) => {
      if (answer && stampWrites(args).length > 0) return answer(args, signal);
      b.calls.push([...args]);
      switch (args[0]) {
        case "split-window":
          return chatPaneAnswer(PANE, PID);
        case "respawn-pane":
          return `${PID}\n`;
        case "list-panes":
          if (b.panes !== null) return b.panes;
          return `${PANE}\t0\t${PID}\t${formatChatOption({ pid: PID, chatId: chatId!, harness: "custom" })}\n`;
        default:
          return "";
      }
    },
    agentStamps: {
      nowSec: () => b.now,
      every: (_ms, fn) => {
        restamp = fn;
        return () => {
          restamp = () => {};
        };
      },
    },
  });
  cleanups.push(async () => {
    await runtime.dispose();
    rmSync(dir, { recursive: true, force: true });
  });
  const created = await runtime.createChat({
    harness: "custom",
    target: { session: "$1", window: "@2", sourcePane: "%1" },
    cwd: dir,
  });
  if (!created.ok) throw new Error(created.reason);
  chatId = created.chatId;
  b.panes = null;
  return Object.assign(b, {
    runtime,
    chatId: created.chatId,
    session: service.get(created.chatId)!,
    tick: () => restamp(),
  });
}

/** The agent-option writes since the last call, as argv. */
function stamps(b: { readonly calls: string[][] }): string[][] {
  const out = b.calls.flatMap(stampWrites);
  b.calls.length = 0;
  return out;
}

async function waitFor(check: () => boolean, what: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const set = (option: string, value: string) => ["set-option", "-p", "-t", PANE, option, value];
const unset = (option: string) => ["set-option", "-p", "-u", "-t", PANE, option];
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("a chat's pane carries the standard agent stamp (S6)", () => {
  it("stamps working, blocked on the permission, done after an unviewed turn, idle once the app looks", async () => {
    const b = await bench();
    expect(stamps(b)).toEqual([
      set("@agent_display_name", "New chat"),
      unset("@agent_status_text"),
      set("@agent_state", "idle:1000"),
    ]);
    // The placeholder pane's own viewer is always there; it is not the app looking.
    b.session.attach({ viewer: "placeholder:1", afterSeq: null, onEvent: () => {} });

    await b.session.prompt({ viewer: "placeholder:1", text: "permission please" });
    await waitFor(() => b.session.status().phase === "waiting", "the permission request");
    await tick();
    expect(stamps(b)).toEqual([
      set("@agent_display_name", "permission please"),
      set("@agent_state", "working:1000"),
      set("@agent_status_text", "Run rm -rf build"),
      set("@agent_state", "blocked:1000"),
    ]);

    // A permission can wait longer than the 600 s guard: the stamp is renewed.
    b.now = 1060;
    b.tick();
    expect(stamps(b)).toEqual([set("@agent_state", "blocked:1060")]);

    const key = b.session.snapshot().items.find((item) => item.type === "permission");
    if (key?.type !== "permission") throw new Error("no permission item");
    b.session.answer({ viewer: "placeholder:1", key: key.key, optionId: "allow" });
    await b.session.settled();
    await tick();
    expect(stamps(b)).toEqual([
      unset("@agent_status_text"),
      set("@agent_state", "working:1060"),
      set("@agent_state", "done:1060"),
    ]);

    // Done and idle never go stale, so they are not renewed.
    b.now = 1120;
    b.tick();
    expect(stamps(b)).toEqual([]);

    // A placeholder attaching (a respawn, a daemon restart) is not the user
    // looking: the turn stays done.
    b.session.attach({ viewer: "placeholder:2", afterSeq: null, onEvent: () => {} });
    await tick();
    expect(stamps(b)).toEqual([]);
    expect(b.session.turnEndedUnviewed()).toBe(true);

    b.session.attach({ viewer: "lane:app", afterSeq: null, onEvent: () => {} });
    await tick();
    expect(stamps(b)).toEqual([set("@agent_state", "idle:1120")]);
  });

  it("ends a turn the app watched as idle, not done", async () => {
    const b = await bench();
    stamps(b);
    b.session.attach({ viewer: "lane:app", afterSeq: null, onEvent: () => {} });
    await b.session.prompt({ viewer: "lane:app", text: "stream please" });
    await b.session.settled();
    await tick();
    expect(stamps(b)).toEqual([
      set("@agent_display_name", "stream please"),
      set("@agent_state", "working:1000"),
      set("@agent_state", "idle:1000"),
    ]);
  });

  it("says Agent exited when the agent dies", async () => {
    const b = await bench();
    stamps(b);
    await b.session.prompt({ viewer: "lane:app", text: "exit now" });
    await waitFor(() => b.session.status().phase === "failed", "the agent's exit");
    await tick();
    expect(stamps(b).slice(-2)).toEqual([
      set("@agent_status_text", "Agent exited"),
      set("@agent_state", "idle:1000"),
    ]);
  });

  it("stamps a respawned placeholder's pane again, and stops once the pane is gone", async () => {
    const b = await bench();
    stamps(b);
    b.now = 1010;
    b.panes = `${PANE}\t1\t\t${formatChatOption({ pid: PID, chatId: b.chatId, harness: "custom" })}\n`;
    expect((await b.runtime.panes.tick()).respawned).toHaveLength(1);
    expect(stamps(b)).toEqual([
      set("@agent_display_name", "New chat"),
      unset("@agent_status_text"),
      set("@agent_state", "idle:1010"),
    ]);

    // A turn is running when the user closes the pane: closing it ends the
    // turn and stops the chat, and none of that is stamped on a pane that is gone.
    await b.session.prompt({ viewer: "lane:app", text: "hang please" });
    await waitFor(() => b.session.status().phase === "running", "the running turn");
    await tick();
    expect(stamps(b)).toEqual([
      set("@agent_display_name", "hang please"),
      set("@agent_state", "working:1010"),
    ]);
    b.panes = "%99\t0\t11\t\n";
    expect((await b.runtime.panes.tick()).closed).toEqual([b.chatId]);
    await waitFor(() => b.session.status().phase === "stopped", "the closed chat");
    b.now = 1070;
    b.tick();
    await tick();
    expect(stamps(b)).toEqual([]);
  });

  it("waits for the last stamp when it stops, but not for a tmux that never answers", async () => {
    const stamped: string[] = [];
    let silent = false;
    let last: AbortSignal | undefined;
    const b = await bench((args, signal) => {
      stamped.push(stampWrites(args).at(-1)!.at(-1)!);
      if (!silent) return Promise.resolve("");
      last = signal;
      return new Promise((_resolve, reject) => {
        signal?.addEventListener("abort", () => reject(new Error("cancelled")));
      });
    });
    expect(stamped).toEqual(["idle:1000"]);
    await b.session.prompt({ viewer: "lane:app", text: "hang please" });
    await waitFor(() => stamped.at(-1) === "working:1000", "the working stamp");

    silent = true;
    const from = Date.now();
    await b.runtime.dispose();
    expect(stamped.at(-1)).toBe("idle:1000");
    expect(last!.aborted).toBe(true);
    expect(Date.now() - from).toBeGreaterThanOrEqual(RELEASE_LIMIT_MS - 50);
    expect(Date.now() - from).toBeLessThan(RELEASE_LIMIT_MS + 1_500);
  });

  it("stamps a chat taken up after a daemon restart, and follows its next turn", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "zz-s6r-")));
    const harness: ChatHarness = {
      id: "custom",
      launch: (env) => ({
        command: process.execPath,
        args: [FIXTURE],
        env: { ...env, ...reaper.env },
      }),
    };
    const cli = [process.execPath, "/opt/tmux-ide/bin/cli.js"];
    const service = () =>
      new ChatService({
        root: join(dir, "chats"),
        harnesses: [harness],
        timings: { closeGraceMs: 300, termGraceMs: 300 },
      });
    let chatId: ChatId | null = null;
    let now = 1000;
    const calls: string[][] = [];
    const options = (chats: ChatService, socket: string) => ({
      service: chats,
      socketPath: join(dir, socket),
      cli,
      paneEnv: { PATH: "/usr/bin:/bin" },
      watchIntervalMs: 3_600_000,
      commandLine: () => (chatId === null ? null : `${cli.join(" ")} chat ${chatId}`),
      run: async (args: readonly string[]) => {
        calls.push([...args]);
        switch (args[0]) {
          case "split-window":
            return chatPaneAnswer(PANE, PID);
          case "respawn-pane":
            return `${PID}\n`;
          case "list-panes":
            return chatId === null
              ? "%1\t0\t1\t\n"
              : `${PANE}\t0\t${PID}\t${formatChatOption({ pid: PID, chatId, harness: "custom" })}\n`;
          default:
            return "";
        }
      },
      agentStamps: { nowSec: () => now, every: () => () => {} },
    });
    const first = await ChatRuntime.start(options(service(), "a.sock"));
    let second: ChatRuntime | null = null;
    cleanups.push(async () => {
      await first.dispose();
      await second?.dispose();
      rmSync(dir, { recursive: true, force: true });
    });
    const created = await first.createChat({
      harness: "custom",
      target: { session: "$1", window: "@2", sourcePane: "%1" },
      cwd: dir,
    });
    if (!created.ok) throw new Error(created.reason);
    chatId = created.chatId;
    await first.dispose();

    calls.length = 0;
    now = 2000;
    const chats = service();
    second = await ChatRuntime.start(options(chats, "b.sock"));
    expect(second.restored.map((session) => session.chatId)).toEqual([chatId]);
    const agentWrites = () => stamps({ calls });
    expect(agentWrites()).toEqual([
      set("@agent_display_name", "New chat"),
      unset("@agent_status_text"),
      set("@agent_state", "idle:2000"),
    ]);

    // The stamper follows the restored session itself, not a stale one.
    const restored = chats.get(chatId)!;
    await restored.prompt({ viewer: "lane:app", text: "hang please" });
    await waitFor(() => restored.status().phase === "running", "the resumed turn");
    await tick();
    expect(agentWrites()).toEqual([
      set("@agent_display_name", "hang please"),
      set("@agent_state", "working:2000"),
    ]);
  });
});
