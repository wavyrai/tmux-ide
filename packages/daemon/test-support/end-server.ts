/**
 * Ends the tmux server of a test by its process. `kill-server` can't do that right
 * after a test that filled the server's queue: macOS refuses the connection until
 * tmux has emptied it. Without its folder that server would run on for good, and
 * hold a terminal.
 */
import { processGone, processStart } from "../src/lib/process-identity.ts";

/** The start tells this process from a later one with the same number. */
export interface TestServer {
  readonly pid: number;
  readonly start: string;
}

/** Remembers a server that runs. */
export function testServer(pid: number): TestServer {
  const start = pid > 1 ? processStart(pid) : "";
  if (!start) throw new Error(`No tmux server runs as process ${pid}`);
  return { pid, start };
}

/** Ends it, also when it is paused, and waits until it is gone. Does nothing when it ended before. */
export async function endTestServer({ pid, start }: TestServer): Promise<void> {
  for (const signal of ["SIGTERM", "SIGKILL"] as const) {
    if (processGone(pid, start)) return;
    try {
      process.kill(pid, signal);
      // A paused process takes the other signal only once it goes on.
      process.kill(pid, "SIGCONT");
    } catch {
      // It ended just now.
    }
    for (const limit = Date.now() + 5_000; Date.now() < limit; ) {
      if (processGone(pid, start)) return;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
  throw new Error(`The tmux server of this test, process ${pid}, doesn't end`);
}
