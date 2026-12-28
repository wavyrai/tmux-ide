import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, fstatSync, mkdirSync, openSync, readSync } from "node:fs";
import { join } from "node:path";
import { launch, type LaunchOptions } from "../launch.ts";
import { restart } from "../restart.ts";
import { resolveCliCommand } from "./cli-command.ts";
import { resolveProjectConfigContext } from "./config-context.ts";
import { daemonTmuxSessionEnvironment } from "./daemon-tmux-server.ts";
import { IdeError } from "./errors.ts";
import { resolveRuntimeNamespace, runtimeOwnedPath } from "./runtime-namespace.ts";

const HOOK_LIMIT_MS = 60_000;
/** A whole start: its hook, and the session after it. */
const COMMAND_LIMIT_MS = 90_000;
const STOP_MS = 2_000;
/** What a failed program said last, enough to see why. */
const OUTPUT_CHARS = 4_000;

type Options = Pick<LaunchOptions, "json" | "attach">;
type RunBefore = (command: string, dir: string) => Promise<void>;

interface Start {
  readonly sessionName: string;
  /** Why it may not go on. */
  stopped: string | null;
  /** Ends the program that runs for it now, with all that it started. */
  endProgram: (() => Promise<void>) | null;
  /** Whether it got through; never rejects. */
  done: Promise<boolean>;
}

let accepting = true;
const starting = new Map<string, Start>();
/** Starts that do not know their session's name yet. */
const lookups = new Set<Promise<unknown>>();
const groups = new Set<number>();
// A forced exit skips the ordinary stop.
process.once("exit", () => {
  for (const group of groups) signalGroup(group, "SIGKILL");
});

/**
 * Start a project from the daemon. Its `before` hook can take a minute, so it
 * runs beside the daemon, and a second start in that time is refused.
 */
export const launchProject = (dir: string, options: Options = {}): Promise<void> =>
  startOnce(dir, (runBefore) => launch(dir, { ...options, runBefore }));

export const restartProject = (dir: string, options: Options = {}): Promise<void> =>
  startOnce(dir, (runBefore) => restart(dir, { ...options, runBefore }));

/**
 * The same, by the `tmux-ide` command beside the daemon, for the HTTP routes: a
 * start is more than a hundred tmux calls, one after another. The command gets
 * the daemon's server in TMUX, so it cannot choose another one.
 */
export const runProjectCommand = (dir: string, command: "launch" | "restart"): Promise<void> =>
  startOnce(dir, async (_, start) => {
    const [file, ...args] = resolveCliCommand();
    // `start`: without a command, `--json` only lists the projects.
    args.push(command === "restart" ? "restart" : "start", "--json");
    await runProgram(
      start,
      { file: file!, args, cwd: dir, limitMs: COMMAND_LIMIT_MS },
      (reason, output) =>
        new IdeError(withOutput(`tmux-ide could not ${command} the project (${reason})`, output), {
          code: "PROJECT_START_FAILED",
        }),
    );
  });

export function acceptProjectStarts(): void {
  accepting = true;
}

/** End every start with all that runs for it. */
export async function stopProjectStarts(): Promise<void> {
  accepting = false;
  await Promise.all([...starting.values()].map((start) => end(start, "the daemon stopped")));
}

/**
 * Stop a project that is starting. True when no session came of it. False when
 * there was no start, or when it was past its hook: then it has ended here, and
 * its session is there to be stopped like any other.
 */
export async function stopProjectStart(sessionName: string): Promise<boolean> {
  await Promise.allSettled(lookups);
  const start = starting.get(sessionName);
  if (!start) return false;
  await end(start, "the project was stopped");
  return !(await start.done);
}

async function end(start: Start, reason: string): Promise<void> {
  start.stopped ??= reason;
  await start.endProgram?.();
}

/** A restart has ended the session by then, so looking it up finds nothing. */
export const projectIsStarting = (sessionName: string): boolean => starting.has(sessionName);

export const alreadyStarting = (sessionName: string): string =>
  `"${sessionName}" is already starting. Try again when that has ended.`;

async function startOnce(
  dir: string,
  run: (runBefore: RunBefore, start: Start) => Promise<void>,
): Promise<void> {
  // One step from name to `starting`: a Stop that waited for the lookup must find it.
  const lookup = resolveProjectConfigContext(dir).then(({ sessionName }) => register(sessionName));
  lookups.add(lookup);
  const { start, finish } = await lookup.finally(() => lookups.delete(lookup));
  let started = false;
  try {
    await run((command, cwd) => runBefore(start, command, cwd), start);
    started = true;
  } finally {
    finish(started);
  }
}

function register(sessionName: string): { start: Start; finish: (started: boolean) => void } {
  if (projectIsStarting(sessionName))
    throw new IdeError(alreadyStarting(sessionName), { code: "PROJECT_STARTING" });
  let resolveDone = (_started: boolean): void => undefined;
  const done = new Promise<boolean>((resolve) => (resolveDone = resolve));
  const start: Start = { sessionName, stopped: null, endProgram: null, done };
  starting.set(sessionName, start);
  return {
    start,
    finish: (started) => {
      starting.delete(sessionName);
      resolveDone(started);
    },
  };
}

function signalGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
  } catch {
    // The group is gone.
  }
}

/**
 * Where a start writes. A file, not a pipe: a hook may leave a program running
 * (`npm run dev &`), and that one must be able to write after the daemon ended.
 */
function openOutput(sessionName: string): { path: string; fd: number } | null {
  const id = createHash("sha256").update(sessionName).digest("hex").slice(0, 8);
  const name = `${encodeURIComponent(sessionName).slice(0, 80)}-${id}.log`;
  try {
    const directory = runtimeOwnedPath(join(resolveRuntimeNamespace().registryDir, "project-logs"));
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const path = join(directory, name);
    closeSync(openSync(path, "w", 0o600));
    return { path, fd: openSync(path, "a") };
  } catch {
    // No place to write is no reason not to start.
    return null;
  }
}

/** Only the end: a program that keeps writing can make the file very large. */
function endOf(path: string | undefined): string {
  if (!path) return "";
  let fd: number | null = null;
  try {
    fd = openSync(path, "r");
    const { size } = fstatSync(fd);
    const bytes = Buffer.alloc(Math.min(size, OUTPUT_CHARS));
    const read = readSync(fd, bytes, 0, bytes.length, size - bytes.length);
    return bytes.toString("utf8", 0, read);
  } catch {
    return "";
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

const withOutput = (message: string, output: string): string =>
  output.trim() ? `${message}\n${output.trim()}` : message;

const runBefore = (start: Start, command: string, cwd: string): Promise<void> =>
  runProgram(
    start,
    { file: "/bin/sh", args: ["-c", command], cwd, limitMs: HOOK_LIMIT_MS },
    (reason, output) =>
      new IdeError(withOutput(`The before hook failed: ${command} (${reason})`, output), {
        code: "BEFORE_HOOK_FAILED",
      }),
  );

function runProgram(
  start: Start,
  program: { file: string; args: string[]; cwd: string; limitMs: number },
  fail: (reason: string, output: string) => Error,
): Promise<void> {
  if (!accepting) start.stopped ??= "the daemon stopped";
  if (start.stopped) return Promise.reject(fail(start.stopped, ""));
  return new Promise((resolve, reject) => {
    const written = openOutput(start.sessionName);
    const output = written?.fd ?? "ignore";
    // A process group of its own, so that it can end with everything it started.
    const child = spawn(program.file, program.args, {
      cwd: program.cwd,
      env: daemonTmuxSessionEnvironment(),
      detached: true,
      stdio: ["ignore", output, output],
    });
    if (written) closeSync(written.fd);
    let tooLong: string | null = null;
    let settled = false;
    let resolveExited = (): void => undefined;
    const exited = new Promise<void>((done) => (resolveExited = done));
    if (child.pid) groups.add(child.pid);
    const signal = (name: NodeJS.Signals) => {
      if (child.pid) signalGroup(child.pid, name);
    };
    const stop = async (): Promise<void> => {
      signal("SIGTERM");
      const force = setTimeout(() => signal("SIGKILL"), STOP_MS);
      await exited;
      clearTimeout(force);
      // It ended; what it started may have ignored the request.
      signal("SIGKILL");
    };
    const limit = setTimeout(() => {
      tooLong = `longer than ${program.limitMs / 1000} seconds`;
      void stop();
    }, program.limitMs);
    const settle = (error: Error | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(limit);
      start.endProgram = null;
      if (child.pid) groups.delete(child.pid);
      resolveExited();
      if (error) reject(error);
      else resolve();
    };
    start.endProgram = stop;
    child.once("error", (error) => settle(fail(error.message, "")));
    child.once("exit", (code, name) => {
      if (code === 0 && !start.stopped && !tooLong) return settle(null);
      const reason = start.stopped ?? tooLong ?? (name ? `ended by ${name}` : `exit code ${code}`);
      settle(fail(reason, endOf(written?.path)));
    });
  });
}
