import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { createFixtureReaper } from "./__fixtures__/fixture-reaper.js";
import type { ChatId, ChatItem } from "./chat-model.js";
import { formatChatOption, parseChatOption } from "../terminal/protocol/chat-option.ts";
import { CHAT_PANE_OPTION, type TmuxRun } from "./chat-panes.js";
import { ChatRuntime, type ChatRuntimeOptions } from "./chat-runtime.js";
import { ChatService, DAEMON_RESTART_NOTICE, type ChatHarness } from "./chat-service.js";
import type { ChatSession } from "./chat-session.js";

/**
 * #893 on a private tmux server: the chat pane, the placeholder viewer in it,
 * respawn, close by kill-pane, steering from the pane, and a daemon that dies
 * mid-turn and is replaced.
 */

/** S2's pid-tied parser, with the pid it accepted, so assertions show the whole stamp. */
function chatOption(value: string, panePid: string) {
  const badge = parseChatOption(value, panePid);
  return badge === null ? null : { version: 1, pid: Number(panePid), ...badge };
}

const hasTmux = spawnSync("tmux", ["-V"], { stdio: "ignore" }).status === 0;
const FAKE_AGENT = fileURLToPath(new URL("./__fixtures__/fake-acp-agent.mjs", import.meta.url));
const VIEWER_MAIN = fileURLToPath(new URL("./__fixtures__/chat-viewer-main.ts", import.meta.url));
const HOST = fileURLToPath(new URL("./__fixtures__/chat-runtime-host.ts", import.meta.url));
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

interface Bench {
  readonly run: TmuxRun;
  readonly tmuxSocket: string;
  readonly root: string;
  readonly socketPath: string;
  readonly cwd: string;
  readonly target: { session: string; window: string; sourcePane: string };
  readonly cli: readonly string[];
  readonly paneEnv: Record<string, string>;
  readonly agentEnv: Record<string, string>;
  readonly agentLog: () => Array<Record<string, unknown>>;
  readonly grandchildPid: () => number;
  readonly harness: ChatHarness;
  readonly start: (extra?: Pick<ChatRuntimeOptions, "workspaces">) => Promise<ChatRuntime>;
}

/** A private tmux server, a chats root and a socket, all in one fresh temp dir; all removed after. */
function bench(): Bench {
  // Short: the chat socket's path must fit in sun_path.
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "zz-s3r-")));
  const tmuxSocket = join(dir, "t");
  const logFile = join(dir, "agent.jsonl");
  const pidFile = join(dir, "grandchild.pid");
  writeFileSync(logFile, "");
  const run: TmuxRun = (args) => {
    const result = spawnSync("tmux", ["-S", tmuxSocket, ...args], {
      encoding: "utf8",
      timeout: 5000,
    });
    if (result.status !== 0) throw new Error(result.stderr || `tmux ${args[0]} failed`);
    return result.stdout;
  };
  const [session, window, sourcePane] = run([
    "new-session",
    "-d",
    "-s",
    `s3r-${randomUUID().slice(0, 8)}`,
    "-x",
    "160",
    "-y",
    "50",
    "-c",
    dir,
    "-P",
    "-F",
    "#{session_id}\t#{window_id}\t#{pane_id}",
    "sleep",
    "600",
  ])
    .trim()
    .split("\t");
  const runtimes: ChatRuntime[] = [];
  cleanups.push(async () => {
    await Promise.all(runtimes.map((runtime) => runtime.dispose()));
    spawnSync("tmux", ["-S", tmuxSocket, "kill-server"], { stdio: "ignore" });
    rmSync(dir, { recursive: true, force: true });
  });
  const agentEnv = {
    ...reaper.env,
    FAKE_ACP_LOG: logFile,
    FAKE_ACP_LOAD_SESSION: "1",
    FAKE_ACP_GRANDCHILD_PID_FILE: pidFile,
  };
  const harness: ChatHarness = {
    id: "custom",
    launch: (env) => ({
      command: process.execPath,
      args: [FAKE_AGENT],
      env: { ...env, ...agentEnv },
    }),
  };
  const socketPath = join(dir, "c.sock");
  const cli = [process.execPath, "--import", TSX_LOADER, VIEWER_MAIN, socketPath];
  const paneEnv = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: dir };
  const root = join(dir, "chats");
  return {
    run,
    tmuxSocket,
    root,
    socketPath,
    cwd: dir,
    target: { session: session!, window: window!, sourcePane: sourcePane! },
    cli,
    paneEnv,
    agentEnv,
    harness,
    agentLog: () =>
      readFileSync(logFile, "utf8")
        .split("\n")
        .filter((line) => line.length > 0)
        .map((line) => JSON.parse(line) as Record<string, unknown>),
    grandchildPid: () => Number(readFileSync(pidFile, "utf8")),
    start: async (extra = {}) => {
      const service = new ChatService({
        root,
        harnesses: [harness],
        timings: { closeGraceMs: 300, termGraceMs: 300 },
      });
      const runtime = await ChatRuntime.start({
        service,
        socketPath,
        run,
        cli,
        paneEnv,
        watchIntervalMs: 100,
        ...extra,
      });
      runtimes.push(runtime);
      return runtime;
    },
  };
}

async function waitFor(check: () => boolean, what: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

function screen(b: Bench, pane: string): string {
  return b.run(["capture-pane", "-p", "-J", "-S", "-200", "-t", pane]);
}

function paneFacts(b: Bench, pane: string): { dead: boolean; pid: string; option: string } {
  const [dead, pid, option] = b
    .run(["display-message", "-p", "-t", pane, `#{pane_dead}\t#{pane_pid}\t#{${CHAT_PANE_OPTION}}`])
    .replace(/\n$/u, "")
    .split("\t");
  return { dead: dead === "1", pid: pid!, option: option! };
}

function type(b: Bench, pane: string, line: string): void {
  b.run(["send-keys", "-t", pane, "-l", line]);
  b.run(["send-keys", "-t", pane, "Enter"]);
}

function texts(session: ChatSession, kind: ChatItem["type"]): string[] {
  return session
    .snapshot()
    .items.flatMap((item) => (item.type === kind && "text" in item ? [item.text] : []));
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function createChat(
  b: Bench,
  runtime: ChatRuntime,
): Promise<{ chatId: ChatId; pane: string }> {
  const created = await runtime.createChat({ harness: "custom", target: b.target, cwd: b.cwd });
  if (!created.ok) throw new Error(created.reason);
  await waitFor(() => screen(b, created.pane).includes("[idle]"), "the placeholder's first screen");
  return { chatId: created.chatId, pane: created.pane };
}

describe.skipIf(!hasTmux).sequential("chat panes, live tmux", () => {
  vi.setConfig({ testTimeout: 30_000 });
  it("creates a chat as a pane whose placeholder shows it and carries the pid-tied stamp", async () => {
    const b = bench();
    const runtime = await b.start();
    const { chatId, pane } = await createChat(b, runtime);

    const facts = paneFacts(b, pane);
    expect(chatOption(facts.option, facts.pid)).toEqual({
      version: 1,
      pid: Number(facts.pid),
      chatId,
      harness: "custom",
    });
    expect(b.run(["show-options", "-p", "-v", "-t", pane, "remain-on-exit"]).trim()).toBe("on");

    type(b, pane, "stream");
    await waitFor(() => screen(b, pane).includes("Hello world"), "the streamed reply in the pane");
    expect(texts(runtime.service.get(chatId)!, "user")).toEqual(["stream"]);
  });

  it("runs on the ChatService it is given and makes no other", async () => {
    const b = bench();
    const service = new ChatService({ root: b.root, harnesses: [b.harness] });
    const runtime = await ChatRuntime.start({
      service,
      socketPath: b.socketPath,
      run: b.run,
      cli: b.cli,
      paneEnv: b.paneEnv,
      watchIntervalMs: 100,
    });
    try {
      expect(runtime.service).toBe(service);
      const { chatId } = await createChat(b, runtime);
      // The chat the pane shows is the one the lane would find in the shared service.
      expect(service.list().map((session) => session.chatId)).toEqual([chatId]);
      expect(service.get(chatId)).toBe(runtime.service.get(chatId));
    } finally {
      await runtime.dispose();
    }
  });

  it("binds only the placeholder it started: a self-stamped pane is not a chat, a respawned one still is", async () => {
    const b = bench();
    const runtime = await b.start();
    const { chatId, pane } = await createChat(b, runtime);
    const real = paneFacts(b, pane);
    expect(runtime.isBoundChatPane(chatId, real.pid)).toBe(true);
    // S2's badge parser, with its default binding check, paints the real pane.
    expect(parseChatOption(real.option, real.pid)).toEqual({ chatId, harness: "custom" });

    // Any process of the user can stamp its own pane with its own pid; S2's
    // pid tie accepts that, the daemon's binding does not.
    const shell = b
      .run([
        "split-window",
        "-d",
        "-t",
        b.target.sourcePane,
        "-P",
        "-F",
        "#{pane_id}\t#{pane_pid}",
        "sleep",
        "600",
      ])
      .trim()
      .split("\t");
    b.run([
      "set-option",
      "-p",
      "-t",
      shell[0]!,
      CHAT_PANE_OPTION,
      formatChatOption({ pid: Number(shell[1]), chatId, harness: "custom" }),
    ]);
    const spoof = paneFacts(b, shell[0]!).option;
    expect(parseChatOption(spoof, shell[1]!, undefined, () => true)).not.toBeNull();
    expect(runtime.isBoundChatPane(chatId, shell[1]!)).toBe(false);
    expect(parseChatOption(spoof, shell[1]!)).toBeNull();

    process.kill(Number(real.pid), "SIGKILL");
    await waitFor(() => {
      const now = paneFacts(b, pane);
      return !now.dead && now.pid !== real.pid;
    }, "the respawned placeholder");
    const respawned = paneFacts(b, pane).pid;
    await waitFor(
      () => runtime.isBoundChatPane(chatId, respawned),
      "the binding to follow the respawn",
    );
    expect(runtime.isBoundChatPane(chatId, real.pid)).toBe(false);
    expect(parseChatOption(paneFacts(b, pane).option, respawned)).toEqual({
      chatId,
      harness: "custom",
    });

    b.run(["kill-pane", "-t", pane]);
    await waitFor(
      () => !runtime.isBoundChatPane(chatId, respawned),
      "the binding to go with the pane",
    );
  });

  it("after a restart, takes up only the recorded pane running the placeholder; a self-stamped pane stays unbound", async () => {
    const b = bench();
    const first = await b.start();
    const { chatId, pane } = await createChat(b, first);
    // A shell pane claims the same chat with its own pid.
    const [shell, shellPid] = b
      .run([
        "split-window",
        "-d",
        "-t",
        b.target.sourcePane,
        "-P",
        "-F",
        "#{pane_id}\t#{pane_pid}",
        "sleep",
        "600",
      ])
      .trim()
      .split("\t");
    b.run([
      "set-option",
      "-p",
      "-t",
      shell!,
      CHAT_PANE_OPTION,
      formatChatOption({ pid: Number(shellPid), chatId, harness: "custom" }),
    ]);
    expect(first.isBoundChatPane(chatId, shellPid!)).toBe(false);
    await first.dispose();
    // The daemon generation is gone, and so are its bindings.
    expect(first.isBoundChatPane(chatId, paneFacts(b, pane).pid)).toBe(false);

    const second = await b.start();
    expect(second.restored.map((session) => session.chatId)).toEqual([chatId]);
    expect(second.panes.trackedPane(chatId)).toBe(pane);
    expect(second.isBoundChatPane(chatId, paneFacts(b, pane).pid)).toBe(true);
    expect(second.isBoundChatPane(chatId, shellPid!)).toBe(false);
    expect(parseChatOption(paneFacts(b, shell!).option, shellPid!)).toBeNull();
    expect(parseChatOption(paneFacts(b, pane).option, paneFacts(b, pane).pid)).toEqual({
      chatId,
      harness: "custom",
    });
  });

  it("after a restart, leaves alone a recorded pane whose process is not the placeholder", async () => {
    const b = bench();
    const first = await b.start();
    const { chatId } = await createChat(b, first);
    const [shell, shellPid] = b
      .run([
        "split-window",
        "-d",
        "-t",
        b.target.sourcePane,
        "-P",
        "-F",
        "#{pane_id}\t#{pane_pid}",
        "sleep",
        "600",
      ])
      .trim()
      .split("\t");
    b.run([
      "set-option",
      "-p",
      "-t",
      shell!,
      CHAT_PANE_OPTION,
      formatChatOption({ pid: Number(shellPid), chatId, harness: "custom" }),
    ]);
    await first.dispose();
    // Point the record at the shell pane: the pane id matches, its process doesn't.
    const metaPath = join(b.root, chatId, "meta.json");
    const meta = JSON.parse(readFileSync(metaPath, "utf8")) as Record<string, unknown>;
    writeFileSync(metaPath, JSON.stringify({ ...meta, pane: shell }));

    const second = await b.start();
    expect(second.restored).toEqual([]);
    expect(second.panes.trackedPane(chatId)).toBeUndefined();
    expect(second.isBoundChatPane(chatId, shellPid!)).toBe(false);
    expect(parseChatOption(paneFacts(b, shell!).option, shellPid!)).toBeNull();
  });

  it("steers a running turn with a line typed in the pane", async () => {
    const b = bench();
    const runtime = await b.start();
    const { chatId, pane } = await createChat(b, runtime);
    const session = runtime.service.get(chatId)!;

    type(b, pane, "hang");
    await waitFor(() => session.status().phase === "running", "the hang turn");
    type(b, pane, "steer to this");
    await waitFor(
      () => screen(b, pane).includes("Steered the running turn."),
      "the steer line in the pane",
    );
    await session.settled();
    expect(texts(session, "user")).toEqual(["hang", "steer to this"]);
    expect(texts(session, "agent_text")).toEqual(["echo: steer to this"]);
    expect(texts(session, "error")).toEqual([]);
    expect(screen(b, pane)).not.toMatch(/busy/iu);
  });

  it("respawns a killed placeholder and leaves the chat and its agent alone", async () => {
    const b = bench();
    const runtime = await b.start();
    const { chatId, pane } = await createChat(b, runtime);
    const session = runtime.service.get(chatId)!;
    type(b, pane, "stream");
    await waitFor(() => texts(session, "agent_text").length === 1, "the first reply");
    const agentPid = session.agentPid();
    const seq = session.snapshot().seq;
    const before = paneFacts(b, pane);

    process.kill(Number(before.pid), "SIGKILL");
    await waitFor(() => {
      const now = paneFacts(b, pane);
      return !now.dead && now.pid !== before.pid && chatOption(now.option, now.pid) !== null;
    }, "the respawned placeholder with a fresh stamp");
    expect(chatOption(paneFacts(b, pane).option, before.pid)).toBeNull();
    await waitFor(() => screen(b, pane).includes("Hello world"), "the transcript shown again");

    expect(runtime.service.get(chatId)).toBe(session);
    expect(session.agentPid()).toBe(agentPid);
    expect(alive(agentPid!)).toBe(true);
    expect(session.snapshot().seq).toBe(seq);
    expect(session.status().phase).toBe("idle");
  });

  it("treats kill-pane as closing the chat and stops the agent's process group", async () => {
    const b = bench();
    const runtime = await b.start();
    const { chatId, pane } = await createChat(b, runtime);
    const session = runtime.service.get(chatId)!;
    await waitFor(() => {
      try {
        return b.grandchildPid() > 0;
      } catch {
        return false;
      }
    }, "the agent's grandchild");
    const agentPid = session.agentPid()!;
    const grandchild = b.grandchildPid();

    b.run(["kill-pane", "-t", pane]);
    await waitFor(() => runtime.service.get(chatId) === null, "the chat to close");
    await waitFor(() => !alive(agentPid) && !alive(grandchild), "the agent's group to end");
    expect(session.status().phase).toBe("stopped");
  });

  it("workspace.chat.create opens the chat beside the target pane, and a retried operation replays", async () => {
    const b = bench();
    const runtime = await b.start();
    const intent = {
      target: { pane: b.target.sourcePane },
      harness: "custom",
      placement: "down",
    } as const;
    const first = await runtime.create({ operationId: "op-1", intent });
    const again = await runtime.create({ operationId: "op-1", intent });
    expect(again).toEqual(first);
    expect(runtime.service.list().map((session) => session.chatId)).toEqual([first.chatId]);
    expect(first.session).toBe(b.target.session);
    expect(first.window).toBe(b.target.window);
    expect(b.run(["display-message", "-p", "-t", first.pane, "#{pane_current_path}"]).trim()).toBe(
      b.cwd,
    );
    expect(runtime.service.get(first.chatId as ChatId)!.cwd).toBe(b.cwd);
    await expect(
      runtime.create({ operationId: "op-1", intent: { ...intent, placement: "right" } }),
    ).rejects.toThrow(/another chat/u);
    await expect(
      runtime.create({ operationId: "op-2", intent: { ...intent, target: { pane: "%999" } } }),
    ).rejects.toMatchObject({ code: "bad_request" });
  });

  it("workspace.chat.create finds a workspace's semantic pane, starts in its project and stamps the chat pane (#922)", async () => {
    const b = bench();
    const project = join(b.cwd, "project");
    mkdirSync(project);
    const sessionName = b
      .run(["display-message", "-p", "-t", b.target.sourcePane, "#{session_name}"])
      .trim();
    b.run(["set-option", "-p", "-t", b.target.sourcePane, "@tmux_ide_pane_id", "pane.source"]);
    // Other stamped panes in the session: one in another window, and two that share a stamp.
    const [otherWindow, otherPane] = b
      .run([
        "new-window",
        "-d",
        "-P",
        "-F",
        "#{window_id}\t#{pane_id}",
        "-t",
        b.target.session,
        "sleep",
        "600",
      ])
      .trim()
      .split("\t");
    b.run(["set-option", "-p", "-t", otherPane!, "@tmux_ide_pane_id", "pane.other"]);
    for (const twin of [otherPane!, b.target.sourcePane]) {
      const pane = b
        .run(["split-window", "-d", "-P", "-F", "#{pane_id}", "-t", twin, "sleep", "600"])
        .trim();
      b.run(["set-option", "-p", "-t", pane, "@tmux_ide_pane_id", "pane.twin"]);
    }
    const runtime = await b.start({
      workspaces: {
        get: (name) => (name === "demo" ? { sessionName, projectDir: project } : null),
      },
    });
    const intent = {
      target: { workspaceName: "demo", semanticPaneId: "pane.source" },
      harness: "custom",
      placement: "right",
    } as const;
    const first = await runtime.create({ operationId: "op-922", intent });
    expect(first).toMatchObject({ session: b.target.session, window: b.target.window });
    expect(otherWindow).not.toBe(b.target.window);
    expect(first.pane).not.toBe(b.target.sourcePane);
    expect(first.semanticPaneId).toBe("pane.op922");
    expect(b.run(["display-message", "-p", "-t", first.pane, "#{@tmux_ide_pane_id}"]).trim()).toBe(
      first.semanticPaneId,
    );
    expect(runtime.service.get(first.chatId as ChatId)!.cwd).toBe(project);
    expect(await runtime.create({ operationId: "op-922", intent })).toEqual(first);
    await expect(
      runtime.create({
        operationId: "op-923",
        intent: { ...intent, target: { workspaceName: "other", semanticPaneId: "pane.source" } },
      }),
    ).rejects.toMatchObject({ code: "bad_request" });
    await expect(
      runtime.create({
        operationId: "op-924",
        intent: { ...intent, target: { workspaceName: "demo", semanticPaneId: "pane.gone" } },
      }),
    ).rejects.toMatchObject({ code: "bad_request" });
    await expect(
      runtime.create({
        operationId: "op-926",
        intent: { ...intent, target: { workspaceName: "demo", semanticPaneId: "pane.twin" } },
      }),
    ).rejects.toMatchObject({ code: "bad_request" });
    expect(runtime.service.list().map((session) => session.chatId)).toEqual([first.chatId]);
  });

  it("starts a chat in the session's directory, not wherever its pane has gone (#922)", async () => {
    const b = bench();
    const elsewhere = join(b.cwd, "elsewhere");
    mkdirSync(elsewhere);
    const wandered = b
      .run([
        "split-window",
        "-d",
        "-P",
        "-F",
        "#{pane_id}",
        "-t",
        b.target.sourcePane,
        "-c",
        elsewhere,
        "sleep",
        "600",
      ])
      .trim();
    const runtime = await b.start();
    const created = await runtime.create({
      operationId: "op-925",
      intent: { target: { pane: wandered }, harness: "custom", placement: "right" },
    });
    expect(runtime.service.get(created.chatId as ChatId)!.cwd).toBe(b.cwd);
    expect(created.semanticPaneId).toBe("pane.op925");
  });

  it("placement here turns the picker's own pane into the chat, keeping its id (#922)", async () => {
    const b = bench();
    const sessionName = b
      .run(["display-message", "-p", "-t", b.target.sourcePane, "#{session_name}"])
      .trim();
    const picked = b
      .run([
        "split-window",
        "-d",
        "-P",
        "-F",
        "#{pane_id}",
        "-t",
        b.target.sourcePane,
        "sleep",
        "600",
      ])
      .trim();
    b.run(["set-option", "-p", "-t", picked, "@tmux_ide_pane_id", "pane.picked"]);
    const runtime = await b.start({
      workspaces: { get: (name) => (name === "demo" ? { sessionName, projectDir: b.cwd } : null) },
    });
    const panesBefore = b.run(["list-panes", "-s", "-t", b.target.session, "-F", "#{pane_id}"]);
    const created = await runtime.create({
      operationId: "op-930",
      intent: {
        target: { workspaceName: "demo", semanticPaneId: "pane.picked" },
        harness: "custom",
        placement: "here",
      },
    });
    expect(created).toMatchObject({
      pane: picked,
      session: b.target.session,
      window: b.target.window,
      semanticPaneId: "pane.picked",
    });
    expect(b.run(["list-panes", "-s", "-t", b.target.session, "-F", "#{pane_id}"])).toBe(
      panesBefore,
    );
    const facts = paneFacts(b, picked);
    expect(chatOption(facts.option, facts.pid)).toMatchObject({ chatId: created.chatId });
    await waitFor(() => screen(b, picked).includes("[idle]"), "the placeholder in the picked pane");
    await expect(
      runtime.create({
        operationId: "op-931",
        intent: { target: { pane: picked }, harness: "custom", placement: "here" },
      }),
    ).rejects.toMatchObject({ code: "bad_request" });
    expect(runtime.service.list().map((session) => session.chatId)).toEqual([created.chatId]);
  });

  it("closes the chat when its pane cannot be made", async () => {
    const b = bench();
    const runtime = await b.start();
    const created = await runtime.createChat({
      harness: "custom",
      target: { session: "$999", window: "@999", sourcePane: "%999" },
      cwd: b.cwd,
    });
    expect(created).toMatchObject({ ok: false, stage: "pane" });
    expect(runtime.service.list()).toEqual([]);
    expect(b.agentLog().some((line) => line.method === "session/new")).toBe(true);
    await waitFor(() => {
      try {
        return !alive(b.grandchildPid());
      } catch {
        return false;
      }
    }, "the orphaned chat's agent to end");
  });

  it("after a daemon dies mid-turn, the next one shows the notice in the pane and resumes on the next line", async () => {
    const b = bench();
    // The first daemon is its own process, so it can die the way a daemon does.
    const host: ChildProcess = spawn(process.execPath, ["--import", TSX_LOADER, HOST], {
      env: {
        ...process.env,
        CHAT_HOST_CONFIG: JSON.stringify({
          root: b.root,
          socketPath: b.socketPath,
          tmuxSocket: b.tmuxSocket,
          cli: b.cli,
          paneEnv: b.paneEnv,
          agent: { command: process.execPath, args: [FAKE_AGENT] },
          agentEnv: b.agentEnv,
          target: b.target,
          cwd: b.cwd,
        }),
      },
      stdio: ["ignore", "pipe", "inherit"],
    });
    cleanups.push(() => {
      if (host.exitCode === null && host.signalCode === null) host.kill("SIGKILL");
    });
    let out = "";
    host.stdout!.setEncoding("utf8");
    host.stdout!.on("data", (chunk: string) => (out += chunk));
    await waitFor(() => out.includes("\n"), "the first daemon's chat");
    const created = JSON.parse(out.split("\n")[0]!) as { ok: true; chatId: ChatId; pane: string };
    expect(created.ok).toBe(true);
    const { chatId, pane } = created;
    await waitFor(() => screen(b, pane).includes("[idle]"), "the placeholder");

    type(b, pane, "hang");
    await waitFor(() => screen(b, pane).includes("[running]"), "the hang turn in the pane");
    const firstAgent = b.agentLog().length;
    expect(firstAgent).toBeGreaterThan(0);
    host.kill("SIGKILL");
    await waitFor(
      () => screen(b, pane).includes("daemon unavailable"),
      "the placeholder to notice",
    );

    const runtime = await b.start();
    expect(runtime.restored.map((session) => session.chatId)).toEqual([chatId]);
    // The new daemon binds the placeholder that outlived the old one.
    expect(runtime.isBoundChatPane(chatId, paneFacts(b, pane).pid)).toBe(true);
    const session = runtime.service.get(chatId)!;
    expect(session.status().phase).toBe("stopped");
    expect(texts(session, "notice")).toEqual([DAEMON_RESTART_NOTICE]);
    await waitFor(() => screen(b, pane).includes(DAEMON_RESTART_NOTICE), "the notice in the pane");

    const before = b.agentLog().length;
    type(b, pane, "after the restart");
    await waitFor(
      () => screen(b, pane).includes("echo: after the restart"),
      "the resumed turn's reply in the pane",
    );
    const methods = b
      .agentLog()
      .slice(before)
      .flatMap((line) => (typeof line.method === "string" ? [line.method] : []));
    expect(methods).toEqual(["initialize", "session/load", "session/prompt"]);
    expect(texts(session, "agent_text").join("")).not.toContain("replayed history");
    expect(texts(session, "user")).toEqual(["hang", "after the restart"]);

    // The new daemon watches the pane it found: a dead placeholder comes back.
    const placeholder = paneFacts(b, pane).pid;
    process.kill(Number(placeholder), "SIGKILL");
    await waitFor(() => {
      const now = paneFacts(b, pane);
      return !now.dead && now.pid !== placeholder && chatOption(now.option, now.pid) !== null;
    }, "the restored chat's placeholder to respawn");
  });
});
