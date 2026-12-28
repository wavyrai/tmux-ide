import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { createFixtureReaper } from "./__fixtures__/fixture-reaper.js";
import { createChatSession, type ChatSession, type StartResult } from "./chat-session.js";
import { loadChatFromDisk } from "./chat-event-log.js";
import type { ChatItem, ChatLiveEvent } from "./chat-model.js";
import type { LoginReport } from "./claude-login.js";

const FIXTURE = fileURLToPath(new URL("./__fixtures__/fake-acp-agent.mjs", import.meta.url));
const SUBSCRIPTION: LoginReport = {
  kind: "subscription",
  plan: "max",
  label: "Claude Max subscription",
};

interface Harness {
  readonly session: ChatSession;
  readonly started: StartResult;
  readonly root: string;
  readonly agentLog: () => Array<Record<string, unknown>>;
  readonly grandchildPid: () => number;
}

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

interface FakeChatOptions {
  readonly grandchild?: boolean;
  readonly env?: Readonly<Record<string, string>>;
  readonly eventRing?: number;
  readonly maxMessageChars?: number;
  readonly probeLogin?: () => Promise<LoginReport>;
}

async function startFakeChat(options: FakeChatOptions = {}): Promise<Harness> {
  const dir = mkdtempSync(join(tmpdir(), "chat-891-"));
  const root = join(dir, "chats");
  const logFile = join(dir, "agent.jsonl");
  const pidFile = join(dir, "grandchild.pid");
  writeFileSync(logFile, "");
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ...reaper.env,
    FAKE_ACP_LOG: logFile,
    ...options.env,
  };
  if (options.grandchild) env.FAKE_ACP_GRANDCHILD_PID_FILE = pidFile;
  const session = createChatSession({
    harness: "claude-code",
    cwd: dir,
    root,
    launch: { command: process.execPath, args: [FIXTURE], env },
    probeLogin: options.probeLogin ?? (async () => SUBSCRIPTION),
    timings: { closeGraceMs: 200, termGraceMs: 200 },
    ...(options.eventRing !== undefined && { eventRing: options.eventRing }),
    ...(options.maxMessageChars !== undefined && { maxMessageChars: options.maxMessageChars }),
  });
  cleanups.push(async () => {
    await Promise.race([session.forceStop(), new Promise((resolve) => setTimeout(resolve, 2000))]);
    rmSync(dir, { recursive: true, force: true });
  });
  const started = await session.start();
  if (options.grandchild)
    await waitFor(() => grandchildOrNull(pidFile) !== null, "the grandchild pid");
  return {
    session,
    started,
    root,
    agentLog: () =>
      readFileSync(logFile, "utf8")
        .split("\n")
        .filter((line) => line.length > 0)
        .map((line) => JSON.parse(line) as Record<string, unknown>),
    grandchildPid: () => Number(readFileSync(pidFile, "utf8")),
  };
}

async function waitFor(check: () => boolean, label: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function items(session: ChatSession): readonly ChatItem[] {
  return session.snapshot().items;
}

function itemsOfType<T extends ChatItem["type"]>(
  session: ChatSession,
  type: T,
): Array<Extract<ChatItem, { type: T }>> {
  return items(session).filter(
    (item): item is Extract<ChatItem, { type: T }> => item.type === type,
  );
}

function promptText(message: Record<string, unknown>): string | null {
  if (message.method !== "session/prompt") return null;
  const params = message.params as { prompt: Array<{ type: string; text?: string }> };
  return params.prompt.map((block) => block.text ?? "").join("");
}

function grandchildOrNull(pidFile: string): number | null {
  try {
    const pid = Number(readFileSync(pidFile, "utf8"));
    return pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe("chat session against the fake ACP agent", () => {
  it.each(["removed", "read-only"])("keeps answering when its folder is %s", async (how) => {
    const { session, root } = await startFakeChat();
    const folder = join(root, session.chatId);
    const turnEnds = () => waitFor(() => session.status().phase === "idle", "the turn to end");
    if (how === "removed") rmSync(root, { recursive: true });
    else chmodSync(folder, 0o500);
    expect(await session.prompt({ viewer: "pane", text: "one" })).toEqual({ ok: true, turn: 1 });
    await turnEnds();
    await session.settled();
    expect(await session.prompt({ viewer: "pane", text: "two" })).toEqual({ ok: true, turn: 2 });
    await turnEnds();
    await session.settled();
    if (how === "removed") return;
    chmodSync(folder, 0o700);
    expect(loadChatFromDisk({ root, chatId: session.chatId })).toMatchObject({
      seq: session.snapshot().seq,
      items: session.snapshot().items,
    });
  });

  it("starts the agent with initialize (no fs, no terminal) and session/new {cwd}", async () => {
    const { session, agentLog } = await startFakeChat();
    const log = agentLog();
    const init = log.find((message) => message.method === "initialize");
    expect(init?.params).toMatchObject({
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    });
    const created = log.find((message) => message.method === "session/new");
    expect(created?.params).toMatchObject({ cwd: session.cwd, mcpServers: [] });
    expect(session.status().phase).toBe("idle");
  });

  it("starts with an unknown login when the login check itself fails", async () => {
    // It fails before the agent answers, while nothing waits for it yet. Left
    // unhandled, that would end the daemon; here it would fail the test run.
    const { session, started } = await startFakeChat({
      probeLogin: () => Promise.reject(new Error("no such keychain")),
    });
    expect(started).toEqual({ ok: true });
    expect(session.status().login).toEqual({
      kind: "unknown",
      reason: "the login check failed",
      label: "Claude login unknown",
    });
  });

  it("folds streamed text into one agent_text item", async () => {
    const { session } = await startFakeChat();
    const seen: ChatLiveEvent[] = [];
    session.attach({ viewer: "viewer-1", afterSeq: null, onEvent: (event) => seen.push(event) });
    expect(await session.prompt({ viewer: "viewer-1", text: "stream please" })).toMatchObject({
      ok: true,
    });
    await session.settled();
    const texts = itemsOfType(session, "agent_text");
    expect(texts).toHaveLength(1);
    expect(texts[0]!.text).toBe("Hello world");
    expect(itemsOfType(session, "thought").map((item) => item.text)).toEqual(["thinking"]);
    expect(itemsOfType(session, "user").map((item) => item.text)).toEqual(["stream please"]);
    expect(seen.filter((event) => event.type === "item.append")).toHaveLength(2);
    expect(session.status().phase).toBe("idle");
  });

  it("keeps a tool call's diff after an update that carries only text", async () => {
    const { session } = await startFakeChat();
    await session.prompt({ viewer: "viewer-1", text: "diff now" });
    await session.settled();
    const tools = itemsOfType(session, "tool");
    expect(tools).toHaveLength(1);
    expect(tools[0]).toMatchObject({
      toolCallId: "call-1",
      kind: "edit",
      title: "Edit src/a.ts",
      status: "completed",
      output: "Applied 1 edit",
      diff: [
        { path: "/work/src/a.ts", oldText: "const a = 1;\n", newText: "const a = 2;\n" },
        { path: "/work/src/b.ts", oldText: null, newText: "export {};\n" },
      ],
    });
  });

  it("lets viewer 2 answer a permission after viewer 1 left, and the first answer wins", async () => {
    const { session, agentLog } = await startFakeChat();
    const first: ChatLiveEvent[] = [];
    const viewer1 = session.attach({
      viewer: "viewer-1",
      afterSeq: null,
      onEvent: (event) => first.push(event),
    });
    await session.prompt({ viewer: "viewer-1", text: "permission please" });
    await waitFor(() => session.status().phase === "waiting", "the permission request");
    expect(
      first.some((event) => event.type === "item.upsert" && event.item.type === "permission"),
    ).toBe(true);
    viewer1.detach();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(agentLog().filter((message) => message.id === 1000 && !message.method)).toEqual([]);

    const viewer2 = session.attach({ viewer: "viewer-2", afterSeq: null, onEvent: () => {} });
    expect(viewer2.initial.kind).toBe("snapshot");
    const pending =
      viewer2.initial.kind === "snapshot"
        ? viewer2.initial.snapshot.items.find((item) => item.type === "permission")
        : undefined;
    expect(pending).toMatchObject({ state: { status: "pending" } });
    if (pending?.type !== "permission") throw new Error("no pending permission");
    expect(pending.options.map((option) => option.optionId)).toEqual([
      "allow",
      "allow-always",
      "reject",
    ]);

    expect(session.answer({ viewer: "viewer-2", key: pending.key, optionId: "allow" })).toEqual({
      ok: true,
    });
    expect(session.answer({ viewer: "viewer-1", key: pending.key, optionId: "reject" })).toEqual({
      ok: false,
      reason: "already_answered",
    });
    await session.settled();
    expect(itemsOfType(session, "permission")[0]!.state).toEqual({
      status: "answered",
      optionId: "allow",
      by: "viewer-2",
    });
    expect(itemsOfType(session, "agent_text").map((item) => item.text)).toEqual([
      "answer selected:allow",
    ]);
  });

  it("refuses an option the agent did not offer", async () => {
    const { session } = await startFakeChat();
    await session.prompt({ viewer: "viewer-1", text: "permission please" });
    await waitFor(() => session.status().phase === "waiting", "the permission request");
    const key = itemsOfType(session, "permission")[0]!.key;
    expect(session.answer({ viewer: "viewer-1", key, optionId: "nope" })).toEqual({
      ok: false,
      reason: "unknown_option",
    });
    expect(session.status().phase).toBe("waiting");
  });

  it("answers a pending permission `cancelled` when the turn is cancelled", async () => {
    const { session, agentLog } = await startFakeChat();
    await session.prompt({ viewer: "viewer-1", text: "permission please" });
    await waitFor(() => session.status().phase === "waiting", "the permission request");
    expect(session.cancel()).toEqual({ ok: true });
    await session.settled();
    const log = agentLog();
    const answer = log.find((message) => message.id === 1000 && !message.method);
    expect(answer?.result).toEqual({ outcome: { outcome: "cancelled" } });
    const answerAt = log.indexOf(answer!);
    const cancelAt = log.findIndex((message) => message.method === "session/cancel");
    expect(cancelAt).toBeGreaterThan(answerAt);
    expect(itemsOfType(session, "permission")[0]!.state).toEqual({ status: "cancelled" });
    expect(session.status()).toMatchObject({ phase: "idle", lastStopReason: "cancelled" });
  });

  it("force stop kills the agent's whole process group", async () => {
    const { session, grandchildPid } = await startFakeChat({ grandchild: true });
    await waitFor(() => {
      try {
        return grandchildPid() > 0;
      } catch {
        return false;
      }
    }, "the grandchild pid");
    const agentPid = session.agentPid();
    const grandchild = grandchildPid();
    expect(agentPid).not.toBeNull();
    expect(isAlive(agentPid!)).toBe(true);
    expect(isAlive(grandchild)).toBe(true);

    await session.prompt({ viewer: "viewer-1", text: "stubborn" });
    expect(session.cancel()).toEqual({ ok: true });
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(session.status().phase).toBe("stopping");

    await session.forceStop();
    await waitFor(() => !isAlive(agentPid!) && !isAlive(grandchild), "the group to die");
    expect(session.status().phase).toBe("stopped");
    await session.settled();
    expect(await session.prompt({ viewer: "viewer-1", text: "again" })).toEqual({
      ok: false,
      reason: "agent_gone",
    });
  });

  it("steers a running turn: cancel, wait for the turn to end, then the new prompt", async () => {
    const { session, agentLog } = await startFakeChat();
    await session.prompt({ viewer: "viewer-1", text: "hang on" });
    await waitFor(() => session.status().phase === "running", "the first turn");
    expect(await session.prompt({ viewer: "viewer-2", text: "new direction" })).toMatchObject({
      ok: true,
    });
    await session.settled();
    const log = agentLog();
    const firstPrompt = log.findIndex((message) => promptText(message) === "hang on");
    const cancel = log.findIndex((message) => message.method === "session/cancel");
    const firstEnd = log.findIndex(
      (message) => message.sent === "prompt-result" && message.stopReason === "cancelled",
    );
    const secondPrompt = log.findIndex((message) => promptText(message) === "new direction");
    expect(firstPrompt).toBeGreaterThanOrEqual(0);
    expect(cancel).toBeGreaterThan(firstPrompt);
    expect(firstEnd).toBeGreaterThan(cancel);
    expect(secondPrompt).toBeGreaterThan(firstEnd);
    expect(itemsOfType(session, "user").map((item) => item.text)).toEqual([
      "hang on",
      "new direction",
    ]);
    expect(itemsOfType(session, "agent_text").map((item) => item.text)).toEqual([
      "echo: new direction",
    ]);
    expect(session.status().phase).toBe("idle");
  });

  it("denies a pending permission with the reject option before it steers", async () => {
    const { session, agentLog } = await startFakeChat();
    await session.prompt({ viewer: "viewer-1", text: "permission please" });
    await waitFor(() => session.status().phase === "waiting", "the permission request");
    expect(await session.prompt({ viewer: "viewer-2", text: "do it differently" })).toMatchObject({
      ok: true,
    });
    await session.settled();
    const log = agentLog();
    const answer = log.findIndex((message) => message.id === 1000 && !message.method);
    expect(log[answer]?.result).toEqual({ outcome: { outcome: "selected", optionId: "reject" } });
    const cancel = log.findIndex((message) => message.method === "session/cancel");
    const secondPrompt = log.findIndex((message) => promptText(message) === "do it differently");
    expect(cancel).toBeGreaterThan(answer);
    expect(secondPrompt).toBeGreaterThan(cancel);
    expect(itemsOfType(session, "permission")[0]!.state).toEqual({
      status: "answered",
      optionId: "reject",
      by: "viewer-2",
    });
    expect(itemsOfType(session, "agent_text").at(-1)!.text).toBe("echo: do it differently");
  });

  it("titles an untitled chat from its first message until the agent sends a title", async () => {
    const { session } = await startFakeChat();
    expect(session.status().title).toEqual({ text: "New chat", source: "default" });
    await session.prompt({ viewer: "viewer-1", text: "title\nwith a second line" });
    await session.settled();
    expect(session.status().title).toEqual({ text: "Agent title", source: "agent" });

    const other = await startFakeChat();
    await other.session.prompt({ viewer: "viewer-1", text: "fix the login bug\nmore detail" });
    await other.session.settled();
    expect(other.session.status().title).toEqual({
      text: "fix the login bug",
      source: "first_message",
    });
    await other.session.prompt({ viewer: "viewer-1", text: "a second message" });
    await other.session.settled();
    expect(other.session.status().title.text).toBe("fix the login bug");
  });

  it("reports the login kind in the chat state", async () => {
    const { session } = await startFakeChat();
    expect(session.status().login).toEqual(SUBSCRIPTION);
  });

  it("marks the chat failed with the agent's stderr when the agent exits mid-turn", async () => {
    const { session } = await startFakeChat();
    await session.prompt({ viewer: "viewer-1", text: "exit now" });
    await session.settled();
    expect(session.status().phase).toBe("failed");
    const errors = itemsOfType(session, "error");
    expect(errors).toHaveLength(1);
    expect(errors[0]!.text).toContain("exited with code 3");
    expect(errors[0]!.text).toContain("fatal: fake agent crashed");
  });

  it("gives a viewer that re-attaches after seq N exactly the events it missed", async () => {
    const { session } = await startFakeChat();
    await session.prompt({ viewer: "viewer-1", text: "stream please" });
    await session.settled();
    const mark = session.snapshot().seq;
    await session.prompt({ viewer: "viewer-1", text: "diff now" });
    await session.settled();
    const again = session.attach({ viewer: "viewer-1", afterSeq: mark, onEvent: () => {} });
    if (again.initial.kind !== "events") throw new Error("expected events");
    const seqs = again.initial.events.map((event) => event.seq);
    expect(seqs[0]).toBe(mark + 1);
    expect(seqs.at(-1)).toBe(session.snapshot().seq);
    expect(seqs).toEqual(seqs.map((_, index) => mark + 1 + index));
  });

  it("keeps an append-only event log and a snapshot on disk that rebuild the chat", async () => {
    const { session, root } = await startFakeChat();
    await session.prompt({ viewer: "viewer-1", text: "stream please" });
    await session.settled();
    await session.prompt({ viewer: "viewer-1", text: "diff now" });
    await session.settled();
    const dir = join(root, session.chatId);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(statSync(join(dir, "events.jsonl")).mode & 0o777).toBe(0o600);
    expect(statSync(join(dir, "snapshot.json")).mode & 0o777).toBe(0o600);
    const lines = readFileSync(join(dir, "events.jsonl"), "utf8").trim().split("\n");
    const seqs = lines.map((line) => (JSON.parse(line) as { seq: number }).seq);
    expect(seqs).toEqual(seqs.map((_, index) => index + 1));
    const loaded = loadChatFromDisk({ root, chatId: session.chatId });
    expect(loaded.items).toEqual(session.snapshot().items);
    expect(loaded.seq).toBe(session.snapshot().seq);

    const snapshotSeq = (
      JSON.parse(readFileSync(join(dir, "snapshot.json"), "utf8")) as { seq: number }
    ).seq;
    await session.prompt({ viewer: "viewer-1", text: "permission please" });
    await waitFor(() => session.status().phase === "waiting", "the permission request");
    expect(session.snapshot().seq).toBeGreaterThan(snapshotSeq);
    const ahead = loadChatFromDisk({ root, chatId: session.chatId });
    expect(ahead.seq).toBe(session.snapshot().seq);
    expect(ahead.items).toEqual(session.snapshot().items);
    expect(ahead.status).toEqual(session.status());
  });
});

describe("steer races (review round 1, item 1)", () => {
  it("two steers in a row keep one turn at a time", async () => {
    const { session, agentLog } = await startFakeChat();
    await session.prompt({ viewer: "a", text: "hang one" });
    await waitFor(() => session.status().phase === "running", "the first turn");
    const second = session.prompt({ viewer: "b", text: "hang two" });
    const third = session.prompt({ viewer: "c", text: "three" });
    expect(await second).toMatchObject({ ok: true });
    expect(await third).toMatchObject({ ok: true });
    await session.settled();
    let open = 0;
    let most = 0;
    for (const message of agentLog()) {
      if (message.method === "session/prompt") open += 1;
      if (message.sent === "prompt-result") open -= 1;
      most = Math.max(most, open);
    }
    expect(most).toBe(1);
    expect(itemsOfType(session, "user").map((item) => item.text)).toEqual([
      "hang one",
      "hang two",
      "three",
    ]);
  });

  it("answers a permission the agent asks for after the cancel `cancelled` at once", async () => {
    const { session, agentLog } = await startFakeChat();
    await session.prompt({ viewer: "a", text: "lateperm" });
    await waitFor(() => session.status().phase === "running", "the first turn");
    const steered = await Promise.race([
      session.prompt({ viewer: "b", text: "after" }),
      new Promise((resolve) => setTimeout(() => resolve("stuck"), 2000)),
    ]);
    expect(steered).toMatchObject({ ok: true });
    const late = agentLog().find((message) => "latePermAnswer" in message);
    expect(late?.latePermAnswer).toEqual({ outcome: { outcome: "cancelled" } });
  });

  it("reports agent_gone for a prompt queued behind a turn that is then force stopped", async () => {
    const { session } = await startFakeChat();
    await session.prompt({ viewer: "a", text: "stubborn" });
    const queued = session.prompt({ viewer: "b", text: "next" });
    await new Promise((resolve) => setTimeout(resolve, 100));
    await session.forceStop();
    expect(await queued).toEqual({ ok: false, reason: "agent_gone" });
    expect(itemsOfType(session, "user").map((item) => item.text)).toEqual(["stubborn"]);
  });

  it("deny-on-send picks reject_once over reject_always", async () => {
    const { session, agentLog } = await startFakeChat();
    await session.prompt({ viewer: "a", text: "rejectboth" });
    await waitFor(() => session.status().phase === "waiting", "the permission request");
    await session.prompt({ viewer: "b", text: "other" });
    await session.settled();
    const answer = agentLog().find((message) => message.id === 1000 && !message.method);
    expect(answer?.result).toEqual({ outcome: { outcome: "selected", optionId: "reject-once" } });
  });

  it("deny-on-send never allows when the agent offers no reject option", async () => {
    const { session, agentLog } = await startFakeChat();
    await session.prompt({ viewer: "a", text: "allowonly" });
    await waitFor(() => session.status().phase === "waiting", "the permission request");
    await session.prompt({ viewer: "b", text: "other" });
    await session.settled();
    const answer = agentLog().find((message) => message.id === 1000 && !message.method);
    expect(answer?.result).toEqual({ outcome: { outcome: "cancelled" } });
    expect(itemsOfType(session, "permission")[0]!.state).toEqual({ status: "cancelled" });
  });
});

describe("process tree (review round 1, item 2)", () => {
  it("close leaves no grandchild behind", async () => {
    const { session, grandchildPid } = await startFakeChat({ grandchild: true });
    const pid = session.agentPid()!;
    await session.close();
    await waitFor(() => !isAlive(pid) && !isAlive(grandchildPid()), "the group to die", 3000);
  });

  it("close during a turn cancels, then SIGTERMs and kills an agent that ignores EOF and SIGTERM", async () => {
    const { session, grandchildPid, agentLog } = await startFakeChat({
      grandchild: true,
      env: { FAKE_ACP_TRAP: "1" },
    });
    const pid = session.agentPid()!;
    await session.prompt({ viewer: "a", text: "stubborn" });
    await new Promise((resolve) => setTimeout(resolve, 100));
    await session.close();
    const log = agentLog();
    expect(log.some((message) => message.method === "session/cancel")).toBe(true);
    expect(log.some((message) => message.gotTerm === true)).toBe(true);
    await waitFor(() => !isAlive(pid) && !isAlive(grandchildPid()), "the group to die", 3000);
    expect(session.status().phase).toBe("stopped");
  });

  it("force stop kills an agent that traps SIGTERM, at once", async () => {
    const { session, grandchildPid } = await startFakeChat({
      grandchild: true,
      env: { FAKE_ACP_TRAP: "1" },
    });
    const pid = session.agentPid()!;
    const outcome = await Promise.race([
      session.forceStop().then(() => "done"),
      new Promise((resolve) => setTimeout(() => resolve("stuck"), 2000)),
    ]);
    expect(outcome).toBe("done");
    await waitFor(() => !isAlive(pid) && !isAlive(grandchildPid()), "the group to die", 2000);
  });

  it("kills the agent's group when start fails", async () => {
    const { session, started, grandchildPid } = await startFakeChat({
      grandchild: true,
      env: { FAKE_ACP_BAD_INIT: "1", FAKE_ACP_TRAP: "1" },
    });
    expect(started.ok).toBe(false);
    expect(session.status().phase).toBe("failed");
    const pid = session.agentPid()!;
    await waitFor(() => !isAlive(pid) && !isAlive(grandchildPid()), "the group to die", 2000);
  });
});

describe("message size cap (review round 1, item 3)", () => {
  it("fails the chat when the agent sends a message over the cap", async () => {
    const { session } = await startFakeChat({ maxMessageChars: 1024 * 1024 });
    await session.prompt({ viewer: "a", text: "flood" });
    await session.settled();
    expect(session.status().phase).toBe("failed");
    expect(itemsOfType(session, "error").map((item) => item.text)).toEqual([
      "The agent sent a message longer than 1048576 characters, so the chat was stopped.",
    ]);
  });
});

describe("catch-up ring (review round 1, item 5)", () => {
  it("gives events up to the ring's edge, and a snapshot past it or for a future seq", async () => {
    const { session } = await startFakeChat({ eventRing: 8 });
    await session.prompt({ viewer: "a", text: "stream it" });
    await session.settled();
    await session.prompt({ viewer: "a", text: "stream again" });
    await session.settled();
    const seq = session.snapshot().seq;
    expect(seq).toBeGreaterThan(12);
    const edge = session.attach({ viewer: "v", afterSeq: seq - 8, onEvent: () => {} }).initial;
    expect(edge.kind === "events" && edge.events.map((event) => event.seq)).toEqual(
      Array.from({ length: 8 }, (_, index) => seq - 7 + index),
    );
    expect(session.attach({ viewer: "v", afterSeq: seq - 9, onEvent: () => {} }).initial.kind).toBe(
      "snapshot",
    );
    expect(session.attach({ viewer: "v", afterSeq: seq + 5, onEvent: () => {} }).initial.kind).toBe(
      "snapshot",
    );
    const current = session.attach({ viewer: "v", afterSeq: seq, onEvent: () => {} }).initial;
    expect(current).toEqual({ kind: "events", events: [] });
  });

  it("answers a prompt whose agent could not be prepared, and the next one too", async () => {
    const dir = mkdtempSync(join(tmpdir(), "chat-891-"));
    cleanups.push(async () => rmSync(dir, { recursive: true, force: true }));
    const chatId = "chat_prepare" as ChatSession["chatId"];
    let attempts = 0;
    const session = createChatSession({
      harness: "custom",
      cwd: dir,
      root: join(dir, "chats"),
      chatId,
      launch: async () => {
        attempts += 1;
        throw new Error("no settings");
      },
      restore: {
        loaded: { seq: 0, status: null, items: [], omittedItems: 0 },
        meta: { version: 1, chatId, harness: "custom", cwd: dir, acpSessionId: null, pane: null },
      },
    });
    const gone = { ok: false, reason: "agent_gone" };
    expect(await session.prompt({ viewer: "pane", text: "one" })).toEqual(gone);
    expect(await session.resume()).toEqual(gone);
    expect(attempts).toBe(2);
    // The app offers Resume for a stopped chat, and the chat says why it stopped.
    expect(session.status().phase).toBe("stopped");
    expect(session.snapshot().items).toMatchObject([
      { type: "error", text: "Agent start failed: no settings" },
      { type: "error", text: "Agent start failed: no settings" },
    ]);
    expect(loadChatFromDisk({ root: join(dir, "chats"), chatId }).status?.phase).toBe("stopped");
  });
});
