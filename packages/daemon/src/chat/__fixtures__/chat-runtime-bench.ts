import { execFile, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { afterAll, afterEach, expect } from "vitest";
import { createFixtureReaper } from "./fixture-reaper.js";
import type { ChatId, ChatItem } from "../chat-model.js";
import { parseChatOption } from "../../terminal/protocol/chat-option.ts";
import { CHAT_PANE_OPTION, type TmuxRun } from "../chat-panes.js";
import { ChatRuntime, type ChatRuntimeOptions } from "../chat-runtime.js";
import { ChatService, type ChatHarness } from "../chat-service.js";
import type { ChatSession } from "../chat-session.js";

/**
 * The live chat-runtime tests' bench (#893, #922): a private tmux server, a
 * chats root and a socket in one temp dir, and the helpers the tests share.
 * A test file calls `useChatBenchHooks()` once at its top level.
 */

/** S2's pid-tied parser, with the pid it accepted, so assertions show the whole stamp. */
export function chatOption(value: string, panePid: string) {
  const badge = parseChatOption(value, panePid);
  return badge === null ? null : { version: 1, pid: Number(panePid), ...badge };
}

const execFileAsync = promisify(execFile);
export const hasTmux = spawnSync("tmux", ["-V"], { stdio: "ignore" }).status === 0;
export const FAKE_AGENT = fileURLToPath(new URL("./fake-acp-agent.mjs", import.meta.url));
export const VIEWER_MAIN = fileURLToPath(new URL("./chat-viewer-main.ts", import.meta.url));
export const HOST = fileURLToPath(new URL("./chat-runtime-host.ts", import.meta.url));
export const TSX_LOADER = pathToFileURL(
  join(dirname(createRequire(import.meta.url).resolve("tsx/package.json")), "dist/loader.mjs"),
).href;

export const reaper = createFixtureReaper();
export const cleanups: Array<() => Promise<void> | void> = [];

/** Registers the cleanup and the reaper's check; call once per test file. */
export function useChatBenchHooks(): void {
  afterEach(async () => {
    try {
      while (cleanups.length > 0) await cleanups.pop()!();
    } finally {
      await reaper.reap();
    }
  });

  afterAll(() => {
    const left = reaper.alive();
    reaper.dispose();
    expect(left).toEqual([]);
  });
}

export interface Bench {
  readonly run: (args: readonly string[]) => string;
  readonly tmuxSocket: string;
  readonly root: string;
  readonly socketPath: string;
  readonly cwd: string;
  readonly target: { session: string; window: string; sourcePane: string };
  readonly cli: readonly string[];
  readonly paneEnv: Record<string, string>;
  readonly agentEnv: Record<string, string>;
  readonly agentLog: () => Array<Record<string, unknown>>;
  readonly grandchildPid: () => number;
  readonly harness: ChatHarness;
  /** The same tmux for the daemon's side: without blocking. */
  readonly tmux: TmuxRun;
  readonly start: (
    extra?: Partial<
      Pick<
        ChatRuntimeOptions,
        | "workspaces"
        | "foregroundGroup"
        | "commandLine"
        | "stoppedChild"
        | "run"
        | "shellChildren"
        | "workDone"
        | "watchIntervalMs"
      >
    >,
  ) => Promise<ChatRuntime>;
}

/** A private tmux server, a chats root and a socket, all in one fresh temp dir; all removed after. */
export function bench(): Bench {
  // Short: the chat socket's path must fit in sun_path.
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "zz-s3r-")));
  const tmuxSocket = join(dir, "t");
  const logFile = join(dir, "agent.jsonl");
  const pidFile = join(dir, "grandchild.pid");
  writeFileSync(logFile, "");
  const run = (args: readonly string[]): string => {
    const result = spawnSync("tmux", ["-S", tmuxSocket, ...args], {
      encoding: "utf8",
      timeout: 5000,
    });
    if (result.status !== 0) throw new Error(result.stderr || `tmux ${args[0]} failed`);
    return result.stdout;
  };
  const tmux: TmuxRun = async (args, signal) => {
    const options = { encoding: "utf8", timeout: 5000, ...(signal && { signal }) } as const;
    return (await execFileAsync("tmux", ["-S", tmuxSocket, ...args], options)).stdout;
  };
  const [session, window, sourcePane] = run([
    "new-session",
    "-d",
    "-s",
    `s3r-${randomUUID().slice(0, 8)}`,
    "-x",
    "160",
    "-y",
    "50",
    "-c",
    dir,
    "-P",
    "-F",
    "#{session_id}\t#{window_id}\t#{pane_id}",
    "sleep",
    "600",
  ])
    .trim()
    .split("\t");
  // A pane split with no command runs this shell, idle: what `here` takes.
  run(["set-option", "-g", "default-shell", "/bin/sh"]);
  const runtimes: ChatRuntime[] = [];
  cleanups.push(async () => {
    await Promise.all(runtimes.map((runtime) => runtime.dispose()));
    spawnSync("tmux", ["-S", tmuxSocket, "kill-server"], { stdio: "ignore" });
    rmSync(dir, { recursive: true, force: true });
  });
  const agentEnv = {
    ...reaper.env,
    FAKE_ACP_LOG: logFile,
    FAKE_ACP_LOAD_SESSION: "1",
    FAKE_ACP_GRANDCHILD_PID_FILE: pidFile,
  };
  const harness: ChatHarness = {
    id: "custom",
    launch: (env) => ({
      command: process.execPath,
      args: [FAKE_AGENT],
      env: { ...env, ...agentEnv },
    }),
  };
  const socketPath = join(dir, "c.sock");
  const cli = [process.execPath, "--import", TSX_LOADER, VIEWER_MAIN, socketPath];
  const paneEnv = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: dir };
  const root = join(dir, "chats");
  return {
    run,
    tmux,
    tmuxSocket,
    root,
    socketPath,
    cwd: dir,
    target: { session: session!, window: window!, sourcePane: sourcePane! },
    cli,
    paneEnv,
    agentEnv,
    harness,
    agentLog: () =>
      readFileSync(logFile, "utf8")
        .split("\n")
        .filter((line) => line.length > 0)
        .map((line) => JSON.parse(line) as Record<string, unknown>),
    grandchildPid: () => Number(readFileSync(pidFile, "utf8")),
    start: async (extra = {}) => {
      const service = new ChatService({
        root,
        harnesses: [harness],
        timings: { closeGraceMs: 300, termGraceMs: 300 },
      });
      const runtime = await ChatRuntime.start({
        service,
        socketPath,
        run: tmux,
        cli,
        paneEnv,
        watchIntervalMs: 100,
        ...extra,
      });
      runtimes.push(runtime);
      return runtime;
    },
  };
}

export async function waitFor(
  check: () => boolean,
  what: string,
  timeoutMs = 15_000,
  explain?: () => string,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline)
      throw new Error(`timed out waiting for ${what}${explain ? `; ${explain()}` : ""}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/**
 * The commands of `pane`'s process and all its descendants, from `ps`. The
 * same on macOS and Linux, whatever name tmux shows for the pane's
 * foreground: /bin/sh is bash on one and dash on the other.
 */
export function paneProcesses(b: Bench, pane: string): string[] {
  const root = b.run(["display-message", "-p", "-t", pane, "#{pane_pid}"]).trim();
  const ps = spawnSync("ps", ["-A", "-o", "pid=,ppid=,command="], { encoding: "utf8" });
  const rows = ps.stdout
    .split("\n")
    .map((line) => /^\s*(\d+)\s+(\d+)\s+(.*)$/u.exec(line))
    .filter((match): match is RegExpExecArray => match !== null)
    .map(([, pid, ppid, command]) => ({ pid: pid!, ppid: ppid!, command: command! }));
  const tree = new Set([root]);
  for (let grew = true; grew; ) {
    grew = false;
    for (const row of rows)
      if (!tree.has(row.pid) && tree.has(row.ppid)) {
        tree.add(row.pid);
        grew = true;
      }
  }
  return rows.filter((row) => tree.has(row.pid)).map((row) => row.command);
}

/**
 * Waits until `pane` is a shell with nothing running in it: its process tree
 * is the shell alone and tmux names a shell in its foreground. A fresh pane's
 * shell runs its startup files first (Ubuntu's runs `locale`), and `here`
 * rightly refuses a pane while anything runs (#513 CI).
 */
export async function waitForIdleShell(b: Bench, pane: string): Promise<void> {
  const foreground = () =>
    b.run(["display-message", "-p", "-t", pane, "#{pane_current_command}"]).trim();
  // One shell, or one shell under the `sh -c <shell>` that Ubuntu's dash
  // forks it from instead of exec'ing it (#513 CI).
  const oneShell = (processes: string[]): boolean =>
    processes.length === 1 ||
    (processes.length === 2 && processes[0]!.trim().endsWith(` -c ${processes[1]!.trim()}`));
  await waitFor(
    () => oneShell(paneProcesses(b, pane)) && /^-?(sh|bash|dash|zsh)$/u.test(foreground()),
    `an idle shell in ${pane}`,
    60_000,
    () =>
      `foreground ${JSON.stringify(foreground())}, pane processes: ${JSON.stringify(paneProcesses(b, pane))}`,
  );
}

/** Whether `command` (a whole command line) runs in `pane`'s process tree. */
export function paneRuns(b: Bench, pane: string, command: string): boolean {
  return paneProcesses(b, pane).some((line) => line.trim() === command);
}

export function screen(b: Bench, pane: string): string {
  return b.run(["capture-pane", "-p", "-J", "-S", "-200", "-t", pane]);
}

export function paneFacts(b: Bench, pane: string): { dead: boolean; pid: string; option: string } {
  const [dead, pid, option] = b
    .run(["display-message", "-p", "-t", pane, `#{pane_dead}\t#{pane_pid}\t#{${CHAT_PANE_OPTION}}`])
    .replace(/\n$/u, "")
    .split("\t");
  return { dead: dead === "1", pid: pid!, option: option! };
}

export function type(b: Bench, pane: string, line: string): void {
  b.run(["send-keys", "-t", pane, "-l", line]);
  b.run(["send-keys", "-t", pane, "Enter"]);
}

export function texts(session: ChatSession, kind: ChatItem["type"]): string[] {
  return session
    .snapshot()
    .items.flatMap((item) => (item.type === kind && "text" in item ? [item.text] : []));
}

export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export async function createChat(
  b: Bench,
  runtime: ChatRuntime,
): Promise<{ chatId: ChatId; pane: string }> {
  const created = await runtime.createChat({ harness: "custom", target: b.target, cwd: b.cwd });
  if (!created.ok) throw new Error(created.reason);
  await waitFor(() => screen(b, created.pane).includes("[idle]"), "the placeholder's first screen");
  return { chatId: created.chatId, pane: created.pane };
}
