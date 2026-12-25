import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import type { TestContext } from "vitest";

/** Terminals a test leaves for whoever else works on this machine. */
const KEPT_FREE = 100;

/**
 * Terminals in use and the most this system allows, for all its users
 * together: every tmux pane and every terminal window takes one. macOS allows
 * 511. `null` where neither can be read.
 */
function terminals(): { readonly used: number; readonly limit: number } | null {
  try {
    if (process.platform === "darwin") {
      const limit = execFileSync("/usr/sbin/sysctl", ["-n", "kern.tty.ptmx_max"], {
        encoding: "utf8",
      });
      const used = readdirSync("/dev").filter((name) => /^ttys\d+$/u.test(name)).length;
      return { used, limit: Number(limit) };
    }
    const count = (name: string) => Number(readFileSync(`/proc/sys/kernel/pty/${name}`, "utf8"));
    return { used: count("nr"), limit: count("max") };
  } catch {
    return null;
  }
}

/** Why `needed` more terminals are too many now, or null when they are not. */
export function terminalShortage(needed: number, now = terminals()): string | null {
  if (now === null || now.used + needed + KEPT_FREE <= now.limit) return null;
  return (
    `needs ${needed} terminals and ${now.used} of this system's ${now.limit} are in use; ` +
    `${KEPT_FREE} stay free for other programs. Close some terminals or tmux panes, ` +
    "or wait for other test runs to end."
  );
}

/** Skips the running test, saying why, instead of taking the last terminals of the machine. */
export function skipWithoutTerminals(context: TestContext, needed: number): void {
  const shortage = terminalShortage(needed);
  if (shortage) context.skip(shortage);
}
