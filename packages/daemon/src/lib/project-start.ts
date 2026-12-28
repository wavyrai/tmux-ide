import { spawn } from "node:child_process";
import { launch, type LaunchOptions } from "../launch.ts";
import { restart } from "../restart.ts";
import { resolveProjectConfigContext } from "./config-context.ts";
import { daemonTmuxSessionEnvironment } from "./daemon-tmux-server.ts";
import { IdeError } from "./errors.ts";

const HOOK_LIMIT_MS = 60_000;
const HOOK_STOP_MS = 2_000;
/** What a failed hook said last, enough to see why. */
const HOOK_OUTPUT_CHARS = 4_000;

type Start = Pick<LaunchOptions, "json" | "attach">;

let accepting = true;
const starting = new Set<string>();
const hooks = new Set<(reason: string) => Promise<void>>();
const groups = new Set<number>();
// A forced exit skips the ordinary stop.
process.once("exit", () => {
  for (const group of groups) signalGroup(group, "SIGKILL");
});

/**
 * Start a project from the daemon. Its `before` hook can take a minute, so it
 * runs beside the daemon, and a second start in that time is refused.
 */
export const launchProject = (dir: string, options: Start = {}): Promise<void> =>
  startOnce(dir, () => launch(dir, { ...options, runBefore }));

export const restartProject = (dir: string, options: Start = {}): Promise<void> =>
  startOnce(dir, () => restart(dir, { ...options, runBefore }));

export function acceptProjectStarts(): void {
  accepting = true;
}

/** End every hook, with all that it started; the sessions they were for do not start. */
export async function stopProjectStarts(): Promise<void> {
  accepting = false;
  await Promise.all([...hooks].map((stop) => stop("the daemon stopped")));
}

/** A restart has ended the session by then, so looking it up finds nothing. */
export const projectIsStarting = (sessionName: string): boolean => starting.has(sessionName);

export const alreadyStarting = (sessionName: string): string =>
  `"${sessionName}" is already starting. Try again when that has ended.`;

async function startOnce(dir: string, start: () => Promise<void>): Promise<void> {
  const { sessionName } = await resolveProjectConfigContext(dir);
  if (projectIsStarting(sessionName))
    throw new IdeError(alreadyStarting(sessionName), { code: "PROJECT_STARTING" });
  starting.add(sessionName);
  try {
    await start();
  } finally {
    starting.delete(sessionName);
  }
}

function signalGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
  } catch {
    // The group is gone.
  }
}

function runBefore(command: string, cwd: string): Promise<void> {
  const fail = (reason: string, output: string) =>
    new IdeError(
      `The before hook failed: ${command} (${reason})${output.trim() && `\n${output.trim()}`}`,
      { code: "BEFORE_HOOK_FAILED" },
    );
  if (!accepting) return Promise.reject(fail("the daemon stopped", ""));
  return new Promise((resolve, reject) => {
    // A process group of its own, so that it can end with everything it started.
    const child = spawn("/bin/sh", ["-c", command], {
      cwd,
      env: daemonTmuxSessionEnvironment(),
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    let ended: string | null = null;
    let settled = false;
    let resolveExited = (): void => undefined;
    const exited = new Promise<void>((done) => (resolveExited = done));
    for (const stream of [child.stdout, child.stderr])
      stream.setEncoding("utf8").on("data", (text: string) => {
        output = (output + text).slice(-HOOK_OUTPUT_CHARS);
      });
    if (child.pid) groups.add(child.pid);
    const signal = (name: NodeJS.Signals) => {
      if (child.pid) signalGroup(child.pid, name);
    };
    const stop = async (reason: string): Promise<void> => {
      ended ??= reason;
      signal("SIGTERM");
      const force = setTimeout(() => signal("SIGKILL"), HOOK_STOP_MS);
      await exited;
      clearTimeout(force);
      // The shell ended; what it started may have ignored the request.
      signal("SIGKILL");
    };
    const limit = setTimeout(
      () => void stop(`longer than ${HOOK_LIMIT_MS / 1000} seconds`),
      HOOK_LIMIT_MS,
    );
    const settle = (error: Error | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(limit);
      hooks.delete(stop);
      if (child.pid) groups.delete(child.pid);
      resolveExited();
      if (error) reject(error);
      else resolve();
    };
    hooks.add(stop);
    child.once("error", (error) => settle(fail(error.message, output)));
    // `exit`, not `close`: a hook may leave a server running that holds the pipes.
    child.once("exit", (code, name) => {
      if (code === 0 && !ended) return settle(null);
      // Its last output can still be on the way.
      const report = () =>
        settle(fail(ended ?? (name ? `ended by ${name}` : `exit code ${code}`), output));
      child.once("close", report);
      setTimeout(report, 200);
    });
  });
}
