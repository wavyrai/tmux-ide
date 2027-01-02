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
import { join } from "node:path";
import { ArchiveError } from "./archive-error.ts";
import { acquirePrivateOperationLock, LOCK_TIMED_OUT } from "./private-operation-lock.ts";

const OWNER = /^owner-[0-9a-f-]{36}$/u;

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
  if (before && (before.pid === process.pid || (await startedLater(before)))) remove(lock, before);
  try {
    return await acquirePrivateOperationLock(lock, left());
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== LOCK_TIMED_OUT) throw notTaken(lock, error);
  }
  const owner = ownerOf(lock);
  throw new ArchiveError(
    "ARCHIVE_BUSY",
    owner
      ? `Process ${owner.pid} is changing the archive. Nothing was changed; try again. If that process isn't tmux-ide, delete the folder ${lock} first.`
      : `Another process is changing the archive. Nothing was changed; try again.`,
  );
}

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

/** Only this owner's lock: a later owner's file has another name, and a folder with a file in it stays. */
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
        // `ps` gives whole seconds, and on Linux one too many at times: without the
        // margin, an owner that had only just started would lose its lock.
        resolve(!error && Date.parse(`${stdout.trim()} UTC`) > askedAt + 1_000);
      },
    );
  });
}
