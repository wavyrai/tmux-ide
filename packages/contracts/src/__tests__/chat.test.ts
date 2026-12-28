import { describe, expect, it } from "vitest";
import {
  CHAT_LANE_MAX_CLIENT_FRAME_BYTES,
  CHAT_PROMPT_MAX_CHARS,
  ChatCommandSchemaZ,
  ChatIdSchemaZ,
  ChatLaneCapabilitySchemaZ,
  ChatLaneClientFrameSchemaZ,
  ChatLaneServerFrameSchemaZ,
  ChatLoggedEventSchemaZ,
  ChatPaneBadgeSchemaZ,
  ChatSnapshotSchemaZ,
  type ChatItem,
  type ChatLaneServerFrame,
  type ChatSnapshot,
  type ChatStatus,
} from "../chat.ts";

const chatId = ChatIdSchemaZ.parse("chat_AbC-12_x");
const status: ChatStatus = {
  phase: "waiting",
  harness: "claude-code",
  title: { text: "New chat", source: "default" },
  login: { kind: "subscription", plan: "max", label: "Claude Max subscription" },
  lastStopReason: null,
  mode: "default",
  usage: { used: 1200, size: 200000 },
};

const base = (n: number) => ({
  id: `i${n}` as ChatItem["id"],
  revision: 1,
  seq: n + 1,
  turn: 1,
});

/** One of every item type, so a new type must be added here on purpose. */
const items: ChatItem[] = [
  { ...base(1), type: "user", text: "fix it", clientMsgId: "m-1", by: "lane:abc" },
  { ...base(2), type: "thought", text: "thinking" },
  { ...base(3), type: "agent_text", text: "**done**" },
  {
    ...base(4),
    type: "tool",
    toolCallId: "t1",
    kind: "edit",
    title: "Edit a.ts",
    status: "completed",
    input: { path: "a.ts", nested: [1, null, "x"] },
    output: "ok",
    diff: [{ path: "a.ts", oldText: null, newText: "x" }],
  },
  {
    ...base(5),
    type: "permission",
    key: "p1" as Extract<ChatItem, { type: "permission" }>["key"],
    toolCallId: "t1",
    title: "Run rm",
    detail: "rm -rf build",
    options: [
      { optionId: "allow", name: "Allow", kind: "allow_once" },
      { optionId: "deny", name: "Deny", kind: "reject_once" },
    ],
    state: { status: "answered", optionId: "deny", by: "lane:def" },
  },
  { ...base(6), type: "plan", entries: [{ content: "step", status: "pending" }] },
  { ...base(7), type: "notice", text: "Daemon restarted: the turn was interrupted" },
  { ...base(8), type: "error", text: "The agent exited with code 3." },
];

const snapshot: ChatSnapshot = {
  version: 1,
  chatId,
  seq: 9,
  status,
  items,
  omittedItems: 2,
};

const serverFrames: ChatLaneServerFrame[] = [
  { type: "ready", version: 1, features: ["subscribe", "commands"] },
  { type: "snapshot", chatId, snapshot },
  {
    type: "catchup",
    chatId,
    afterSeq: 7,
    events: [
      { seq: 8, type: "item.append", id: "i3" as ChatItem["id"], revision: 2, text: " more" },
      { seq: 9, type: "chat.state", status },
    ],
  },
  { type: "event", chatId, event: { seq: 10, type: "item.upsert", item: items[0]! } },
  { type: "event", chatId, event: { type: "viewer.count", count: 2 } },
  { type: "history.saving", chatId, problem: "disk_full" },
  { type: "history.saving", chatId, problem: null },
  { type: "subscribe.refused", chatId, reason: "unknown_chat" },
  { type: "result", requestId: "r1", turn: 3 },
  { type: "result", requestId: "r2" },
  { type: "refused", requestId: "r3", reason: "already_answered" },
];

/** JSON out and back, as the wire does it. */
const wire = (value: unknown): unknown => JSON.parse(JSON.stringify(value));

describe("chat contract round-trips", () => {
  it("keeps every item type and every server frame through JSON", () => {
    expect(new Set(items.map((item) => item.type)).size).toBe(8);
    for (const frame of serverFrames) {
      expect(ChatLaneServerFrameSchemaZ.parse(wire(frame))).toEqual(frame);
    }
    expect(ChatSnapshotSchemaZ.parse(wire(snapshot))).toEqual(snapshot);
  });

  it("keeps an item's truncated mark, and only as true", () => {
    const cut = { ...items[2]!, truncated: true as const, originalLength: 90_000 };
    expect(ChatSnapshotSchemaZ.parse(wire({ ...snapshot, items: [cut] })).items[0]).toEqual(cut);
    expect(
      ChatSnapshotSchemaZ.safeParse(
        wire({ ...snapshot, items: [{ ...items[2]!, truncated: false }] }),
      ).success,
    ).toBe(false);
  });

  it("has no room for a path beside the reason a history isn't saved", () => {
    const frame = { type: "history.saving", chatId, problem: "not_allowed" };
    const accepts = (value: unknown) => ChatLaneServerFrameSchemaZ.safeParse(value).success;
    expect(accepts(frame)).toBe(true);
    expect(accepts({ ...frame, problem: "/home/me/.tmux-ide/chats/chat_a" })).toBe(false);
    expect(accepts({ ...frame, folder: "/home/me/.tmux-ide/chats/chat_a" })).toBe(false);
  });

  it("enumerates exactly the server frame kinds and commands", () => {
    const kinds = ChatLaneServerFrameSchemaZ.options.map((option) => option.shape.type.value);
    expect(kinds.sort()).toEqual([
      "catchup",
      "event",
      "history.saving",
      "ready",
      "refused",
      "result",
      "snapshot",
      "subscribe.refused",
    ]);
    const commands = ChatCommandSchemaZ.options.map((option) => option.shape.type.value);
    expect(commands.sort()).toEqual([
      "answer",
      "cancel",
      "close",
      "forceStop",
      "prompt",
      "resume",
      "setMode",
    ]);
    expect(new Set(serverFrames.map((frame) => frame.type)).size).toBe(kinds.length);
  });

  it("round-trips every client frame and command", () => {
    const commands = [
      { type: "prompt", clientMsgId: "m-2", text: "and steer" },
      { type: "cancel" },
      { type: "answer", key: "p12", optionId: "allow" },
      { type: "setMode", modeId: "plan" },
      { type: "forceStop" },
      { type: "close" },
      { type: "resume" },
    ];
    const frames = [
      { type: "hello", version: 1 },
      { type: "subscribe", chatId, afterSeq: null },
      { type: "subscribe", chatId, afterSeq: 41 },
      { type: "unsubscribe", chatId },
      ...commands.map((command, index) => ({
        type: "command",
        requestId: `r${index}`,
        chatId,
        command,
      })),
    ];
    for (const frame of frames)
      expect(ChatLaneClientFrameSchemaZ.parse(wire(frame))).toEqual(frame);
  });

  it("the capability and the pane badge are strict", () => {
    const capability = { version: 1, path: "/api/v2/chat", features: ["subscribe", "commands"] };
    expect(ChatLaneCapabilitySchemaZ.parse(capability)).toEqual(capability);
    expect(ChatLaneCapabilitySchemaZ.safeParse({ ...capability, path: "/x" }).success).toBe(false);
    expect(ChatPaneBadgeSchemaZ.parse({ chatId, harness: "claude-code" })).toEqual({
      chatId,
      harness: "claude-code",
    });
    expect(ChatPaneBadgeSchemaZ.safeParse({ chatId, harness: "codex" }).success).toBe(false);
    expect(ChatPaneBadgeSchemaZ.safeParse({ chatId, harness: "custom", pid: 1 }).success).toBe(
      false,
    );
  });
});

describe("hostile client frames", () => {
  const ok = { type: "subscribe", chatId, afterSeq: 3 };
  const bad: Array<[string, unknown]> = [
    ["not an object", "subscribe"],
    ["null", null],
    ["array", [ok]],
    ["unknown type", { ...ok, type: "subscribeAll" }],
    ["extra field", { ...ok, viewer: "admin" }],
    ["proto key", JSON.parse('{"type":"unsubscribe","chatId":"chat_a","__proto__":{"x":1}}')],
    ["negative seq", { ...ok, afterSeq: -1 }],
    ["fractional seq", { ...ok, afterSeq: 1.5 }],
    ["unsafe seq", { ...ok, afterSeq: 2 ** 53 }],
    ["string seq", { ...ok, afterSeq: "3" }],
    ["missing afterSeq", { type: "subscribe", chatId }],
    ["path in chat id", { ...ok, chatId: "chat_../../etc" }],
    ["wrong chat prefix", { ...ok, chatId: "session_1" }],
    ["long chat id", { ...ok, chatId: `chat_${"a".repeat(65)}` }],
    ["newline in chat id", { ...ok, chatId: "chat_a\n" }],
    ["future hello", { type: "hello", version: 2 }],
    ["hello with extra field", { type: "hello", version: 1, admin: true }],
    [
      "command frame with extra field",
      { type: "command", requestId: "r", chatId, command: { type: "cancel" }, viewer: "x" },
    ],
    [
      "answer with an overlong option id",
      {
        type: "command",
        requestId: "r",
        chatId,
        command: { type: "answer", key: "p1", optionId: "o".repeat(257) },
      },
    ],
    [
      "command with extra field",
      { type: "command", requestId: "r", chatId, command: { type: "cancel", force: true } },
    ],
    [
      "empty prompt",
      {
        type: "command",
        requestId: "r",
        chatId,
        command: { type: "prompt", clientMsgId: "m", text: "" },
      },
    ],
    [
      "oversized prompt",
      {
        type: "command",
        requestId: "r",
        chatId,
        command: { type: "prompt", clientMsgId: "m", text: "x".repeat(CHAT_PROMPT_MAX_CHARS + 1) },
      },
    ],
    [
      "bad permission key",
      {
        type: "command",
        requestId: "r",
        chatId,
        command: { type: "answer", key: "p0", optionId: "a" },
      },
    ],
    ["bad request id", { type: "command", requestId: "r 1", chatId, command: { type: "cancel" } }],
    [
      "long request id",
      { type: "command", requestId: "r".repeat(65), chatId, command: { type: "cancel" } },
    ],
  ];
  for (const [name, frame] of bad) {
    it(`refuses ${name}`, () => {
      expect(ChatLaneClientFrameSchemaZ.safeParse(frame).success).toBe(false);
    });
  }

  it("accepts the longest prompt and keeps the frame cap above it", () => {
    const frame = {
      type: "command",
      requestId: "r",
      chatId,
      command: { type: "prompt", clientMsgId: "m", text: "x".repeat(CHAT_PROMPT_MAX_CHARS) },
    };
    expect(ChatLaneClientFrameSchemaZ.safeParse(frame).success).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(frame))).toBeLessThan(CHAT_LANE_MAX_CLIENT_FRAME_BYTES);
  });
});

describe("logged events", () => {
  it("refuses an append to a malformed id and an event without seq", () => {
    expect(
      ChatLoggedEventSchemaZ.safeParse({
        seq: 2,
        type: "item.append",
        id: "x",
        revision: 1,
        text: "",
      }).success,
    ).toBe(false);
    expect(ChatLoggedEventSchemaZ.safeParse({ type: "chat.state", status }).success).toBe(false);
  });
});
