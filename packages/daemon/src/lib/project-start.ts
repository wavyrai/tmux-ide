import { spawn } from "node:child_process";
import { launch, type LaunchOptions } from "../launch.ts";
import { restart } from "../restart.ts";
import { resolveCliCommand } from "./cli-command.ts";
import { resolveProjectConfigContext } from "./config-context.ts";
import { daemonTmuxSessionEnvironment } from "./daemon-tmux-server.ts";
import { IdeError } from "./errors.ts";

const HOOK_LIMIT_MS = 60_000;
/** A whole start: its hook, and the session after it. */
const COMMAND_LIMIT_MS = 90_000;
const STOP_MS = 2_000;
/** What a failed program said last, enough to see why. */
const OUTPUT_CHARS = 4_000;

type Options = Pick<LaunchOptions, "json" | "attach">;
type RunBefore = (command: string, dir: string) => Promise<void>;

interface Start {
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
    args.push(...(command === "restart" ? ["restart", "--json"] : ["--json"]));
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
  const start: Start = { stopped: null, endProgram: null, done };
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
    // A process group of its own, so that it can end with everything it started.
    const child = spawn(program.file, program.args, {
      cwd: program.cwd,
      env: daemonTmuxSessionEnvironment(),
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    let tooLong: string | null = null;
    let settled = false;
    let resolveExited = (): void => undefined;
    const exited = new Promise<void>((done) => (resolveExited = done));
    for (const stream of [child.stdout, child.stderr])
      stream.setEncoding("utf8").on("data", (text: string) => {
        output = (output + text).slice(-OUTPUT_CHARS);
      });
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
    child.once("error", (error) => settle(fail(error.message, output)));
    // `exit`, not `close`: a hook may leave a server running that holds the pipes.
    child.once("exit", (code, name) => {
      if (code === 0 && !start.stopped && !tooLong) return settle(null);
      // Its last output can still be on the way.
      const report = () =>
        settle(
          fail(
            start.stopped ?? tooLong ?? (name ? `ended by ${name}` : `exit code ${code}`),
            output,
          ),
        );
      child.once("close", report);
      setTimeout(report, 200);
    });
  });
}
