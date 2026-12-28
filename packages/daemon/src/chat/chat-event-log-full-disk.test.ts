import { mkdtempSync, rmSync } from "node:fs";
import type * as Fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { ChatEventLog, loadChatFromDisk } from "./chat-event-log.js";
import type { ChatId, ChatLoggedEvent } from "./chat-model.js";

/** Bytes the disk still takes; the write that crosses it is cut short, the next one fails. */
const disk = vi.hoisted(() => ({ free: Infinity }));
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof Fs>();
  return {
    ...fs,
    writeSync: (fd: number, data: Buffer) => {
      if (disk.free === 0) throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" });
      const written = fs.writeSync(fd, data.subarray(0, Math.min(data.length, disk.free)));
      disk.free -= written;
      return written;
    },
  };
});

const root = mkdtempSync(join(tmpdir(), "chat-full-disk-"));
afterEach(() => rmSync(root, { recursive: true, force: true }));

const event = (seq: number, phase = "idle") =>
  ({ seq, type: "chat.state", status: { phase } }) as unknown as ChatLoggedEvent;

it("writes the events a full disk refused, whole and in order, once there is room", () => {
  const chatId = "chat_full" as ChatId;
  const log = new ChatEventLog(root, chatId);
  const seqOnDisk = () => loadChatFromDisk({ root, chatId }).seq;
  log.append(event(1));
  disk.free = 20;
  log.append(event(2));
  log.append(event(3));
  expect(seqOnDisk()).toBe(1);
  disk.free = Infinity;
  log.append(event(4));
  expect(seqOnDisk()).toBe(4);
  disk.free = 0;
  log.append(event(5));
  // What does not fit in memory either is left out, not cut.
  log.append(event(6, "x".repeat(5 * 1024 * 1024)));
  disk.free = Infinity;
  log.close();
  expect(seqOnDisk()).toBe(5);
});
