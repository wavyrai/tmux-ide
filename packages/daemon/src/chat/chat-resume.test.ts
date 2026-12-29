import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { createFixtureReaper } from "./__fixtures__/fixture-reaper.js";
import { loadChatFromDisk, readChatMeta } from "./chat-event-log.js";
import type { ChatId, ChatItem } from "./chat-model.js";
import { DAEMON_RESTART_NOTICE, ChatService, type ChatHarness } from "./chat-service.js";
import type { ChatSession } from "./chat-session.js";

/**
 * Restart recovery (#893): a chat whose daemon went away comes back from its
 * log as a dormant session, says the turn was interrupted, and resumes on the
 * next prompt with session/load when the agent can load sessions.
 */

const FIXTURE = fileURLToPath(new URL("./__fixtures__/fake-acp-agent.mjs", import.meta.url));

const reaper = createFixtureReaper();
const dirs: string[] = [];
const services: ChatService[] = [];

afterEach(async () => {
  try {
    await Promise.all(
      services
        .splice(0)
        .flatMap((chats) => chats.list())
        .map((session) =>
          Promise.race([session.forceStop(), new Promise((resolve) => setTimeout(resolve, 2000))]),
        ),
    );
  } finally {
    await reaper.reap();
    while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
  }
});

afterAll(() => {
  const left = reaper.alive();
  reaper.dispose();
  expect(left).toEqual([]);
});

interface Machine {
  readonly root: string;
  readonly cwd: string;
  readonly agentLog: () => Array<Record<string, unknown>>;
  /** A daemon on this machine: a new ChatService over the same chats root. */
  readonly daemon: () => ChatService;
}

function machine(options: { loadSession: boolean }): Machine {
  const dir = mkdtempSync(join(tmpdir(), "chat-893-"));
  dirs.push(dir);
  const root = join(dir, "chats");
  const logFile = join(dir, "agent.jsonl");
  writeFileSync(logFile, "");
  const harness: ChatHarness = {
    id: "custom",
    launch: (env) => ({
      command: process.execPath,
      args: [FIXTURE],
      env: {
        ...env,
        ...reaper.env,
        FAKE_ACP_LOG: logFile,
        ...(options.loadSession && { FAKE_ACP_LOAD_SESSION: "1" }),
      },
    }),
  };
  return {
    root,
    cwd: dir,
    agentLog: () =>
      readFileSync(logFile, "utf8")
        .split("\n")
        .filter((line) => line.length > 0)
        .map((line) => JSON.parse(line) as Record<string, unknown>),
    daemon: () => {
      const chats = new ChatService({
        root,
        harnesses: [harness],
        timings: { closeGraceMs: 300, termGraceMs: 300 },
      });
      services.push(chats);
      return chats;
    },
  };
}

async function waitFor(check: () => boolean, label: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function itemsOf<T extends ChatItem["type"]>(
  session: ChatSession,
  type: T,
): Array<Extract<ChatItem, { type: T }>> {
  return session
    .snapshot()
    .items.filter((item): item is Extract<ChatItem, { type: T }> => item.type === type);
}

function methods(machineLog: Array<Record<string, unknown>>): string[] {
  return machineLog.flatMap((line) => (typeof line.method === "string" ? [line.method] : []));
}

/** Starts a chat, runs `prompt`, and stops the daemon while that turn is still running. */
async function chatInterruptedBy(
  host: Machine,
  prompt: string,
  until: (session: ChatSession) => boolean,
): Promise<{ chatId: ChatId; seq: number }> {
  const first = host.daemon();
  const created = await first.create({ harness: "custom", cwd: host.cwd });
  if (!created.ok) throw new Error(created.reason);
  const session = created.session;
  expect((await session.prompt({ viewer: "pane", text: prompt })).ok).toBe(true);
  await waitFor(() => until(session), `the turn of "${prompt}" to be under way`);
  await first.shutdown();
  return { chatId: session.chatId, seq: session.snapshot().seq };
}

describe("chat restart recovery", () => {
  it("records the ACP session id so a later daemon can load it", async () => {
    const host = machine({ loadSession: true });
    const created = await host.daemon().create({ harness: "custom", cwd: host.cwd });
    if (!created.ok) throw new Error(created.reason);
    expect(readChatMeta({ root: host.root, chatId: created.session.chatId })).toEqual({
      version: 1,
      chatId: created.session.chatId,
      harness: "custom",
      cwd: host.cwd,
      acpSessionId: "fake-session-1",
      // The service alone makes no pane; ChatRuntime records it (chat-runtime-live).
      pane: null,
    });
  });

  it("brings back a chat stopped mid-turn with the notice, and its waiting permission as agent gone", async () => {
    const host = machine({ loadSession: true });
    const { chatId, seq } = await chatInterruptedBy(
      host,
      "permission",
      (session) => session.status().phase === "waiting",
    );

    const restored = host.daemon().restore({ chatId });
    expect(restored).not.toBeNull();
    const session = restored!;
    expect(session.status().phase).toBe("stopped");
    expect(session.agentPid()).toBeNull();
    expect(itemsOf(session, "notice").map((item) => item.text)).toContain(DAEMON_RESTART_NOTICE);
    expect(itemsOf(session, "permission").map((item) => item.state)).toEqual([
      { status: "agent_gone" },
    ]);
    expect(itemsOf(session, "user").map((item) => item.text)).toEqual(["permission"]);
    // The log carries on from where the old daemon stopped, and the disk agrees.
    expect(session.snapshot().seq).toBeGreaterThan(seq);
    const disk = loadChatFromDisk({ root: host.root, chatId });
    expect(disk.seq).toBe(session.snapshot().seq);
    expect(disk.items).toEqual(session.snapshot().items);
    expect(disk.status).toEqual(session.status());
  });

  it("resumes on the next prompt with session/load and drops the agent's replay", async () => {
    const host = machine({ loadSession: true });
    const { chatId } = await chatInterruptedBy(
      host,
      "hang",
      (session) => session.status().phase === "running",
    );
    const session = host.daemon().restore({ chatId })!;
    const before = methods(host.agentLog());

    const result = await session.prompt({ viewer: "pane", text: "after the restart" });
    expect(result).toEqual({ ok: true, turn: 2 });
    await session.settled();

    const after = methods(host.agentLog()).slice(before.length);
    expect(after).toEqual(["initialize", "session/load", "session/prompt"]);
    const load = host.agentLog().find((line) => line.method === "session/load");
    expect(load?.params).toEqual({ sessionId: "fake-session-1", cwd: host.cwd, mcpServers: [] });
    const texts = itemsOf(session, "agent_text").map((item) => item.text);
    expect(texts).toEqual(["echo: after the restart"]);
    expect(texts.join("")).not.toContain("replayed history");
    expect(session.status().phase).toBe("idle");
    expect(session.agentPid()).not.toBeNull();
  });

  it("resumes on Resume alone, with no prompt, and a second Resume is a no-op", async () => {
    const host = machine({ loadSession: true });
    const { chatId } = await chatInterruptedBy(
      host,
      "hang",
      (session) => session.status().phase === "running",
    );
    const session = host.daemon().restore({ chatId })!;
    const before = methods(host.agentLog());

    expect(await session.resume()).toEqual({ ok: true });
    expect(methods(host.agentLog()).slice(before.length)).toEqual(["initialize", "session/load"]);
    expect(session.status().phase).toBe("idle");
    expect(session.agentPid()).not.toBeNull();
    expect(await session.resume()).toEqual({ ok: true });
    expect(methods(host.agentLog()).slice(before.length)).toEqual(["initialize", "session/load"]);
  });

  it("starts a new session and says so when the agent cannot load sessions", async () => {
    const host = machine({ loadSession: false });
    const { chatId } = await chatInterruptedBy(
      host,
      "hang",
      (session) => session.status().phase === "running",
    );
    const session = host.daemon().restore({ chatId })!;
    const before = methods(host.agentLog());

    expect((await session.prompt({ viewer: "pane", text: "again" })).ok).toBe(true);
    await session.settled();

    expect(methods(host.agentLog()).slice(before.length)).toEqual([
      "initialize",
      "session/new",
      "session/prompt",
    ]);
    const notices = itemsOf(session, "notice").map((item) => item.text);
    expect(notices).toContain(DAEMON_RESTART_NOTICE);
    expect(notices.some((text) => /new session/u.test(text))).toBe(true);
    expect(itemsOf(session, "agent_text").map((item) => item.text)).toEqual(["echo: again"]);
  });

  it("restores an idle chat as stopped without the interrupted notice", async () => {
    const host = machine({ loadSession: true });
    const first = host.daemon();
    const created = await first.create({ harness: "custom", cwd: host.cwd });
    if (!created.ok) throw new Error(created.reason);
    await created.session.prompt({ viewer: "pane", text: "stream" });
    await created.session.settled();
    await first.shutdown();

    const session = host.daemon().restore({ chatId: created.session.chatId })!;
    expect(session.status().phase).toBe("stopped");
    expect(itemsOf(session, "notice")).toEqual([]);
    expect(itemsOf(session, "agent_text").map((item) => item.text)).toEqual(["Hello world"]);
  });

  it("restores an idle chat whose folder was deleted before the daemon stopped", async () => {
    const host = machine({ loadSession: true });
    const first = host.daemon();
    const created = await first.create({ harness: "custom", cwd: host.cwd });
    if (!created.ok) throw new Error(created.reason);
    const { chatId } = created.session;
    await created.session.prompt({ viewer: "pane", text: "stream" });
    await created.session.settled();
    const meta = readChatMeta({ root: host.root, chatId });
    rmSync(join(host.root, chatId), { recursive: true });
    await first.shutdown();

    expect(readChatMeta({ root: host.root, chatId })).toEqual(meta);
    const session = host.daemon().restore({ chatId })!;
    expect(itemsOf(session, "agent_text").map((item) => item.text)).toEqual(["Hello world"]);
  });

  it("restores a chat again that had no prompt since the last time, when its folder was deleted", async () => {
    const host = machine({ loadSession: true });
    const { chatId } = await chatInterruptedBy(
      host,
      "permission",
      (session) => session.status().phase === "waiting",
    );
    const meta = readChatMeta({ root: host.root, chatId });
    const second = host.daemon();
    const items = second.restore({ chatId })!.snapshot().items;
    rmSync(join(host.root, chatId), { recursive: true });
    await second.shutdown();

    expect(readChatMeta({ root: host.root, chatId })).toEqual(meta);
    expect(host.daemon().restore({ chatId })?.snapshot().items).toEqual(items);
  });

  it("keeps item ids and permission keys unique after a restore", async () => {
    const host = machine({ loadSession: true });
    const { chatId } = await chatInterruptedBy(
      host,
      "permission",
      (session) => session.status().phase === "waiting",
    );
    const session = host.daemon().restore({ chatId })!;
    expect((await session.prompt({ viewer: "pane", text: "permission" })).ok).toBe(true);
    await waitFor(() => session.status().phase === "waiting", "the new permission");

    const keys = itemsOf(session, "permission").map((item) => item.key);
    expect(new Set(keys).size).toBe(2);
    const pending = itemsOf(session, "permission").find((item) => item.state.status === "pending")!;
    expect(session.answer({ viewer: "pane", key: pending.key, optionId: "allow" })).toEqual({
      ok: true,
    });
    await session.settled();
    const ids = session.snapshot().items.map((item) => item.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(Math.max(...session.snapshot().items.map((item) => item.turn))).toBe(2);
  });

  it("never reads a chat directory outside the chats root", () => {
    const host = machine({ loadSession: true });
    const escape = "../outside" as ChatId;
    const outside = join(host.root, escape);
    mkdirSync(outside, { recursive: true });
    writeFileSync(
      join(outside, "meta.json"),
      JSON.stringify({
        version: 1,
        chatId: escape,
        harness: "custom",
        cwd: host.cwd,
        acpSessionId: null,
      }),
    );
    writeFileSync(
      join(outside, "events.jsonl"),
      `${JSON.stringify({ seq: 1, type: "chat.state", status: { phase: "idle", harness: "custom", title: { text: "x", source: "default" }, login: null, lastStopReason: null, mode: null, usage: null } })}\n`,
    );
    expect(host.daemon().restore({ chatId: escape })).toBeNull();
  });

  it("restores nothing for a chat it has no record of", () => {
    const host = machine({ loadSession: true });
    expect(host.daemon().restore({ chatId: "chat_AAAAAAAAAAAA" as ChatId })).toBeNull();
  });
});
