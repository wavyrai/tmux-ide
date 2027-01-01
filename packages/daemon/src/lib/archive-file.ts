/**
 * The daemon's `archive.json` (#1080). An entry can be the only thing left of a
 * terminal, so nothing here may lose one:
 *
 * - A file that this version can't read whole is never written over.
 * - What a later version added to it stays, entries and fields alike.
 * - A new file is complete on disk before it takes the place of the old one.
 * - Only one process at a time reads, changes and writes it.
 */
import { randomUUID } from "node:crypto";
import {
  closeSync,
  fstatSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  ARCHIVE_VERSION,
  ArchiveEntrySchema,
  type ArchiveChange,
  type ArchiveEntry,
} from "./archive-record.ts";
import { IdeError } from "./errors.ts";
import { acquirePrivateOperationLock } from "./private-operation-lock.ts";
import { resolveRuntimeNamespace, runtimeOwnedPath } from "./runtime-namespace.ts";

const MAX_BYTES = 8 * 1024 * 1024;
const LOCK_WAIT_MS = 5_000;

export type ArchiveErrorCode =
  /** Not the JSON of an archive. */
  | "ARCHIVE_DAMAGED"
  /** Saved by a version that older ones must leave alone. */
  | "ARCHIVE_NEWER"
  /** It is there, and the system doesn't let us read it. */
  | "ARCHIVE_UNREADABLE"
  | "ARCHIVE_TOO_LARGE"
  /** Another process is writing it. */
  | "ARCHIVE_BUSY"
  | "ARCHIVE_NOT_SAVED"
  | "ARCHIVE_ENTRY_EXISTS"
  | "ARCHIVE_ENTRY_GONE"
  | "ARCHIVE_ENTRY_NOT_KNOWN";

/** Nothing was changed: the file is as it was. */
export class ArchiveError extends IdeError {
  declare code: ArchiveErrorCode;
  constructor(code: ArchiveErrorCode, message: string, cause?: unknown) {
    super(message, { code, ...(cause instanceof Error && { cause }) });
    this.name = "ArchiveError";
  }
}

export interface Archive {
  readonly entries: readonly ArchiveEntry[];
  /** Entries in the file that this version can't read. They stay in it. */
  readonly notKnown: number;
}

type Json = Record<string, unknown>;
/** The file as it is, with what this version doesn't know. */
type Saved = Json & { entries: unknown[] };

export function archivePath(): string {
  return runtimeOwnedPath(join(resolveRuntimeNamespace().registryDir, "archive.json"));
}

/** Throws an {@link ArchiveError} for a file it can't read: that is never an empty archive. */
export function loadArchive(path = archivePath()): Archive {
  return known(readSaved(path));
}

/**
 * Makes all changes or none, and gives the archive after them. Removing an entry
 * that is gone is no error, so that it can be asked twice.
 */
export async function changeArchive(
  changes: readonly ArchiveChange[],
  path = archivePath(),
  { lockWaitMs = LOCK_WAIT_MS }: { lockWaitMs?: number } = {},
): Promise<Archive> {
  const release = await lock(path, lockWaitMs);
  try {
    const before = readSaved(path);
    const after = { ...before, entries: changes.reduce(change, before.entries) };
    if (!isDeepStrictEqual(after, before)) write(after, path);
    return known(after);
  } finally {
    try {
      release();
    } catch {
      // What was saved is saved. The next change says so if the lock is stuck.
    }
  }
}

async function lock(path: string, waitMs: number): Promise<() => void> {
  const lockPath = `${path}.lock`;
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    return await acquirePrivateOperationLock(lockPath, waitMs);
  } catch (error) {
    throw new ArchiveError(
      "ARCHIVE_BUSY",
      `The archive can't be changed now: ${lockPath} could not be taken. Nothing was changed.`,
      error,
    );
  }
}

function readSaved(path: string): Saved {
  let bytes: Buffer;
  try {
    const file = openSync(path, "r");
    try {
      if (fstatSync(file).size > MAX_BYTES) throw tooLarge(path);
      bytes = readFileSync(file);
    } finally {
      closeSync(file);
    }
  } catch (error) {
    if (error instanceof ArchiveError) throw error;
    if ((error as NodeJS.ErrnoException).code === "ENOENT")
      return { version: ARCHIVE_VERSION, entries: [] };
    throw new ArchiveError(
      "ARCHIVE_UNREADABLE",
      `The archive can't be read: ${path}. It was left as it is.`,
      error,
    );
  }
  let saved: unknown;
  try {
    // Not "utf8": that replaces a damaged byte, and the next write would keep the replacement.
    saved = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch (error) {
    throw damaged(path, error);
  }
  if (!isObject(saved)) throw damaged(path);
  const { version } = saved;
  if (typeof version === "number" && version > ARCHIVE_VERSION)
    throw new ArchiveError(
      "ARCHIVE_NEWER",
      `A newer version of tmux-ide saved the archive: ${path}. Update tmux-ide on this machine to use it. It was left as it is.`,
    );
  if (version !== ARCHIVE_VERSION || !Array.isArray(saved.entries)) throw damaged(path);
  const ids = saved.entries.map(idOf).filter((id) => id !== undefined);
  if (new Set(ids).size !== ids.length) throw damaged(path);
  return saved as Saved;
}

const tooLarge = (path: string) =>
  new ArchiveError("ARCHIVE_TOO_LARGE", `The archive is too large: ${path}. It was left as it is.`);

const damaged = (path: string, cause?: unknown) =>
  new ArchiveError(
    "ARCHIVE_DAMAGED",
    `The archive is damaged: ${path}. It was left as it is. Repair the file, or move it away to start a new one.`,
    cause,
  );

function isObject(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const idOf = (saved: unknown): unknown => (isObject(saved) ? saved.id : undefined);

function known(saved: Saved): Archive {
  const entries = saved.entries.flatMap((one) => {
    const read = ArchiveEntrySchema.safeParse(one);
    return read.success ? [read.data] : [];
  });
  return { entries, notKnown: saved.entries.length - entries.length };
}

function change(entries: unknown[], one: ArchiveChange): unknown[] {
  const id = one.type === "add" ? one.entry.id : one.id;
  const at = entries.findIndex((saved) => idOf(saved) === id);
  if (one.type === "add") {
    if (at !== -1)
      throw new ArchiveError("ARCHIVE_ENTRY_EXISTS", `The archive already has an entry ${id}.`);
    return [...entries, ArchiveEntrySchema.parse(one.entry)];
  }
  if (at === -1 && one.type === "remove") return entries;
  if (at === -1)
    throw new ArchiveError("ARCHIVE_ENTRY_GONE", `The archive no longer has an entry ${id}.`);
  const before = ArchiveEntrySchema.safeParse(entries[at]);
  if (!before.success)
    throw new ArchiveError(
      "ARCHIVE_ENTRY_NOT_KNOWN",
      `This version of tmux-ide doesn't know what entry ${id} of the archive says. It was left as it is.`,
    );
  if (one.type === "remove") return entries.filter((_, index) => index !== at);
  const after = ArchiveEntrySchema.parse({ ...before.data, ...one.fields, id });
  const next = withUnknown(entries[at], before.data, after);
  return entries.map((saved, index) => (index === at ? next : saved));
}

/**
 * `after`, with what `saved` has and this version doesn't know. `before` is
 * `saved` as this version reads it. An item of a list is the same item as long
 * as all that this version knows of it is the same.
 */
function withUnknown(saved: unknown, before: unknown, after: unknown): unknown {
  if (isDeepStrictEqual(before, after)) return saved;
  if (Array.isArray(saved) && Array.isArray(before) && Array.isArray(after)) {
    return after.map((item) => {
      const at = before.findIndex((old) => isDeepStrictEqual(old, item));
      return at === -1 ? item : saved[at];
    });
  }
  if (!isObject(saved) || !isObject(before) || !isObject(after)) return after;
  const fields = Object.entries(after).map(
    ([key, value]) => [key, withUnknown(saved[key], before[key], value)] as const,
  );
  return { ...saved, ...Object.fromEntries(fields) };
}

/** Only with the lock. */
function write(saved: Saved, path: string): void {
  const contents = `${JSON.stringify(saved, null, 2)}\n`;
  if (Buffer.byteLength(contents) > MAX_BYTES) throw tooLarge(path);
  removeLeftovers(path);
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    const file = openSync(temporary, "wx", 0o600);
    try {
      writeFileSync(file, contents);
      // Else a power failure can leave an empty file under the new name.
      fsyncSync(file);
    } finally {
      closeSync(file);
    }
    renameSync(temporary, path);
  } catch (error) {
    try {
      unlinkSync(temporary);
    } catch {
      // It was never made, or the next write removes it.
    }
    throw new ArchiveError(
      "ARCHIVE_NOT_SAVED",
      `The archive could not be saved: ${path}. It was left as it is.`,
      error,
    );
  }
}

/** Half-written files of a daemon that was killed; they hold people's commands. */
function removeLeftovers(path: string): void {
  const start = `${basename(path)}.`;
  try {
    for (const name of readdirSync(dirname(path)))
      if (name.startsWith(start) && /^[0-9a-f-]{36}\.tmp$/u.test(name.slice(start.length)))
        unlinkSync(join(dirname(path), name));
  } catch {
    // They are in nobody's way; the next write tries again.
  }
}
