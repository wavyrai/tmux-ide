import {
  execFile,
  execFileSync,
  spawn,
  type ExecFileOptions,
  type ExecFileSyncOptions,
} from "node:child_process";
import { TmuxError } from "./errors.ts";
import { tmuxArguments } from "./literal-argument.ts";

const DEBUG = process.env.TMUX_IDE_DEBUG === "1";

const SESSION_NOT_FOUND_PATTERNS = [
  "can't find session",
  "can't find window",
  "can't find pane",
  "unknown target",
  "no such session",
];
const ENVIRONMENT_VARIABLE_NOT_FOUND_PATTERNS = ["unknown variable:"];

const TMUX_UNAVAILABLE_PATTERNS = [
  "failed to connect to server",
  "no server running",
  "error connecting to",
  "connection refused",
];

declare global {
  // Toggled by the CLI's --verbose flag.
  var __tmuxIdeVerbose: boolean | undefined;
}

/** `--verbose` shows every tmux command. */
export function logTmuxCommand(args: readonly string[]): void {
  if (DEBUG || globalThis.__tmuxIdeVerbose) console.error(`  [tmux] ${args.join(" ")}`);
}

type Executor = typeof execFileSync;
type Spawner = typeof spawn;

let _executor: Executor = execFileSync;
let _spawner: Spawner = spawn;

/** @internal Replace the executor for testing. Returns a restore function. */
export function _setExecutor(fn: Executor): () => void {
  const prev = _executor;
  _executor = fn;
  return () => {
    _executor = prev;
  };
}

/** @internal Replace the spawner for testing. Returns a restore function. */
export function _setSpawner(fn: Spawner): () => void {
  const prev = _spawner;
  _spawner = fn;
  return () => {
    _spawner = prev;
  };
}

/** @internal Access the spawner (used by monitor.ts to keep one mock surface). */
export function _getSpawner(): Spawner {
  return _spawner;
}

type TmuxClientResolver = (
  environment: NodeJS.ProcessEnv,
  cwd?: string | URL,
) => {
  executable: string;
  environment: NodeJS.ProcessEnv;
  /** Global options put before every command, e.g. `["-S", socket]` to pin one server. */
  globalArgs?: readonly string[];
};

/**
 * After {@link lostServer}: the client to run the same command with, or the
 * error to show, thrown. Only when the first one surely never delivered it.
 */
type TmuxClientReplacement = (
  used: ReturnType<TmuxClientResolver>,
  lost: TmuxError,
) => ReturnType<TmuxClientResolver>;

let clientResolver: TmuxClientResolver | undefined;
let clientReplacement: TmuxClientReplacement | undefined;

/** Configure ordinary clients at the host composition root; pinned runners are unaffected. */
export function configureTmuxClientResolver(
  resolver: TmuxClientResolver,
  replacement?: TmuxClientReplacement,
): () => void {
  const previous = [clientResolver, clientReplacement] as const;
  clientResolver = resolver;
  clientReplacement = replacement;
  return () => {
    [clientResolver, clientReplacement] = previous;
  };
}

/**
 * tmux lost its server during the command. These words alone don't say whether
 * the command was carried out: a server that dies gives them, and so does one
 * that never understood this client (#1246).
 */
export const lostServer = (error: unknown): error is TmuxError =>
  error instanceof TmuxError &&
  /^server exited unexpectedly$/mu.test(
    String((error.cause as { stderr?: unknown } | undefined)?.stderr ?? ""),
  );

let limited: { readonly limitMs: number; over: boolean } | undefined;

/**
 * Runs `work` with a limit on each `runTmux` in it. After one that ran into it,
 * the others fail at once and so does `work`, also when it ignores failures.
 */
export function withTmuxLimit(limitMs: number, work: () => void): void {
  const previous = limited;
  const current = (limited = { limitMs, over: false });
  try {
    work();
  } catch (error) {
    if (!current.over) throw error;
  } finally {
    limited = previous;
  }
  if (current.over)
    throw new TmuxError(`tmux did not answer within ${limitMs / 1000} s`, "TMUX_TIMEOUT");
}

function runLimited(run: (limit: ExecFileSyncOptions) => string | Buffer): string | Buffer {
  const current = limited;
  if (!current) return run({});
  if (current.over) throw new TmuxError("tmux did not answer before", "TMUX_TIMEOUT");
  try {
    return run({ timeout: current.limitMs, killSignal: "SIGKILL" });
  } catch (error) {
    const { cause } = error as { cause?: { code?: unknown } };
    current.over = cause?.code === "ETIMEDOUT";
    throw error;
  }
}

export function runTmux(args: string[], options: ExecFileSyncOptions = {}): string | Buffer {
  if ((options.env ?? process.env).TMUX_IDE_RUNTIME_MODE === "development") {
    throw new Error("Development tmux operations require an explicitly pinned namespace runner");
  }
  const resolved = clientResolver?.(options.env ?? process.env, options.cwd);
  const runWith = (client: typeof resolved) =>
    runLimited((limit) =>
      runTmuxBinary(
        client?.executable ?? "tmux",
        client?.globalArgs?.length ? [...client.globalArgs, ...args] : args,
        { ...limit, ...options, ...(client && { env: client.environment }) },
      ),
    );
  try {
    return runWith(resolved);
  } catch (error) {
    if (!resolved || !clientReplacement || !lostServer(error)) throw error;
    return runWith(clientReplacement(resolved, error));
  }
}

/** tmux refuses a message of 16 KB; this leaves room for what it adds. */
const JOINED_BYTES = 8_000;

/**
 * Run commands that only set something, many in one tmux call: a call of its
 * own takes about 20 ms each. After a failure tmux drops the rest of a call, so
 * then they run one by one, and the one that fails throws as it always did.
 * Only for commands that may run twice.
 */
export function runTmuxJoined(commands: readonly string[][], options?: ExecFileSyncOptions): void {
  const calls: string[][][] = [];
  let bytes = Infinity;
  for (const command of commands) {
    const size = command.reduce((sum, arg) => sum + Buffer.byteLength(arg) + 1, 2);
    if (bytes + size > JOINED_BYTES) {
      calls.push([]);
      bytes = 0;
    }
    calls.at(-1)!.push(command);
    bytes += size;
  }
  for (const call of calls) {
    try {
      runTmux(
        call.flatMap((command, index) => (index ? [";", ...command] : command)),
        options,
      );
    } catch (error) {
      if (call.length === 1) throw error;
      for (const command of call) runTmux(command, options);
    }
  }
}

/**
 * A tmux client may implicitly create the server. Keep the caller's ordinary
 * execution context, but never let a headless parent's color opt-out become
 * the server-global environment inherited by interactive sessions.
 */
export function sanitizeTmuxClientEnvironment(
  source: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = {
    ...source,
    COLORTERM: "truecolor",
    COLORFGBG: "15;0",
  };
  delete environment.NO_COLOR;
  return environment;
}

/** Execute a daemon-pinned tmux binary without consulting PATH at mutation time. */
export function runTmuxBinary(
  executable: string,
  args: string[],
  options: ExecFileSyncOptions = {},
): string | Buffer {
  logTmuxCommand(args);

  const execOptions: ExecFileSyncOptions = {
    stdio: ["ignore", "pipe", "pipe"],
    ...options,
    env: sanitizeTmuxClientEnvironment(options.env ?? process.env),
  };

  try {
    return _executor(executable, tmuxArguments(args), execOptions);
  } catch (error) {
    throw classifyTmuxError(error);
  }
}

/**
 * Async twin of {@link runTmuxBinary}: the same pinned-executable contract and
 * the same `TmuxError` classification, but the child runs off the event loop so
 * a daemon mutation path never stalls other connected clients while tmux
 * answers. The classified error keeps the raw execFile error as `cause`.
 */
export function runTmuxBinaryAsync(
  executable: string,
  args: string[],
  options: ExecFileOptions & { readonly signal?: AbortSignal } = {},
): Promise<string> {
  logTmuxCommand(args);
  return new Promise<string>((resolve, reject) => {
    execFile(
      executable,
      tmuxArguments(args),
      {
        windowsHide: true,
        ...options,
        encoding: "utf8",
        env: sanitizeTmuxClientEnvironment(options.env ?? process.env),
      },
      (error, stdout) => {
        if (error) reject(classifyTmuxError(error));
        else resolve(stdout);
      },
    );
  });
}

/** Map a raw child-process failure to the shared `TmuxError` code taxonomy. */
export function classifyTmuxError(error: unknown): TmuxError {
  const detail = getErrorDetail(error).toLowerCase();

  if (SESSION_NOT_FOUND_PATTERNS.some((pattern) => detail.includes(pattern))) {
    return new TmuxError("tmux session was not found", "SESSION_NOT_FOUND", {
      cause: error as Error,
    });
  }

  if (ENVIRONMENT_VARIABLE_NOT_FOUND_PATTERNS.some((pattern) => detail.includes(pattern))) {
    return new TmuxError(
      "tmux environment variable was not found",
      "ENVIRONMENT_VARIABLE_NOT_FOUND",
      { cause: error as Error },
    );
  }

  if (TMUX_UNAVAILABLE_PATTERNS.some((pattern) => detail.includes(pattern))) {
    return new TmuxError("tmux is unavailable or its socket is inaccessible", "TMUX_UNAVAILABLE", {
      cause: error as Error,
    });
  }

  return new TmuxError("tmux command failed", "TMUX_ERROR", {
    cause: error as Error,
  });
}

function getErrorDetail(error: unknown): string {
  const stderr = (error as { stderr?: string | Buffer })?.stderr;
  if (typeof stderr === "string" && stderr.length > 0) return stderr;
  if (Buffer.isBuffer(stderr) && stderr.length > 0) return stderr.toString("utf-8");
  return (error as Error)?.message ?? "";
}
