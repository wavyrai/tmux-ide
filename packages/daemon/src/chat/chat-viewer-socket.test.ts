import { spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { createFixtureReaper } from "./__fixtures__/fixture-reaper.js";
import type { ChatId } from "./chat-model.js";
import { createChatSession, type ChatSession } from "./chat-session.js";
import {
  chatKeyPath,
  readChatKey,
  startChatViewerSocket,
  type ChatViewerSocket,
} from "./chat-viewer-socket.js";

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

/** A short temp dir: macOS caps a unix socket path at 104 bytes. */
function shortDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "cv-"));
  cleanups.push(async () => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function socketPathIn(dir: string, name = "chat.sock"): string {
  const path = join(dir, name);
  expect(path.length).toBeLessThan(100);
  return path;
}

async function startFakeChat(): Promise<ChatSession> {
  const dir = shortDir();
  const session = createChatSession({
    harness: "claude-code",
    cwd: dir,
    root: join(dir, "chats"),
    launch: { command: process.execPath, args: [FIXTURE], env: { ...process.env, ...reaper.env } },
    timings: { closeGraceMs: 200, termGraceMs: 200 },
  });
  cleanups.push(async () => {
    await Promise.race([session.forceStop(), new Promise((resolve) => setTimeout(resolve, 2000))]);
  });
  expect(await session.start()).toEqual({ ok: true });
  return session;
}

async function startSocket(
  sessions: readonly ChatSession[],
  path?: string,
): Promise<ChatViewerSocket> {
  const map = new Map(sessions.map((session) => [session.chatId, session]));
  const server = await startChatViewerSocket({
    path: path ?? socketPathIn(shortDir()),
    chats: { get: (chatId: ChatId) => map.get(chatId) ?? null },
  });
  cleanups.push(() => server.close());
  currentKey = readChatKey(server.path);
  return server;
}

/** The key of the socket a test started last; hello() sends it. */
let currentKey = "";

interface RawClient {
  readonly frames: Array<Record<string, unknown>>;
  readonly closed: () => boolean;
  send(frame: unknown): void;
  sendRaw(text: string): void;
  waitFor(
    match: (frame: Record<string, unknown>) => boolean,
    label: string,
  ): Promise<Record<string, unknown>>;
  waitClosed(): Promise<void>;
}

async function rawClient(path: string): Promise<RawClient> {
  const socket: Socket = connect(path);
  await new Promise<void>((resolve, reject) => {
    socket.once("connect", resolve);
    socket.once("error", reject);
  });
  socket.on("error", () => {});
  cleanups.push(async () => {
    socket.destroy();
  });
  const frames: Array<Record<string, unknown>> = [];
  let buffer = "";
  let isClosed = false;
  socket.setEncoding("utf8");
  socket.on("data", (chunk: string) => {
    buffer += chunk;
    const parts = buffer.split("\n");
    buffer = parts.pop() ?? "";
    for (const part of parts) if (part.length > 0) frames.push(JSON.parse(part));
  });
  socket.on("close", () => {
    isClosed = true;
  });
  return {
    frames,
    closed: () => isClosed,
    send: (frame) => socket.write(`${JSON.stringify(frame)}\n`),
    sendRaw: (text) => socket.write(text),
    waitFor: async (match, label) => {
      await waitFor(
        () => frames.some(match),
        label,
        3000,
        () => JSON.stringify(frames),
      );
      return frames.find(match)!;
    },
    waitClosed: () =>
      waitFor(
        () => isClosed,
        "the connection to close",
        3000,
        () => JSON.stringify(frames),
      ),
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
      throw new Error(`timed out waiting for ${label}${dump ? `; frames so far: ${dump()}` : ""}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function hello(chatId: string, afterSeq: number | null = null): Record<string, unknown> {
  return { type: "hello", version: 1, chatId, afterSeq, key: currentKey };
}

const isEvent =
  (predicate: (event: Record<string, unknown>) => boolean) =>
  (frame: Record<string, unknown>): boolean =>
    frame.type === "event" && predicate(frame.event as Record<string, unknown>);

const agentText = (text: string) =>
  isEvent(
    (event) =>
      event.type === "item.upsert" &&
      (event.item as { type: string; text?: string }).type === "agent_text" &&
      (event.item as { text: string }).text.includes(text),
  );

describe("chat viewer socket", () => {
  it("welcomes a hello, and two connections to the same chat both get the events", async () => {
    const session = await startFakeChat();
    const server = await startSocket([session]);
    const one = await rawClient(server.path);
    const two = await rawClient(server.path);
    one.send(hello(session.chatId));
    two.send(hello(session.chatId));
    const welcome = await one.waitFor((frame) => frame.type === "welcome", "the welcome");
    expect(welcome.initial).toMatchObject({ kind: "snapshot" });
    expect(one.frames[0]).toBe(welcome);
    await two.waitFor((frame) => frame.type === "welcome", "the second welcome");
    await one.waitFor(
      isEvent((event) => event.type === "viewer.count" && event.count === 2),
      "viewer.count 2",
    );

    one.send({ type: "prompt", text: "hello there", clientMsgId: "m1" });
    const result = await one.waitFor((frame) => frame.type === "prompt.result", "the result");
    expect(result).toMatchObject({
      clientMsgId: "m1",
      result: { ok: true, turn: 1 },
      steered: false,
    });
    await one.waitFor(agentText("echo: hello there"), "the echo on connection one");
    await two.waitFor(agentText("echo: hello there"), "the echo on connection two");
  });

  it("detaches a viewer when its connection closes", async () => {
    const session = await startFakeChat();
    const server = await startSocket([session]);
    const one = await rawClient(server.path);
    one.send(hello(session.chatId));
    await one.waitFor((frame) => frame.type === "welcome", "the welcome");
    const two = await rawClient(server.path);
    two.send(hello(session.chatId));
    await one.waitFor(
      isEvent((event) => event.type === "viewer.count" && event.count === 2),
      "viewer.count 2",
    );
    two.sendRaw("not json\n");
    await two.waitClosed();
    await one.waitFor(
      (frame) =>
        frame === one.frames.at(-1) &&
        isEvent((event) => event.type === "viewer.count" && event.count === 1)(frame),
      "viewer.count back to 1",
    );
  });

  it("steers a running turn: steered is true, the turn ends and the new one runs, no busy", async () => {
    const session = await startFakeChat();
    const server = await startSocket([session]);
    const client = await rawClient(server.path);
    client.send(hello(session.chatId));
    await client.waitFor((frame) => frame.type === "welcome", "the welcome");
    client.send({ type: "prompt", text: "hang on", clientMsgId: "first" });
    await client.waitFor(
      (frame) => frame.type === "prompt.result" && frame.clientMsgId === "first",
      "the first result",
    );
    await waitFor(() => session.status().phase === "running", "the hang turn");

    client.send({ type: "prompt", text: "then this", clientMsgId: "second" });
    const second = await client.waitFor(
      (frame) => frame.type === "prompt.result" && frame.clientMsgId === "second",
      "the steered result",
    );
    expect(second).toMatchObject({ steered: true, result: { ok: true, turn: 2 } });
    await client.waitFor(agentText("echo: then this"), "the new turn's echo");
    const stopped = client.frames.findIndex(
      isEvent(
        (event) =>
          event.type === "chat.state" &&
          (event.status as { lastStopReason: string | null }).lastStopReason === "cancelled",
      ),
    );
    expect(stopped).toBeGreaterThanOrEqual(0);
    expect(JSON.stringify(client.frames)).not.toMatch(/busy/);
  });

  it.each([
    ["waiting", "permission please"],
    ["stopping", "hang on"],
  ])("reports steered for a prompt sent while the chat is %s", async (phase, first) => {
    const session = await startFakeChat();
    const server = await startSocket([session]);
    const client = await rawClient(server.path);
    client.send(hello(session.chatId));
    await client.waitFor((frame) => frame.type === "welcome", "the welcome");
    client.send({ type: "prompt", text: first, clientMsgId: "first" });
    if (phase === "stopping") {
      await waitFor(() => session.status().phase === "running", "the hang turn");
      client.send({ type: "cancel" });
    }
    await waitFor(() => session.status().phase === phase, `phase ${phase}`);
    client.send({ type: "prompt", text: "next", clientMsgId: "second" });
    expect(
      await client.waitFor(
        (frame) => frame.type === "prompt.result" && frame.clientMsgId === "second",
        "the second result",
      ),
    ).toMatchObject({ steered: true, result: { ok: true, turn: 2 } });
  });

  it("answers a permission and cancels a turn over the socket", async () => {
    const session = await startFakeChat();
    const server = await startSocket([session]);
    const client = await rawClient(server.path);
    client.send(hello(session.chatId));
    await client.waitFor((frame) => frame.type === "welcome", "the welcome");
    client.send({ type: "prompt", text: "permission please", clientMsgId: "p" });
    await waitFor(() => session.status().phase === "waiting", "the permission");
    client.send({ type: "answer", key: "p1", optionId: "allow" });
    expect(
      await client.waitFor((frame) => frame.type === "answer.result", "the answer result"),
    ).toMatchObject({ key: "p1", result: { ok: true } });
    await client.waitFor(agentText("answer selected:allow"), "the agent's report");
    await session.settled();
    client.send({ type: "cancel" });
    expect(
      await client.waitFor((frame) => frame.type === "cancel.result", "the cancel result"),
    ).toMatchObject({ result: { ok: false, reason: "idle" } });
  });

  it("refuses an unknown chat and closes", async () => {
    const session = await startFakeChat();
    const server = await startSocket([session]);
    const client = await rawClient(server.path);
    client.send(hello("chat_nope"));
    await client.waitClosed();
    expect(client.frames).toEqual([{ type: "refused", code: "unknown_chat" }]);
  });

  it("refuses a command sent before hello and runs nothing", async () => {
    const session = await startFakeChat();
    const server = await startSocket([session]);
    const client = await rawClient(server.path);
    client.send({ type: "prompt", text: "sneaky", clientMsgId: "x" });
    client.send(hello(session.chatId));
    await client.waitClosed();
    expect(client.frames).toEqual([{ type: "refused", code: "bad_hello" }]);
    expect(session.snapshot().items).toEqual([]);
  });

  it.each([
    ["not JSON", "{oops\n"],
    ["an unknown type", `${JSON.stringify({ type: "forceStop" })}\n`],
    ["a prompt without clientMsgId", `${JSON.stringify({ type: "prompt", text: "x" })}\n`],
    [
      "a second hello",
      `${JSON.stringify({ type: "hello", version: 1, chatId: "x", afterSeq: null })}\n`,
    ],
  ])("closes the connection on a bad frame after hello: %s", async (_label, frame) => {
    const session = await startFakeChat();
    const server = await startSocket([session]);
    const client = await rawClient(server.path);
    client.send(hello(session.chatId));
    await client.waitFor((f) => f.type === "welcome", "the welcome");
    client.sendRaw(frame);
    await client.waitClosed();
  });

  it("closes the connection on a line over the frame cap", async () => {
    const session = await startFakeChat();
    const server = await startSocket([session]);
    const client = await rawClient(server.path);
    client.send(hello(session.chatId));
    await client.waitFor((f) => f.type === "welcome", "the welcome");
    client.sendRaw(
      `${JSON.stringify({ type: "prompt", text: "x".repeat(1024 * 1024 + 10), clientMsgId: "big" })}\n`,
    );
    await client.waitClosed();
    expect(client.frames.some((frame) => frame.type === "prompt.result")).toBe(false);
  });

  it("refuses a hello with the wrong version", async () => {
    const session = await startFakeChat();
    const server = await startSocket([session]);
    const client = await rawClient(server.path);
    client.send({ type: "hello", version: 2, chatId: session.chatId, afterSeq: null });
    await client.waitClosed();
    expect(client.frames).toEqual([{ type: "refused", code: "bad_hello" }]);
  });

  it("makes the socket file 0600 and a directory it creates 0700", async () => {
    const dir = shortDir();
    const path = socketPathIn(join(dir, "run"));
    const server = await startSocket([], path);
    expect(statSync(path).isSocket()).toBe(true);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(statSync(join(dir, "run")).mode & 0o777).toBe(0o700);
    await server.close();
    expect(existsSync(path)).toBe(false);
  });

  it("writes a fresh 0600 key beside the socket, and removes it on close", async () => {
    const first = await startSocket([], socketPathIn(join(shortDir(), "a")));
    const key = readChatKey(first.path);
    expect(key).toMatch(/^[A-Za-z0-9_-]{43}$/u);
    expect(statSync(chatKeyPath(first.path)).mode & 0o777).toBe(0o600);
    const second = await startSocket([], socketPathIn(join(shortDir(), "b")));
    expect(readChatKey(second.path)).not.toBe(key);
    await first.close();
    expect(existsSync(chatKeyPath(first.path))).toBe(false);
  });

  it("refuses a hello with the wrong key before it looks up any chat", async () => {
    const session = await startFakeChat();
    let lookups = 0;
    const server = await startChatViewerSocket({
      path: socketPathIn(shortDir()),
      chats: {
        get: () => {
          lookups += 1;
          return session;
        },
      },
    });
    cleanups.push(() => server.close());
    const client = await rawClient(server.path);
    client.send({
      type: "hello",
      version: 1,
      chatId: session.chatId,
      afterSeq: null,
      key: "x".repeat(43),
    });
    await client.waitClosed();
    expect(client.frames).toEqual([{ type: "refused", code: "bad_key" }]);
    expect(lookups).toBe(0);
  });

  it.each([
    [
      "the last character changed",
      (key: string) => `${key.slice(0, -1)}${key.endsWith("A") ? "B" : "A"}`,
    ],
    ["one character short", (key: string) => key.slice(0, -1)],
    ["one character extra", (key: string) => `${key}A`],
    ["the first half", (key: string) => key.slice(0, key.length / 2)],
  ])("refuses the real key with %s", async (_label, alter) => {
    const session = await startFakeChat();
    const server = await startSocket([session]);
    const client = await rawClient(server.path);
    client.send({ ...hello(session.chatId), key: alter(currentKey) });
    await client.waitClosed();
    expect(client.frames).toEqual([{ type: "refused", code: "bad_key" }]);
  });

  it("refuses a socket directory owned by another uid", async () => {
    const dir = join(shortDir(), "run");
    mkdirSync(dir, { mode: 0o700 });
    const uid = process.getuid!();
    const spy = vi.spyOn(process, "getuid").mockReturnValue(uid + 1);
    try {
      await expect(
        startChatViewerSocket({ path: socketPathIn(dir), chats: { get: () => null } }),
      ).rejects.toThrow(/only this user/u);
      // The viewer runs the same check before it reads the key.
      expect(() => readChatKey(socketPathIn(dir))).toThrow(/only this user/u);
    } finally {
      spy.mockRestore();
    }
  });

  it("makes the viewer refuse a key in a directory others can read", async () => {
    const server = await startSocket([], socketPathIn(join(shortDir(), "run")));
    expect(readChatKey(server.path)).toBe(currentKey);
    chmodSync(dirname(server.path), 0o755);
    expect(() => readChatKey(server.path)).toThrow(/only this user/u);
    chmodSync(dirname(server.path), 0o700);
  });

  it("closes a connection that sends more than the splitter holds without a newline", async () => {
    const session = await startFakeChat();
    const server = await startSocket([session]);
    const client = await rawClient(server.path);
    client.send(hello(session.chatId));
    await client.waitFor((frame) => frame.type === "welcome", "the welcome");
    client.sendRaw("x".repeat(5 * 1024 * 1024));
    await client.waitClosed();
  });

  it.each([
    ["group-readable", (dir: string) => chmodSync(dir, 0o750)],
    ["world-readable", (dir: string) => chmodSync(dir, 0o705)],
  ])("refuses a socket directory that is %s", async (_label, loosen) => {
    const dir = join(shortDir(), "run");
    mkdirSync(dir, { mode: 0o700 });
    loosen(dir);
    await expect(
      startChatViewerSocket({ path: socketPathIn(dir), chats: { get: () => null } }),
    ).rejects.toThrow(/only this user/u);
  });

  it("refuses a socket directory reached through a symlink", async () => {
    const base = shortDir();
    const real = join(base, "real");
    mkdirSync(real, { mode: 0o700 });
    symlinkSync(real, join(base, "link"));
    await expect(
      startChatViewerSocket({ path: socketPathIn(join(base, "link")), chats: { get: () => null } }),
    ).rejects.toThrow(/only this user/u);
  });

  it("sends resume to the session's own resume", async () => {
    const session = await startFakeChat();
    let resumed = 0;
    const original = session.resume.bind(session);
    session.resume = async () => {
      resumed += 1;
      return original();
    };
    const server = await startSocket([session]);
    const client = await rawClient(server.path);
    client.send(hello(session.chatId));
    await client.waitFor((frame) => frame.type === "welcome", "the welcome");
    client.send({ type: "resume" });
    const result = await client.waitFor((frame) => frame.type === "resume.result", "the result");
    expect(result).toEqual({ type: "resume.result", result: { ok: true } });
    expect(resumed).toBe(1);
  });

  it("replaces a stale socket file left by a dead server", async () => {
    const path = socketPathIn(shortDir());
    const child = spawn(
      process.execPath,
      [
        "-e",
        `require("node:net").createServer().listen(${JSON.stringify(path)}, () => console.log("up"));` +
          " setTimeout(() => process.exit(0), 20000);",
      ],
      { stdio: ["ignore", "pipe", "ignore"] },
    );
    cleanups.push(async () => {
      child.kill("SIGKILL");
    });
    await new Promise<void>((resolve) => child.stdout!.once("data", () => resolve()));
    const exited = new Promise((resolve) => child.once("exit", resolve));
    child.kill("SIGKILL");
    await exited;
    expect(statSync(path).isSocket()).toBe(true);

    const session = await startFakeChat();
    const server = await startSocket([session], path);
    const client = await rawClient(server.path);
    client.send(hello(session.chatId));
    await client.waitFor((frame) => frame.type === "welcome", "the welcome");
  });

  it("refuses a regular file at the path and leaves it alone", async () => {
    const path = socketPathIn(shortDir());
    writeFileSync(path, "precious");
    await expect(startChatViewerSocket({ path, chats: { get: () => null } })).rejects.toThrow(
      /not a socket/,
    );
    expect(readFileSync(path, "utf8")).toBe("precious");
  });

  it("refuses a path another live server answers on", async () => {
    const server = await startSocket([]);
    await expect(
      startChatViewerSocket({ path: server.path, chats: { get: () => null } }),
    ).rejects.toThrow(/already listening/);
  });
});
