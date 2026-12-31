/**
 * The real io behind `tmux-ide servers upgrade` (#766). Every tmux call names
 * its server with `-S <socket>`; nothing here reaches a server by default.
 */
import { execFileSync, spawn } from "node:child_process";
import {
  closeSync,
  fsyncSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { hostname, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { askTmux, type TmuxAnswer } from "@tmux-ide/tmux-bridge";
import { z } from "zod";
import { restoreFleet } from "../restore.ts";
import {
  configFaults,
  FAULTS_ARGV,
  HOLD_SESSION,
  onServer,
  restoreOnServer,
  restoreWithoutConfig,
} from "../restore-server.ts";
import {
  collectFleetSnapshot,
  readSnapshot,
  resolvePaneCommand,
  SNAPSHOT_PANE_FORMAT,
  SNAPSHOT_SESSION_FORMAT,
  type FleetSnapshot,
} from "../tui/chrome/snapshot.ts";
import { readProcessTable } from "../tui/detect/process-tree.ts";
import { isListableSession } from "../tui/team/sessions.ts";
import { resolveBundledTmux, withBundledTmuxResources } from "../lib/bundled-tmux.ts";
import { IdeError } from "../lib/errors.ts";
import { resolveRuntimeNamespace } from "../lib/runtime-namespace.ts";
import { nativeCommands, type TmuxProbe } from "../lib/tmux-server-features.ts";
import { COVERAGE_PANE_FORMAT } from "../restore-shape.ts";
import { REHEARSAL_PANE_FORMAT, rehearsalProblems } from "./plan.ts";
import { processAlive, processGone, processStart } from "../lib/process-identity.ts";
import { takeUpgradeLock } from "./lock.ts";
import {
  NO_ANSWER,
  type ServerFacts,
  type UpgradeIo,
  type UpgradeResult,
  type WorkerState,
} from "./run.ts";
import { SHELL_WORK_FORMAT, shellWorkByPane } from "./shell-work.ts";

/** With room for a busy machine: a pane this list misses holds up `--yes`. */
const processTable = () => readProcessTable({ timeout: 5_000, maxBuffer: 64 * 1024 * 1024 });

/** Which server the command targets, as the user named it. */
export interface UpgradeTarget {
  socketPath?: string;
  socketName?: string;
}

/**
 * The socket to upgrade: `--socket-path`, `--socket-name`, then the
 * TMUX_IDE_TMUX_SOCKET_PATH / _NAME environment (as doctor reads them), the
 * server this shell runs in, else tmux's default socket.
 */
export function targetSocket(
  target: UpgradeTarget,
  environment: NodeJS.ProcessEnv = process.env,
): string {
  if (target.socketPath && target.socketName)
    throw new IdeError("Pass --socket-path or --socket-name, not both.", {
      code: "USAGE",
      exitCode: 2,
    });
  const directory = join(environment.TMUX_TMPDIR || "/tmp", `tmux-${process.getuid?.() ?? 0}`);
  if (target.socketPath) return resolve(target.socketPath);
  if (target.socketName) return join(directory, target.socketName);
  const envPath = environment.TMUX_IDE_TMUX_SOCKET_PATH?.trim();
  if (envPath) return envPath;
  const envName = environment.TMUX_IDE_TMUX_SOCKET_NAME?.trim();
  if (envName) return join(directory, envName);
  const inside = environment.TMUX?.split(",")[0];
  if (inside) return inside;
  return join(directory, "default");
}

function sameFile(a: string, b: string): boolean {
  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    return a === b;
  }
}

const TMUX_LIMIT_MS = 10_000;

const noAnswer = (reason: string, cause: Error) =>
  new IdeError(reason, { code: NO_ANSWER, exitCode: 1, cause });

/** Throws {@link NO_ANSWER} when the time is over: tmux can still do it then. */
function tmux(client: string, socket: string, args: readonly string[]): string {
  try {
    // Without -u, tmux prints a tab as "_" when the locale isn't UTF-8.
    return execFileSync(client, ["-S", socket, "-u", ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: TMUX_LIMIT_MS,
      // On Linux, SIGTERM doesn't end a tmux that waits for the connection (#1267).
      killSignal: "SIGKILL",
      env: withBundledTmuxResources(client, process.env),
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ETIMEDOUT") throw error;
    const command = args.find((arg) => /^[a-z]/u.test(arg)) ?? "";
    throw noAnswer(
      `tmux ${command} did not answer within ${TMUX_LIMIT_MS / 1000} s.`,
      error as Error,
    );
  }
}

/** A question that tells "no server" from "nobody knows" (#1271). */
const ask = (
  client: string,
  socket: string,
  args: readonly string[],
  options: { deletedSocket?: boolean; serverEnded?: () => boolean } = {},
): TmuxAnswer =>
  askTmux(
    {
      executable: client,
      environment: withBundledTmuxResources(client, process.env),
      select: ["-S", socket],
    },
    ["-u", ...args],
    undefined,
    { limitMs: TMUX_LIMIT_MS, ...options },
  );
const sentence = (text: string) => (/[.!?]$/u.test(text) ? text : `${text}.`);

function stderrOf(error: unknown): string {
  const failure = error as { stderr?: unknown; message?: string };
  return String(failure.stderr ?? failure.message ?? "");
}

const NO_SERVER = /no server running|error connecting|failed to connect|connection refused/u;

/**
 * PURE: the executable from `lsof -a -p PID -d txt -Fn` output. The first `n`
 * line of the txt descriptors is the program itself; dylibs follow.
 */
export function executableFromLsof(output: string): string {
  const line = output.split("\n").find((entry) => entry.startsWith("n/"));
  return line ? line.slice(1) : "";
}

/**
 * PURE: a `/proc/<pid>/exe` link as a path to run. After a package upgrade
 * replaced the file, Linux appends " (deleted)"; the path then names the new
 * binary, which is what a fallback restore should run.
 */
export function procExePath(link: string): string {
  return link.replace(/ \(deleted\)$/u, "");
}

/**
 * The binary a process runs, or "" when it can't be read. `ps -o comm=` gives
 * only "tmux" for a server started by its PATH name, so macOS asks lsof.
 */
export function processExecutable(pid: number): string {
  try {
    if (process.platform === "linux") return procExePath(readlinkSync(`/proc/${pid}/exe`));
    const lsof = executableFromLsof(
      execFileSync("/usr/sbin/lsof", ["-a", "-p", String(pid), "-d", "txt", "-Fn"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 5000,
      }),
    );
    if (lsof) return lsof;
  } catch {
    // Fall through to ps.
  }
  try {
    const comm = execFileSync("/bin/ps", ["-o", "comm=", "-p", String(pid)], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 3000,
    }).trim();
    return comm.startsWith("/") ? comm : "";
  } catch {
    return "";
  }
}

/** PURE: tmux ends the server only when both its pid and start time still match. */
export function killGuardArgs(server: { pid: number; startTime: number }): string[] {
  const guard = `#{&&:#{==:#{pid},${server.pid}},#{==:#{start_time},${server.startTime}}}`;
  return ["if-shell", "-F", guard, "kill-server", "display-message -p identity-mismatch"];
}

/** PURE: what the guarded kill's output means. */
export function killOutcome(
  result: { stdout: string } | { stderr: string },
): "ended" | "mismatch" | { error: string } {
  if ("stdout" in result) return result.stdout.includes("identity-mismatch") ? "mismatch" : "ended";
  // kill-server ends the server under the client; that is success.
  if (NO_SERVER.test(result.stderr) || /server exited|lost server/u.test(result.stderr))
    return "ended";
  return { error: result.stderr.trim() || "tmux refused" };
}

/** The pids of this process and its ancestors, nearest first. */
function ancestry(): number[] {
  const pids: number[] = [];
  let pid = process.pid;
  for (let step = 0; step < 64 && pid > 1; step++) {
    pids.push(pid);
    try {
      pid = Number(
        execFileSync("/bin/ps", ["-o", "ppid=", "-p", String(pid)], {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "ignore"],
          timeout: 3000,
        }).trim(),
      );
    } catch {
      break;
    }
    if (!Number.isInteger(pid)) break;
  }
  return pids;
}

/**
 * PURE: the pane (`session:window.pane`) whose process is this process or one
 * of its ancestors, from `#{pane_pid}\t<target>` lines; null when none is.
 */
export function ownPaneFrom(ancestors: readonly number[], lines: readonly string[]): string | null {
  const panes = new Map(
    lines.map((line) => {
      const [pid = "", target = ""] = line.split("\t");
      return [Number(pid), target] as const;
    }),
  );
  const mine = ancestors.find((pid) => panes.has(pid));
  return mine === undefined ? null : (panes.get(mine) ?? null);
}

/** Ask at a terminal. No terminal, a failed read or anything but y/yes is No. */
export async function confirmAt(
  question: string,
  terminal: { isTTY: boolean; ask(text: string): Promise<string>; print(text: string): void },
): Promise<boolean> {
  if (!terminal.isTTY) {
    terminal.print("No terminal to ask in. Pass --yes to go ahead. Nothing was stopped.");
    return false;
  }
  try {
    return answerIsYes(await terminal.ask(question));
  } catch {
    return false;
  }
}

/** PURE: the prompt's answer. Anything but y or yes, including nothing, is No. */
export function answerIsYes(answer: string | null): boolean {
  return answer !== null && /^y(es)?$/iu.test(answer.trim());
}

/** Write a file whole, fsync it and its folder; an earlier one stays until then. */
function writeDurably(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.tmp`;
  const fd = openSync(temporary, "w", 0o600);
  try {
    writeSync(fd, text);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(temporary, path);
  try {
    const dir = openSync(dirname(path), "r");
    try {
      fsyncSync(dir);
    } finally {
      closeSync(dir);
    }
  } catch {
    // Some filesystems refuse a directory fsync; the file itself is synced.
  }
}

/** Makes `~/.tmux-ide/upgrades/<timestamp>`; a run that finds it taken gets the next millisecond. */
export function newUpgradeDirectory(now: Date = new Date()): string {
  const upgrades = join(resolveRuntimeNamespace().stateHome, "upgrades");
  mkdirSync(upgrades, { recursive: true, mode: 0o700 });
  for (let at = now.getTime(); ; at += 1) {
    const directory = join(upgrades, new Date(at).toISOString().replace(/[:.]/gu, "-"));
    try {
      mkdirSync(directory, { mode: 0o700 });
      return directory;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
}

const ServerIdentitySchemaZ = z
  .object({
    host: z.string(),
    socketPath: z.string().min(1),
    pid: z.number().int().positive(),
    startTime: z.number().int().nonnegative(),
    version: z.string(),
    executable: z.string(),
    features: z.enum(["full", "stock", "older", "partial", "unknown"]),
  })
  .strict();
const WorkerStateSchemaZ = z
  .object({
    server: ServerIdentitySchemaZ,
    client: z.string().min(1),
    snapshotPath: z.string().min(1),
    resumeAgents: z.boolean(),
  })
  .strict();

export function parseWorkerState(text: string): WorkerState {
  return WorkerStateSchemaZ.parse(JSON.parse(text));
}

const WorkerResultSchemaZ = z.object({
  status: z.enum([
    "already-full",
    "preview",
    "declined",
    "refused",
    "handed-off",
    "upgraded",
    "failed",
  ]),
  message: z.string(),
  restored: z.array(z.string()).optional(),
  failed: z.array(z.string()).optional(),
});

/** The worker's result, written once at the end; null while it is still running. */
export function readWorkerResult(path: string): UpgradeResult | null {
  try {
    return WorkerResultSchemaZ.parse(JSON.parse(readFileSync(path, "utf8")));
  } catch {
    return null;
  }
}

/** Write the worker's result atomically, so the foreground never reads half a file. */
export function writeWorkerResult(path: string, result: UpgradeResult): void {
  const { status, message, restored, failed } = result;
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, JSON.stringify({ status, message, restored, failed }) + "\n", {
    mode: 0o600,
  });
  renameSync(temporary, path);
}

/** The processes of this tmux that name exactly this socket. */
function processesOn(client: string, socket: string): number[] {
  const listing = execFileSync("/bin/ps", ["-axww", "-o", "pid=,command="], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    maxBuffer: 64 * 1024 * 1024,
    timeout: 5000,
  });
  return listing.split("\n").flatMap((line) => {
    // A server shows the command that started it, or "tmux: server (SOCKET)".
    const at = line.indexOf(socket);
    const next = line[at + socket.length];
    if (at < 0 || !(next === undefined || /[\s)]/u.test(next))) return [];
    const pid = Number.parseInt(line, 10);
    return pid > 0 && sameFile(processExecutable(pid), client) ? [pid] : [];
  });
}

/**
 * Ends the server of a socket that only this process knows. A hangup reaches the
 * whole process group, so it can end the client that starts the server while the
 * server itself is not on its socket yet. Then it is found by its process (#1138).
 */
export async function endScratchServer(client: string, socket: string): Promise<void> {
  try {
    tmux(client, socket, ["kill-server"]);
    return;
  } catch {
    // Never started, already gone, or not on its socket.
  }
  try {
    for (let tries = 0; tries < 20; tries += 1) {
      const pids = processesOn(client, socket);
      if (!pids.length) return;
      for (const pid of pids) {
        try {
          process.kill(pid, tries < 10 ? "SIGTERM" : "SIGKILL");
        } catch {
          // It just ended.
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  } catch {
    // No process list: its panes end after ten minutes, and it with them.
  }
}

const SIGNALS = { SIGHUP: 129, SIGINT: 130, SIGTERM: 143 } as const;

/**
 * Runs `work` with a private server's socket in a temporary folder, and ends
 * that server and removes the folder whatever happens. A signal that would end
 * this process ends the work first, at its next `checkpoint`.
 */
async function withScratchServer<T>(
  client: string,
  prefix: string,
  work: (scratch: {
    folder: string;
    socket: string;
    checkpoint: () => Promise<void>;
  }) => Promise<T>,
): Promise<T> {
  let exitCode = 0;
  const handlers = (Object.keys(SIGNALS) as (keyof typeof SIGNALS)[])
    // The background worker ignores some on purpose.
    .filter((signal) => process.listenerCount(signal) === 0)
    .map((signal) => [signal, () => void (exitCode ||= SIGNALS[signal])] as const);
  for (const [signal, handler] of handlers) process.on(signal, handler);
  // Signals arrive between turns of the event loop, and tmux calls block it.
  const turn = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
  const checkpoint = async () => {
    await turn();
    if (exitCode) throw new Error("interrupted");
  };
  const folder = mkdtempSync(join(tmpdir(), prefix));
  const socket = join(folder, "s");
  try {
    return await work({ folder, socket, checkpoint });
  } finally {
    await endScratchServer(client, socket);
    rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    await turn();
    for (const [signal, handler] of handlers) process.off(signal, handler);
    if (exitCode) process.exit(exitCode);
  }
}

export interface UpgradeIoOptions {
  target: UpgradeTarget;
  /** The CLI entry the detached worker runs (`node <entry> servers upgrade --continue`). */
  cliEntry: string;
  /** Under `--json` the plan and notes go to stderr, so stdout stays one JSON value. */
  json: boolean;
}

export function createUpgradeIo(options: UpgradeIoOptions): UpgradeIo {
  const socket = targetSocket(options.target);
  let directory: string | null = null;
  /** When the process of the server that `kill` ends started. */
  let started = "";
  const runDirectory = () => (directory ??= newUpgradeDirectory());
  const print = (text: string) => (options.json ? console.error(text) : console.log(text));
  return {
    host: () => hostname(),
    bundled() {
      let executable: string | null;
      try {
        executable = resolveBundledTmux();
      } catch (error) {
        throw new IdeError(
          `tmux-ide's own tmux is damaged (${(error as Error).message}). Reinstall tmux-ide. Nothing was stopped.`,
          { code: "BUNDLED_TMUX_INVALID", exitCode: 1 },
        );
      }
      if (!executable) return null;
      const version = execFileSync(executable, ["-V"], {
        encoding: "utf8",
        timeout: 3000,
        env: withBundledTmuxResources(executable, process.env),
      })
        .trim()
        .replace(/^tmux\s+/u, "");
      return { executable, version };
    },
    configuredBinary: () => process.env.TMUX_IDE_TMUX_BIN || undefined,
    identify(client): ServerFacts | null {
      const format = "#{socket_path}\t#{pid}\t#{start_time}\t#{version}";
      const now = ask(client, socket, ["list-sessions", "-F", format], { deletedSocket: true });
      if (now.answer === "unknown")
        throw noAnswer(
          `Could not read the server at ${socket}: ${sentence(now.error.message)}`,
          now.error,
        );
      const line = now.answer === "output" ? (now.output.split("\n")[0] ?? "") : "";
      const [socketPath = "", pid = "", startTime = "", version = ""] = line.split("\t");
      if (!/^\d+$/u.test(pid) || !/^\d+$/u.test(startTime)) return null;
      return {
        socketPath: socketPath || socket,
        pid: Number(pid),
        startTime: Number(startTime),
        version,
        executable: processExecutable(Number(pid)),
      };
    },
    features(client, at) {
      const probe: TmuxProbe = (args) => tmux(client, at, args);
      const answer = nativeCommands(probe);
      return answer === "no-server" ? "unknown" : answer;
    },
    scratchFeatures: (client) =>
      withScratchServer(client, "tmi-upgrade-", async ({ socket: at }) => {
        try {
          // No config and no shell: neither may run anything of the user's.
          tmux(client, at, ["-f", "/dev/null", "new-session", "-d", "-s", "probe", "sleep", "600"]);
          const answer = nativeCommands((args) => tmux(client, at, args));
          return answer === "no-server" ? "unknown" : answer;
        } catch {
          return "unknown";
        }
      }),
    configFaults(client, at) {
      try {
        return configFaults(tmux(client, at, FAULTS_ARGV));
      } catch {
        // An older tmux without hooks: the restore itself will show it.
        return [];
      }
    },
    lock(at) {
      let lock: ReturnType<typeof takeUpgradeLock>;
      try {
        lock = takeUpgradeLock(resolveRuntimeNamespace().stateHome, at);
      } catch (error) {
        throw new IdeError(
          `The upgrade's lock could not be written: ${(error as Error).message}. Nothing was stopped.`,
          { code: "UPGRADE_LOCK", exitCode: 1 },
        );
      }
      if ("heldBy" in lock)
        throw new IdeError(
          `Another upgrade of this server is running (process ${lock.heldBy}). Nothing was stopped by this one.`,
          { code: "UPGRADE_RUNNING", exitCode: 1 },
        );
      return lock;
    },
    endingPanes(client, at) {
      const table = processTable();
      return tmux(client, at, ["list-panes", "-a", "-F", SNAPSHOT_PANE_FORMAT])
        .split("\n")
        .filter(Boolean)
        .flatMap((line) => {
          const [
            session = "",
            window = "",
            ,
            ,
            ,
            pane = "",
            cwd = "",
            cmd = "",
            pid = "0",
            ,
            ,
            hint = "",
          ] = line.split("\t");
          // tmux-ide's own hidden sessions (updater, app host) hold no user work.
          if (isListableSession(session) || session.startsWith("_tmux-ide")) return [];
          const { agent, command } = resolvePaneCommand(cmd, Number(pid) || 0, hint, table);
          return [{ target: `${session}:${window}.${pane}`, cwd, agent, command }];
        });
    },
    shellWork(client, at) {
      const table = processTable();
      const panes = tmux(client, at, ["list-panes", "-a", "-F", SHELL_WORK_FORMAT]);
      return shellWorkByPane(panes.split("\n").filter(Boolean), table);
    },
    listPanes(client, at) {
      const now = ask(client, at, ["list-panes", "-a", "-F", COVERAGE_PANE_FORMAT]);
      if (now.answer === "unknown") throw noAnswer(sentence(now.error.message), now.error);
      if (now.answer !== "output") throw new Error("No tmux server is running here any more.");
      return now.output.split("\n").filter(Boolean);
    },
    collect: (client, at): FleetSnapshot =>
      // Strict: any tmux error throws, so a partial listing never becomes the snapshot.
      collectFleetSnapshot({
        listPanes: () => tmux(client, at, ["list-panes", "-a", "-F", SNAPSHOT_PANE_FORMAT]),
        listSessions: () => tmux(client, at, ["list-sessions", "-F", SNAPSHOT_SESSION_FORMAT]),
        processTable,
      }),
    saveSnapshot(snapshot) {
      const path = join(runDirectory(), "snapshot.json");
      writeDurably(path, JSON.stringify(snapshot, null, 2) + "\n");
      return path;
    },
    loadSnapshot: (path) => readSnapshot(path),
    ownPane(client, at) {
      let lines: string[];
      try {
        lines = tmux(client, at, [
          "list-panes",
          "-a",
          "-F",
          "#{pane_pid}\t#{session_name}:#{window_index}.#{pane_index}",
        ])
          .split("\n")
          .filter(Boolean);
      } catch {
        return null;
      }
      return ownPaneFrom(ancestry(), lines);
    },
    insideTarget(client, at) {
      const inside = process.env.TMUX?.split(",")[0];
      if (inside && sameFile(inside, at)) return true;
      // $TMUX can be unset or wrong; the process tree can't.
      return this.ownPane(client, at) !== null;
    },
    confirm: (question) =>
      confirmAt(question, {
        isTTY: Boolean(process.stdin.isTTY),
        print,
        ask: async (text) => {
          const prompt = createInterface({ input: process.stdin, output: process.stdout });
          try {
            return await prompt.question(text);
          } finally {
            prompt.close();
          }
        },
      }),
    startWorker(work) {
      const folder = runDirectory();
      const statePath = join(folder, "worker.json");
      writeDurably(statePath, JSON.stringify(work, null, 2) + "\n");
      const log = join(folder, "log");
      const resultPath = join(folder, "result.json");
      const fd = openSync(log, "a", 0o600);
      let pid: number;
      try {
        const child = spawn(
          process.execPath,
          [options.cliEntry, "servers", "upgrade", "--continue", statePath],
          // A session of its own and no terminal: a closing pane, a hangup or
          // Ctrl-C in the foreground does not reach it.
          { detached: true, stdio: ["ignore", fd, fd], env: process.env },
        );
        child.unref();
        if (!child.pid) throw new Error("the background worker did not start");
        pid = child.pid;
      } finally {
        closeSync(fd);
      }
      return { log, resultPath, pid };
    },
    async waitForWorker(handle) {
      const note = () => print(`\nThe restart continues in the background. Log: ${handle.log}`);
      const onSignal = () => {
        note();
        process.exit(130);
      };
      process.once("SIGINT", onSignal);
      process.once("SIGTERM", onSignal);
      try {
        const deadline = Date.now() + 10 * 60_000;
        for (;;) {
          const result = readWorkerResult(handle.resultPath);
          if (result) return result;
          if (!processAlive(handle.pid) || Date.now() > deadline) {
            // One last look: it may have written the result just before it exited.
            return readWorkerResult(handle.resultPath);
          }
          await new Promise((resolve) => setTimeout(resolve, 200));
        }
      } finally {
        process.off("SIGINT", onSignal);
        process.off("SIGTERM", onSignal);
      }
    },
    kill(client, server) {
      started = processStart(server.pid);
      // tmux checks the identity itself, so a newer server on the socket is never ended.
      let outcome: ReturnType<typeof killOutcome>;
      try {
        outcome = killOutcome({ stdout: tmux(client, server.socketPath, killGuardArgs(server)) });
      } catch (error) {
        if (error instanceof IdeError) throw error;
        outcome = killOutcome({ stderr: stderrOf(error) });
      }
      if (outcome === "mismatch") throw new Error("another server now answers on that socket");
      if (typeof outcome === "object") throw new Error(outcome.error);
    },
    serverGone(client, { socketPath, pid }) {
      const deadline = Date.now() + 5000;
      const serverEnded = () => processGone(pid, started);
      for (;;) {
        const now = ask(client, socketPath, ["list-sessions", "-F", "#{pid}"], { serverEnded });
        if (now.answer === "no-server") return true;
        if (Date.now() > deadline) {
          if (now.answer !== "unknown") return false;
          throw noAnswer(sentence(now.error.message), now.error);
        }
        execFileSync("/bin/sleep", ["0.1"]);
      }
    },
    processEnded({ pid }) {
      const deadline = Date.now() + 5000;
      for (;;) {
        if (processGone(pid, started)) return true;
        if (Date.now() > deadline) return false;
        execFileSync("/bin/sleep", ["0.1"]);
      }
    },
    async rehearse({ client, snapshotPath }) {
      const snapshot = readSnapshot(snapshotPath);
      if (!snapshot) return ["the snapshot can't be read"];
      return withScratchServer(
        client,
        "tmi-rehearse-",
        async ({ folder, socket: at, checkpoint }) => {
          try {
            // Unadopted, so the trial starts no updater and draws no status bar.
            const copy = join(folder, "snapshot.json");
            const sessions = snapshot.sessions.map((session) => ({ ...session, adopted: false }));
            writeFileSync(copy, JSON.stringify({ ...snapshot, sessions }), { mode: 0o600 });
            // No user config, and no shell of the user's: neither may run anything
            // twice. The first pane has none; tmux runs the others' command in sh.
            tmux(client, at, [
              ...["-f", "/dev/null", "new-session", "-d", "-s", HOLD_SESSION, "sleep", "600", ";"],
              ...["set-option", "-g", "default-shell", "/bin/sh", ";"],
              ...["set-option", "-g", "default-command", "exec sleep 600"],
            ]);
            const outcome = await onServer(client, at, () =>
              restoreFleet({
                from: copy,
                snapshotOnly: true,
                resumeAgents: false,
                resumeFromConfig: false,
                checkpoint,
              }),
            );
            const listing = tmux(client, at, ["list-panes", "-a", "-F", REHEARSAL_PANE_FORMAT]);
            return outcome.problems.length
              ? outcome.problems
              : rehearsalProblems(snapshot, listing.split("\n").filter(Boolean));
          } catch (error) {
            return [stderrOf(error).trim().split("\n")[0] || "the trial server failed"];
          }
        },
      );
    },
    async restore({ client, socket: at, snapshotPath, resumeAgents, userConfig, serverEnded }) {
      const snapshot = readSnapshot(snapshotPath);
      if (!snapshot) throw new Error(`the snapshot at ${snapshotPath} can't be read`);
      const restore = () =>
        restoreFleet({
          finish: true,
          from: snapshotPath,
          snapshotOnly: true,
          resumeAgents,
          resumeFromConfig: false,
        });
      const { outcome, note } = await onServer(
        client,
        at,
        async () =>
          userConfig
            ? { outcome: await restoreOnServer(snapshot, restore, { userConfig }), note: null }
            : await restoreWithoutConfig(snapshot, restore),
        { serverEnded },
      );
      const { restored, failed, others, problems } = outcome;
      return { restored, failed, others, problems, note };
    },
    print,
    nowSec: () => Math.floor(Date.now() / 1000),
  };
}
