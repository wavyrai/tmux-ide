import { execFile } from "node:child_process";

const MAX_OUTPUT = 1024 * 1024;

export interface ProgramOptions {
  /** 0 is no limit. */
  readonly limitMs: number;
  readonly environment?: NodeJS.ProcessEnv;
  readonly cwd?: string;
  /** In bytes; 1 MiB without it. */
  readonly maxOutput?: number;
  /** Stops the program. */
  readonly signal?: AbortSignal;
  /** For its standard input; without it that is empty. */
  readonly input?: string;
}

/** Node's error, with what the program printed. */
export interface ProgramError extends Error {
  readonly stdout?: string;
  readonly stderr?: string;
  /** Why it was stopped before it was done. Then `killed` is true, as in Node. */
  readonly stopped?: "limit" | "cancelled";
  readonly killed?: boolean;
}

/**
 * What a program prints, without holding up the process. Use this instead of Node's `execFile`
 * with `timeout`. At its limit, that first throws away the output that it hasn't read, and when the
 * program had ended with 0 by then, calls it a success. A list then looks empty, or ends too soon.
 *
 * Here a program that didn't end with 0 within the limit, its output closed, always fails. It is
 * gone then, also after `signal`; Node's own settles before that.
 */
export function runProgram(
  program: string,
  args: readonly string[],
  { limitMs, environment, cwd, maxOutput = MAX_OUTPUT, signal, input }: ProgramOptions,
): Promise<string> {
  return new Promise((resolve, reject) => {
    let stopped: ProgramError["stopped"];
    const failed = (error: Error | null, said = {}) =>
      reject(
        Object.assign(
          error ?? new Error(`${program} was stopped`),
          said,
          stopped && { stopped, killed: true },
        ),
      );
    if (signal?.aborted) {
      stopped = "cancelled";
      return failed(null);
    }
    let limit: ReturnType<typeof setTimeout> | undefined;
    // SIGKILL, because the limit must hold for a program that doesn't react to SIGTERM as well.
    // A file that the system can't run can throw at once; that rejects too.
    const child = execFile(
      program,
      args,
      { env: environment, cwd, encoding: "utf8", maxBuffer: maxOutput, killSignal: "SIGKILL" },
      (error, stdout, stderr) => {
        clearTimeout(limit);
        signal?.removeEventListener("abort", cancel);
        // Bun leaves the output out of the error.
        if (error || stopped) failed(error, { stdout, stderr });
        else resolve(stdout);
      },
    );
    const stop = (why: typeof stopped) => {
      stopped ??= why;
      child.stdout?.destroy();
      child.stderr?.destroy();
      child.kill("SIGKILL");
    };
    const cancel = () => stop("cancelled");
    signal?.addEventListener("abort", cancel, { once: true });
    if (limitMs > 0) limit = setTimeout(() => stop("limit"), limitMs);
    // The program can end without reading it; its exit says what happened.
    child.stdin?.once("error", () => undefined);
    child.stdin?.end(input);
  });
}
