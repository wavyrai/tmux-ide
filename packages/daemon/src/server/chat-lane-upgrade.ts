import { randomBytes } from "node:crypto";
import type { IncomingMessage, Server } from "node:http";
import type { Socket } from "node:net";
import { WebSocket, WebSocketServer, type RawData } from "ws";
import {
  CHAT_CONTRACT_VERSION,
  CHAT_LANE_FEATURES,
  CHAT_LANE_MAX_CLIENT_FRAME_BYTES,
  CHAT_LANE_MAX_REPLAY_BYTES,
  CHAT_LANE_MAX_REPLAY_EVENTS,
  CHAT_LANE_MAX_SUBSCRIPTIONS,
  CHAT_SNAPSHOT_ITEM_TEXT_MAX_CHARS,
  CHAT_LANE_PATH,
  CHAT_LANE_SUBPROTOCOL,
  ChatLaneClientFrameSchemaZ,
  type ChatCommand,
  type ChatCommandRefusal,
  type ChatId,
  type ChatLaneClientFrame,
  type ChatLaneServerFrame,
  type ChatSnapshot,
} from "@tmux-ide/contracts";
import { SNAPSHOT_BYTE_CAP } from "../chat/chat-event-log.ts";
import { wireSnapshotText } from "./chat-lane-snapshot.ts";
import type { ChatSession } from "../chat/chat-session.ts";
import { CHAT_COMMAND_ACCESS, decisionAllows } from "../command-center/access-decisions.ts";
import type { DeviceGrant } from "../command-center/device-access.ts";
import { ownerBearerMatches } from "../command-center/owner-authority.ts";
import { onUpgrade } from "./upgrade-routes.ts";
import { daemonWebSocketHeartbeat, type WebSocketHeartbeat } from "./websocket-heartbeat.ts";
import { acceptUpgrade } from "../lib/accept-upgrade.ts";

/** Events wait for one viewer up to this much; past it the viewer is closed and resubscribes. */
const MAX_BUFFERED_BYTES = 16 * 1024 * 1024;
const HELLO_TIMEOUT_MS = 5000;
const POLICY = 1008;
const GOING_AWAY = 1001;
const TRY_AGAIN_LATER = 1013;

type CommandOutcome =
  | { readonly ok: true; readonly turn?: number }
  | { readonly ok: false; readonly reason: ChatCommandRefusal };

/**
 * What the lane needs of a chat. `ChatSession` has all of it but `resume`,
 * which S3 adds; until then the lane answers `resume` as unsupported.
 */
export type ChatLaneSession = Pick<
  ChatSession,
  "chatId" | "attach" | "snapshot" | "prompt" | "answer" | "cancel" | "forceStop" | "close"
> & {
  readonly resume?: () => Promise<CommandOutcome>;
};

export interface ChatLaneDirectory {
  get(chatId: ChatId): ChatLaneSession | null;
}

export interface ChatLaneOptions {
  readonly ownerToken: string | null;
  readonly chats: ChatLaneDirectory;
  readonly heartbeat?: WebSocketHeartbeat;
  readonly helloTimeoutMs?: number;
  readonly maxBufferedBytes?: number;
  readonly maxSubscriptions?: number;
  /** The largest snapshot the lane sends; older items are left out and counted. */
  readonly snapshotByteCap?: number;
  /** A resubscribe whose gap holds more events than this gets the snapshot. */
  readonly maxReplayEvents?: number;
  /** A resubscribe whose gap is larger than this, as one frame, gets the snapshot. */
  readonly maxReplayBytes?: number;
  /** Each long text of an item in a snapshot keeps this many characters (`truncated`). */
  readonly itemTextMax?: number;
  /**
   * Whether a waiting subscribe may start, given the lane's send buffer.
   * Defaults to "the buffer is at most maxBufferedBytes"; tests replace it.
   */
  readonly catchUpRoom?: (bufferedAmount: number) => boolean;
}

export interface ChatLaneBoundary {
  close(): void;
  stats(): {
    readonly connections: number;
    readonly subscriptions: number;
    /** Subscribes waiting for room in their lane's send buffer. */
    readonly pending: number;
  };
}

function headerCount(request: IncomingMessage, name: string): number {
  let count = 0;
  for (let index = 0; index < request.rawHeaders.length; index += 2)
    if (request.rawHeaders[index]?.toLowerCase() === name) count += 1;
  return count;
}

function reject(socket: Socket, status: 400 | 403 | 410): void {
  const phrase = status === 400 ? "Bad Request" : status === 403 ? "Forbidden" : "Gone";
  try {
    socket.end(`HTTP/1.1 ${status} ${phrase}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  } catch {
    socket.destroy();
  }
}

function parseFrame(data: RawData, binary: boolean): ChatLaneClientFrame | null {
  if (binary) return null;
  const text = Array.isArray(data)
    ? Buffer.concat(data).toString("utf8")
    : Buffer.from(data as ArrayBuffer).toString("utf8");
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return null;
  }
  const parsed = ChatLaneClientFrameSchemaZ.safeParse(json);
  return parsed.success ? parsed.data : null;
}

async function runCommand(
  session: ChatLaneSession,
  viewer: string,
  command: ChatCommand,
): Promise<CommandOutcome> {
  switch (command.type) {
    case "prompt": {
      const result = await session.prompt({
        viewer,
        text: command.text,
        clientMsgId: command.clientMsgId,
      });
      return result.ok ? { ok: true, turn: result.turn } : result;
    }
    case "cancel":
      return session.cancel();
    case "answer":
      return session.answer({ viewer, key: command.key, optionId: command.optionId });
    case "forceStop":
      await session.forceStop();
      return { ok: true };
    case "close":
      await session.close();
      return { ok: true };
    case "resume":
      return session.resume ? session.resume() : { ok: false, reason: "unsupported" };
    case "setMode":
      return { ok: false, reason: "unsupported" };
    default: {
      const never: never = command;
      return never;
    }
  }
}

/** A waiting subscribe may start while the lane's send buffer holds at most `maxBuffered`. */
export function defaultCatchUpRoom(maxBuffered: number): (bufferedAmount: number) => boolean {
  return (bufferedAmount) => bufferedAmount <= maxBuffered;
}

/**
 * `GET /api/v2/chat`: the chat lane (#892). One owner-authenticated WebSocket
 * per app and machine, on the daemon connection like the bridge. After the
 * hello a viewer subscribes to chats by id and sends commands; each
 * subscription answers with the events after `afterSeq` or a snapshot, then
 * live events. A catch-up past the replay caps is the bounded snapshot. A
 * viewer whose live events overflow its buffer is closed with 1013, never sent
 * a gap: it resubscribes from the last seq it applied.
 */
export function attachChatLane(server: Server, options: ChatLaneOptions): ChatLaneBoundary {
  const heartbeat = options.heartbeat ?? daemonWebSocketHeartbeat();
  const helloTimeoutMs = options.helloTimeoutMs ?? HELLO_TIMEOUT_MS;
  const maxBuffered = options.maxBufferedBytes ?? MAX_BUFFERED_BYTES;
  const maxSubscriptions = options.maxSubscriptions ?? CHAT_LANE_MAX_SUBSCRIPTIONS;
  const snapshotByteCap = options.snapshotByteCap ?? SNAPSHOT_BYTE_CAP;
  const maxReplayEvents = options.maxReplayEvents ?? CHAT_LANE_MAX_REPLAY_EVENTS;
  const maxReplayBytes = options.maxReplayBytes ?? CHAT_LANE_MAX_REPLAY_BYTES;
  const itemTextMax = options.itemTextMax ?? CHAT_SNAPSHOT_ITEM_TEXT_MAX_CHARS;
  const catchUpRoom = options.catchUpRoom ?? defaultCatchUpRoom(maxBuffered);
  const wss = new WebSocketServer({
    noServer: true,
    clientTracking: false,
    perMessageDeflate: false,
    maxPayload: CHAT_LANE_MAX_CLIENT_FRAME_BYTES,
    handleProtocols: (offered) =>
      offered.size === 1 && offered.has(CHAT_LANE_SUBPROTOCOL) ? CHAT_LANE_SUBPROTOCOL : false,
  });
  wss.on("headers", (headers) => heartbeat.advertise(headers));
  const open = new Map<
    WebSocket,
    { subscriptions: Map<ChatId, () => void>; pending: Map<ChatId, number | null> }
  >();
  let closed = false;

  const serve = (ws: WebSocket, device: DeviceGrant | null): void => {
    const viewer = `lane:${randomBytes(6).toString("base64url")}`;
    const subscriptions = new Map<ChatId, () => void>();
    /**
     * Subscribes waiting for the send buffer to drain below the cap, by chat:
     * a later subscribe to the same chat replaces the earlier one, so at most
     * one waits per chat and the lane's whole queue is bounded by the
     * subscription cap. A chat is attached, and its catch-up read, only when
     * its turn comes, so nothing is held while it waits.
     */
    const pending = new Map<ChatId, number | null>();
    open.set(ws, { subscriptions, pending });
    heartbeat.watch(ws, "chat-lane");
    let greeted = false;
    let ended = false;
    const timer = setTimeout(() => shut(POLICY, "hello required"), helloTimeoutMs);
    timer.unref?.();

    const end = (): void => {
      if (ended) return;
      ended = true;
      clearTimeout(timer);
      for (const detach of subscriptions.values()) detach();
      subscriptions.clear();
      pending.clear();
      open.delete(ws);
    };
    const shut = (code: number, reason: string): void => {
      end();
      ws.close(code, reason);
    };
    /**
     * A live event that would push the socket's buffer past the cap closes the
     * viewer with 1013; it resubscribes from its last seq and catches up. The
     * catch-up itself is bounded (a snapshot at most) and never closes it.
     */
    const sendText = (text: string, catchUp = false): void => {
      if (ended || ws.readyState !== WebSocket.OPEN) return;
      if (catchUp) {
        // When it is written out, the next waiting subscribe may go.
        ws.send(text, () => pump());
        return;
      }
      if (ws.bufferedAmount + Buffer.byteLength(text) > maxBuffered) {
        shut(TRY_AGAIN_LATER, "viewer behind; resubscribe");
        return;
      }
      ws.send(text);
    };
    const send = (frame: ChatLaneServerFrame): void => sendText(JSON.stringify(frame));

    const subscribe = (chatId: ChatId, afterSeq: number | null): void => {
      if (options.chats.get(chatId) === null) {
        send({ type: "subscribe.refused", chatId, reason: "unknown_chat" });
        return;
      }
      const known = subscriptions.has(chatId) || pending.has(chatId);
      if (!known && subscriptions.size + pending.size >= maxSubscriptions) {
        send({ type: "subscribe.refused", chatId, reason: "too_many_subscriptions" });
        return;
      }
      const previous = subscriptions.get(chatId);
      subscriptions.delete(chatId);
      previous?.();
      pending.delete(chatId);
      pending.set(chatId, afterSeq);
      pump();
    };

    /** Starts waiting subscribes, oldest first, while the send buffer has room. */
    const pump = (): void => {
      while (!ended && pending.size > 0 && catchUpRoom(ws.bufferedAmount)) {
        const [chatId, afterSeq] = pending.entries().next().value!;
        pending.delete(chatId);
        start(chatId, afterSeq);
      }
    };

    const start = (chatId: ChatId, afterSeq: number | null): void => {
      const session = options.chats.get(chatId);
      if (session === null) {
        send({ type: "subscribe.refused", chatId, reason: "unknown_chat" });
        return;
      }
      // attach() reports the new viewer count before it returns; hold live
      // events until the catch-up has gone out, so every chat starts with it.
      let live = false;
      const held: ChatLaneServerFrame[] = [];
      const attachment = session.attach({
        viewer,
        afterSeq,
        onEvent: (event) => {
          const frame: ChatLaneServerFrame = { type: "event", chatId, event };
          if (live) send(frame);
          else held.push(frame);
        },
        onSaving: (problem) => send({ type: "history.saving", chatId, problem }),
      });
      subscriptions.set(chatId, attachment.detach);
      // Subscribe-then-read: attach() registers this viewer and reads the
      // catch-up in one synchronous step, and its live events are held until
      // the catch-up is out, so none is lost or sent twice.
      const initial = attachment.initial;
      const snapshotText = (snapshot: ChatSnapshot): string =>
        `{"type":"snapshot","chatId":${JSON.stringify(chatId)},"snapshot":${wireSnapshotText(snapshot, { byteCap: snapshotByteCap, itemTextMax })}}`;
      if (initial.kind === "snapshot") {
        // A first open, a cursor from the future, or one older than the ring holds.
        sendText(snapshotText(initial.snapshot), true);
      } else if (initial.events.length > maxReplayEvents) {
        sendText(snapshotText(session.snapshot()), true);
      } else {
        // An idle chat's own cursor gets an empty catch-up.
        const catchup: ChatLaneServerFrame = {
          type: "catchup",
          chatId,
          afterSeq: afterSeq ?? 0,
          events: [...initial.events],
        };
        const text = JSON.stringify(catchup);
        sendText(
          Buffer.byteLength(text) > maxReplayBytes ? snapshotText(session.snapshot()) : text,
          true,
        );
      }
      live = true;
      // Events held during attach go out with the catch-up, under the same rule.
      if (attachment.saving !== null)
        held.push({ type: "history.saving", chatId, problem: attachment.saving });
      for (const frame of held) sendText(JSON.stringify(frame), true);
    };

    const command = (frame: Extract<ChatLaneClientFrame, { type: "command" }>): void => {
      const session = options.chats.get(frame.chatId);
      const allowed =
        device === null || decisionAllows(CHAT_COMMAND_ACCESS[frame.command.type], device.rights);
      const outcome: Promise<CommandOutcome> = !allowed
        ? Promise.resolve({ ok: false, reason: "not_allowed" })
        : session === null
          ? Promise.resolve({ ok: false, reason: "unknown_chat" })
          : runCommand(session, viewer, frame.command);
      void outcome.then(
        (result) =>
          send(
            result.ok
              ? {
                  type: "result",
                  requestId: frame.requestId,
                  ...(result.turn !== undefined && { turn: result.turn }),
                }
              : { type: "refused", requestId: frame.requestId, reason: result.reason },
          ),
        () => send({ type: "refused", requestId: frame.requestId, reason: "agent_gone" }),
      );
    };

    const handleFrame = (data: RawData, binary: boolean): void => {
      // Frames that came in one packet still arrive after the socket is gone.
      if (device?.ended) return;
      const frame = parseFrame(data, binary);
      if (frame === null || greeted !== (frame.type !== "hello")) {
        shut(POLICY, "unexpected frame");
        return;
      }
      switch (frame.type) {
        case "hello":
          greeted = true;
          clearTimeout(timer);
          send({
            type: "ready",
            version: CHAT_CONTRACT_VERSION,
            features: [...CHAT_LANE_FEATURES],
          });
          return;
        case "subscribe":
          subscribe(frame.chatId, frame.afterSeq);
          return;
        case "unsubscribe": {
          const detach = subscriptions.get(frame.chatId);
          subscriptions.delete(frame.chatId);
          pending.delete(frame.chatId);
          detach?.();
          return;
        }
        case "command":
          command(frame);
          return;
        default: {
          const never: never = frame;
          return never;
        }
      }
    };
    ws.on("message", (data, binary) => {
      handleFrame(data, binary);
      // Any frame is a chance for a waiting subscribe whose turn has come.
      pump();
    });
    ws.on("close", end);
    ws.on("error", end);
  };

  const upgrade = (
    request: IncomingMessage,
    socket: Socket,
    head: Buffer,
    device: DeviceGrant | null,
  ): void => {
    const url = request.url ?? "";
    const authorized =
      device !== null ||
      (headerCount(request, "authorization") === 1 &&
        ownerBearerMatches(request.headers.authorization, options.ownerToken));
    if (!authorized) return reject(socket, 403);
    if (closed) return reject(socket, 410);
    if (
      url !== CHAT_LANE_PATH ||
      headerCount(request, "sec-websocket-protocol") !== 1 ||
      request.headers["sec-websocket-protocol"] !== CHAT_LANE_SUBPROTOCOL
    )
      return reject(socket, 400);
    try {
      acceptUpgrade(wss, request, socket, head, (ws) => serve(ws, device));
    } catch {
      socket.destroy();
    }
  };

  const stopListening = onUpgrade(
    server,
    "chat",
    (pathname) => pathname === CHAT_LANE_PATH,
    upgrade,
  );
  return {
    close: () => {
      closed = true;
      stopListening();
      for (const [ws, lane] of [...open]) {
        for (const detach of lane.subscriptions.values()) detach();
        lane.subscriptions.clear();
        lane.pending.clear();
        open.delete(ws);
        ws.close(GOING_AWAY, "daemon-shutdown");
      }
      wss.close();
    },
    stats: () => {
      const lanes = [...open.values()];
      return {
        connections: open.size,
        subscriptions: lanes.reduce((sum, lane) => sum + lane.subscriptions.size, 0),
        pending: lanes.reduce((sum, lane) => sum + lane.pending.size, 0),
      };
    },
  };
}
