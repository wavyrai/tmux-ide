import { once } from "node:events";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocket } from "ws";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import {
  CHAT_LANE_PATH,
  CHAT_LANE_SUBPROTOCOL,
  ChatLaneServerFrameSchemaZ,
  type ChatLaneServerFrame,
} from "@tmux-ide/contracts";
import { attachChatLane } from "../server/chat-lane-upgrade.ts";
import { createFixtureReaper } from "./__fixtures__/fixture-reaper.js";
import { createChatSession, type ChatSession } from "./chat-session.js";
import { readChatKey, startChatViewerSocket } from "./chat-viewer-socket.js";

/**
 * The placeholder's socket and S2's chat lane are two doors to one
 * ChatSession (#893). Neither has its own permission logic, so a permission
 * answered through one is refused through the other.
 */

const FIXTURE = fileURLToPath(new URL("./__fixtures__/fake-acp-agent.mjs", import.meta.url));
const OWNER = "owner-token";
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

async function until<T>(read: () => T | undefined, what: string, timeoutMs = 5000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const found = read();
    if (found !== undefined) return found;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function bothDoors(): Promise<{
  folder: string;
  session: ChatSession;
  socket: { send(frame: unknown): void; frames: Array<Record<string, unknown>> };
  lane: { send(frame: unknown): void; frames: ChatLaneServerFrame[] };
}> {
  const dir = mkdtempSync(join(tmpdir(), "cvl-"));
  const root = join(dir, "chats");
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const logFile = join(dir, "agent.jsonl");
  writeFileSync(logFile, "");
  const session = createChatSession({
    harness: "claude-code",
    cwd: dir,
    root,
    launch: {
      command: process.execPath,
      args: [FIXTURE],
      env: { ...process.env, ...reaper.env, FAKE_ACP_LOG: logFile },
    },
    timings: { closeGraceMs: 200, termGraceMs: 200 },
    savingRetryMs: 20,
  });
  cleanups.push(async () => {
    await Promise.race([session.forceStop(), new Promise((resolve) => setTimeout(resolve, 2000))]);
  });
  expect(await session.start()).toEqual({ ok: true });
  const chats = { get: (chatId: string) => (chatId === session.chatId ? session : null) };

  const viewerSocket = await startChatViewerSocket({ path: join(dir, "c.sock"), chats });
  cleanups.push(() => viewerSocket.close());
  const conn: Socket = connect(viewerSocket.path);
  await once(conn, "connect");
  cleanups.push(() => void conn.destroy());
  const socketFrames: Array<Record<string, unknown>> = [];
  let buffered = "";
  conn.setEncoding("utf8");
  conn.on("data", (chunk: string) => {
    buffered += chunk;
    let index;
    while ((index = buffered.indexOf("\n")) >= 0) {
      socketFrames.push(JSON.parse(buffered.slice(0, index)) as Record<string, unknown>);
      buffered = buffered.slice(index + 1);
    }
  });
  const socket = {
    frames: socketFrames,
    send: (frame: unknown) => conn.write(`${JSON.stringify(frame)}\n`),
  };
  socket.send({
    type: "hello",
    version: 1,
    chatId: session.chatId,
    afterSeq: null,
    key: readChatKey(viewerSocket.path),
  });
  await until(() => socketFrames.find((frame) => frame.type === "welcome"), "the welcome");

  const server: Server = createServer();
  const boundary = attachChatLane(server, { ownerToken: OWNER, chats });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        boundary.close();
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  );
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no listener");
  const ws = new WebSocket(
    `ws://127.0.0.1:${address.port}${CHAT_LANE_PATH}`,
    CHAT_LANE_SUBPROTOCOL,
    {
      headers: { Authorization: `Bearer ${OWNER}` },
    },
  );
  cleanups.push(() => ws.terminate());
  const laneFrames: ChatLaneServerFrame[] = [];
  ws.on("message", (data) => {
    laneFrames.push(ChatLaneServerFrameSchemaZ.parse(JSON.parse(String(data))));
  });
  await once(ws, "open");
  const lane = { frames: laneFrames, send: (frame: unknown) => ws.send(JSON.stringify(frame)) };
  lane.send({ type: "hello", version: 1 });
  await until(() => laneFrames.find((frame) => frame.type === "ready"), "the lane's ready");
  return { folder: join(root, session.chatId), session, socket, lane };
}

async function waitingPermission(session: ChatSession, send: () => void): Promise<void> {
  send();
  await until(
    () => (session.status().phase === "waiting" ? true : undefined),
    "the permission request",
  );
}

describe("placeholder socket and chat lane on one chat", () => {
  it("refuses on the lane a permission the placeholder already answered", async () => {
    const { session, socket, lane } = await bothDoors();
    await waitingPermission(session, () =>
      socket.send({ type: "prompt", text: "permission", clientMsgId: "m1" }),
    );
    socket.send({ type: "answer", key: "p1", optionId: "reject" });
    expect(
      await until(() => socket.frames.find((frame) => frame.type === "answer.result"), "answer"),
    ).toEqual({ type: "answer.result", key: "p1", result: { ok: true } });
    lane.send({
      type: "command",
      requestId: "a2",
      chatId: session.chatId,
      command: { type: "answer", key: "p1", optionId: "allow" },
    });
    expect(
      await until(
        () => lane.frames.find((frame) => frame.type === "refused" && frame.requestId === "a2"),
        "the lane's refusal",
      ),
    ).toEqual({ type: "refused", requestId: "a2", reason: "already_answered" });
    const item = session.snapshot().items.find((candidate) => candidate.type === "permission");
    expect(item).toMatchObject({ state: { status: "answered", optionId: "reject" } });
  });

  it("refuses on the placeholder a permission the lane already answered", async () => {
    const { session, socket, lane } = await bothDoors();
    await waitingPermission(session, () =>
      lane.send({
        type: "command",
        requestId: "r0",
        chatId: session.chatId,
        command: { type: "prompt", clientMsgId: "m1", text: "permission" },
      }),
    );
    lane.send({
      type: "command",
      requestId: "a1",
      chatId: session.chatId,
      command: { type: "answer", key: "p1", optionId: "allow" },
    });
    await until(
      () => lane.frames.find((frame) => frame.type === "result" && frame.requestId === "a1"),
      "the lane's answer",
    );
    socket.send({ type: "answer", key: "p1", optionId: "reject" });
    expect(
      await until(() => socket.frames.find((frame) => frame.type === "answer.result"), "answer"),
    ).toEqual({
      type: "answer.result",
      key: "p1",
      result: { ok: false, reason: "already_answered" },
    });
    const item = session.snapshot().items.find((candidate) => candidate.type === "permission");
    expect(item).toMatchObject({ state: { status: "answered", optionId: "allow" } });
  });

  it("tells both that the history isn't saved, once, and when it is again", async () => {
    const { folder, session, socket, lane } = await bothDoors();
    const saving = (frames: ReadonlyArray<Record<string, unknown>>) =>
      frames.filter((frame) => frame.type === "saving" || frame.type === "history.saving");
    const { chatId } = session;
    lane.send({ type: "subscribe", chatId, afterSeq: null });
    await until(() => lane.frames.find((frame) => frame.type === "snapshot"), "the snapshot");
    expect([...saving(socket.frames), ...saving(lane.frames)]).toEqual([]);

    const problem = "not_allowed";
    chmodSync(folder, 0o500);
    try {
      for (const clientMsgId of ["m1", "m2"]) {
        socket.send({ type: "prompt", text: "hello", clientMsgId });
        await until(
          () =>
            socket.frames.find(
              (frame) => frame.type === "prompt.result" && frame.clientMsgId === clientMsgId,
            ),
          "the prompt's answer",
        );
        await until(() => (session.status().phase === "idle" ? true : undefined), "the turn's end");
      }
      await until(() => saving(lane.frames)[0], "the lane's word");
      // A chat opened later gets it after its snapshot; it is no event of the chat.
      lane.send({ type: "unsubscribe", chatId });
      lane.send({ type: "subscribe", chatId, afterSeq: null });
      await until(() => saving(lane.frames)[1], "the word to the later one");
      const kinds = lane.frames.map((frame) => frame.type);
      expect(kinds.lastIndexOf("snapshot")).toBeLessThan(kinds.lastIndexOf("history.saving"));
      expect(kinds.filter((kind) => kind === "snapshot")).toHaveLength(2);
      expect(saving(lane.frames)).toEqual([
        { type: "history.saving", chatId, problem },
        { type: "history.saving", chatId, problem },
      ]);
      expect(saving(socket.frames)).toEqual([{ type: "saving", problem }]);
      expect(JSON.stringify(session.snapshot())).not.toContain("not_allowed");
    } finally {
      chmodSync(folder, 0o700);
    }
    await until(() => saving(lane.frames)[2], "the lane's word that it is over");
    // The contract's schema is strict: these are all the fields the lane sent.
    // Where the folder is stays in the daemon's log: a viewer may be a device
    // that must not learn it.
    const sent = JSON.stringify([...lane.frames, ...socket.frames]);
    expect(sent).toContain("not_allowed");
    expect(sent).not.toContain(dirname(folder));
    expect(saving(lane.frames)[2]).toEqual({ type: "history.saving", chatId, problem: null });
    expect(saving(socket.frames)).toEqual([
      { type: "saving", problem },
      { type: "saving", problem: null },
    ]);
  });
});
