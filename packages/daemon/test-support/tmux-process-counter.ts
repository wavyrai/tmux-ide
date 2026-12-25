import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * A tmux executable that records every process started through it, whichever
 * code path starts it, and then becomes the real tmux. Hand `executable` to the
 * daemon and keep the test's own setup on the real one.
 */
export function createTmuxProcessCounter(root: string, tmux: string) {
  const executable = join(root, "tmux");
  const log = join(root, "tmux-processes.log");
  const quote = (path: string) => `'${path.replaceAll("'", "'\\''")}'`;
  writeFileSync(
    executable,
    `#!/bin/sh\nprintf '%s\\036' "$*" >> ${quote(log)}\nexec ${quote(tmux)} "$@"\n`,
  );
  chmodSync(executable, 0o755);
  const all = () => (existsSync(log) ? readFileSync(log, "utf8").split("\u001e").slice(0, -1) : []);
  return {
    executable,
    /** Runs `work` and answers the command lines of the tmux processes started meanwhile. */
    async during<T>(work: () => Promise<T>): Promise<{ result: T; processes: string[] }> {
      const before = all().length;
      const result = await work();
      return { result, processes: all().slice(before) };
    },
  };
}
