/** Which process a number means: a later one can have the same pid. */
import { execFileSync } from "node:child_process";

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

export function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Whether the process that started at `start` ({@link processStart}) ended. What can't be read proves nothing. */
export function processGone(pid: number, start: string): boolean {
  if (!processAlive(pid)) return true;
  // Another process can have the number by now.
  const now = processStart(pid);
  return Boolean(start && now && now !== start);
}
