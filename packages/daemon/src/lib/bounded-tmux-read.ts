import { changeTmuxAsync, type TmuxError, type TmuxServer } from "@tmux-ide/tmux-bridge";
import { withBundledTmuxResources } from "./bundled-tmux.ts";

/** Enough for a start mark and the metadata lines before a reply, and for tmux's own message. */
const FAILURE_STDOUT_CHARS = 2_100;
const FAILURE_STDERR_CHARS = 4_096;
/** We stopped waiting for tmux; it said nothing about the command. */
export class TmuxReadStopped extends Error {}

/**
 * The server and the command in a line that names its server first, as the
 * daemon's runners build it. The entry that starts tmux adds `-N` and `-u`
 * itself; a line without `-N` may start its server.
 */
export function tmuxCallOf(line: readonly string[]): {
  readonly select: TmuxServer["select"];
  readonly args: readonly string[];
  readonly mayStartServer: boolean;
} {
  const [flag, socket] = line;
  const named = (flag === "-S" || flag === "-L") && socket !== undefined;
  let start = named ? 2 : 0;
  let mayStartServer = true;
  for (; line[start] === "-N" || line[start] === "-u"; start += 1)
    if (line[start] === "-N") mayStartServer = false;
  return {
    select: named ? [flag, socket] : ["-L", "default"],
    args: line.slice(start),
    mayStartServer,
  };
}

/**
 * Asks tmux without holding up the daemon, within a limit and until `signal`.
 * It settles when the client is gone and its output is closed; for a program
 * that still has that output open it waits no longer than the limit (#839). A
 * failure is Node's error, with the start of what the client wrote (`stdout`,
 * `stderr`), or {@link TmuxReadStopped}.
 */
export async function boundedTmuxRead(
  executable: string,
  line: readonly string[],
  options: {
    env: NodeJS.ProcessEnv;
    signal?: AbortSignal;
    timeoutMs?: number;
    maxBuffer?: number;
    /** For the client's standard input; without it that is empty. */
    input?: string;
  },
): Promise<string> {
  // Not TmuxReadStopped: here it is certain that tmux did nothing.
  if (options.signal?.aborted) throw new Error("Tmux read cancelled");
  const { select, args, mayStartServer } = tmuxCallOf(line);
  const environment = withBundledTmuxResources(executable, options.env);
  try {
    return await changeTmuxAsync({ executable, environment, select }, args, {
      mayStartServer,
      limitMs: options.timeoutMs ?? 5_000,
      maxOutput: options.maxBuffer,
      signal: options.signal,
      input: options.input,
    });
  } catch (error) {
    const { code, cause } = error as TmuxError;
    const { stdout = "", stderr = "" } = (cause ?? {}) as { stdout?: string; stderr?: string };
    const failure =
      code === "TMUX_TIMEOUT" || code === "TMUX_CANCELLED"
        ? new TmuxReadStopped("Tmux read cancelled or deadline exceeded")
        : ((cause ?? error) as Error);
    throw Object.assign(failure, {
      stdout: stdout.slice(0, FAILURE_STDOUT_CHARS),
      stderr: stderr.slice(0, FAILURE_STDERR_CHARS),
    });
  }
}
