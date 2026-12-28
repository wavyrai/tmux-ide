import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import type * as Fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChatEventLog, loadChatFromDisk, readChatMeta } from "./chat-event-log.js";
import type { ChatId, ChatSavingProblem, ChatSnapshot, ChatStatus } from "./chat-model.js";
import { ChatTranscript } from "./chat-transcript.js";

/** A full disk takes `left` more bytes of events, and still makes empty files. */
const disk = vi.hoisted(() => ({ full: false, left: 0 }));
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof Fs>();
  const room = () => {
    if (disk.full) throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" });
  };
  return {
    ...fs,
    writeSync: (fd: number, data: Buffer) => {
      if (!disk.full) return fs.writeSync(fd, data);
      if (disk.left === 0) room();
      const written = fs.writeSync(fd, data.subarray(0, disk.left));
      disk.left -= written;
      return written;
    },
    writeFileSync: (path: string, data: string, options: Fs.WriteFileOptions) => {
      fs.writeFileSync(path, "", options);
      room();
      fs.writeFileSync(path, data, options);
    },
  };
});

const RETRY_MS = 5000;
const MB = 1024 * 1024;
let top: string;
let count = 0;

beforeEach(() => {
  vi.useFakeTimers();
  top = mkdtempSync(join(tmpdir(), "chat-saving-"));
});
afterEach(() => {
  disk.full = false;
  vi.useRealTimers();
  rmSync(top, { recursive: true, force: true });
});

/** A chat as the session keeps it: a transcript that writes to its log. */
function chat() {
  const chatId = `chat_${++count}` as ChatId;
  const root = join(top, "chats", String(count));
  const said: Array<ChatSavingProblem | null> = [];
  const snapshot = (): ChatSnapshot => ({
    version: 1,
    chatId,
    seq: transcript.seq,
    status: transcript.status,
    items: structuredClone([...transcript.items]),
    omittedItems: 0,
  });
  const log = new ChatEventLog(root, chatId, {
    snapshot,
    onSaving: (problem) => said.push(problem),
  });
  const transcript: ChatTranscript = new ChatTranscript(
    { phase: "idle", harness: "claude-code" } as unknown as ChatStatus,
    (event) => log.append(event),
  );
  const meta = {
    version: 1,
    chatId,
    harness: "claude-code",
    cwd: "/w",
    acpSessionId: "s1",
    pane: "%3",
  } as const;
  log.writeMeta(meta);
  return {
    log,
    root,
    said,
    snapshot,
    meta,
    dir: log.dir,
    say: (text: string) => transcript.add(1, { type: "notice", text }),
    rename: (text: string) => transcript.setStatus({ title: { text, source: "agent" } }),
    turnEnds: () => log.writeSnapshot(snapshot()),
    /** What a later daemon finds. */
    reopened: () => loadChatFromDisk({ root, chatId }),
    onDisk: () => readChatMeta({ root, chatId }),
  };
}

/** The whole chat is on disk, as it is in memory. */
function expectWhole(one: ReturnType<typeof chat>): void {
  const { seq, status, items } = one.snapshot();
  expect(one.reopened()).toEqual({ seq, status, items, omittedItems: 0 });
  expect(one.onDisk()).toEqual(one.meta);
}

describe("a full disk", () => {
  it("is said once, and ends by itself once there is room, also in a chat nobody writes in", () => {
    const one = chat();
    one.say("one");
    expect(one.log.saving).toBeNull();
    disk.full = true;
    // Only the snapshot fails here: it must leave nothing on the full disk.
    one.turnEnds();
    expect(readdirSync(one.dir).sort()).toEqual(["events.jsonl", "meta.json"]);
    one.say("two");
    one.say("three");
    one.turnEnds();
    vi.advanceTimersByTime(RETRY_MS * 3);
    expect(one.said).toEqual(["disk_full"]);
    expect(one.log.saving).toBe("disk_full");
    disk.full = false;
    vi.advanceTimersByTime(RETRY_MS);
    expect(one.said).toEqual(["disk_full", null]);
    expectWhole(one);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("is over only when what didn't fit in memory is on disk too", () => {
    const one = chat();
    one.say("one");
    disk.full = true;
    one.say("two");
    // More events than the 4 MB a chat holds back; a snapshot has only the last title.
    for (let i = 0; i < 6; i++) one.rename(`${i}${"x".repeat(MB)}`);
    one.rename("short");
    one.say("three");
    disk.full = false;
    // The next event is written, but the ones left out are still missing.
    one.say("last");
    expect(one.said).toEqual(["disk_full"]);
    expect(one.reopened().seq).toBeLessThan(one.snapshot().seq);
    vi.advanceTimersByTime(RETRY_MS);
    expect(one.said).toEqual(["disk_full", null]);
    expectWhole(one);
    one.say("and on");
    expectWhole(one);
  });

  it("leaves a chat too long for a snapshot as it would have been", () => {
    const [failed, control] = [chat(), chat()];
    for (const one of [failed, control]) {
      disk.full = one === failed;
      for (let i = 0; i < 30; i++) one.say(`${i}${"x".repeat(0.25 * MB)}`);
      disk.full = false;
      vi.advanceTimersByTime(RETRY_MS);
      one.turnEnds();
    }
    expect(failed.said).toEqual(["disk_full", null]);
    expect(control.reopened().omittedItems).toBeGreaterThan(0);
    // Not toEqual: its report of a difference would be megabytes long.
    expect(isDeepStrictEqual(failed.reopened(), control.reopened())).toBe(true);
  });
});

describe("a chat's folder", () => {
  it("is made again with the whole chat when it was deleted, and nothing is said", async () => {
    const one = chat();
    one.say("one");
    one.turnEnds();
    rmSync(one.dir, { recursive: true });
    one.say("two");
    await Promise.resolve();
    expectWhole(one);
    one.say("three");
    expectWhole(one);
    rmSync(one.root, { recursive: true });
    one.turnEnds();
    expectWhole(one);
    expect(one.said).toEqual([]);
  });

  it("is taken up again when another one is in its place", async () => {
    const one = chat();
    one.say("one");
    disk.full = true;
    disk.left = 20;
    // Half of this line goes to the old file, so the rest is of no use in the new one.
    one.say("two");
    disk.full = false;
    rmSync(one.dir, { recursive: true });
    mkdirSync(one.dir);
    writeFileSync(join(one.dir, "events.jsonl"), "");
    one.say("three");
    expect(readFileSync(join(one.dir, "events.jsonl"), "utf8")).toMatch(/^\{"seq":\d+,.*\}\n$/u);
    vi.advanceTimersByTime(RETRY_MS);
    expect(one.said).toEqual(["disk_full", null]);
    expectWhole(one);
  });

  it("is made again when the daemon goes away right after", () => {
    const one = chat();
    rmSync(one.dir, { recursive: true });
    one.say("last words");
    one.log.close();
    expectWhole(one);
  });

  it("is made again when an idle chat's daemon stops", () => {
    const one = chat();
    one.say("one");
    one.turnEnds();
    rmSync(one.dir, { recursive: true });
    one.log.close();
    expectWhole(one);
  });

  it("is made again with the meta of a restored chat, which nothing has written since", async () => {
    const one = chat();
    one.say("one");
    one.log.close();
    const { chatId } = one.meta;
    const again = new ChatEventLog(one.root, chatId, { snapshot: one.snapshot, meta: one.meta });
    rmSync(one.dir, { recursive: true });
    again.append({ seq: 2, type: "chat.state", status: one.snapshot().status });
    await Promise.resolve();
    expect(one.onDisk()).toEqual(one.meta);
    again.close();
  });

  it("is made again when only the chat's meta is written", () => {
    const one = chat();
    one.say("one");
    rmSync(one.dir, { recursive: true });
    one.log.writeMeta(one.meta);
    expect(one.onDisk()).toEqual(one.meta);
    one.log.close();
    expectWhole(one);
  });

  it("gets a chat's meta after closing, but its event file stays closed", () => {
    const one = chat();
    one.log.close();
    const events = join(one.dir, "events.jsonl");
    rmSync(events, { force: true });
    one.log.writeMeta({ ...one.meta, pane: "%4" });
    expect(one.onDisk()?.pane).toBe("%4");
    expect(existsSync(events)).toBe(false);
  });

  it("is said to be gone only while it can't be made again", () => {
    const one = chat();
    one.say("one");
    rmSync(one.root, { recursive: true });
    writeFileSync(one.root, "in the way");
    one.say("two");
    one.say("three");
    vi.advanceTimersByTime(RETRY_MS);
    expect(one.said).toEqual(["folder_gone"]);
    rmSync(one.root);
    vi.advanceTimersByTime(RETRY_MS);
    expect(one.said).toEqual(["folder_gone", null]);
    expectWhole(one);
  });

  it("that can't be written to says so until it can", () => {
    const one = chat();
    one.say("one");
    chmodSync(one.dir, 0o500);
    try {
      one.say("two");
      one.turnEnds();
      expect(one.said).toEqual(["not_allowed"]);
    } finally {
      chmodSync(one.dir, 0o700);
    }
    one.turnEnds();
    expect(one.said).toEqual(["not_allowed", null]);
    expectWhole(one);
  });

  it("stays gone once the chat is closed", () => {
    const one = chat();
    disk.full = true;
    one.say("one");
    one.log.close();
    expect(vi.getTimerCount()).toBe(0);
    rmSync(one.dir, { recursive: true });
    disk.full = false;
    vi.advanceTimersByTime(RETRY_MS * 2);
    one.say("two");
    one.turnEnds();
    expect(existsSync(one.dir)).toBe(false);
  });
});
