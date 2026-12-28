/**
 * One upgrade per tmux server at a time (#1138).
 *
 * Every process of an upgrade puts a ticket in the server's folder, named by
 * its pid and start time, and an upgrade goes on only when no other living
 * process has one. A ticket of a process that ended counts for nothing, so a
 * crash leaves no lock. Two that start at the same moment may both stop; never
 * both go on, because each writes its ticket before it looks.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

/** When a process started, as `ps` writes it; "" when it doesn't run. */
export function processStart(pid: number): string {
  try {
    return execFileSync("/bin/ps", ["-o", "lstart=", "-p", String(pid)], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 3000,
      env: { LC_ALL: "C" },
    }).trim();
  } catch {
    return "";
  }
}

const ticketName = (pid: number, start: string) => `${pid}-${start.replace(/\W+/gu, "_")}`;

/** Names this very process, not a later one with the same pid. */
export const processTicket = (pid: number) => ticketName(pid, processStart(pid));

/** Whether the process of this ticket still runs. */
export function ticketRuns(ticket: string): boolean {
  const pid = Number.parseInt(ticket, 10);
  if (!(pid > 0)) return false;
  const start = processStart(pid);
  return start !== "" && ticketName(pid, start) === ticket;
}

/** The same folder for every spelling of a socket's path, also while it is gone. */
function lockFolder(home: string, socket: string): string {
  let parent = dirname(socket);
  try {
    parent = realpathSync(parent);
  } catch {
    // Not there: the path as given.
  }
  const id = createHash("sha256")
    .update(join(parent, basename(socket)))
    .digest("hex");
  return join(home, "upgrade-locks", id.slice(0, 16));
}

export interface UpgradeLock {
  /** Keeps the lock for as long as this process runs: the background worker. */
  share(pid: number): void;
  /** Gives up this process's own ticket. */
  release(): void;
}

/** The lock, or the pid of the process that has it. */
export function takeUpgradeLock(home: string, socket: string): UpgradeLock | { heldBy: number } {
  const folder = lockFolder(home, socket);
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const share = (pid: number) => {
    const name = processTicket(pid);
    writeFileSync(join(folder, name), "", { mode: 0o600 });
    return name;
  };
  const drop = (name: string) => rmSync(join(folder, name), { force: true });
  const mine = share(process.pid);
  const release = () => drop(mine);
  for (const name of readdirSync(folder)) {
    if (name === mine) continue;
    if (ticketRuns(name)) {
      release();
      return { heldBy: Number.parseInt(name, 10) };
    }
    drop(name);
  }
  return { share: (pid) => void share(pid), release };
}
