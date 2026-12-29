import { execFile, execFileSync, type ExecFileSyncOptions } from "node:child_process";
import { TmuxError } from "./errors.ts";
import { tmuxArguments } from "./literal-argument.ts";
import {
  refusalMessage,
  socketHolder,
  systemRefusalProbe,
  type RefusalProbe,
} from "./refused-socket.ts";
import { classifyTmuxError, logTmuxCommand, sanitizeTmuxClientEnvironment } from "./runner.ts";

/**
 * The one entry that starts tmux (#1198). Every call names its server, ends
 * within a limit, and fails with a `TmuxError`.
 *
 * Two rules for callers. A call that ran into its limit never means "not
 * there": ask with {@link askTmux} when that matters. And a change that ran
 * into it is never repeated by itself, because tmux can still carry it out.
 */
export interface TmuxServer {
  readonly executable: string;
  readonly environment: NodeJS.ProcessEnv;
  /** `-S` with a socket path, or `-L` with a socket name. */
  readonly select: readonly ["-S" | "-L", string];
}

const READ_LIMIT_MS = 5_000;
const CHANGE_LIMIT_MS = 10_000;
/** Starting a server also loads the user's configuration. */
const START_LIMIT_MS = 30_000;
const MAX_OUTPUT = 1024 * 1024;

interface Limit {
  readonly limitMs?: number;
}

const commandName = (args: readonly string[]): string => `tmux ${args[0] ?? ""}`.trim();

function commandLine(server: TmuxServer, args: readonly string[]): string[] {
  const line = [...server.select, ...tmuxArguments(args)];
  logTmuxCommand(line);
  return line;
}

/**
 * SIGKILL, because a tmux client that gets SIGTERM ends with status 0. To an
 * asynchronous caller that is a success without output.
 */
const limits = (server: TmuxServer, limitMs: number) => ({
  env: sanitizeTmuxClientEnvironment(server.environment),
  encoding: "utf8" as const,
  timeout: limitMs,
  maxBuffer: MAX_OUTPUT,
  killSignal: "SIGKILL" as const,
});

/** What went wrong, from Node's error. The command's arguments stay out of the message. */
function startError(args: readonly string[], limitMs: number, error: unknown): TmuxError {
  const name = commandName(args);
  const failure = error as { code?: unknown; killed?: boolean; stderr?: unknown };
  const { code } = failure;
  if (code === "ENOBUFS" || code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER")
    return new TmuxError(`${name} gave more than 1 MiB of output`, "TMUX_OUTPUT_TOO_LARGE", {
      cause: error,
    });
  if (code === "ETIMEDOUT" || failure.killed === true)
    return new TmuxError(`${name} did not answer within ${limitMs / 1000} s`, "TMUX_TIMEOUT", {
      cause: error,
    });
  if (code === "ENOENT")
    return new TmuxError("The tmux program was not found", "TMUX_NOT_FOUND", { cause: error });
  const said = String(failure.stderr ?? "").trim();
  if (!said) return new TmuxError(`${name} failed`, "TMUX_ERROR", { cause: error });
  return new TmuxError(`${name} failed: ${said}`, classifyTmuxError(error).code, { cause: error });
}

function run(server: TmuxServer, args: readonly string[], limitMs: number): string {
  const line = commandLine(server, args);
  try {
    return execFileSync(server.executable, line, {
      ...limits(server, limitMs),
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (error) {
    throw startError(args, limitMs, error);
  }
}

/** Ask tmux something, and wait for the answer. For a command, not for the daemon. */
export function readTmux(
  server: TmuxServer,
  args: readonly string[],
  { limitMs = READ_LIMIT_MS }: Limit = {},
): string {
  return run(server, args, limitMs);
}

/** {@link readTmux} without holding up the process. A stop by `signal` rejects with its AbortError. */
export function readTmuxAsync(
  server: TmuxServer,
  args: readonly string[],
  { limitMs = READ_LIMIT_MS, signal }: Limit & { readonly signal?: AbortSignal } = {},
): Promise<string> {
  const line = commandLine(server, args);
  return new Promise((resolve, reject) => {
    execFile(
      server.executable,
      line,
      { ...limits(server, limitMs), windowsHide: true, signal },
      (error, stdout, stderr) => {
        // Bun leaves what tmux printed out of the error.
        if (!error) resolve(stdout);
        else
          reject(
            error.name === "AbortError"
              ? error
              : startError(args, limitMs, Object.assign(error, { stderr })),
          );
      },
    );
  });
}

/** Change something. `mayStartServer` for a command that starts one when there is none. */
export function changeTmux(
  server: TmuxServer,
  args: readonly string[],
  { mayStartServer = false }: { readonly mayStartServer?: boolean } = {},
): void {
  run(server, args, mayStartServer ? START_LIMIT_MS : CHANGE_LIMIT_MS);
}

/**
 * A client that stays: it attaches this terminal, or waits while a menu is
 * open. Without `limitMs` it ends by itself. With it, the end of the time is
 * normal and only the client ends: what it opened in tmux stays.
 */
export function openTmux(
  server: TmuxServer,
  args: readonly string[],
  { limitMs, terminal = false }: Limit & { readonly terminal?: boolean } = {},
): void {
  const line = commandLine(server, args);
  const options: ExecFileSyncOptions = {
    env: sanitizeTmuxClientEnvironment(server.environment),
    stdio: terminal ? "inherit" : "ignore",
    ...(limitMs === undefined ? {} : { timeout: limitMs, killSignal: "SIGKILL" as const }),
  };
  try {
    execFileSync(server.executable, line, options);
  } catch (error) {
    const failure = startError(args, limitMs ?? 0, error);
    if (failure.code !== "TMUX_TIMEOUT") throw failure;
  }
}

/**
 * The answer to a question whose failure can mean something. A server without
 * sessions answers with empty `output`. Everything that proves nothing, such as
 * a timeout, is "unknown": never delete, replace or show as empty after it.
 */
export type TmuxAnswer =
  | { readonly answer: "output"; readonly output: string }
  | { readonly answer: "no-server" }
  | { readonly answer: "no-session" }
  | { readonly answer: "unknown"; readonly error: TmuxError };

const NO_SOCKET = /^error connecting to .+ \(No such file or directory\)$/mu;
const REFUSED = /^no server running on (.+)$/mu;
/** After a refusal that proves nothing: ask again, for about a second. */
const RETRIES = 3;
const RETRY_PAUSE_MS = 350;

/** {@link readTmux} for a caller that must tell "not there" from "no answer". */
export function askTmux(
  server: TmuxServer,
  args: readonly string[],
  probe: RefusalProbe = systemRefusalProbe,
): TmuxAnswer {
  const first = ask(server, args);
  if (!("refused" in first)) return first;
  const holder = socketHolder(first.refused, probe);
  if (holder === "nobody") return { answer: "no-server" };
  for (let retry = 0; retry < RETRIES; retry += 1) {
    probe.pause(RETRY_PAUSE_MS);
    const next = ask(server, args);
    if (!("refused" in next)) return next;
  }
  const message = refusalMessage(first.refused, holder);
  return {
    answer: "unknown",
    error: new TmuxError(message, "TMUX_UNAVAILABLE", { cause: first.error }),
  };
}

function ask(
  server: TmuxServer,
  args: readonly string[],
): TmuxAnswer | { readonly refused: string; readonly error: TmuxError } {
  try {
    return { answer: "output", output: readTmux(server, args) };
  } catch (error) {
    const failure = error as TmuxError;
    if (failure.code === "SESSION_NOT_FOUND") return { answer: "no-session" };
    if (failure.code === "TMUX_UNAVAILABLE") {
      const said = String((failure.cause as { stderr?: unknown } | undefined)?.stderr ?? "");
      if (NO_SOCKET.test(said)) return { answer: "no-server" };
      const refused = REFUSED.exec(said)?.[1];
      if (refused) return { refused, error: failure };
    }
    return { answer: "unknown", error: failure };
  }
}
