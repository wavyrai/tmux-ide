import { describe, expect, it } from "vitest";
import {
  ChatSnapshotSchemaZ,
  type ChatItem,
  type ChatSnapshot,
  type ChatStatus,
} from "@tmux-ide/contracts";
import { boundItemForWire, wireSnapshotText } from "./chat-lane-snapshot.ts";

const status: ChatStatus = {
  phase: "idle",
  harness: "claude-code",
  title: { text: "New chat", source: "default" },
  login: null,
  lastStopReason: null,
  mode: null,
  usage: null,
};
const base = (n: number) => ({ id: `i${n}` as ChatItem["id"], revision: 1, seq: n, turn: 1 });
const MAX = 10;

describe("lane snapshot item bounds", () => {
  it("leaves an item within the bound as it is, with no mark", () => {
    const item: ChatItem = { ...base(1), type: "agent_text", text: "0123456789" };
    expect(boundItemForWire(item, MAX)).toBe(item);
  });

  it("cuts every long text field to its head and marks the item", () => {
    const long = "x".repeat(25);
    const cases: ChatItem[] = [
      { ...base(1), type: "user", text: long, clientMsgId: null, by: "lane:a" },
      { ...base(2), type: "agent_text", text: long },
      { ...base(3), type: "thought", text: long },
      { ...base(4), type: "notice", text: long },
      { ...base(5), type: "error", text: long },
    ];
    for (const item of cases) {
      expect(boundItemForWire(item, MAX)).toMatchObject({
        text: "x".repeat(MAX),
        truncated: true,
        originalLength: 25,
      });
    }
  });

  it("bounds a tool's output, its diffs and its input, and a permission's detail", () => {
    const tool: ChatItem = {
      ...base(6),
      type: "tool",
      toolCallId: "t",
      kind: "edit",
      title: "Edit",
      status: "completed",
      input: { command: "y".repeat(40) },
      output: "o".repeat(40),
      diff: [{ path: "a.ts", oldText: "p".repeat(40), newText: "n".repeat(40) }],
    };
    expect(boundItemForWire(tool, MAX)).toMatchObject({
      input: null,
      output: "o".repeat(MAX),
      diff: [{ path: "a.ts", oldText: "p".repeat(MAX), newText: "n".repeat(MAX) }],
      truncated: true,
      // The input's JSON, the output and both diff texts, as they were.
      originalLength: JSON.stringify(tool.input).length + 40 + 40 + 40,
    });
    // Only the fields that were cut count toward the original size.
    const onlyOutput = {
      ...tool,
      input: { a: 1 },
      diff: [{ path: "b.ts", oldText: null, newText: "short" }],
    };
    expect(boundItemForWire(onlyOutput, MAX)).toMatchObject({
      input: { a: 1 },
      diff: [{ path: "b.ts", oldText: null, newText: "short" }],
      originalLength: 40,
    });
    const smallInput = { ...tool, input: { a: 1 }, output: "", diff: [] };
    expect(boundItemForWire(smallInput, MAX)).toBe(smallInput);
    const permission: ChatItem = {
      ...base(7),
      type: "permission",
      key: "p1" as Extract<ChatItem, { type: "permission" }>["key"],
      toolCallId: null,
      title: "Run",
      detail: "d".repeat(40),
      options: [],
      state: { status: "pending" },
    };
    expect(boundItemForWire(permission, MAX)).toMatchObject({
      detail: "d".repeat(MAX),
      truncated: true,
      originalLength: 40,
    });
  });

  it("cuts a tool whose only long field is a diff side", () => {
    const edit: ChatItem = {
      ...base(8),
      type: "tool",
      toolCallId: "t",
      kind: "edit",
      title: "Edit",
      status: "completed",
      input: null,
      output: "ok",
      diff: [{ path: "big.ts", oldText: "o".repeat(40), newText: "short" }],
    };
    expect(boundItemForWire(edit, MAX)).toMatchObject({
      output: "ok",
      diff: [{ path: "big.ts", oldText: "o".repeat(MAX), newText: "short" }],
      truncated: true,
      originalLength: 40,
    });
  });

  it("cuts long titles, option names and plan entries too", () => {
    const tool: ChatItem = {
      ...base(9),
      type: "tool",
      toolCallId: "t",
      kind: "execute",
      title: "t".repeat(30),
      status: "pending",
      input: null,
      output: "",
      diff: [],
    };
    expect(boundItemForWire(tool, MAX)).toMatchObject({
      title: "t".repeat(MAX),
      truncated: true,
      originalLength: 30,
    });
    const permission: ChatItem = {
      ...base(10),
      type: "permission",
      key: "p2" as Extract<ChatItem, { type: "permission" }>["key"],
      toolCallId: null,
      title: "T".repeat(20),
      detail: "",
      options: [{ optionId: "a", name: "n".repeat(15), kind: "allow_once" }],
      state: { status: "pending" },
    };
    expect(boundItemForWire(permission, MAX)).toMatchObject({
      title: "T".repeat(MAX),
      options: [{ optionId: "a", name: "n".repeat(MAX), kind: "allow_once" }],
      truncated: true,
      originalLength: 35,
    });
    const plan: ChatItem = {
      ...base(11),
      type: "plan",
      entries: [{ content: "e".repeat(50), status: "pending" }, { content: "fine" }],
    };
    expect(boundItemForWire(plan, MAX)).toMatchObject({
      entries: [{ content: "e".repeat(MAX), status: "pending" }, { content: "fine" }],
      truncated: true,
      originalLength: 50,
    });
  });

  it("keeps the start of messages, diffs and permission detail", () => {
    const abc = "abcdefghijklmnopqrstuvwxyz";
    const message: ChatItem = { ...base(12), type: "agent_text", text: abc };
    expect(boundItemForWire(message, MAX)).toMatchObject({ text: "abcdefghij" });
    const edit: ChatItem = {
      ...base(13),
      type: "tool",
      toolCallId: "t",
      kind: "edit",
      title: "Edit",
      status: "completed",
      input: null,
      output: "",
      diff: [{ path: "a.ts", oldText: abc, newText: abc }],
    };
    expect(boundItemForWire(edit, MAX)).toMatchObject({
      diff: [{ path: "a.ts", oldText: "abcdefghij", newText: "abcdefghij" }],
    });
    const permission: ChatItem = {
      ...base(14),
      type: "permission",
      key: "p3" as Extract<ChatItem, { type: "permission" }>["key"],
      toolCallId: null,
      title: "Run",
      detail: abc,
      options: [],
      state: { status: "pending" },
    };
    expect(boundItemForWire(permission, MAX)).toMatchObject({ detail: "abcdefghij" });
  });

  it("keeps the end of tool output, cut just after a newline", () => {
    const tool = (output: string): ChatItem => ({
      ...base(15),
      type: "tool",
      toolCallId: "t",
      kind: "execute",
      title: "Run",
      status: "failed",
      input: null,
      output,
      diff: [],
    });
    // The cut lands on a newline and starts on the line after it, whole.
    const output = "line one\nwarn \u001b[31mx\nError: 42";
    expect(boundItemForWire(tool(output), MAX)).toMatchObject({
      output: "Error: 42",
      truncated: true,
      originalLength: output.length,
    });
    // The last 10 characters start inside an escape sequence ("m" of "\u001b[31m");
    // the cut moves forward to the next line instead.
    expect(boundItemForWire(tool("0123456789\u001b[31mfail\ndone"), MAX)).toMatchObject({
      output: "done",
    });
    // With no newline in reach it keeps exactly the last 10 characters.
    expect(boundItemForWire(tool("abcdefghijklmnopqrstuvwxyz"), MAX)).toMatchObject({
      output: "qrstuvwxyz",
    });
    // A newline as the very last character is not a place to cut to.
    expect(boundItemForWire(tool("abcdefghijklmnopqrstuvwxy\n"), MAX)).toMatchObject({
      output: "qrstuvwxy\n",
    });
    // It never starts inside a surrogate pair.
    expect(boundItemForWire(tool(`abc😀${"z".repeat(9)}`), MAX)).toMatchObject({
      output: "z".repeat(9),
    });
  });

  it("bounds a tool call id", () => {
    const tool: ChatItem = {
      ...base(16),
      type: "tool",
      toolCallId: "c".repeat(30),
      kind: "other",
      title: "x",
      status: "pending",
      input: null,
      output: "",
      diff: [],
    };
    expect(boundItemForWire(tool, MAX)).toMatchObject({
      toolCallId: "c".repeat(MAX),
      truncated: true,
      originalLength: 30,
    });
  });

  it("does not split a surrogate pair at the cut", () => {
    const item: ChatItem = { ...base(1), type: "agent_text", text: `${"a".repeat(MAX - 1)}😀tail` };
    const cut = boundItemForWire(item, MAX);
    expect(cut.type === "agent_text" && cut.text).toBe("a".repeat(MAX - 1));
  });

  it("writes a snapshot the contract accepts, bounded in items and in bytes", () => {
    const items: ChatItem[] = Array.from({ length: 20 }, (_, index) => ({
      ...base(index + 1),
      type: "agent_text" as const,
      text: "z".repeat(500),
    }));
    const snapshot: ChatSnapshot = {
      version: 1,
      chatId: "chat_snap" as ChatSnapshot["chatId"],
      seq: 20,
      status,
      items,
      omittedItems: 0,
    };
    const text = wireSnapshotText(snapshot, { byteCap: 2000, itemTextMax: 100 });
    const parsed = ChatSnapshotSchemaZ.parse(JSON.parse(text));
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(2000);
    expect(parsed.items.every((item) => item.truncated === true)).toBe(true);
    expect(parsed.items.length + parsed.omittedItems).toBe(20);
    expect(parsed.items.at(-1)?.id).toBe("i20");
    // The session's own snapshot is untouched.
    expect(snapshot.items[0]).toEqual({ ...base(1), type: "agent_text", text: "z".repeat(500) });
  });
});
