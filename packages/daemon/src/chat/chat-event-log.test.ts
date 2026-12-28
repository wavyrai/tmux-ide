import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadChatFromDisk, serializeSnapshot } from "./chat-event-log.js";
import type { ChatId, ChatItem, ChatItemId, ChatSnapshot, ChatStatus } from "./chat-model.js";

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

const STATUS: ChatStatus = {
  phase: "idle",
  harness: "claude-code",
  title: { text: "New chat", source: "default" },
  login: null,
  lastStopReason: null,
  mode: null,
  usage: null,
};

function chatDir(): { root: string; chatId: ChatId; write: (text: string) => void } {
  const root = mkdtempSync(join(tmpdir(), "chat-891-log-"));
  dirs.push(root);
  const chatId = "chat_test" as ChatId;
  mkdirSync(join(root, chatId));
  return { root, chatId, write: (text) => writeFileSync(join(root, chatId, "events.jsonl"), text) };
}

const state = (seq: number, phase: ChatStatus["phase"]) =>
  JSON.stringify({ seq, type: "chat.state", status: { ...STATUS, phase } });

describe("loadChatFromDisk", () => {
  it("stops at a seq gap", () => {
    const { root, chatId, write } = chatDir();
    write(`${state(1, "idle")}\n${state(2, "running")}\n${state(4, "failed")}\n`);
    const loaded = loadChatFromDisk({ root, chatId });
    expect(loaded.seq).toBe(2);
    expect(loaded.status?.phase).toBe("running");
  });

  it("loads up to a torn last line", () => {
    const { root, chatId, write } = chatDir();
    write(`${state(1, "idle")}\n{"seq":2,"ty`);
    const loaded = loadChatFromDisk({ root, chatId });
    expect(loaded.seq).toBe(1);
    expect(loaded.status?.phase).toBe("idle");
  });

  it("reads on behind a line that can't be read, also an event stuck to half of one", () => {
    const { root, chatId, write } = chatDir();
    const half = state(2, "failed").slice(0, 20);
    write(`${state(1, "idle")}\n${half}${state(2, "running")}\n${half}\n${state(3, "stopped")}\n`);
    const loaded = loadChatFromDisk({ root, chatId });
    expect(loaded.seq).toBe(3);
    expect(loaded.status?.phase).toBe("stopped");
  });

  it("follows the last daemon where an earlier one could not read all of the log", () => {
    const { root, chatId, write } = chatDir();
    // The first got to 4; the second read up to 1 and went on from there.
    write(
      [
        ...[state(1, "idle"), state(2, "failed"), state(3, "failed"), state(4, "failed")],
        ...[state(2, "running"), state(3, "waiting")],
        "",
      ].join("\n"),
    );
    const loaded = loadChatFromDisk({ root, chatId });
    expect(loaded.seq).toBe(3);
    expect(loaded.status?.phase).toBe("waiting");
  });
});

describe("serializeSnapshot", () => {
  it("drops the oldest items to fit the cap and counts them", () => {
    const items: ChatItem[] = Array.from({ length: 50 }, (_, index) => ({
      id: `i${index}` as ChatItemId,
      revision: 1,
      seq: index + 1,
      turn: 1,
      type: "agent_text",
      text: "x".repeat(100),
    }));
    const snapshot: ChatSnapshot = {
      version: 1,
      chatId: "chat_test" as ChatId,
      seq: 50,
      status: STATUS,
      items,
      omittedItems: 0,
    };
    const text = serializeSnapshot(snapshot, 2000);
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(2000);
    const parsed = JSON.parse(text) as ChatSnapshot;
    expect(parsed.omittedItems).toBe(50 - parsed.items.length);
    expect(parsed.items.length).toBeGreaterThan(0);
    expect(parsed.items.at(-1)!.id).toBe("i49");
    expect(serializeSnapshot(snapshot, 1024 * 1024)).toBe(JSON.stringify(snapshot));
  });
});
