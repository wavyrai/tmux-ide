import {
  chmodSync,
  closeSync,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { logger } from "../lib/log.ts";
import {
  applyLoggedEvent,
  type ChatId,
  type ChatItem,
  type ChatLoggedEvent,
  type ChatSavingProblem,
  type ChatSnapshot,
  type ChatStatus,
  type HarnessId,
} from "./chat-model.js";

/**
 * A chat's history on the code machine: `<root>/<chatId>/events.jsonl`, one
 * logged event per line in seq order and never rewritten, plus
 * `snapshot.json`, the folded chat at some seq. Both are 0600 in a 0700
 * directory.
 */

export const EVENTS_FILE = "events.jsonl";
export const SNAPSHOT_FILE = "snapshot.json";
export const META_FILE = "meta.json";
export const SNAPSHOT_BYTE_CAP = 4 * 1024 * 1024;

/** How much a chat holds back while its events can't be written. */
const UNWRITTEN_BYTE_CAP = 4 * 1024 * 1024;

/** How long until saving is tried again: an idle chat writes nothing by itself. */
export const SAVING_RETRY_MS = 5000;

export interface ChatEventLogOptions {
  /** The chat as it is now, to write whole once saving works again. */
  readonly snapshot?: () => ChatSnapshot;
  /** Called on each change of `saving`. */
  readonly onSaving?: (problem: ChatSavingProblem | null) => void;
  /** A restored chat's meta, as it is on disk: a folder made again needs it too. */
  readonly meta?: ChatMeta;
  readonly retryMs?: number;
}

/**
 * Writing the running chat's events and snapshot never throws: a full disk or
 * a removed folder must not end the turn, or the daemon with it. While it
 * fails, `saving` says why. That ends only when a whole snapshot is on disk,
 * which also has the events that were left out.
 */
export class ChatEventLog {
  private fd: number | null = null;
  private closed = false;
  /** Bytes a failed write left; they go first, or a reload would stop at the gap. */
  private unwritten: Buffer = Buffer.alloc(0);
  private problem: ChatSavingProblem | null = null;
  /** The folder was made again, and its snapshot is not in it yet. */
  private bare = false;
  private meta: ChatMeta | null = null;
  private metaOnDisk = true;
  private retry: NodeJS.Timeout | null = null;
  readonly dir: string;

  constructor(
    private readonly root: string,
    chatId: ChatId,
    private readonly options: ChatEventLogOptions = {},
  ) {
    this.dir = join(root, chatId);
    this.meta = options.meta ?? null;
    this.open();
    this.contain("events", () => this.flush());
  }

  /** Why the history can't be saved now; null while it is saved. */
  get saving(): ChatSavingProblem | null {
    return this.problem;
  }

  append(event: ChatLoggedEvent): void {
    if (this.closed) return;
    const line = Buffer.from(`${JSON.stringify(event)}\n`);
    this.contain("events", () => this.ensureFolder());
    // Past the cap this event is left out: the next snapshot still has it.
    if (this.unwritten.length + line.length <= UNWRITTEN_BYTE_CAP || this.unwritten.length === 0)
      this.unwritten = Buffer.concat([this.unwritten, line]);
    if (this.fd !== null) this.contain("events", () => this.flush());
    // Not now: the chat may be halfway through applying this event.
    if (this.bare && this.problem === null) queueMicrotask(() => this.recover());
  }

  writeSnapshot(snapshot: ChatSnapshot, byteCap = SNAPSHOT_BYTE_CAP): void {
    if (this.closed) return;
    const saved = this.contain("snapshot", () => {
      this.ensureFolder();
      this.flush();
      if (!this.metaOnDisk && this.meta !== null) this.putMeta(this.meta);
      this.replace(SNAPSHOT_FILE, serializeSnapshot(snapshot, byteCap));
    });
    if (!saved) return;
    this.bare = false;
    if (this.problem !== null) this.setProblem(null);
  }

  writeMeta(meta: ChatMeta): void {
    this.meta = meta;
    this.metaOnDisk = false;
    // After close the event file stays closed.
    if (!this.closed) this.ensureFolder();
    this.putMeta(meta);
  }

  close(): void {
    if (this.closed) return;
    // An idle chat has not noticed yet that its folder is gone.
    this.contain("events", () => this.ensureFolder());
    this.recover();
    this.contain("events", () => this.flush());
    this.closed = true;
    if (this.retry !== null) clearTimeout(this.retry);
    this.retry = null;
    this.closeFile();
  }

  private open(): void {
    mkdirSync(this.root, { recursive: true, mode: 0o700 });
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    chmodSync(this.dir, 0o700);
    const path = join(this.dir, EVENTS_FILE);
    this.fd = openSync(path, "a+", 0o600);
    chmodSync(path, 0o600);
    // A daemon that stopped on a full disk left half a line: end it first.
    if (endsInsideLine(this.fd))
      this.unwritten = Buffer.concat([Buffer.from("\n"), this.unwritten]);
  }

  private closeFile(): void {
    if (this.fd !== null) closeSync(this.fd);
    this.fd = null;
  }

  /**
   * Makes a deleted folder again. Writing to a deleted file gives no error, so
   * the file at the path is compared with the open one.
   */
  private ensureFolder(): void {
    if (this.fd !== null) {
      const there = statSync(join(this.dir, EVENTS_FILE), { throwIfNoEntry: false });
      const open = fstatSync(this.fd);
      if (there !== undefined && there.ino === open.ino && there.dev === open.dev) return;
      this.closeFile();
      this.bare = true;
      this.metaOnDisk = false;
      // The first of these bytes may be the rest of a line in the lost file.
      this.unwritten = Buffer.alloc(0);
    }
    try {
      this.open();
    } catch (error) {
      this.closeFile();
      throw new FolderGoneError(error);
    }
  }

  private flush(): void {
    while (this.fd !== null && this.unwritten.length > 0)
      this.unwritten = this.unwritten.subarray(writeSync(this.fd, this.unwritten));
  }

  private putMeta(meta: ChatMeta): void {
    this.replace(META_FILE, JSON.stringify(meta));
    this.metaOnDisk = true;
  }

  private replace(file: string, text: string): void {
    const path = join(this.dir, file);
    const temp = `${path}.${process.pid}.tmp`;
    try {
      writeFileSync(temp, text, { mode: 0o600 });
      chmodSync(temp, 0o600);
      renameSync(temp, path);
    } catch (error) {
      // Half a file would take room a full disk doesn't have.
      try {
        unlinkSync(temp);
      } catch {
        // It was never made.
      }
      throw error;
    }
  }

  private recover(): void {
    if (this.closed || (!this.bare && this.problem === null)) return;
    if (this.options.snapshot !== undefined) this.writeSnapshot(this.options.snapshot());
  }

  /** True when `write` worked. Reports the first failure of a row, not each of them. */
  private contain(what: "events" | "snapshot", write: () => void): boolean {
    try {
      write();
      return true;
    } catch (error) {
      if (this.problem === null)
        logger.warn("chat", "a chat's history could not be saved", {
          what,
          dir: this.dir,
          error: error instanceof Error ? error.message : String(error),
        });
      this.setProblem(savingProblem(error));
      this.retryLater();
      return false;
    }
  }

  private setProblem(problem: ChatSavingProblem | null): void {
    if (this.problem === problem) return;
    this.problem = problem;
    try {
      this.options.onSaving?.(problem);
    } catch {
      // A broken observer must not stop the chat.
    }
  }

  private retryLater(): void {
    if (this.retry !== null || this.closed) return;
    this.retry = setTimeout(() => {
      this.retry = null;
      this.recover();
    }, this.options.retryMs ?? SAVING_RETRY_MS);
    this.retry.unref();
  }
}

/** The chat's folder is gone and could not be made again. */
class FolderGoneError extends Error {
  constructor(override readonly cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause));
  }
}

function savingProblem(error: unknown): ChatSavingProblem {
  const gone = error instanceof FolderGoneError;
  const code = ((gone ? error.cause : error) as NodeJS.ErrnoException | null)?.code;
  if (code === "ENOSPC" || code === "EDQUOT") return "disk_full";
  if (gone || code === "ENOENT" || code === "ENOTDIR") return "folder_gone";
  if (code === "EACCES" || code === "EPERM" || code === "EROFS") return "not_allowed";
  return "other";
}

function endsInsideLine(fd: number): boolean {
  const { size } = fstatSync(fd);
  if (size === 0) return false;
  const last = Buffer.alloc(1);
  readSync(fd, last, 0, 1, size - 1);
  return last.toString() !== "\n";
}

/** The event on this line, also one that an earlier daemon wrote straight behind half of another. */
function eventOf(line: string): ChatLoggedEvent | null {
  // Inside an event's text the quotes are escaped, so this finds only real starts.
  for (const text of [line, line.slice(line.lastIndexOf('{"seq":'))]) {
    try {
      const event = JSON.parse(text) as ChatLoggedEvent | null;
      if (Number.isSafeInteger(event?.seq)) return event;
    } catch {
      // Half a line.
    }
  }
  return null;
}

/**
 * The events that belong together. A daemon that could not read all of the
 * log went on from the last number it knew, so a number that comes back
 * replaces everything from there: the chat went on without it.
 */
function lastRun(lines: readonly string[]): ChatLoggedEvent[] {
  const events: ChatLoggedEvent[] = [];
  for (const line of lines) {
    const event = eventOf(line);
    if (event === null) continue;
    while (events.length > 0 && events.at(-1)!.seq >= event.seq) events.pop();
    events.push(event);
  }
  return events;
}

/** Drops the oldest items until the snapshot fits the cap, and counts them. */
export function serializeSnapshot(snapshot: ChatSnapshot, byteCap: number): string {
  let kept = snapshot.items;
  let omitted = snapshot.omittedItems;
  let text = JSON.stringify(snapshot);
  while (Buffer.byteLength(text) > byteCap && kept.length > 0) {
    const drop = Math.max(1, Math.ceil(kept.length / 8));
    kept = kept.slice(drop);
    omitted += drop;
    text = JSON.stringify({ ...snapshot, items: kept, omittedItems: omitted });
  }
  return text;
}

export interface LoadedChat {
  readonly seq: number;
  readonly status: ChatStatus | null;
  readonly items: readonly ChatItem[];
  readonly omittedItems: number;
}

/** Rebuilds a chat from its snapshot plus the logged events after the snapshot's seq. */
export function loadChatFromDisk(options: { root: string; chatId: ChatId }): LoadedChat {
  const dir = join(options.root, options.chatId);
  const snapshotPath = join(dir, SNAPSHOT_FILE);
  const snapshot = existsSync(snapshotPath)
    ? (JSON.parse(readFileSync(snapshotPath, "utf8")) as ChatSnapshot)
    : null;
  const items: ChatItem[] = snapshot ? [...snapshot.items] : [];
  let seq = snapshot?.seq ?? 0;
  let status = snapshot?.status ?? null;
  const eventsPath = join(dir, EVENTS_FILE);
  const lines = existsSync(eventsPath) ? readFileSync(eventsPath, "utf8").split("\n") : [];
  for (const event of lastRun(lines)) {
    if (event.seq <= seq) continue;
    if (event.seq !== seq + 1) break;
    seq = event.seq;
    if (event.type === "chat.state") status = event.status;
    else applyLoggedEvent(items, event);
  }
  return { seq, status, items, omittedItems: snapshot?.omittedItems ?? 0 };
}

/**
 * What a later daemon needs to bring a chat back (#893): the harness and cwd
 * to start the agent with, and the ACP session id to `session/load`.
 */
export interface ChatMeta {
  readonly version: 1;
  readonly chatId: ChatId;
  readonly harness: HarnessId;
  readonly cwd: string;
  readonly acpSessionId: string | null;
  /**
   * The tmux pane id of the chat's placeholder, once the daemon made it. After
   * a restart only that pane is taken up (#893 review, PM decision).
   */
  readonly pane: string | null;
}

const chatMetaSchema = z.object({
  version: z.literal(1),
  chatId: z.string(),
  harness: z.enum(["claude-code", "custom"]),
  cwd: z.string(),
  acpSessionId: z.string().nullable(),
  pane: z
    .string()
    .regex(/^%\d+$/u)
    .nullable()
    .default(null),
});

/** The chat's meta.json, or null when it is missing, unreadable or names another chat. */
export function readChatMeta(options: { root: string; chatId: ChatId }): ChatMeta | null {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(join(options.root, options.chatId, META_FILE), "utf8"));
  } catch {
    return null;
  }
  const parsed = chatMetaSchema.safeParse(raw);
  if (!parsed.success || parsed.data.chatId !== options.chatId) return null;
  return { ...parsed.data, chatId: options.chatId };
}
