import { tmuxArguments } from "./tmux-command-line.ts";
import { withBundledTmuxResources } from "./bundled-tmux.ts";
import { execFile } from "node:child_process";
export const BOUNDED_TMUX_KILL_GRACE_MS = 250;
/** Enough for a start mark and the metadata lines before a reply, and for tmux's own message. */
const FAILURE_STDOUT_CHARS = 2_100;
const FAILURE_STDERR_CHARS = 4_096;
/** We stopped waiting for tmux; it said nothing about the command. */
export class TmuxReadStopped extends Error {}

/**
 * Read-only child ownership: TERM at deadline/abort, KILL after grace; settle
 * after close. "close" needs every holder of the pipes to let go, so once the
 * child has been killed the read settles one more grace later regardless: a
 * wrapper's lingering grandchild must not turn a deadline into a hang (#839).
 * A failure carries the start of what the child wrote (`stdout`, `stderr`).
 */
export function boundedTmuxRead(
  executable: string,
  args: readonly string[],
  options: {
    env: NodeJS.ProcessEnv;
    signal?: AbortSignal;
    timeoutMs?: number;
    maxBuffer?: number;
    /** For the child's standard input; without it that is empty. */
    input?: string;
  },
): Promise<string> {
  if (options.signal?.aborted) return Promise.reject(new Error("Tmux read cancelled"));
  return new Promise((resolve, reject) => {
    let output = "";
    let errorOutput = "";
    let failure: Error | null = null;
    let escalation: ReturnType<typeof setTimeout> | null = null;
    const child = execFile(
      executable,
      tmuxArguments(args),
      {
        encoding: "utf8",
        env: withBundledTmuxResources(executable, options.env),
        maxBuffer: options.maxBuffer ?? 1024 * 1024,
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        failure ??= error;
        output = stdout;
        errorOutput = stderr;
      },
    );
    let abandon: ReturnType<typeof setTimeout> | null = null;
    let settled = false;
    const settle = () => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      if (escalation) clearTimeout(escalation);
      if (abandon) clearTimeout(abandon);
      options.signal?.removeEventListener("abort", stop);
      if (failure)
        reject(
          Object.assign(failure, {
            stdout: output.slice(0, FAILURE_STDOUT_CHARS),
            stderr: errorOutput.slice(0, FAILURE_STDERR_CHARS),
          }),
        );
      else resolve(output);
    };
    const stop = () => {
      failure ??= new TmuxReadStopped("Tmux read cancelled or deadline exceeded");
      if (escalation) return;
      child.kill("SIGTERM");
      escalation = setTimeout(() => {
        child.kill("SIGKILL");
        abandon = setTimeout(() => {
          child.stdout?.destroy();
          child.stderr?.destroy();
          settle();
        }, BOUNDED_TMUX_KILL_GRACE_MS);
        abandon.unref?.();
      }, BOUNDED_TMUX_KILL_GRACE_MS);
      escalation.unref?.();
    };
    const deadline = setTimeout(stop, options.timeoutMs ?? 5000);
    deadline.unref?.();
    options.signal?.addEventListener("abort", stop, { once: true });
    // The child can end without reading it; its exit says what happened.
    child.stdin?.once("error", () => undefined);
    child.stdin?.end(options.input);
    child.once("error", (error) => {
      failure ??= error;
    });
    child.once("close", settle);
    if (options.signal?.aborted) stop();
  });
}
