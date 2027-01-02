/**
 * Signals for the processes of a test. The system reads some numbers as more
 * than one process: 0 is the test run itself with all that it started, and -1
 * is everything of this user. A test gets 0 when its tmux didn't start: from a
 * variable that is still 0, or from `Number("")`. With SIGSTOP the whole run then
 * stands still, without a word.
 */

/** The number of one process, or an error that says what came instead. */
export function processId(pid: unknown): number {
  const number = typeof pid === "string" && pid.trim() !== "" ? Number(pid) : pid;
  if (typeof number !== "number" || !Number.isSafeInteger(number) || number <= 1)
    throw new Error(`Not the number of a process to signal: ${JSON.stringify(pid)}`);
  return number;
}

/** `process.kill` for one process only: SIGSTOP freezes a server, SIGCONT wakes it. */
export function sendSignal(pid: unknown, signal: NodeJS.Signals): void {
  process.kill(processId(pid), signal);
}
