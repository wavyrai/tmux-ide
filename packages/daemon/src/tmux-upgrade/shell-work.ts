/**
 * What a shell runs. tmux gives a pane with `sh deploy.sh` or `sh -c ...` in it the
 * same current command as one with a shell at its prompt.
 */
import type { ProcEntry } from "../tui/detect/process-tree.ts";

const SHELL = /^-?(?:zsh|bash|sh|fish|dash|ksh|tcsh|csh|nu)$/u;
const baseName = (path: string) => path.slice(path.lastIndexOf("/") + 1);

/** Without the other arguments, which can hold secrets. */
function runs(commandLine: string): string | null {
  const [program = "", ...words] = commandLine.trim().split(/\s+/u);
  const name = baseName(program);
  if (!SHELL.test(name)) return null;
  for (let at = 0; at < words.length; at += 1) {
    const word = words[at]!;
    // The next word is a file or command to start with, or an option's name.
    if (/^(?:--rcfile|--init-file|--init-command|[-+][a-z]*[oO])$/u.test(word)) at += 1;
    else if (word === "-C" && name.endsWith("fish")) at += 1;
    else if (/^-[a-zA-Z]*c/u.test(word)) return `${name} -c`;
    else if (!/^[-+]/u.test(word)) return `${name} ${baseName(word)}`;
  }
  return null;
}

/** Counts as work: a shell that can't be looked at may run anything. */
export const UNREAD = "a shell (what it runs can't be read)";

/**
 * PURE: the script (`sh deploy.sh`) or command (`sh -c`) that a shell runs in the
 * pane of process `pid`, or null. A prompt theme's helper process is neither.
 * {@link UNREAD} when the table doesn't have the pane's process, as when `ps` failed.
 */
export function shellWork(pid: number, table: readonly ProcEntry[]): string | null {
  if (!table.some((entry) => entry.pid === pid)) return UNREAD;
  const family = new Set([pid]);
  for (const id of family) {
    const work = runs(table.find((entry) => entry.pid === id)?.command ?? "");
    if (work) return work;
    for (const entry of table) if (entry.ppid === id) family.add(entry.pid);
  }
  return null;
}

export const SHELL_WORK_FORMAT =
  "#{session_name}:#{window_index}.#{pane_index}\t#{pane_dead}\t#{pane_pid}";

/**
 * PURE: {@link shellWork} of each pane, by its target, from {@link SHELL_WORK_FORMAT}
 * lines. A pane whose program has ended runs nothing. tmux 3.7 still gives the pid it had.
 */
export function shellWorkByPane(
  panes: readonly string[],
  table: readonly ProcEntry[],
): ReadonlyMap<string, string> {
  const found = new Map<string, string>();
  for (const line of panes) {
    const [target = "", dead, pid] = line.split("\t");
    const work = dead === "1" ? null : shellWork(Number(pid), table);
    if (work) found.set(target, work);
  }
  return found;
}
