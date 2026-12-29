import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request, type Server } from "node:http";
import type { Socket } from "node:net";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocket } from "ws";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import {
  CHAT_LANE_MAX_CLIENT_FRAME_BYTES,
  CHAT_LANE_PATH,
  CHAT_LANE_SUBPROTOCOL,
  ChatLaneServerFrameSchemaZ,
  type ChatId,
  type ChatLaneServerFrame,
  type ChatLoggedEvent,
} from "@tmux-ide/contracts";
import { createFixtureReaper } from "../chat/__fixtures__/fixture-reaper.ts";
import { createChatSession, type ChatSession } from "../chat/chat-session.ts";
import { DeviceAccess } from "../command-center/device-access.ts";
import { admitDeviceUpgrades } from "./upgrade-routes.ts";
import { attachChatLane, defaultCatchUpRoom, type ChatLaneOptions } from "./chat-lane-upgrade.ts";

const OWNER = "owner-token";
const FIXTURE = fileURLToPath(new URL("../chat/__fixtures__/fake-acp-agent.mjs", import.meta.url));

interface Fixture {
  server: Server;
  port: number;
  chats: Map<string, ChatSession>;
  boundary: ReturnType<typeof attachChatLane>;
}

const fixtures: Fixture[] = [];
const sockets: WebSocket[] = [];
const cleanups: Array<() => Promise<void>> = [];
const reaper = createFixtureReaper();

afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.terminate();
  for (const fixture of fixtures.splice(0)) {
    fixture.boundary.close();
    fixture.server.closeAllConnections();
    await new Promise<void>((resolve) => fixture.server.close(() => resolve()));
  }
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

async function fakeChat(options: { eventRing?: number } = {}): Promise<ChatSession> {
  const dir = mkdtempSync(join(tmpdir(), "chat-892-lane-"));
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
    ...(options.eventRing !== undefined && { eventRing: options.eventRing }),
  });
  cleanups.push(async () => {
    await Promise.race([session.forceStop(), new Promise((resolve) => setTimeout(resolve, 2000))]);
    rmSync(dir, { recursive: true, force: true });
  });
  const started = await session.start();
  if (!started.ok) throw new Error(started.reason);
  return session;
}

async function start(
  options: Partial<Omit<ChatLaneOptions, "chats" | "isCurrent">> = {},
): Promise<Fixture> {
  const server = createServer();
  const chats = new Map<string, ChatSession>();
  const boundary = attachChatLane(server, {
    ownerToken: OWNER,
    chats: { get: (chatId) => chats.get(chatId) ?? null },
    ...options,
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no listener");
  const fixture = { server, port: address.port, chats, boundary };
  fixtures.push(fixture);
  return fixture;
}

/** Raw upgrade request: the status line the daemon answers before any WebSocket exists. */
function upgradeStatus(
  port: number,
  headers: Record<string, string | string[]>,
  path = CHAT_LANE_PATH,
): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = request({
      host: "127.0.0.1",
      port,
      path,
      headers: {
        Connection: "Upgrade",
        Upgrade: "websocket",
        "Sec-WebSocket-Version": "13",
        "Sec-WebSocket-Key": Buffer.alloc(16, 1).toString("base64"),
        ...headers,
      },
    });
    req.on("upgrade", (response, socket) => {
      socket.destroy();
      resolve(response.statusCode ?? 0);
    });
    req.on("response", (response) => {
      response.resume();
      resolve(response.statusCode ?? 0);
    });
    req.on("error", reject);
    req.end();
  });
}

interface Lane {
  ws: WebSocket;
  /** Every frame, each checked against the contract on arrival. */
  frames: ChatLaneServerFrame[];
  closed: Promise<{ code: number; reason: string }>;
  send: (frame: unknown) => void;
}

async function open(
  fixture: Fixture,
  options: { hello?: boolean; bearer?: string } = {},
): Promise<Lane> {
  const ws = new WebSocket(
    `ws://127.0.0.1:${fixture.port}${CHAT_LANE_PATH}`,
    CHAT_LANE_SUBPROTOCOL,
    {
      headers: { Authorization: `Bearer ${options.bearer ?? OWNER}` },
    },
  );
  sockets.push(ws);
  const frames: ChatLaneServerFrame[] = [];
  ws.on("message", (data) => {
    frames.push(ChatLaneServerFrameSchemaZ.parse(JSON.parse(String(data))));
  });
  const closed = new Promise<{ code: number; reason: string }>((resolve) =>
    ws.on("close", (code, reason) => resolve({ code, reason: reason.toString() })),
  );
  await once(ws, "open");
  const send = (frame: unknown) => ws.send(JSON.stringify(frame));
  const lane = { ws, frames, closed, send };
  if (options.hello !== false) {
    send({ type: "hello", version: 1 });
    await until(lane, (frame) => frame.type === "ready");
  }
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

/** The logged events a lane saw for one chat, in arrival order. */
function logged(lane: Lane, chatId: string): ChatLoggedEvent[] {
  const events: ChatLoggedEvent[] = [];
  for (const frame of lane.frames) {
    if (frame.chatId !== chatId) continue;
    if (frame.type === "catchup") events.push(...frame.events);
    if (frame.type === "event" && "seq" in frame.event) events.push(frame.event);
  }
  return events;
}

async function command(lane: Lane, chatId: ChatId, requestId: string, body: unknown) {
  lane.send({ type: "command", requestId, chatId, command: body });
  return until(
    lane,
    (frame) =>
      (frame.type === "result" || frame.type === "refused") && frame.requestId === requestId,
  );
}

async function withChat(options: { eventRing?: number } = {}, lane: Partial<ChatLaneOptions> = {}) {
  const fixture = await start(lane);
  const session = await fakeChat(options);
  fixture.chats.set(session.chatId, session);
  return { fixture, session, chatId: session.chatId };
}

/** How many viewers a chat has now, read the way a new viewer learns it. */
function viewerCount(session: ChatSession): number {
  let count = -1;
  session
    .attach({
      viewer: "probe",
      afterSeq: null,
      onEvent: (event) => {
        if (event.type === "viewer.count" && count < 0) count = event.count - 1;
      },
    })
    .detach();
  return count;
}

const good = { Authorization: `Bearer ${OWNER}`, "Sec-WebSocket-Protocol": CHAT_LANE_SUBPROTOCOL };

describe("chat lane: auth before the upgrade", () => {
  it("refuses a wrong, missing or doubled owner token with 403 and no WebSocket", async () => {
    const { port } = await start();
    expect(await upgradeStatus(port, good)).toBe(101);
    expect(await upgradeStatus(port, { ...good, Authorization: "Bearer wrong" })).toBe(403);
    expect(await upgradeStatus(port, { "Sec-WebSocket-Protocol": CHAT_LANE_SUBPROTOCOL })).toBe(
      403,
    );
    expect(
      await upgradeStatus(port, {
        ...good,
        Authorization: [`Bearer ${OWNER}`, `Bearer ${OWNER}`],
      }),
    ).toBe(403);
  });

  it("refuses every upgrade when the daemon has no owner token", async () => {
    const { port } = await start({ ownerToken: null });
    expect(await upgradeStatus(port, good)).toBe(403);
  });

  it("refuses a wrong subprotocol or a query with 400", async () => {
    const fixture = await start();
    expect(await upgradeStatus(fixture.port, { ...good, "Sec-WebSocket-Protocol": "x" })).toBe(400);
    expect(
      await upgradeStatus(fixture.port, {
        ...good,
        "Sec-WebSocket-Protocol": `${CHAT_LANE_SUBPROTOCOL}, x`,
      }),
    ).toBe(400);
    expect(await upgradeStatus(fixture.port, good, `${CHAT_LANE_PATH}?chatId=chat_x`)).toBe(400);
  });
});

describe("chat lane: a device", () => {
  it("carries out nothing more of a packet once the device's rights end", async () => {
    const { fixture, session, chatId } = await withChat();
    const devices = new DeviceAccess();
    const credential = "device-credential-0123456789-0123456789";
    devices.admit({ deviceId: "phone", rights: "full", credential });
    admitDeviceUpgrades(fixture.server, devices);
    const lane = await open(fixture, { bearer: credential });
    const asked: string[] = [];
    const chat = fixture.chats.get.bind(fixture.chats);
    fixture.chats.get = (id) => {
      asked.push(id);
      // While the daemon handles the first command of three.
      devices.setRights("phone", null);
      return chat(id);
    };
    const { _socket: tcp } = lane.ws as unknown as { _socket: Socket };
    tcp.cork();
    for (const requestId of ["r1", "r2", "r3"])
      lane.send({
        type: "command",
        requestId,
        chatId,
        command: { type: "prompt", clientMsgId: requestId, text: requestId },
      });
    tcp.uncork();
    await lane.closed;
    await session.settled();
    expect(asked).toEqual([chatId]);
    const users = session.snapshot().items.filter((item) => item.type === "user");
    expect(users).toHaveLength(1);
  });
});

describe("chat lane: subscribe", () => {
  it("gives a first open the snapshot, then live events", async () => {
    const { fixture, session, chatId } = await withChat();
    const lane = await open(fixture);
    lane.send({ type: "subscribe", chatId, afterSeq: null });
    const first = await until(lane, (frame) => frame.type === "snapshot");
    expect(first).toMatchObject({ chatId, snapshot: { chatId, seq: session.snapshot().seq } });
    const promptResult = await command(lane, chatId, "r1", {
      type: "prompt",
      clientMsgId: "m1",
      text: "stream please",
    });
    expect(promptResult).toEqual({ type: "result", requestId: "r1", turn: 1 });
    await session.settled();
    await until(
      lane,
      (frame) =>
        frame.type === "event" &&
        "seq" in frame.event &&
        frame.event.seq === session.snapshot().seq,
    );
    const seqs = logged(lane, chatId).map((event) => event.seq);
    const from = (first.type === "snapshot" && first.snapshot.seq) || 0;
    expect(seqs).toEqual(Array.from({ length: seqs.length }, (_, index) => from + 1 + index));
  });

  it("sends two subscribers the same events", async () => {
    const { fixture, session, chatId } = await withChat();
    const one = await open(fixture);
    const two = await open(fixture);
    for (const lane of [one, two]) {
      lane.send({ type: "subscribe", chatId, afterSeq: null });
      await until(lane, (frame) => frame.type === "snapshot");
    }
    await command(one, chatId, "r1", { type: "prompt", clientMsgId: "m1", text: "stream" });
    await session.settled();
    const last = session.snapshot().seq;
    for (const lane of [one, two]) {
      await until(
        lane,
        (frame) => frame.type === "event" && "seq" in frame.event && frame.event.seq === last,
      );
    }
    for (const lane of [one, two]) {
      // The catch-up comes before any live event of the chat, the viewer count included.
      expect(lane.frames.find((frame) => frame.type !== "ready")?.type).toBe("snapshot");
    }
    expect(logged(one, chatId).length).toBeGreaterThan(3);
    expect(logged(two, chatId)).toEqual(logged(one, chatId));
    const count = await until(
      two,
      (frame) =>
        frame.type === "event" && frame.event.type === "viewer.count" && frame.event.count === 2,
    );
    expect(count).toBeDefined();
  });

  it("gives a resubscribe from seq N exactly the events after N", async () => {
    const { fixture, session, chatId } = await withChat();
    const lane = await open(fixture);
    await session.prompt({ viewer: "test", text: "stream" });
    await session.settled();
    const total = session.snapshot().seq;
    const n = total - 4;
    lane.send({ type: "subscribe", chatId, afterSeq: n });
    const catchup = await until(lane, (frame) => frame.type === "catchup");
    expect(catchup.type === "catchup" && catchup.afterSeq).toBe(n);
    expect(catchup.type === "catchup" && catchup.events.map((event) => event.seq)).toEqual([
      n + 1,
      n + 2,
      n + 3,
      n + 4,
    ]);
    expect(lane.frames.some((frame) => frame.type === "snapshot")).toBe(false);
  });

  it("gives an up-to-date resubscribe an empty catch-up", async () => {
    const { fixture, session, chatId } = await withChat();
    const lane = await open(fixture);
    lane.send({ type: "subscribe", chatId, afterSeq: session.snapshot().seq });
    const catchup = await until(lane, (frame) => frame.type === "catchup");
    expect(catchup).toMatchObject({ events: [] });
  });

  it("gives a gap over the cap, or a seq from the future, a snapshot", async () => {
    const { fixture, session, chatId } = await withChat({ eventRing: 4 });
    await session.prompt({ viewer: "test", text: "stream" });
    await session.settled();
    const total = session.snapshot().seq;
    expect(total).toBeGreaterThan(6);
    const lane = await open(fixture);
    lane.send({ type: "subscribe", chatId, afterSeq: total - 5 });
    const gap = await until(lane, (frame) => frame.type === "snapshot" || frame.type === "catchup");
    expect(gap).toMatchObject({ type: "snapshot", snapshot: { seq: total } });
    const later = await open(fixture);
    later.send({ type: "subscribe", chatId, afterSeq: total - 4 });
    expect(
      await until(later, (frame) => frame.type === "snapshot" || frame.type === "catchup"),
    ).toMatchObject({
      type: "catchup",
    });
    const future = await open(fixture);
    future.send({ type: "subscribe", chatId, afterSeq: total + 10 });
    expect(
      await until(future, (frame) => frame.type === "snapshot" || frame.type === "catchup"),
    ).toMatchObject({
      type: "snapshot",
    });
  });

  it("caps a snapshot on the wire and counts what it left out", async () => {
    const { fixture, session, chatId } = await withChat({}, { snapshotByteCap: 2048 });
    for (let index = 0; index < 6; index += 1) {
      await session.prompt({ viewer: "test", text: `echo ${"x".repeat(300)} ${index}` });
      await session.settled();
    }
    const lane = await open(fixture);
    lane.send({ type: "subscribe", chatId, afterSeq: null });
    const frame = await until(lane, (candidate) => candidate.type === "snapshot");
    if (frame.type !== "snapshot") throw new Error("no snapshot");
    expect(frame.snapshot.omittedItems).toBeGreaterThan(0);
    expect(frame.snapshot.items.length + frame.snapshot.omittedItems).toBe(
      session.snapshot().items.length,
    );
    expect(Buffer.byteLength(JSON.stringify(frame.snapshot))).toBeLessThanOrEqual(2048);
  });

  it("sends a replay over the byte cap as the snapshot, so a viewer behind can resume", async () => {
    const { fixture, session, chatId } = await withChat(
      {},
      { maxBufferedBytes: 250_000, snapshotByteCap: 200_000, maxReplayBytes: 200_000 },
    );
    const mark = session.snapshot().seq;
    for (let index = 0; index < 3; index += 1) {
      await session.prompt({ viewer: "test", text: `echo ${"x".repeat(90_000)}` });
      await session.settled();
    }
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const lane = await open(fixture);
      lane.send({ type: "subscribe", chatId, afterSeq: mark });
      const outcome = await Promise.race([
        until(lane, (frame) => frame.type === "catchup" || frame.type === "snapshot"),
        lane.closed.then((closed) => closed),
      ]);
      expect(outcome).toMatchObject({
        type: "snapshot",
        snapshot: { seq: session.snapshot().seq },
      });
      if ("type" in outcome && outcome.type === "snapshot") {
        // The long echoes are cut to the item bound, so the snapshot fits.
        expect(outcome.snapshot.items.some((item) => item.truncated === true)).toBe(true);
      }
      lane.ws.terminate();
    }
    // A small gap from the same chat is still a catch-up.
    const near = await open(fixture);
    near.send({ type: "subscribe", chatId, afterSeq: session.snapshot().seq - 1 });
    expect(
      await until(near, (frame) => frame.type === "catchup" || frame.type === "snapshot"),
    ).toMatchObject({ type: "catchup" });
  });

  it("uses the replay byte cap, not the snapshot cap, to choose a snapshot", async () => {
    const { fixture, session, chatId } = await withChat({}, { maxReplayBytes: 2000 });
    const mark = session.snapshot().seq;
    await session.prompt({ viewer: "test", text: `echo ${"b".repeat(3000)}` });
    await session.settled();
    const lane = await open(fixture);
    lane.send({ type: "subscribe", chatId, afterSeq: mark });
    expect(
      await until(lane, (frame) => frame.type === "catchup" || frame.type === "snapshot"),
    ).toMatchObject({ type: "snapshot", snapshot: { seq: session.snapshot().seq } });
  });

  it("sends a replay over the event cap as the snapshot, then live events", async () => {
    const { fixture, session, chatId } = await withChat({}, { maxReplayEvents: 3 });
    await session.prompt({ viewer: "test", text: "stream" });
    await session.settled();
    const total = session.snapshot().seq;
    const exact = await open(fixture);
    exact.send({ type: "subscribe", chatId, afterSeq: total - 3 });
    expect(
      await until(exact, (frame) => frame.type === "catchup" || frame.type === "snapshot"),
    ).toMatchObject({ type: "catchup" });
    const over = await open(fixture);
    over.send({ type: "subscribe", chatId, afterSeq: total - 4 });
    expect(
      await until(over, (frame) => frame.type === "catchup" || frame.type === "snapshot"),
    ).toMatchObject({ type: "snapshot", snapshot: { seq: total } });
    await session.prompt({ viewer: "test", text: "after" });
    await session.settled();
    const last = session.snapshot().seq;
    await until(
      over,
      (frame) => frame.type === "event" && "seq" in frame.event && frame.event.seq === last,
    );
    expect(logged(over, chatId).map((event) => event.seq)).toEqual(
      Array.from({ length: last - total }, (_, index) => total + 1 + index),
    );
  });

  it("loses and repeats no event when it subscribes while a turn is running", async () => {
    const { fixture, session, chatId } = await withChat();
    const mark = session.snapshot().seq;
    await session.prompt({ viewer: "test", text: "hang" });
    const lane = await open(fixture);
    lane.send({ type: "subscribe", chatId, afterSeq: mark });
    await until(lane, (frame) => frame.type === "catchup");
    expect(session.cancel()).toEqual({ ok: true });
    await session.settled();
    const last = session.snapshot().seq;
    await until(
      lane,
      (frame) => frame.type === "event" && "seq" in frame.event && frame.event.seq === last,
    );
    expect(logged(lane, chatId).map((event) => event.seq)).toEqual(
      Array.from({ length: last - mark }, (_, index) => mark + 1 + index),
    );
  });

  it("bounds long item bodies in a snapshot and marks them, and keeps the chat's own copy whole", async () => {
    const { fixture, session, chatId } = await withChat({}, { itemTextMax: 100 });
    const long = `echo ${"q".repeat(500)}`;
    await session.prompt({ viewer: "test", text: long });
    await session.settled();
    const lane = await open(fixture);
    lane.send({ type: "subscribe", chatId, afterSeq: null });
    const frame = await until(lane, (candidate) => candidate.type === "snapshot");
    if (frame.type !== "snapshot") throw new Error("no snapshot");
    const user = frame.snapshot.items.find((item) => item.type === "user");
    expect(user).toMatchObject({ text: long.slice(0, 100), truncated: true });
    const whole = session.snapshot().items.find((item) => item.type === "user");
    expect(whole).toMatchObject({ text: long });
    expect(whole && "truncated" in whole).toBe(false);
  });

  it("keeps the newest item in a capped snapshot, truncated and marked, rather than dropping it", async () => {
    const { fixture, session, chatId } = await withChat({}, { snapshotByteCap: 50_000 });
    await session.prompt({ viewer: "test", text: `echo ${"y".repeat(90_000)}` });
    await session.settled();
    const lane = await open(fixture);
    lane.send({ type: "subscribe", chatId, afterSeq: null });
    const frame = await until(lane, (candidate) => candidate.type === "snapshot");
    if (frame.type !== "snapshot") throw new Error("no snapshot");
    const reply = frame.snapshot.items.find((item) => item.type === "agent_text");
    expect(reply).toMatchObject({ truncated: true });
    // It says how long the reply was, so a view can show "trimmed" with the size.
    const whole = session.snapshot().items.find((item) => item.type === "agent_text");
    expect(whole?.type === "agent_text" && whole.text.length).toBeGreaterThanOrEqual(90_000);
    expect(reply?.originalLength).toBe(whole?.type === "agent_text" ? whole.text.length : -1);
    expect(reply?.type === "agent_text" && reply.text.length).toBe(32 * 1024);
  });

  it("sends live upserts whole, after a snapshot that cut the same kind of item", async () => {
    const { fixture, session, chatId } = await withChat({}, { itemTextMax: 100 });
    const long = `echo ${"r".repeat(500)}`;
    await session.prompt({ viewer: "test", text: long });
    await session.settled();
    const lane = await open(fixture);
    lane.send({ type: "subscribe", chatId, afterSeq: null });
    await until(lane, (frame) => frame.type === "snapshot");
    await session.prompt({ viewer: "test", text: long });
    await session.settled();
    const upsert = await until(
      lane,
      (frame) =>
        frame.type === "event" &&
        frame.event.type === "item.upsert" &&
        frame.event.item.type === "user",
    );
    expect(
      upsert.type === "event" && upsert.event.type === "item.upsert" && upsert.event.item,
    ).toMatchObject({
      text: long,
    });
    expect(
      upsert.type === "event" &&
        upsert.event.type === "item.upsert" &&
        "truncated" in upsert.event.item,
    ).toBe(false);
  });

  it("refuses an unknown chat and keeps the lane open", async () => {
    const { fixture, chatId } = await withChat();
    const lane = await open(fixture);
    lane.send({ type: "subscribe", chatId: "chat_nosuch", afterSeq: null });
    expect(await until(lane, (frame) => frame.type === "subscribe.refused")).toEqual({
      type: "subscribe.refused",
      chatId: "chat_nosuch",
      reason: "unknown_chat",
    });
    lane.send({ type: "subscribe", chatId, afterSeq: null });
    await until(lane, (frame) => frame.type === "snapshot");
  });

  it("stops events after unsubscribe and after the socket closes, and counts viewers down", async () => {
    const { fixture, session, chatId } = await withChat();
    const one = await open(fixture);
    const two = await open(fixture);
    for (const lane of [one, two]) {
      lane.send({ type: "subscribe", chatId, afterSeq: null });
      await until(lane, (frame) => frame.type === "snapshot");
    }
    two.send({ type: "unsubscribe", chatId });
    await until(one, () => fixture.boundary.stats().subscriptions === 1);
    const seen = two.frames.length;
    await session.prompt({ viewer: "test", text: "stream" });
    await session.settled();
    await until(
      one,
      (frame) =>
        frame.type === "event" &&
        "seq" in frame.event &&
        frame.event.seq === session.snapshot().seq,
    );
    expect(two.frames.length).toBe(seen);
    one.ws.close();
    await one.closed;
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(viewerCount(session)).toBe(0);
  });

  it("refuses a subscription past the cap", async () => {
    const { fixture, chatId } = await withChat({}, { maxSubscriptions: 1 });
    const lane = await open(fixture);
    lane.send({ type: "subscribe", chatId, afterSeq: null });
    await until(lane, (frame) => frame.type === "snapshot");
    const second = await fakeChat();
    fixture.chats.set(second.chatId, second);
    lane.send({ type: "subscribe", chatId: second.chatId, afterSeq: null });
    expect(await until(lane, (frame) => frame.type === "subscribe.refused")).toMatchObject({
      reason: "too_many_subscriptions",
    });
    // Resubscribing to a chat it already follows is not a new subscription.
    lane.send({ type: "subscribe", chatId, afterSeq: 1 });
    await until(lane, (frame) => frame.type === "catchup");
    expect(viewerCount(fixture.chats.get(chatId)!)).toBe(1);
  });
});

describe("chat lane: commands", () => {
  it("lets the first answer to a permission win", async () => {
    const { fixture, session, chatId } = await withChat();
    const one = await open(fixture);
    const two = await open(fixture);
    await command(one, chatId, "r0", { type: "prompt", clientMsgId: "m1", text: "permission" });
    await until(one, () => session.status().phase === "waiting");
    const [first, second] = await Promise.all([
      command(one, chatId, "a1", { type: "answer", key: "p1", optionId: "reject" }),
      command(two, chatId, "a2", { type: "answer", key: "p1", optionId: "allow" }),
    ]);
    expect([first, second]).toEqual([
      { type: "result", requestId: "a1" },
      { type: "refused", requestId: "a2", reason: "already_answered" },
    ]);
    const item = session.snapshot().items.find((candidate) => candidate.type === "permission");
    expect(item).toMatchObject({ state: { status: "answered", optionId: "reject" } });
    const user = session.snapshot().items.find((candidate) => candidate.type === "user");
    // Lane one sent the prompt and the winning answer, so both carry its viewer name.
    expect(item?.type === "permission" && item.state.status === "answered" && item.state.by).toBe(
      user?.type === "user" && user.by,
    );
    expect(user?.type === "user" && user.by).toMatch(/^lane:/u);
  });

  it("names each lane as a different viewer", async () => {
    const { fixture, session, chatId } = await withChat();
    const one = await open(fixture);
    const two = await open(fixture);
    await command(one, chatId, "p1", { type: "prompt", clientMsgId: "m1", text: "one" });
    await session.settled();
    await command(two, chatId, "p2", { type: "prompt", clientMsgId: "m2", text: "two" });
    await session.settled();
    const users = session.snapshot().items.filter((item) => item.type === "user");
    expect(users.map((item) => item.type === "user" && item.clientMsgId)).toEqual(["m1", "m2"]);
    const [a, b] = users.map((item) => (item.type === "user" ? item.by : ""));
    expect(a).toMatch(/^lane:/u);
    expect(b).toMatch(/^lane:/u);
    expect(a).not.toBe(b);
  });

  it("a prompt while a permission waits denies it and steers the turn", async () => {
    const { fixture, session, chatId } = await withChat();
    const lane = await open(fixture);
    await command(lane, chatId, "r0", { type: "prompt", clientMsgId: "m1", text: "permission" });
    await until(lane, () => session.status().phase === "waiting");
    const steered = await command(lane, chatId, "r1", {
      type: "prompt",
      clientMsgId: "m2",
      text: "do this instead",
    });
    expect(steered).toEqual({ type: "result", requestId: "r1", turn: 2 });
    const item = session.snapshot().items.find((candidate) => candidate.type === "permission");
    expect(item).toMatchObject({ state: { status: "answered", optionId: "reject" } });
  });

  it("cancels, refuses a cancel while idle, and force stops", async () => {
    const { fixture, session, chatId } = await withChat();
    const lane = await open(fixture);
    expect(await command(lane, chatId, "c0", { type: "cancel" })).toEqual({
      type: "refused",
      requestId: "c0",
      reason: "idle",
    });
    await command(lane, chatId, "r0", { type: "prompt", clientMsgId: "m1", text: "hang" });
    expect(await command(lane, chatId, "c1", { type: "cancel" })).toEqual({
      type: "result",
      requestId: "c1",
    });
    await session.settled();
    expect(session.status()).toMatchObject({ phase: "idle", lastStopReason: "cancelled" });
    expect(await command(lane, chatId, "f1", { type: "forceStop" })).toEqual({
      type: "result",
      requestId: "f1",
    });
    expect(session.status().phase).toBe("stopped");
    expect(
      await command(lane, chatId, "r2", { type: "prompt", clientMsgId: "m2", text: "again" }),
    ).toEqual({ type: "refused", requestId: "r2", reason: "agent_gone" });
  });

  it("closes a chat", async () => {
    const { fixture, session, chatId } = await withChat();
    const lane = await open(fixture);
    expect(await command(lane, chatId, "x1", { type: "close" })).toEqual({
      type: "result",
      requestId: "x1",
    });
    expect(session.status().phase).toBe("stopped");
  });

  it("answers resume on a running chat, setMode as unsupported, and an unknown chat as such", async () => {
    const { fixture, chatId } = await withChat();
    const lane = await open(fixture);
    // #893 gave ChatSession its resume; a chat whose agent runs resumes as a no-op.
    expect(await command(lane, chatId, "u1", { type: "resume" })).toEqual({
      type: "result",
      requestId: "u1",
    });
    expect(await command(lane, chatId, "u2", { type: "setMode", modeId: "plan" })).toMatchObject({
      reason: "unsupported",
    });
    expect(await command(lane, "chat_nosuch" as ChatId, "u3", { type: "cancel" })).toMatchObject({
      reason: "unknown_chat",
    });
  });

  it("calls the session's resume once it has one", async () => {
    const fixture = await start();
    const session = await fakeChat();
    let resumed = 0;
    const withResume = Object.assign(Object.create(session) as ChatSession, {
      resume: async () => {
        resumed += 1;
        return { ok: true as const };
      },
    });
    fixture.chats.set(session.chatId, withResume);
    const lane = await open(fixture);
    expect(await command(lane, session.chatId, "u1", { type: "resume" })).toEqual({
      type: "result",
      requestId: "u1",
    });
    expect(resumed).toBe(1);
  });
});

describe("chat lane: hostile and broken clients", () => {
  it("closes a lane whose first frame is not hello", async () => {
    const { fixture, chatId } = await withChat();
    const lane = await open(fixture, { hello: false });
    lane.send({ type: "subscribe", chatId, afterSeq: null });
    expect((await lane.closed).code).toBe(1008);
    expect(lane.frames).toEqual([]);
  });

  it("keeps a lane that said hello open past the hello timeout", async () => {
    const fixture = await start({ helloTimeoutMs: 50 });
    const lane = await open(fixture);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(lane.ws.readyState).toBe(WebSocket.OPEN);
  });

  it("closes a lane on a binary frame even when it holds a valid frame", async () => {
    const fixture = await start();
    const lane = await open(fixture, { hello: false });
    lane.ws.send(Buffer.from(JSON.stringify({ type: "hello", version: 1 })));
    expect((await lane.closed).code).toBe(1008);
    expect(lane.frames).toEqual([]);
  });

  it("closes a lane that never says hello", async () => {
    const fixture = await start({ helloTimeoutMs: 50 });
    const lane = await open(fixture, { hello: false });
    expect(await lane.closed).toEqual({ code: 1008, reason: "hello required" });
  });

  const hostile: Array<[string, (lane: Lane, chatId: string) => void]> = [
    ["a binary frame", (lane) => lane.ws.send(Buffer.from([1, 2, 3]))],
    ["text that is not JSON", (lane) => lane.ws.send("{not json")],
    ["an unknown frame type", (lane, chatId) => lane.send({ type: "subscribeAll", chatId })],
    [
      "an extra field",
      (lane, chatId) => lane.send({ type: "subscribe", chatId, afterSeq: null, viewer: "admin" }),
    ],
    [
      "a path as chat id",
      (lane) => lane.send({ type: "subscribe", chatId: "chat_../../x", afterSeq: null }),
    ],
    ["a negative seq", (lane, chatId) => lane.send({ type: "subscribe", chatId, afterSeq: -1 })],
    ["a second hello", (lane) => lane.send({ type: "hello", version: 1 })],
    [
      "a prompt over the cap",
      (lane, chatId) =>
        lane.send({
          type: "command",
          requestId: "r",
          chatId,
          command: { type: "prompt", clientMsgId: "m", text: "x".repeat(100_001) },
        }),
    ],
  ];
  for (const [name, act] of hostile) {
    it(`closes the lane on ${name} and leaves the chat untouched`, async () => {
      const { fixture, session, chatId } = await withChat();
      const lane = await open(fixture);
      const seq = session.snapshot().seq;
      act(lane, chatId);
      expect((await lane.closed).code).toBe(1008);
      expect(session.snapshot().seq).toBe(seq);
      expect(fixture.boundary.stats().connections).toBe(0);
    });
  }

  it("closes the lane on a frame over the size cap", async () => {
    const { fixture, chatId } = await withChat();
    const lane = await open(fixture);
    lane.send({
      type: "command",
      requestId: "r",
      chatId,
      command: {
        type: "prompt",
        clientMsgId: "m",
        text: "x".repeat(CHAT_LANE_MAX_CLIENT_FRAME_BYTES),
      },
    });
    expect((await lane.closed).code).toBe(1009);
  });

  it("sends the catch-up whatever the buffer, and closes with 1013 only when live events overflow it", async () => {
    const { fixture, session, chatId } = await withChat({}, { maxBufferedBytes: 64 });
    const lane = await open(fixture);
    lane.send({ type: "subscribe", chatId, afterSeq: null });
    // The snapshot is far over 64 bytes, and still goes out.
    await until(lane, (frame) => frame.type === "snapshot");
    // The viewer count held during attach goes out with it, too.
    await until(lane, (frame) => frame.type === "event" && frame.event.type === "viewer.count");
    expect(lane.ws.readyState).toBe(WebSocket.OPEN);
    await session.prompt({ viewer: "test", text: "stream" });
    expect(await lane.closed).toEqual({ code: 1013, reason: "viewer behind; resubscribe" });
    // Resubscribing from the last applied seq catches up, and is not closed for it.
    await session.settled();
    const again = await open(fixture);
    again.send({ type: "subscribe", chatId, afterSeq: 1 });
    await until(again, (frame) => frame.type === "catchup" || frame.type === "snapshot");
    expect(again.ws.readyState).toBe(WebSocket.OPEN);
  });

  it("keeps at most one waiting subscribe per chat while the send buffer is full", async () => {
    const room = { value: true };
    const { fixture, chatId } = await withChat({}, { catchUpRoom: () => room.value });
    const lane = await open(fixture);
    lane.send({ type: "subscribe", chatId, afterSeq: null });
    await until(lane, (frame) => frame.type === "snapshot");
    // The buffer is full: 30 more asks for the same chat.
    room.value = false;
    for (let index = 0; index < 30; index += 1) {
      lane.send({ type: "subscribe", chatId, afterSeq: null });
    }
    // Frames are handled in order, so after this answer all 30 have been.
    expect(await command(lane, chatId, "c1", { type: "cancel" })).toMatchObject({
      type: "refused",
    });
    // They replaced the live subscription and each other: one waits.
    expect(fixture.boundary.stats()).toMatchObject({ subscriptions: 0, pending: 1 });
    expect(lane.frames.filter((frame) => frame.type === "snapshot")).toHaveLength(1);
    room.value = true;
    // Any frame lets the waiting subscribe start.
    lane.send({ type: "unsubscribe", chatId: "chat_other" });
    await until(lane, () => lane.frames.filter((frame) => frame.type === "snapshot").length === 2);
    expect(await command(lane, chatId, "c2", { type: "cancel" })).toMatchObject({
      type: "refused",
    });
    expect(lane.frames.filter((frame) => frame.type === "snapshot")).toHaveLength(2);
    expect(fixture.boundary.stats()).toMatchObject({ subscriptions: 1, pending: 0 });
    const counts = lane.frames.flatMap((frame) =>
      frame.type === "event" && frame.event.type === "viewer.count" ? [frame.event.count] : [],
    );
    expect(counts.at(-1)).toBe(1);
  });

  it("by default lets a waiting subscribe start only while the send buffer is within the cap", () => {
    const room = defaultCatchUpRoom(100);
    expect([0, 100, 101, 10_000].map(room)).toEqual([true, true, false, false]);
  });

  it("counts waiting subscribes toward the cap, and drops one on unsubscribe", async () => {
    const { fixture, chatId } = await withChat(
      {},
      { catchUpRoom: () => false, maxSubscriptions: 1 },
    );
    const second = await fakeChat();
    fixture.chats.set(second.chatId, second);
    const lane = await open(fixture);
    lane.send({ type: "subscribe", chatId, afterSeq: null });
    lane.send({ type: "subscribe", chatId: second.chatId, afterSeq: null });
    expect(await until(lane, (frame) => frame.type === "subscribe.refused")).toMatchObject({
      chatId: second.chatId,
      reason: "too_many_subscriptions",
    });
    expect(fixture.boundary.stats()).toMatchObject({ subscriptions: 0, pending: 1 });
    lane.send({ type: "unsubscribe", chatId });
    await command(lane, chatId, "c1", { type: "cancel" });
    expect(fixture.boundary.stats()).toMatchObject({ subscriptions: 0, pending: 0 });
    expect(lane.frames.some((frame) => frame.type === "snapshot")).toBe(false);
  });

  it("closes every lane with 1001 when the daemon shuts the lane", async () => {
    const { fixture, chatId } = await withChat();
    const lane = await open(fixture);
    lane.send({ type: "subscribe", chatId, afterSeq: null });
    await until(lane, (frame) => frame.type === "snapshot");
    fixture.boundary.close();
    expect((await lane.closed).code).toBe(1001);
  });
});
