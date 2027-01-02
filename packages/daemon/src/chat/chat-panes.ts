import { isAbsolute } from "node:path";
import { IdeError } from "../lib/errors.ts";
import type { ChatId, HarnessId } from "./chat-model.ts";
import { formatChatOption, parseChatOption } from "../terminal/protocol/chat-option.ts";

/** The pane option S2's badge reads (`terminal/protocol/chat-option.ts`). */
export const CHAT_PANE_OPTION = "@tmux_ide_chat";

/**
 * The chat a pane's stamp names, read for its structure only: the pid it
 * records is taken as given (it may be a placeholder that just died). The
 * pid tie is S2's `parseChatOption`; the daemon's own binding is
 * `ChatRuntime.isBoundChatPane`.
 */
function stampedChat(value: string): { chatId: ChatId; harness: HarnessId; pid: number } | null {
  let pid: unknown;
  try {
    pid = (JSON.parse(value) as { pid?: unknown } | null)?.pid;
  } catch {
    return null;
  }
  if (typeof pid !== "number") return null;
  const badge = parseChatOption(
    value,
    String(pid),
    () => true,
    () => true,
  );
  return badge && { ...badge, pid };
}

/** One synchronous tmux call on the daemon's pinned server; throws on failure. */
export type TmuxRun = (args: readonly string[]) => string;
/** The same, without blocking. It must reject after a time limit of its own, and on abort. */
export type TmuxRunAsync = (args: readonly string[], signal?: AbortSignal) => Promise<string>;

export type ChatPaneTarget =
  | { session: string; window: string; sourcePane: string }
  | { session: string; newWindow: true }
  /** The pane itself becomes the chat; its process is replaced (#922). */
  | { session: string; window: string; pane: string; inPlace: true };

export interface CreateChatPaneOptions {
  run: TmuxRun;
  chatId: ChatId;
  harness: HarnessId;
  /** `session` is a tmux session id (`$N`); the readback must match it. */
  target: ChatPaneTarget;
  split?: "right" | "down";
  /** Percent of the source pane, 1 to 99. Defaults to 50. */
  size?: number;
  cwd: string;
  /** The placeholder's whole environment beyond what tmux supplies. */
  env: Readonly<Record<string, string>>;
  /** Run with tmux's direct exec: no shell parses it. */
  command: readonly string[];
}

export interface ChatPaneResult {
  pane: string;
  session: string;
  window: string;
  pid: number;
}

/** What a new chat pane runs until remain-on-exit is set; two argv, so tmux execs it directly. */
const PANE_HOLDER = ["/bin/sleep", "2147483647"] as const;
const PANE_ID = /^%\d+$/u;
const PID = /^[1-9]\d{0,9}$/u;
const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/u;

function launchArgs(
  cwd: string,
  env: Readonly<Record<string, string>>,
  command: readonly string[],
): string[] {
  if (!isAbsolute(cwd))
    throw new IdeError("A chat pane needs an absolute working directory.", {
      code: "CHAT_PANE_INVALID",
    });
  // tmux runs a single command argument through the shell, which would make
  // the shell (not the placeholder) the pane's process and break the pid tie.
  // Two or more arguments take tmux's direct exec path.
  // An argument ending in ";" is tmux's command separator, not argv.
  if (
    command.length < 2 ||
    command.some((part) => part.length === 0 || part.includes("\0") || part.endsWith(";"))
  )
    throw new IdeError("A chat pane needs an executable and its arguments.", {
      code: "CHAT_PANE_INVALID",
    });
  const args = ["-c", cwd];
  for (const [key, value] of Object.entries(env)) {
    if (!ENV_KEY.test(key) || value.includes("\0"))
      throw new IdeError(`Invalid environment variable for a chat pane: ${key}`, {
        code: "CHAT_PANE_INVALID",
      });
    args.push("-e", `${key}=${value}`);
  }
  args.push(...command);
  return args;
}

/**
 * Runs `launch` in `pane` and reads the new process's pid in the same tmux
 * command sequence: the server runs both before it handles the child's exit,
 * so even a placeholder that exits at once has its pid read (a dead pane
 * reports none).
 */
function respawnArgs(pane: string, launch: readonly string[], kill: boolean): string[] {
  return [
    "respawn-pane",
    ...(kill ? ["-k"] : []),
    "-t",
    pane,
    ...launch,
    ";",
    "display-message",
    "-p",
    "-t",
    pane,
    "#{pane_pid}",
  ];
}

/**
 * `respawnArgs` that also stamps the new pid, so that a placeholder tmux
 * starts late, after the caller stopped waiting, is stamped all the same.
 */
function respawnAndStampArgs(
  pane: string,
  launch: readonly string[],
  chatId: ChatId,
  harness: HarnessId,
): string[] {
  const [set, ...stamp] = stampArgs(pane, 0, chatId, harness);
  const value = stamp.pop()!.replace('"pid":0', '"pid":#{pane_pid}');
  const respawn = respawnArgs(pane, launch, false);
  const read = respawn.lastIndexOf(";");
  return [...respawn.slice(0, read), ";", set!, "-F", ...stamp, value, ...respawn.slice(read)];
}

function stampArgs(pane: string, pid: number, chatId: ChatId, harness: HarnessId): string[] {
  return [
    "set-option",
    "-p",
    "-t",
    pane,
    CHAT_PANE_OPTION,
    formatChatOption({ pid, chatId, harness }),
  ];
}

/**
 * Splits a pane (or opens a "Chat" window) running the chat's placeholder,
 * keeps the pane when its process exits (`remain-on-exit on`, so the daemon
 * can respawn it), and stamps `@tmux_ide_chat` with the placeholder's pid.
 */
export function createChatPane(options: CreateChatPaneOptions): ChatPaneResult {
  const { run, chatId, harness, target } = options;
  const size = options.size ?? 50;
  if (!Number.isInteger(size) || size < 1 || size > 99)
    throw new IdeError("A chat pane's size is a percentage from 1 to 99.", {
      code: "CHAT_PANE_INVALID",
    });
  // The pane starts on a holder, gets remain-on-exit, and only then runs the
  // placeholder (respawn-pane -k). A placeholder that exits at once leaves a
  // dead pane for the watcher to respawn, instead of taking the pane with it
  // before a second tmux command could set the option.
  const launch = launchArgs(options.cwd, options.env, options.command);
  if ("inPlace" in target) return takeOverPane(options, target, launch);
  const format = "#{session_id}\t#{window_id}\t#{pane_id}";
  const args =
    "newWindow" in target
      ? ["new-window", "-t", `${target.session}:`, "-n", "Chat"]
      : [
          "split-window",
          options.split === "down" ? "-v" : "-h",
          "-t",
          `${target.session}:${target.window}.${target.sourcePane}`,
          "-l",
          `${size}%`,
        ];
  args.push("-P", "-F", format, "-c", options.cwd, ...PANE_HOLDER);
  const [session, window, pane] = run(args).trim().split("\t");
  if (!PANE_ID.test(pane ?? "") || session !== target.session || !/^@\d+$/u.test(window ?? ""))
    throw new IdeError("tmux did not return the created chat pane.", {
      code: "CHAT_PANE_CREATE_FAILED",
    });
  run(["set-option", "-p", "-t", pane!, "remain-on-exit", "on"]);
  const pid = run(respawnArgs(pane!, launch, true)).trim();
  if (!PID.test(pid)) {
    run(["kill-pane", "-t", pane!]);
    throw new IdeError("tmux did not start the chat placeholder.", {
      code: "CHAT_PANE_CREATE_FAILED",
    });
  }
  run(stampArgs(pane!, Number(pid), chatId, harness));
  return { pane: pane!, session: session!, window: window!, pid: Number(pid) };
}

/**
 * Runs the chat's placeholder in an existing pane (#922: the new-pane picker
 * draws over a pane it just split). The pane keeps its id and options; a
 * placeholder that can't start gives the pane a shell back.
 */
function takeOverPane(
  options: CreateChatPaneOptions,
  target: { session: string; window: string; pane: string },
  launch: readonly string[],
): ChatPaneResult {
  const { run, chatId, harness } = options;
  run(["set-option", "-p", "-t", target.pane, "remain-on-exit", "on"]);
  let pid: string;
  try {
    pid = run(respawnArgs(target.pane, launch, true)).trim();
  } catch {
    pid = "";
  }
  if (!PID.test(pid)) {
    giveBack(run, target.pane, chatId, options.cwd);
    throw new IdeError("tmux did not start the chat placeholder.", {
      code: "CHAT_PANE_CREATE_FAILED",
    });
  }
  run(stampArgs(target.pane, Number(pid), chatId, harness));
  return { pane: target.pane, session: target.session, window: target.window, pid: Number(pid) };
}

/**
 * After a takeover that failed: the pane gets a shell back only when what it
 * runs is ours (the chat's placeholder) or nothing (dead). A pane whose own
 * process still runs, because the respawn never happened, is left as it is.
 * The shell is named, so tmux never reruns the placeholder (#922 review N3).
 */
function giveBack(run: TmuxRun, pane: string, chatId: ChatId, cwd: string): void {
  try {
    run(["set-option", "-p", "-u", "-t", pane, "remain-on-exit"]);
    const [dead = "", start = ""] = run([
      "display-message",
      "-p",
      "-t",
      pane,
      "#{pane_dead}\t#{pane_start_command}",
    ])
      .replace(/\n$/u, "")
      .split("\t");
    if (dead !== "1" && !start.includes(`chat ${chatId}`)) return;
    const shell = run(["show-options", "-gqv", "default-shell"]).trim() || "/bin/sh";
    run(["respawn-pane", "-k", "-t", pane, "-c", cwd, shell]);
  } catch {
    // The pane is gone; nothing to give back.
  }
}

interface ListedPane {
  pane: string;
  dead: boolean;
  pid: string;
  option: string;
}

const LIST_FORMAT = `#{pane_id}\t#{pane_dead}\t#{pane_pid}\t#{${CHAT_PANE_OPTION}}`;

const LIST_ARGS = ["list-panes", "-a", "-F", LIST_FORMAT] as const;

function parsePanes(listing: string): Map<string, ListedPane> {
  const panes = new Map<string, ListedPane>();
  for (const line of listing.split("\n")) {
    const [pane = "", dead = "", pid = "", ...rest] = line.split("\t");
    if (!PANE_ID.test(pane)) continue;
    // The option is JSON and carries no tab, but a hand-set value might:
    // keep the remainder whole so it fails the parser rather than shifting.
    panes.set(pane, { pane, dead: dead === "1", pid, option: rest.join("\t") });
  }
  return panes;
}

export interface DiscoveredChatPane {
  chatId: ChatId;
  harness: HarnessId;
  pane: string;
  /** The pane's process (`#{pane_pid}`); null for a dead pane, where tmux reports none. */
  pid: number | null;
  dead: boolean;
}

export interface ChatPaneTickReport {
  respawned: { chatId: ChatId; pane: string; pid: number }[];
  closed: ChatId[];
  /** Respawns or onClosed calls that threw; retried or dropped as noted. */
  failed: { chatId: ChatId; error: string }[];
}

export interface ChatPaneWatcherOptions {
  /** For `discover`, and for the passes without a `runAsync`. */
  run: TmuxRun;
  /** What the passes use, so that they never block the daemon's thread. */
  runAsync?: TmuxRunAsync;
  command(chatId: ChatId): readonly string[];
  env(chatId: ChatId): Readonly<Record<string, string>>;
  cwd(chatId: ChatId): string;
  /** The user closed the chat: its pane is gone from a successful listing. */
  onClosed(chatId: ChatId): void;
  /** A placeholder was respawned and stamped with its new pid. */
  onRespawned?(chatId: ChatId, pane: string, pid: number): void;
  intervalMs?: number;
  /** The clock for the respawn limit; tests pass their own. */
  now?: () => number;
}

/**
 * A placeholder that exits right after each respawn (a broken install, a bad
 * argv) is not respawned more than this many times in the window: the pane
 * stays dead, showing tmux's exit status, until the window has passed.
 */
export const RESPAWN_LIMIT = { count: 5, windowMs: 30_000 } as const;

interface TrackedPane {
  harness: HarnessId;
  pane: string;
  /** A respawn was sent, and no answer with its pid came. */
  unanswered?: boolean;
}

/**
 * Keeps each tracked chat's placeholder pane alive and reports a pane that is
 * gone as the user closing the chat. A dead pane (kept by `remain-on-exit`)
 * is respawned with the same command and environment and stamped again with
 * the new pid. Only a listing of other panes that lacks this one, or shows it
 * carrying another chat's stamp, counts as closed: an unreachable tmux server
 * or an empty listing closes nothing.
 */
export class ChatPaneWatcher {
  private readonly tracked = new Map<ChatId, TrackedPane>();
  private readonly respawns = new Map<ChatId, number[]>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private errorCount = 0;
  private passing = false;
  private stopped = false;

  constructor(private readonly options: ChatPaneWatcherOptions) {}

  /** Ticks that threw while running on the interval. */
  get errors(): number {
    return this.errorCount;
  }

  track(chatId: ChatId, harness: HarnessId, pane: string): void {
    if (!PANE_ID.test(pane))
      throw new IdeError(`Not a tmux pane id: ${pane}`, { code: "CHAT_PANE_INVALID" });
    this.tracked.set(chatId, { harness, pane });
  }

  untrack(chatId: ChatId): void {
    this.tracked.delete(chatId);
    this.respawns.delete(chatId);
  }

  trackedChats(): ChatId[] {
    return [...this.tracked.keys()];
  }

  trackedPane(chatId: ChatId): string | undefined {
    return this.tracked.get(chatId)?.pane;
  }

  /**
   * One pass. Rejects, and changes nothing, when tmux cannot be listed or does
   * not answer in time. While it waits, chats can open or end and the server
   * can change, so it judges only what was tracked when it asked and still is.
   */
  async tick(): Promise<ChatPaneTickReport> {
    const run = this.options.runAsync ?? (async (args) => this.options.run(args));
    const report: ChatPaneTickReport = { respawned: [], closed: [], failed: [] };
    if (this.tracked.size === 0) return report;
    const asked = [...this.tracked];
    const panes = parsePanes(await run(LIST_ARGS));
    // The chats' own panes were there. An answer without any pane says nothing about them.
    if (panes.size === 0) throw new Error("tmux listed no pane at all");
    for (const [chatId, entry] of asked) {
      if (this.stopped) break;
      if (this.tracked.get(chatId) !== entry) continue;
      const { harness, pane } = entry;
      const listed = panes.get(pane);
      const owner = listed === undefined ? null : stampedChat(listed.option);
      if (listed === undefined || owner?.chatId !== chatId) {
        this.tracked.delete(chatId);
        this.respawns.delete(chatId);
        report.closed.push(chatId);
        try {
          this.options.onClosed(chatId);
        } catch (error) {
          report.failed.push({ chatId, error: String(error) });
        }
        continue;
      }
      if (!listed.dead) {
        // tmux carried out a respawn after all, and stamped it.
        if (entry.unanswered && String(owner.pid) === listed.pid)
          this.respawned(report, chatId, entry, owner.pid);
        continue;
      }
      const now = (this.options.now ?? Date.now)();
      const recent = (this.respawns.get(chatId) ?? []).filter(
        (at) => now - at < RESPAWN_LIMIT.windowMs,
      );
      this.respawns.set(chatId, recent);
      if (recent.length >= RESPAWN_LIMIT.count) {
        report.failed.push({
          chatId,
          error: `the placeholder kept exiting: ${recent.length} respawns in ${RESPAWN_LIMIT.windowMs / 1000} s`,
        });
        continue;
      }
      recent.push(now);
      try {
        const launch = launchArgs(
          this.options.cwd(chatId),
          this.options.env(chatId),
          this.options.command(chatId),
        );
        entry.unanswered = true;
        const pid = (await run(respawnAndStampArgs(pane, launch, chatId, harness))).trim();
        if (this.stopped || this.tracked.get(chatId) !== entry) continue;
        if (!PID.test(pid)) throw new Error(`tmux returned no pid for ${pane}`);
        this.respawned(report, chatId, entry, Number(pid));
      } catch (error) {
        // Stays tracked: the next tick tries again.
        report.failed.push({ chatId, error: String(error) });
      }
    }
    return report;
  }

  private respawned(
    report: ChatPaneTickReport,
    chatId: ChatId,
    entry: TrackedPane,
    pid: number,
  ): void {
    entry.unanswered = false;
    report.respawned.push({ chatId, pane: entry.pane, pid });
    this.options.onRespawned?.(chatId, entry.pane, pid);
  }

  /**
   * Every pane carrying a well-formed chat stamp, dead or alive, without the
   * pid tie: after a daemon restart a dead placeholder still marks a chat
   * whose pane the user kept. The caller tracks the ones it restores.
   */
  discover(): DiscoveredChatPane[] {
    const found: DiscoveredChatPane[] = [];
    for (const listed of parsePanes(this.options.run(LIST_ARGS)).values()) {
      const stamp = stampedChat(listed.option);
      if (stamp === null) continue;
      found.push({
        chatId: stamp.chatId,
        harness: stamp.harness,
        pane: listed.pane,
        pid: !listed.dead && PID.test(listed.pid) ? Number(listed.pid) : null,
        dead: listed.dead,
      });
    }
    return found;
  }

  start(): void {
    if (this.timer !== null) return;
    this.stopped = false;
    this.timer = setInterval(() => {
      if (this.passing) return;
      this.passing = true;
      void this.tick()
        .catch(() => {
          this.errorCount += 1;
        })
        .finally(() => {
          this.passing = false;
        });
    }, this.options.intervalMs ?? 1000);
    this.timer.unref?.();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer === null) return;
    clearInterval(this.timer);
    this.timer = null;
  }
}
