import { chmodSync, copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { connect, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { createFixtureReaper } from "./__fixtures__/fixture-reaper.js";
import type { ChatId } from "./chat-model.js";
import { createChatSession, type ChatSession } from "./chat-session.js";
import { runChatViewer, THROTTLE_MS, unsavedLine } from "./chat-viewer.js";
import { chatKeyPath, startChatViewerSocket, type ChatViewerSocket } from "./chat-viewer-socket.js";

const FIXTURE = fileURLToPath(new URL("./__fixtures__/fake-acp-agent.mjs", import.meta.url));

const cleanups: Array<() => Promise<void>> = [];
const reaper = createFixtureReaper();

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

function shortDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "cv-"));
  cleanups.push(async () => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function startFakeChat(chatId?: ChatId, root?: string): Promise<ChatSession> {
  const dir = shortDir();
  const session = createChatSession({
    ...(chatId !== undefined && { chatId }),
    harness: "claude-code",
    cwd: dir,
    root: root ?? join(dir, "chats"),
    launch: { command: process.execPath, args: [FIXTURE], env: { ...process.env, ...reaper.env } },
    timings: { closeGraceMs: 200, termGraceMs: 200 },
    savingRetryMs: 20,
  });
  cleanups.push(async () => {
    await Promise.race([session.forceStop(), new Promise((resolve) => setTimeout(resolve, 2000))]);
  });
  expect(await session.start()).toEqual({ ok: true });
  return session;
}

/** A socket server whose chat map the test can change, as a restarted daemon does. */
function chatMap(sessions: readonly ChatSession[]): Map<ChatId, ChatSession> {
  return new Map(sessions.map((session) => [session.chatId, session]));
}

async function startSocket(
  path: string,
  chats: Map<ChatId, ChatSession>,
): Promise<ChatViewerSocket> {
  const server = await startChatViewerSocket({
    path,
    chats: { get: (chatId) => chats.get(chatId) ?? null },
  });
  cleanups.push(() => server.close());
  return server;
}

interface Viewer {
  readonly text: () => string;
  readonly writes: Array<{ at: number; text: string }>;
  type(line: string): void;
  waitForText(pattern: string | RegExp, label?: string, timeoutMs?: number): Promise<void>;
  readonly exited: Promise<number>;
  stop(): void;
}

function startViewer(socketPath: string, chatId: string, reconnectDelayMs = 50): Viewer {
  const input = new PassThrough();
  const writes: Array<{ at: number; text: string }> = [];
  const output = new Writable({
    write(chunk: Buffer | string, _encoding, callback) {
      writes.push({ at: performance.now(), text: chunk.toString() });
      callback();
    },
  });
  const controller = new AbortController();
  const exited = runChatViewer({
    socketPath,
    chatId,
    input,
    output,
    reconnectDelayMs,
    signal: controller.signal,
  });
  cleanups.push(async () => {
    controller.abort();
    await exited;
  });
  const text = (): string => writes.map((write) => write.text).join("");
  return {
    text,
    writes,
    type: (line) => input.write(`${line}\n`),
    waitForText: (pattern, label, timeoutMs = 3000) =>
      waitFor(
        () => (typeof pattern === "string" ? text().includes(pattern) : pattern.test(text())),
        label ?? String(pattern),
        timeoutMs,
        text,
      ),
    exited,
    stop: () => controller.abort(),
  };
}

async function waitFor(
  check: () => boolean,
  label: string,
  timeoutMs = 3000,
  dump?: () => string,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for ${label}${dump ? `\n--- output ---\n${dump()}` : ""}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe("tmux-ide chat viewer over the socket", () => {
  it("says once that the history isn't saved, also over a reconnect, and when it is again", async () => {
    const root = join(shortDir(), "chats");
    const session = await startFakeChat(undefined, root);
    const path = join(shortDir(), "c.sock");
    const first = await startSocket(path, chatMap([session]));
    const viewer = startViewer(path, session.chatId);
    await viewer.waitForText("New chat");
    expect(viewer.text()).not.toContain("history");
    const folder = join(root, session.chatId);
    const line = `-- This chat's history isn't being saved. tmux-ide isn't allowed to write to its folder.\n`;
    chmodSync(folder, 0o500);
    try {
      viewer.type("hello");
      await viewer.waitForText(line);
      await first.close();
      await startSocket(path, chatMap([session]));
      await waitFor(() => {
        viewer.type("hello again");
        return session
          .snapshot()
          .items.some((item) => item.type === "user" && item.text === "hello again");
      }, "the viewer is back");
      await viewer.waitForText("hello again");
      expect(viewer.text().split(line)).toHaveLength(2);
    } finally {
      chmodSync(folder, 0o700);
    }
    await viewer.waitForText("-- This chat's history is being saved again.\n");
  });

  it("reads what a later daemon says about saving: other fields and an unknown reason", async () => {
    const session = await startFakeChat();
    const dir = shortDir();
    const daemon = join(dir, "d.sock");
    await startSocket(daemon, chatMap([session]));
    // Between the two, to say what this daemon can't say yet.
    const path = join(dir, "v.sock");
    copyFileSync(chatKeyPath(daemon), chatKeyPath(path));
    let toViewer: Socket | null = null;
    const between = createServer((viewerSide) => {
      toViewer = viewerSide;
      const daemonSide = connect(daemon);
      viewerSide.pipe(daemonSide).pipe(viewerSide);
      for (const side of [viewerSide, daemonSide]) side.on("error", () => side.destroy());
    }).listen(path);
    cleanups.push(async () => {
      toViewer?.destroy();
      between.close();
    });
    const viewer = startViewer(path, session.chatId);
    await viewer.waitForText("New chat");
    const says = (frame: object) => toViewer!.write(`${JSON.stringify(frame)}\n`);
    says({ type: "saving", problem: "on_fire", since: 5, detail: { left: 0 } });
    await viewer.waitForText("-- This chat's history isn't being saved.\n");
    says({ type: "saving", problem: null, since: 9 });
    await viewer.waitForText("-- This chat's history is being saved again.\n");
    expect(viewer.text()).not.toContain("reconnecting");
  });

  it("has the app's words for each reason", () => {
    const what = "-- This chat's history isn't being saved.";
    expect(unsavedLine("disk_full")).toBe(
      `${what} The disk is full. Free some space and saving continues by itself.`,
    );
    expect(unsavedLine("not_allowed")).toBe(
      `${what} tmux-ide isn't allowed to write to its folder.`,
    );
    expect(unsavedLine("folder_gone")).toBe(`${what} Its folder is gone and can't be made again.`);
    expect(unsavedLine("other")).toBe(what);
  });

  it("prints the header, the user's line and the streamed text", async () => {
    const session = await startFakeChat();
    const path = join(shortDir(), "c.sock");
    await startSocket(path, chatMap([session]));
    const viewer = startViewer(path, session.chatId);
    await viewer.waitForText("== New chat [idle] ==");
    viewer.type("stream please");
    await viewer.waitForText("Hello world", "the streamed text");
    const out = viewer.text();
    expect(out).toContain("> stream please\n");
    expect(out).toContain("(thinking) thinking\n");
    expect(out).toContain("\nHello world\n");
    expect(out.match(/Hel/g)).toHaveLength(1);
    expect(out).toContain("== stream please [running] ==");
    await viewer.waitForText("== stream please [idle] ==");
  });

  it("prints numbered permission options and answers with a typed number", async () => {
    const session = await startFakeChat();
    const path = join(shortDir(), "c.sock");
    await startSocket(path, chatMap([session]));
    const viewer = startViewer(path, session.chatId);
    await viewer.waitForText("[idle]");
    viewer.type("permission please");
    await viewer.waitForText("  1) Allow once  2) Allow always  3) Reject\n", "the options");
    expect(viewer.text()).toContain("[permission] Run rm -rf build\nrm -rf build\n");
    viewer.type("1");
    await viewer.waitForText("answer selected:allow", "the agent's report of the answer");
    await viewer.waitForText("(answered: Allow once)");
    expect(viewer.text()).not.toContain("> 1\n");
  });

  it("steers a running turn with a typed line and runs the new turn", async () => {
    const session = await startFakeChat();
    const path = join(shortDir(), "c.sock");
    await startSocket(path, chatMap([session]));
    const viewer = startViewer(path, session.chatId);
    await viewer.waitForText("[idle]");
    viewer.type("hang on");
    await viewer.waitForText("== hang on [running] ==");
    viewer.type("change of plan");
    await viewer.waitForText("Steered the running turn.\n", "the steer line");
    await viewer.waitForText("echo: change of plan", "the new turn's reply");
    expect(viewer.text()).not.toMatch(/busy|not sent/);
    expect(session.status().lastStopReason).toBe("end_turn");
  });

  it("sends /cancel as a cancel", async () => {
    const session = await startFakeChat();
    const path = join(shortDir(), "c.sock");
    await startSocket(path, chatMap([session]));
    const viewer = startViewer(path, session.chatId);
    await viewer.waitForText("[idle]");
    viewer.type("/cancel");
    await viewer.waitForText("-- nothing to cancel");
    viewer.type("hang on");
    await viewer.waitForText("[running]");
    viewer.type("/cancel");
    await viewer.waitForText("[stopping]");
    await waitFor(() => session.status().lastStopReason === "cancelled", "the cancelled turn");
    expect(viewer.text()).not.toContain("> /cancel");
  });

  it("reconnects after the socket server closes and starts again, catching up", async () => {
    const session = await startFakeChat();
    const path = join(shortDir(), "c.sock");
    const chats = chatMap([session]);
    const first = await startSocket(path, chats);
    const viewer = startViewer(path, session.chatId);
    await viewer.waitForText("[idle]");
    viewer.type("before the outage");
    await viewer.waitForText("echo: before the outage");
    await first.close();
    await viewer.waitForText("-- daemon unavailable, reconnecting\n", "the outage line");
    await session.prompt({ viewer: "test", text: "while you were away" });
    await session.settled();
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(viewer.text().match(/daemon unavailable/g)).toHaveLength(1);

    await startSocket(path, chats);
    await viewer.waitForText("-- reconnected\n", "the reconnect line");
    await viewer.waitForText("echo: while you were away", "the missed turn");
    viewer.type("back again");
    await viewer.waitForText("echo: back again", "a prompt after the reconnect");
    // afterSeq picks up where the viewer left off: nothing is printed twice.
    expect(viewer.text().match(/echo: before the outage/g)).toHaveLength(1);
  });

  it("after a daemon restart, retries an unknown chat and reprints the restored transcript", async () => {
    const before = await startFakeChat();
    const path = join(shortDir(), "c.sock");
    const first = await startSocket(path, chatMap([before]));
    const viewer = startViewer(path, before.chatId);
    await viewer.waitForText("[idle]");
    viewer.type("first words");
    await viewer.waitForText("echo: first words");
    await first.close();
    await viewer.waitForText("-- daemon unavailable, reconnecting");

    const restored = new Map<ChatId, ChatSession>();
    await startSocket(path, restored);
    await viewer.waitForText(`-- chat ${before.chatId} not found, retrying`);
    const after = await startFakeChat(before.chatId);
    restored.set(after.chatId, after);
    await viewer.waitForText("-- reconnected\n== New chat [idle] ==\n", "the reprinted header");
    viewer.type("second words");
    await viewer.waitForText("echo: second words");
  });

  it("throttles writes to one per 250 ms while another viewer watches", async () => {
    const session = await startFakeChat();
    const path = join(shortDir(), "c.sock");
    await startSocket(path, chatMap([session]));
    const viewer = startViewer(path, session.chatId);
    await viewer.waitForText("[idle]");
    const other = session.attach({ viewer: "app", afterSeq: null, onEvent: () => {} });
    cleanups.push(async () => other.detach());
    await new Promise((resolve) => setTimeout(resolve, 50));

    const start = viewer.writes.length;
    const t0 = performance.now();
    for (let index = 0; index < 6; index++) {
      await session.prompt({ viewer: "app", text: `stream ${index}` });
      await session.settled();
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
    await viewer.waitForText("> stream 5");
    await viewer.waitForText(/stream 5[\s\S]*Hello world[\s\S]*\[idle\]/);
    const window = viewer.writes.slice(start);
    const elapsed = performance.now() - t0 + THROTTLE_MS;
    expect(window.length).toBeGreaterThan(0);
    expect(window.length).toBeLessThanOrEqual(Math.ceil(elapsed / THROTTLE_MS) + 1);
    for (let index = 1; index < window.length; index++) {
      expect(window[index]!.at - window[index - 1]!.at).toBeGreaterThanOrEqual(THROTTLE_MS - 20);
    }
  });

  it("writes at once with one viewer", async () => {
    const session = await startFakeChat();
    const path = join(shortDir(), "c.sock");
    await startSocket(path, chatMap([session]));
    const viewer = startViewer(path, session.chatId);
    await viewer.waitForText("[idle]");
    const start = viewer.writes.length;
    await session.prompt({ viewer: "test", text: "stream now" });
    await session.settled();
    await viewer.waitForText(/Hello world\n== stream now \[idle\] ==/);
    expect(viewer.writes.length - start).toBeGreaterThan(4);
  });

  it("does not send a line typed before the welcome ahead of the hello", async () => {
    const session = await startFakeChat();
    const path = join(shortDir(), "c.sock");
    await startSocket(path, chatMap([session]));
    const viewer = startViewer(path, session.chatId);
    viewer.type("too early");
    await viewer.waitForText("-- not connected; the line was not sent");
    await viewer.waitForText("[idle]");
    viewer.type("in time");
    await viewer.waitForText("echo: in time");
    expect(viewer.text()).not.toContain("bad hello");
  });

  it("exits 0 when stdin ends and when the signal fires", async () => {
    const session = await startFakeChat();
    const path = join(shortDir(), "c.sock");
    await startSocket(path, chatMap([session]));
    const input = new PassThrough();
    const sink = new Writable({ write: (_chunk, _encoding, callback) => callback() });
    const ended = runChatViewer({ socketPath: path, chatId: session.chatId, input, output: sink });
    input.end();
    expect(await ended).toBe(0);

    const viewer = startViewer(path, session.chatId);
    await viewer.waitForText("[idle]");
    viewer.stop();
    expect(await viewer.exited).toBe(0);
  });
});
