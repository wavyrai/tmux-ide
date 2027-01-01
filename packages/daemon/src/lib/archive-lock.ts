/**
 * One change of the archive at a time (#1080): within this process by a queue,
 * between processes by the lock of private-operation-lock.ts. That one takes
 * over a lock only when no process has the owner's number. A daemon that is
 * killed while it writes, and whose number is then used again, would block the
 * archive for as long as the other process runs. In a container the next daemon
 * often has the very same number. So this also looks at who the owner can be.
 */
import { execFile } from "node:child_process";
import { lstatSync, readdirSync, readFileSync, rmdirSync, unlinkSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { ArchiveError } from "./archive-error.ts";
import { acquirePrivateOperationLock } from "./private-operation-lock.ts";

const UUID = "[0-9a-f-]{36}";
const OWNER = new RegExp(`^owner-${UUID}$`, "u");
/** Nobody waits for the lock this long, so what is this old was left behind. */
const LEFT_BEHIND_MS = 24 * 60 * 60 * 1000;

let last: Promise<unknown> = Promise.resolve();

/** Runs `change` with the lock of `path`, whose folder must be there. */
export function withArchiveLock<T>(path: string, waitMs: number, change: () => T): Promise<T> {
  const deadline = Date.now() + waitMs;
  const turn = last.then(async () => {
    const release = await take(`${path}.lock`, () => Math.max(0, deadline - Date.now()));
    try {
      return change();
    } finally {
      try {
        release();
      } catch {
        // What was saved is saved. The next change in this process takes the lock over.
      }
    }
  });
  last = turn.catch(() => {});
  return turn;
}

async function take(lock: string, left: () => number): Promise<() => void> {
  const before = ownerOf(lock);
  // It is this one's turn, so nothing in this process holds the lock.
  if (before?.pid === process.pid) remove(lock, before);
  try {
    return await acquirePrivateOperationLock(lock, left());
  } catch (error) {
    if (!timedOut(error)) throw notTaken(lock, error);
  }
  const owner = ownerOf(lock);
  // The same one for the whole wait: a write takes milliseconds.
  if (owner && owner.name === before?.name && (await startedLater(owner))) {
    remove(lock, owner);
    try {
      return await acquirePrivateOperationLock(lock, 0);
    } catch (error) {
      if (!timedOut(error)) throw notTaken(lock, error);
    }
  }
  throw new ArchiveError(
    "ARCHIVE_BUSY",
    owner
      ? `Process ${owner.pid} is changing the archive. Nothing was changed; try again. If that process isn't tmux-ide, delete the folder ${lock} first.`
      : `Another process is changing the archive. Nothing was changed; try again.`,
  );
}

/** The lock has no code for it. */
const timedOut = (error: unknown) =>
  error instanceof Error && error.message === "timed out waiting for another private operation";

const notTaken = (lock: string, error: unknown) =>
  new ArchiveError(
    "ARCHIVE_NOT_SAVED",
    `The archive can't be changed: the lock ${lock} can't be made or read. Nothing was changed.`,
    error,
  );

interface Owner {
  /** Of its file in the lock; no other owner gets the same. */
  readonly name: string;
  readonly pid: number;
  /** When it asked for the lock, in milliseconds. */
  readonly askedAt: number;
}

function ownerOf(lock: string): Owner | null {
  try {
    const names = readdirSync(lock);
    const name = names[0];
    if (names.length !== 1 || !name || !OWNER.test(name)) return null;
    const pid = Number(readFileSync(join(lock, name), "utf8"));
    if (!Number.isSafeInteger(pid) || pid < 1) return null;
    return { name, pid, askedAt: lstatSync(join(lock, name)).mtimeMs };
  } catch {
    return null;
  }
}

/** A later owner's file has another name, and a folder with a file in it stays. */
function remove(lock: string, owner: Owner): void {
  try {
    unlinkSync(join(lock, owner.name));
    rmdirSync(lock);
  } catch {
    // Somebody else removed it, or has it by now.
  }
}

/** Whether the process with this number is another one than the owner. What can't be read proves nothing. */
function startedLater({ pid, askedAt }: Owner): Promise<boolean> {
  return new Promise((resolve) => {
    execFile(
      "/bin/ps",
      ["-o", "lstart=", "-p", String(pid)],
      // Without TZ it writes the system's local time, which needn't be ours.
      { timeout: 3_000, killSignal: "SIGKILL", env: { LC_ALL: "C", TZ: "UTC" } },
      (error, stdout) => {
        // `ps` gives whole seconds, and on Linux it can be one off.
        resolve(!error && Date.parse(`${stdout.trim()} UTC`) > askedAt + 1_000);
      },
    );
  });
}

/** What a process that was killed while it asked for the lock left. Only with the lock. */
export function removeLeftLocks(path: string): void {
  const own = new RegExp(`^${UUID}\\.tmp$`, "u");
  const start = `${basename(path)}.lock.`;
  for (const name of readdirSync(dirname(path))) {
    if (!name.startsWith(start) || !own.test(name.slice(start.length))) continue;
    const folder = join(dirname(path), name);
    try {
      const { mtimeMs } = lstatSync(folder);
      if (Date.now() - mtimeMs < LEFT_BEHIND_MS) continue;
      for (const file of readdirSync(folder)) if (OWNER.test(file)) unlinkSync(join(folder, file));
      rmdirSync(folder);
    } catch {
      // It is in nobody's way; the next write tries again.
    }
  }
}
