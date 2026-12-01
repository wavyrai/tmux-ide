import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { WebSocket } from "ws";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import {
  CHAT_LANE_PATH,
  CHAT_LANE_SUBPROTOCOL,
  ChatLaneServerFrameSchemaZ,
  type ChatId,
  type ChatLaneServerFrame,
  type ChatLoggedEvent,
} from "@tmux-ide/contracts";
import { createFixtureReaper } from "../chat/__fixtures__/fixture-reaper.ts";
import { createChatSession, type ChatSession } from "../chat/chat-session.ts";
import { attachChatLane } from "./chat-lane-upgrade.ts";

/**
 * Records what the real chat lane sends for one scripted chat (#894), for the
 * Mac app's lane client tests. `CHAT_LANE_RECORD=1` writes the fixture;
 * otherwise the test replays the scenario and compares it with the fixture.
 */

const OWNER = "owner-token";
const FIXTURE = fileURLToPath(new URL("../chat/__fixtures__/fake-acp-agent.mjs", import.meta.url));
const RECORDED = fileURLToPath(
  new URL("../../../contracts/src/__tests__/fixtures/chat-lane-recorded.json", import.meta.url),
);
const RECORD = process.env.CHAT_LANE_RECORD === "1";
const RECORDED_CHAT_ID = "chat_recorded";
const RERECORD =
  "re-record with CHAT_LANE_RECORD=1 pnpm exec vitest run src/server/chat-lane-recording.test.ts (in packages/daemon)";

const reaper = createFixtureReaper();
const cleanups: Array<() => Promise<void>> = [];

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

async function fakeChat(dir: string): Promise<ChatSession> {
  const logFile = join(dir, "agent.jsonl");
  writeFileSync(logFile, "");
  const session = createChatSession({
    harness: "claude-code",
    cwd: dir,
    root: join(dir, "chats"),
    launch: {
      command: process.execPath,
      args: [FIXTURE],
      env: { ...process.env, ...reaper.env, FAKE_ACP_LOG: logFile },
    },
    probeLogin: async () => ({ kind: "api_key", label: "Claude API key" }),
    timings: { closeGraceMs: 200, termGraceMs: 200 },
  });
  cleanups.push(async () => {
    await Promise.race([session.forceStop(), new Promise((resolve) => setTimeout(resolve, 2000))]);
  });
  const started = await session.start();
  if (!started.ok) throw new Error(started.reason);
  return session;
}

async function start(session: ChatSession): Promise<number> {
  const server: Server = createServer();
  const boundary = attachChatLane(server, {
    ownerToken: OWNER,
    chats: { get: (chatId) => (chatId === session.chatId ? session : null) },
    isCurrent: () => true,
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  cleanups.push(async () => {
    boundary.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no listener");
  return address.port;
}

interface Lane {
  ws: WebSocket;
  frames: ChatLaneServerFrame[];
  send: (frame: unknown) => void;
}

/** Every client frame the recorder sends, on any lane, in order. */
const clientFrames: unknown[] = [];

async function open(port: number): Promise<Lane> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}${CHAT_LANE_PATH}`, CHAT_LANE_SUBPROTOCOL, {
    headers: { Authorization: `Bearer ${OWNER}` },
  });
  cleanups.push(async () => {
    ws.terminate();
  });
  const frames: ChatLaneServerFrame[] = [];
  ws.on("message", (data) => {
    frames.push(ChatLaneServerFrameSchemaZ.parse(JSON.parse(String(data))));
  });
  await once(ws, "open");
  const send = (frame: unknown) => {
    clientFrames.push(frame);
    ws.send(JSON.stringify(frame));
  };
  const lane = { ws, frames, send };
  send({ type: "hello", version: 1 });
  await until(lane, (frame) => frame.type === "ready");
  return lane;
}

async function until(
  lane: Lane,
  match: (frame: ChatLaneServerFrame) => boolean,
  timeoutMs = 5000,
): Promise<ChatLaneServerFrame> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const found = lane.frames.find(match);
    if (found) return found;
    if (Date.now() > deadline) throw new Error(`timed out; frames: ${JSON.stringify(lane.frames)}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function waitFor(check: () => boolean, what: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function command(lane: Lane, chatId: ChatId, requestId: string, body: unknown) {
  lane.send({ type: "command", requestId, chatId, command: body });
  return until(
    lane,
    (frame) =>
      (frame.type === "result" || frame.type === "refused") && frame.requestId === requestId,
  );
}

function lastSeq(lane: Lane): number {
  let seq = -1;
  for (const frame of lane.frames) {
    if (frame.type === "snapshot") seq = frame.snapshot.seq;
    if (frame.type === "catchup") for (const event of frame.events) seq = event.seq;
    if (frame.type === "event" && "seq" in frame.event) seq = frame.event.seq;
  }
  return seq;
}

function viewerCounts(lane: Lane): number[] {
  return lane.frames.flatMap((frame) =>
    frame.type === "event" && frame.event.type === "viewer.count" ? [frame.event.count] : [],
  );
}

interface Recording {
  about: string;
  chatId: string;
  client: unknown[];
  follow: ChatLaneServerFrame[];
  resume: { afterSeq: number; frames: ChatLaneServerFrame[] };
  fresh: ChatLaneServerFrame[];
}

/** Runs the scenario against the real lane and returns what each lane saw, not yet normalised. */
async function runScenario(): Promise<{ raw: Recording; chatId: string; dir: string }> {
  clientFrames.length = 0;
  const dir = mkdtempSync(join(tmpdir(), "chat-894-rec-"));
  cleanups.push(async () => rmSync(dir, { recursive: true, force: true }));
  const session = await fakeChat(dir);
  const chatId = session.chatId;
  const port = await start(session);

  const follow = await open(port);
  follow.send({ type: "subscribe", chatId, afterSeq: null });
  await until(follow, (frame) => frame.type === "snapshot");
  await waitFor(() => viewerCounts(follow).length === 1, "follow's viewer count");

  let request = 0;
  let message = 0;
  const turn = async (text: string) => {
    request += 1;
    message += 1;
    await command(follow, chatId, `r${request}`, {
      type: "prompt",
      clientMsgId: `m${message}`,
      text,
    });
  };
  /** A turn has ended once its state event, with the session idle again, reached follow. */
  const settle = async () => {
    await session.settled();
    const seq = session.snapshot().seq;
    await waitFor(() => lastSeq(follow) === seq, `follow at seq ${seq}`);
  };

  await turn("stream please");
  await settle();
  await turn("diff please");
  await settle();
  const afterSeq = lastSeq(follow);

  await turn("permission please");
  await waitFor(() => session.status().phase === "waiting", "the permission");
  const permission = session.snapshot().items.find((item) => item.type === "permission");
  if (permission?.type !== "permission") throw new Error("no permission item");
  request += 1;
  await command(follow, chatId, `r${request}`, {
    type: "answer",
    key: permission.key,
    optionId: "allow",
  });
  await settle();

  await turn("title please");
  await settle();

  await turn("hang please");
  await waitFor(() => session.status().phase === "running", "the hang turn");
  request += 1;
  await command(follow, chatId, `r${request}`, { type: "cancel" });
  await settle();

  request += 1;
  await command(follow, chatId, `r${request}`, {
    type: "answer",
    key: "p999",
    optionId: "allow",
  });
  request += 1;
  await command(follow, chatId, `r${request}`, { type: "setMode", modeId: "plan" });
  await settle();

  const resume = await open(port);
  resume.send({ type: "subscribe", chatId, afterSeq });
  await until(resume, (frame) => frame.type === "catchup");
  await waitFor(() => viewerCounts(resume).length === 1, "resume's viewer count");
  await waitFor(() => viewerCounts(follow).length === 2, "follow sees resume");
  resume.ws.close();
  await once(resume.ws, "close");
  await waitFor(() => viewerCounts(follow).length === 3, "follow sees resume leave");

  const fresh = await open(port);
  fresh.send({ type: "subscribe", chatId, afterSeq: null });
  await until(fresh, (frame) => frame.type === "snapshot");
  fresh.send({ type: "subscribe", chatId: "chat_nosuch", afterSeq: null });
  await until(fresh, (frame) => frame.type === "subscribe.refused");
  await waitFor(() => viewerCounts(fresh).length === 1, "fresh's viewer count");
  await waitFor(() => viewerCounts(follow).length === 4, "follow sees fresh");

  return {
    chatId,
    dir,
    raw: {
      about: "",
      chatId,
      client: [...clientFrames],
      follow: [...follow.frames],
      resume: { afterSeq, frames: [...resume.frames] },
      fresh: [...fresh.frames],
    },
  };
}

const LANE_ID = /^lane:[A-Za-z0-9_-]+$/u;

/**
 * Replaces each per-run value with a fixed one: the chat id, each lane's
 * viewer id (named by the lane that first shows it), and the temp directory.
 */
function normalise(raw: Recording, chatId: string, dir: string): Recording {
  const dirs = [dir, realpathSync(dir)].sort((a, b) => b.length - a.length);
  const lanes = new Map<string, string>();
  const walk = (value: unknown, lane: string): unknown => {
    if (typeof value === "string") {
      if (value === chatId) return RECORDED_CHAT_ID;
      if (LANE_ID.test(value)) {
        if (!lanes.has(value)) lanes.set(value, `lane:${lane}`);
        return lanes.get(value);
      }
      let out = value;
      for (const path of dirs) out = out.split(path).join("/recorded");
      return out.split(chatId).join(RECORDED_CHAT_ID);
    }
    if (Array.isArray(value)) return value.map((entry) => walk(entry, lane));
    if (value !== null && typeof value === "object") {
      return Object.fromEntries(
        Object.entries(value).map(([key, entry]) => [key, walk(entry, lane)]),
      );
    }
    return value;
  };
  return {
    about:
      "Recorded from the real daemon chat lane and chat session driving the fake ACP agent " +
      "(packages/daemon/src/server/chat-lane-recording.test.ts); " +
      RERECORD +
      ".",
    chatId: RECORDED_CHAT_ID,
    client: walk(raw.client, "follow") as unknown[],
    follow: walk(raw.follow, "follow") as ChatLaneServerFrame[],
    resume: {
      afterSeq: raw.resume.afterSeq,
      frames: walk(raw.resume.frames, "resume") as ChatLaneServerFrame[],
    },
    fresh: walk(raw.fresh, "fresh") as ChatLaneServerFrame[],
  };
}

/** The logged events a lane saw: event frames with a seq, catch-up events, snapshot items. */
function loggedView(frames: readonly ChatLaneServerFrame[]): unknown[] {
  return frames.flatMap((frame): unknown[] => {
    if (frame.type === "snapshot") return [{ snapshot: frame.snapshot }];
    if (frame.type === "catchup") return frame.events.map((event: ChatLoggedEvent) => event);
    if (frame.type === "event" && "seq" in frame.event) return [frame.event];
    return [];
  });
}

function only<T extends ChatLaneServerFrame["type"]>(
  frames: readonly ChatLaneServerFrame[],
  type: T,
): Array<Extract<ChatLaneServerFrame, { type: T }>> {
  return frames.filter(
    (frame): frame is Extract<ChatLaneServerFrame, { type: T }> => frame.type === type,
  );
}

describe("chat lane recording (#894)", () => {
  it(
    RECORD ? "records the lane fixture" : "matches the recorded lane fixture",
    async () => {
      const { raw, chatId, dir } = await runScenario();
      const recording = normalise(raw, chatId, dir);
      if (RECORD) {
        writeFileSync(RECORDED, `${JSON.stringify(recording, null, 2)}\n`);
        // The repo's prettier CLI (a root dev dependency), so the format check leaves the file
        // alone. Node resolution, not vitest's: the test config adds the browser condition.
        const prettierPackage = createRequire(import.meta.url).resolve("prettier/package.json");
        execFileSync(
          process.execPath,
          [join(dirname(prettierPackage), "bin/prettier.cjs"), "--write", RECORDED],
          {
            stdio: "ignore",
          },
        );
        return;
      }
      const committed = JSON.parse(readFileSync(RECORDED, "utf8")) as Recording;
      const say = (what: string) => `${what}: not what chat-lane-recorded.json holds; ${RERECORD}`;
      expect(recording.client, say("the client frames")).toEqual(committed.client);
      expect(loggedView(recording.follow), say("follow's logged events")).toEqual(
        loggedView(committed.follow),
      );
      expect(
        [...only(recording.follow, "result"), ...only(recording.follow, "refused")],
        say("follow's command answers"),
      ).toEqual([...only(committed.follow, "result"), ...only(committed.follow, "refused")]);
      expect(recording.resume.afterSeq, say("the resume seq")).toBe(committed.resume.afterSeq);
      expect(only(recording.resume.frames, "catchup"), say("the resume catch-up")).toEqual(
        only(committed.resume.frames, "catchup"),
      );
      expect(only(recording.fresh, "snapshot"), say("the fresh snapshot")).toEqual(
        only(committed.fresh, "snapshot"),
      );
      expect(only(recording.fresh, "subscribe.refused"), say("the fresh refusal")).toEqual(
        only(committed.fresh, "subscribe.refused"),
      );
    },
    30_000,
  );
});
