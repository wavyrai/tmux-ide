import {
  execFile,
  execFileSync,
  spawn,
  type ChildProcessWithoutNullStreams,
  type ExecFileSyncOptions,
} from "node:child_process";
import { TmuxError } from "./errors.ts";
import { tmuxArguments } from "./literal-argument.ts";
import {
  asyncRefusalProbe,
  deletedMessage,
  lookForDeletedHolder,
  lookForHolder,
  refusalMessage,
  socketHolder,
  systemRefusalProbe,
  type AsyncRefusalProbe,
  type RefusalProbe,
} from "./refused-socket.ts";
import { classifyTmuxError, logTmuxCommand } from "./runner.ts";
import { inTurn, value, withoutWaiting, type Steps } from "./steps.ts";

/**
 * The one entry that starts tmux (#1198). Every call names its server, ends
 * within a limit unless its comment says otherwise, and fails with a `TmuxError`.
 *
 * Two rules for callers. A call that ran into its limit never means "not
 * there": ask with {@link askTmux} when that matters. And a change that ran
 * into it is never repeated by itself, because tmux can still carry it out.
 *
 * Every call has `-N`, so that tmux never starts a server for it. Without that,
 * `attach-session` and `list-keys` do as well, also in the place of a server
 * that is only too busy to answer. tmux has `-N` since 3.2.
 *
 * Every call whose output we read has `-u`: tmux then prints UTF-8 to this one
 * client. Without it, and in a locale such as `LC_ALL=C`, it prints a tab and
 * each letter such as "ö" as "_" (#1271). It changes no locale, and nothing for
 * the server or the programs in it. A client that draws doesn't get it: whether
 * the terminal shows UTF-8 is for the locale to say.
 */
export interface TmuxServer {
  readonly executable: string;
  /** Passed on as it is: tmux reads the colours of the terminal from it. */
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

/** What a tmux before 3.2 says to `-N`. */
const NO_SUCH_OPTION = /option -- '?N\b/u;

/** The program alone: its version is asked without a server. */
type TmuxProgram = Omit<TmuxServer, "select">;

const VERSION = ["-V"];
const VERSION_LIMIT_MS = 3_000;

/** What the program itself says, such as "tmux 3.4". */
export function readTmuxVersion(
  program: TmuxProgram,
  { limitMs = VERSION_LIMIT_MS }: Limit = {},
): string {
  try {
    return execFileSync(program.executable, VERSION, {
      ...callOptions(program, limitMs),
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  } catch (error) {
    throw startError(program, VERSION, limitMs, error);
  }
}

/** {@link readTmuxVersion} without holding up the process: for the daemon. */
export function readTmuxVersionAsync(
  program: TmuxProgram,
  { limitMs = VERSION_LIMIT_MS }: Limit = {},
): Promise<string> {
  return started(program, VERSION, VERSION, limitMs).then((version) => version.trim());
}

/** {@link readTmuxVersion}, or null. Only after a failure: it is a call more. */
export function tmuxProgramVersion(program: TmuxProgram): string | null {
  try {
    return readTmuxVersion(program, { limitMs: 2_000 });
  } catch {
    return null;
  }
}

/** Which tmux it is, and what to do. */
function tooOldMessage(server: TmuxProgram): string {
  const version = tmuxProgramVersion(server) ?? "an old tmux";
  return [
    `${server.executable} is ${version}, and tmux-ide needs tmux 3.7 or newer.`,
    "Upgrade it, or set TMUX_IDE_TMUX_BIN to the full path of a newer tmux. Then run this command again.",
  ].join("\n");
}

/** Without tmux's own options, such as `-u`, that stand before it. */
const commandName = (args: readonly string[]): string =>
  `tmux ${args.find((arg) => !arg.startsWith("-")) ?? ""}`.trim();

function commandLine(server: TmuxServer, args: readonly string[], own: readonly string[]) {
  const line = [...server.select, ...own, ...tmuxArguments(args)];
  logTmuxCommand(line);
  return line;
}

/** What went wrong, from Node's error. The command's arguments stay out of the message. */
function startError(
  server: TmuxProgram,
  args: readonly string[],
  limitMs: number,
  error: unknown,
): TmuxError {
  // For a version, which program it is says the most.
  const name = args === VERSION ? `${server.executable} -V` : commandName(args);
  const { code, killed, signal, stderr } = error as {
    code?: unknown;
    killed?: unknown;
    signal?: unknown;
    stderr?: unknown;
  };
  if (code === "ENOBUFS" || code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER")
    return new TmuxError(`${name} gave too much output`, "TMUX_OUTPUT_TOO_LARGE", {
      cause: error,
    });
  if (code === "ETIMEDOUT" || killed === true)
    return new TmuxError(`${name} did not answer within ${limitMs / 1000} s`, "TMUX_TIMEOUT", {
      cause: error,
    });
  if (code === "ENOENT") {
    // The system says the same for a script whose first line names a program that isn't there.
    const missing =
      args === VERSION
        ? `${server.executable} was not found, or it is a script and the program that runs it was not`
        : "The tmux program was not found";
    return new TmuxError(missing, "TMUX_NOT_FOUND", { cause: error });
  }
  const said = String(stderr ?? "").trim();
  // The message for that asks the version, so a failed question for it must not come here.
  if (args !== VERSION && NO_SUCH_OPTION.test(said))
    return new TmuxError(tooOldMessage(server), "TMUX_TOO_OLD", { cause: error });
  if (!said) {
    // Text is the system's code, for a program that it can't start. A number is the program's own.
    const why =
      typeof code === "string"
        ? `: the system could not start it (${code})`
        : signal
          ? `: ${String(signal)} ended it`
          : "";
    return new TmuxError(`${name} failed${why}`, "TMUX_ERROR", { cause: error });
  }
  return new TmuxError(`${name} failed: ${said}`, classifyTmuxError(error).code, { cause: error });
}

const readable = (mayStartServer: boolean) => (mayStartServer ? ["-u"] : ["-N", "-u"]);

const callOptions = (server: TmuxProgram, limitMs: number, maxOutput = MAX_OUTPUT) => ({
  env: server.environment,
  encoding: "utf8" as const,
  maxBuffer: maxOutput,
  timeout: limitMs,
  // The limit must hold for a client that doesn't react to SIGTERM as well.
  killSignal: "SIGKILL" as const,
});

function run(
  server: TmuxServer,
  args: readonly string[],
  limitMs: number,
  mayStartServer = false,
): string {
  const line = commandLine(server, args, readable(mayStartServer));
  try {
    return execFileSync(server.executable, line, {
      ...callOptions(server, limitMs),
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (error) {
    throw startError(server, args, limitMs, error);
  }
}

/** Ask tmux something, and wait for the answer. For a command, not for the daemon. */
export function readTmux(
  server: TmuxServer,
  args: readonly string[],
  {
    limitMs = READ_LIMIT_MS,
    probe = systemRefusalProbe,
  }: Limit & { readonly probe?: RefusalProbe } = {},
): string {
  try {
    return run(server, args, limitMs);
  } catch (error) {
    throw explained(error as TmuxError, probe);
  }
}

/**
 * Change something, and get what tmux printed. `mayStartServer` only after {@link askTmux} said
 * "no-server": tmux takes a server that is too busy to answer for none.
 */
export function changeTmux(
  server: TmuxServer,
  args: readonly string[],
  {
    mayStartServer = false,
    limitMs = mayStartServer ? START_LIMIT_MS : CHANGE_LIMIT_MS,
    probe = systemRefusalProbe,
  }: Limit & { readonly mayStartServer?: boolean; readonly probe?: RefusalProbe } = {},
): string {
  try {
    return run(server, args, limitMs, mayStartServer);
  } catch (error) {
    throw explained(error as TmuxError, probe);
  }
}

interface AsyncOptions extends Limit {
  readonly mayStartServer?: boolean;
  /** Stops the client. As after a limit, tmux can still carry out a change. */
  readonly signal?: AbortSignal;
  /** For the client's standard input; without it that is empty. */
  readonly input?: string;
  /** In bytes. */
  readonly maxOutput?: number;
  readonly cwd?: string;
}

/**
 * {@link changeTmux}, or a question, without holding up the process. A refusal isn't explained.
 * It settles when the client is gone and its output is closed. For a program that the client left
 * behind with that output open it waits until the limit or `signal`, never longer (#839). The cause
 * of a failure has what the client printed.
 */
export function changeTmuxAsync(
  server: TmuxServer,
  args: readonly string[],
  {
    mayStartServer = false,
    limitMs = mayStartServer ? START_LIMIT_MS : CHANGE_LIMIT_MS,
    signal,
    input,
    maxOutput,
    cwd,
  }: AsyncOptions = {},
): Promise<string> {
  const line = commandLine(server, args, readable(mayStartServer));
  return started(server, args, line, limitMs, { signal, input, maxOutput, cwd });
}

/**
 * Waits until tmux ends the client by itself, as with `wait-for`, or until `signal`. The one call
 * here without a limit: only `signal` stops it, and that is no failure. The client is gone then.
 */
export async function waitForTmux(
  server: TmuxServer,
  args: readonly string[],
  signal: AbortSignal,
): Promise<void> {
  const line = commandLine(server, args, readable(false));
  try {
    // 0 is no limit.
    await started(server, args, line, 0, { signal });
  } catch (error) {
    if (!signal.aborted) throw error;
  }
}

/** Starts it with `line`; an error names `args`. */
function started(
  server: TmuxProgram,
  args: readonly string[],
  line: readonly string[],
  limitMs: number,
  { signal, input, maxOutput, cwd }: Omit<AsyncOptions, "limitMs" | "mayStartServer"> = {},
): Promise<string> {
  const cancelled = (cause?: unknown) =>
    new TmuxError(`${commandName(args)} was cancelled`, "TMUX_CANCELLED", { cause });
  if (signal?.aborted) return Promise.reject(cancelled());
  return new Promise((resolve, reject) => {
    const failed = (error: unknown) => reject(startError(server, args, limitMs, error));
    // Not Node's own limit. It first throws away the output that it hasn't read, and when the
    // client had ended with 0 by then, calls that a success. A list then looks empty.
    const options = { ...callOptions(server, 0, maxOutput), cwd };
    let stopped: "cancelled" | "limit" | undefined;
    let limit: ReturnType<typeof setTimeout> | undefined;
    try {
      const child = execFile(server.executable, line, options, (error, stdout, stderr) => {
        clearTimeout(limit);
        signal?.removeEventListener("abort", cancel);
        // Bun leaves what tmux printed out of the error.
        const cause = error && Object.assign(error, { stdout, stderr });
        if (stopped === "cancelled") reject(cancelled(cause));
        else if (stopped)
          failed(Object.assign(cause ?? new Error(), { stdout, stderr, killed: true }));
        else if (cause) failed(cause);
        else resolve(stdout);
      });
      // Node's own `signal` settles before the client is gone.
      const stop = (why: typeof stopped) => {
        stopped ??= why;
        child.stdout?.destroy();
        child.stderr?.destroy();
        child.kill("SIGKILL");
      };
      const cancel = () => stop("cancelled");
      signal?.addEventListener("abort", cancel, { once: true });
      if (limitMs > 0) limit = setTimeout(() => stop("limit"), limitMs);
      // The client can end without reading it; its exit says what happened.
      child.stdin?.once("error", () => undefined);
      child.stdin?.end(input);
    } catch (error) {
      // Thrown at once for a file that the system can't run.
      failed(error);
    }
  });
}

/** tmux says "no server running" for a server that only refuses; say which it is. */
function explained(failure: TmuxError, probe: RefusalProbe): TmuxError {
  const refused = refusedSocket(failure);
  const holder = refused === null ? "nobody" : socketHolder(refused, probe);
  if (refused === null || holder === "nobody") return failure;
  // With tmux's own words, for a caller that reads those.
  const { cause } = failure;
  return new TmuxError(refusalMessage(refused, holder), "TMUX_UNAVAILABLE", { cause });
}

/**
 * A client that stays: it attaches this terminal, or waits while a menu is
 * open. Without `limitMs` it ends by itself. With it, the end of the time is
 * normal and only the client ends: what it opened in tmux stays.
 */
export function openTmux(
  server: TmuxServer,
  args: readonly string[],
  {
    limitMs,
    terminal = false,
    probe = systemRefusalProbe,
  }: Limit & { readonly terminal?: boolean; readonly probe?: RefusalProbe } = {},
): void {
  const line = commandLine(server, args, ["-N"]);
  const options: ExecFileSyncOptions = {
    env: server.environment,
    // tmux draws on the first two only. What it says on the third goes into the error.
    stdio: terminal ? ["inherit", "inherit", "pipe"] : ["ignore", "ignore", "pipe"],
    ...(limitMs === undefined ? {} : { timeout: limitMs, killSignal: "SIGKILL" as const }),
  };
  try {
    execFileSync(server.executable, line, options);
  } catch (error) {
    const failure = startError(server, args, limitMs ?? 0, error);
    if (failure.code === "TMUX_TIMEOUT") return;
    throw terminal ? explained(failure, probe) : failure;
  }
}

/**
 * {@link openTmux} without waiting for it, for a menu that is only an extra: it
 * stays when this process ends, and nothing says so when it can't open.
 */
export function openTmuxAside(server: TmuxServer, args: readonly string[]): void {
  const child = spawn(server.executable, commandLine(server, args, ["-N"]), {
    env: server.environment,
    stdio: "ignore",
    detached: true,
  });
  // Without a listener a missing program would end this process (#1258).
  child.once("error", () => undefined);
  child.unref();
}

/**
 * A client that stays and talks with us through its three pipes, as in control
 * mode. It has no limit and isn't ended for its caller, who also listens for
 * "error": on the process, for a program that can't start, and on each pipe.
 * tmux's own options, such as `-C`, go first in `args`.
 */
export function openTmuxPipes(
  server: TmuxServer,
  args: readonly string[],
): ChildProcessWithoutNullStreams {
  const line = commandLine(server, args, readable(false));
  try {
    return spawn(server.executable, line, { env: server.environment, stdio: "pipe" });
  } catch (error) {
    // Thrown at once for a file that the system can't run.
    throw startError(server, args, 0, error);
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

const NO_SOCKET = /^error connecting to (.+) \(No such file or directory\)$/mu;
const REFUSED = /^no server running on (.+)$/mu;
const saidBy = (failure: TmuxError): string =>
  String((failure.cause as { stderr?: unknown } | undefined)?.stderr ?? "");
const refusedSocket = (failure: TmuxError): string | null =>
  REFUSED.exec(saidBy(failure))?.[1] ?? null;
/** After a refusal that proves nothing: ask again, for about a second. */
const RETRIES = 3;
const RETRY_PAUSE_MS = 350;

interface AskOptions extends Limit {
  readonly deletedSocket?: boolean | "certain";
  readonly beforeNoStart?: boolean;
  readonly serverEnded?: () => boolean;
}

/**
 * {@link readTmux} for a caller that must tell "not there" from "no answer".
 * With `deletedSocket`, a server whose socket file was deleted is "unknown" as
 * well. That takes a call of lsof on macOS, about 30 ms. Before a new start it
 * is "certain": only a process with that exact path counts, and a doubt doesn't.
 * Else a forgotten server somewhere else would block every start (#1251).
 *
 * With `beforeNoStart`, a tmux from before `-N` is asked again without it. Only
 * for a question that starts no server by itself, such as `list-sessions`.
 *
 * `serverEnded` says whether the caller knows that the server's process ended.
 * Then nobody has the socket when lsof can't tell. A process that it names
 * still counts.
 */
export function askTmux(
  server: TmuxServer,
  args: readonly string[],
  probe: RefusalProbe = systemRefusalProbe,
  options: AskOptions = {},
): TmuxAnswer {
  return inTurn(asking(server, args, probe, options, run));
}

/** {@link askTmux} without holding up the process: for the daemon. */
export function askTmuxAsync(
  server: TmuxServer,
  args: readonly string[],
  probe: AsyncRefusalProbe = asyncRefusalProbe,
  options: AskOptions = {},
): Promise<TmuxAnswer> {
  return withoutWaiting(
    asking(server, args, probe, options, (to, line, limitMs, mayStartServer) =>
      changeTmuxAsync(to, line, { limitMs, mayStartServer }),
    ),
  );
}

type Run = (...given: Parameters<typeof run>) => string | Promise<string>;

function* asking(
  server: TmuxServer,
  args: readonly string[],
  probe: AsyncRefusalProbe,
  options: AskOptions,
  run: Run,
): Steps<TmuxAnswer> {
  const first = yield* ask(server, args, options, probe, run);
  if (!("refused" in first)) return first;
  if ((yield* lookForHolder(first.refused, probe)) === "nobody") return { answer: "no-server" };
  for (let retry = 0; retry < RETRIES; retry += 1) {
    yield* value(probe.pause(RETRY_PAUSE_MS));
    const next = yield* ask(server, args, options, probe, run);
    if (!("refused" in next)) return next;
  }
  // Not what it was at first: a server can have ended since, and one odd name
  // in the list makes the answer unclear only as long as it is there.
  const holder = yield* lookForHolder(first.refused, probe);
  if (holder === "nobody" || ("unclear" in holder && options.serverEnded?.()))
    return { answer: "no-server" };
  const message = refusalMessage(first.refused, holder);
  return {
    answer: "unknown",
    error: new TmuxError(message, "TMUX_UNAVAILABLE", { cause: first.error }),
  };
}

function* ask(
  server: TmuxServer,
  args: readonly string[],
  options: AskOptions,
  probe: AsyncRefusalProbe,
  run: Run,
  withoutN = false,
): Steps<TmuxAnswer | { readonly refused: string; readonly error: TmuxError }> {
  const { limitMs = READ_LIMIT_MS, deletedSocket, beforeNoStart, serverEnded } = options;
  try {
    return { answer: "output", output: yield* value(run(server, args, limitMs, withoutN)) };
  } catch (error) {
    const failure = error as TmuxError;
    if (failure.code === "TMUX_TOO_OLD" && beforeNoStart)
      return yield* ask(server, args, { ...options, beforeNoStart: false }, probe, run, true);
    if (failure.code === "SESSION_NOT_FOUND") return { answer: "no-session" };
    const missing = NO_SOCKET.exec(saidBy(failure))?.[1];
    if (missing !== undefined) {
      const holder = deletedSocket
        ? yield* lookForDeletedHolder(missing, probe, deletedSocket === "certain")
        : "nobody";
      if (holder === "nobody" || ("unclear" in holder && serverEnded?.()))
        return { answer: "no-server" };
      const message = deletedMessage(missing, holder, server.executable);
      const error = new TmuxError(message, "TMUX_UNAVAILABLE", { cause: failure });
      return { answer: "unknown", error };
    }
    const refused = refusedSocket(failure);
    if (refused !== null) return { refused, error: failure };
    return { answer: "unknown", error: failure };
  }
}
