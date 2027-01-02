import { basename, isAbsolute } from "node:path";
import { IdeError } from "../lib/errors.ts";
import type { ChatId, HarnessId } from "./chat-model.ts";
import { formatChatOption, parseChatOption } from "../terminal/protocol/chat-option.ts";
import { tmuxCommandLine } from "../lib/tmux-command-line.ts";
import {
  sessionTmuxError,
  TmuxNotAnsweringError,
  TmuxOutcomeUnknownError,
  tmuxUnanswered,
} from "../lib/tmux-unanswered.ts";
import { TmuxError } from "@tmux-ide/tmux-bridge";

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

/**
 * One tmux call on the daemon's pinned server, without blocking. It must reject
 * after a time limit of its own, and on abort.
 */
export type TmuxRun = (args: readonly string[], signal?: AbortSignal) => Promise<string>;

export type ChatPaneTarget =
  | { session: string; window: string; sourcePane: string }
  | { session: string; newWindow: true }
  /** The pane itself becomes the chat; its process `pid`, idle at `shell`, is replaced (#922). */
  | { session: string; window: string; pane: string; pid: string; shell: string; inPlace: true };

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
  /** Run with tmux's direct exec: no shell parses it. It names the chat's id. */
  command: readonly string[];
  /** Stamped on the pane as its semantic id. */
  semanticPaneId?: string;
}

export interface ChatPaneResult {
  pane: string;
  session: string;
  window: string;
  /** Null when the placeholder ended already: the watcher starts it again. */
  pid: number | null;
}

/** The pane stamp every semantic route addresses a pane by. */
export const SEMANTIC_PANE_OPTION = "@tmux_ide_pane_id";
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
 * Starts the placeholder again in its dead pane, stamps the new pid and reads
 * it, all in one tmux command sequence: the server runs it before it handles
 * the child's exit, so even a placeholder that exits at once has its pid read,
 * and one that tmux starts late, after the caller stopped waiting, is stamped
 * all the same.
 */
function respawnAndStampArgs(
  pane: string,
  launch: readonly string[],
  chatId: ChatId,
  harness: HarnessId,
): string[] {
  return [
    ...["respawn-pane", "-t", pane, ...launch, ";"],
    ...[...stampArgs(pane, chatId, harness), ";"],
    ...["display-message", "-p", "-t", pane, "#{pane_pid}"],
  ];
}

/** Stamps a pane with the pid of the process it has when tmux runs this. */
function stampArgs(pane: string | null, chatId: ChatId, harness: HarnessId): string[] {
  const value = formatChatOption({ pid: 0, chatId, harness });
  return [
    ...["set-option", "-F", "-p", ...at(pane), CHAT_PANE_OPTION],
    value.replace('"pid":0', '"pid":#{?pane_pid,#{pane_pid},1}'),
  ];
}

/** Without a pane: the one that the command before it made. */
const at = (pane: string | null): string[] => (pane === null ? [] : ["-t", pane]);

/**
 * tmux's own answer to whether a pane was started as the placeholder of a chat:
 * with the CLI, and the chat's id as its last word. A person's command can have
 * that id in it too. A name that means something in a pattern isn't compared.
 */
function runsChat(command: readonly string[]): string {
  const entry = basename(command.at(-3) ?? "");
  const cli = /^[\w.+-]+$/u.test(entry) ? `*${entry}*` : "*";
  return `#{m:${cli} ${command.slice(-2).join(" ")},#{pane_start_command}}`;
}

/** Everything that makes a pane with a placeholder in it the pane of its chat. */
function markArgs(pane: string | null, chat: MarkedChat): string[] {
  const { chatId, harness, semanticPaneId } = chat;
  return [
    ...["set-option", "-p", ...at(pane), "remain-on-exit", "on", ";"],
    ...[...stampArgs(pane, chatId, harness), ";"],
    ...(semanticPaneId === undefined
      ? []
      : ["set-option", "-p", ...at(pane), SEMANTIC_PANE_OPTION, semanticPaneId, ";"]),
    ...["display-message", "-p", ...at(pane)],
    "chat #{session_id} #{window_id} #{pane_id} #{?pane_dead,dead,#{pane_pid}}",
  ];
}
type MarkedChat = Pick<CreateChatPaneOptions, "chatId" | "harness" | "semanticPaneId" | "command">;

function markedPane(output: string): ChatPaneResult | null {
  const match = /^chat (\$\d+) (@\d+) (%\d+) (\S*)$/mu.exec(output);
  if (!match) return null;
  const [, session = "", window = "", pane = "", pid = ""] = match;
  return { session, window, pane, pid: PID.test(pid) ? Number(pid) : null };
}

const PANE_CHANGED = "chat-pane-changed";

/**
 * Makes the pane of a chat: splits one, opens a "Chat" window, or takes a pane
 * over (#922: the new-pane picker draws over a pane it just split). It runs the
 * chat's placeholder, keeps the pane when that process exits (`remain-on-exit
 * on`, so the daemon can respawn it), and has `@tmux_ide_chat` with its pid.
 *
 * tmux gets all of it in one command line, so there is never half a chat pane.
 * Rejects with {@link TmuxOutcomeUnknownError} when nobody knows whether the
 * pane was made; {@link findChatPane} then tells it later.
 */
export async function createChatPane(options: CreateChatPaneOptions): Promise<ChatPaneResult> {
  const { run, target } = options;
  const size = options.size ?? 50;
  if (!Number.isInteger(size) || size < 1 || size > 99)
    throw new IdeError("A chat pane's size is a percentage from 1 to 99.", {
      code: "CHAT_PANE_INVALID",
    });
  const launch = launchArgs(options.cwd, options.env, options.command);
  let failure: unknown;
  let output = "";
  try {
    output = await run(
      "inPlace" in target
        ? takeOverArgs(options, target, launch)
        : newPaneArgs(options, target, size, launch),
    );
  } catch (cause) {
    failure = sessionTmuxError(cause);
    // Nobody took the command, so nothing can come of it.
    if (failure instanceof TmuxError && failure.code === "TMUX_UNAVAILABLE")
      throw new TmuxNotAnsweringError(failure, "no chat was started");
    if (tmuxUnanswered(failure)) throw chatUnknown(failure);
  }
  const made = markedPane(output);
  if (made) return made;
  if (output.trim() === PANE_CHANGED)
    throw new IdeError("The pane changed while the chat started, so it was left alone.", {
      code: "CHAT_PANE_CREATE_FAILED",
    });
  // A hook of the user can fail or get in between once the pane is there.
  const found = await findChatPane(run, options);
  if (found) return found;
  if ("inPlace" in target) await giveBack(run, target.pane, options);
  else await closePane(run, options.command);
  throw (
    failure ??
    new IdeError("tmux did not start the chat placeholder.", { code: "CHAT_PANE_CREATE_FAILED" })
  );
}

const chatUnknown = (cause: unknown): TmuxOutcomeUnknownError =>
  new TmuxOutcomeUnknownError(cause, "the chat was started");

function newPaneArgs(
  options: CreateChatPaneOptions,
  target: Exclude<ChatPaneTarget, { inPlace: true }>,
  size: number,
  launch: readonly string[],
): string[] {
  const made =
    "newWindow" in target
      ? ["new-window", "-t", `${target.session}:`, "-n", "Chat"]
      : [
          ...["split-window", options.split === "down" ? "-v" : "-h"],
          ...["-t", `${target.session}:${target.window}.${target.sourcePane}`],
          ...["-l", `${size}%`],
        ];
  // Only the new pane runs this chat: another one is never marked.
  return [
    ...[...made, ...launch, ";"],
    ...["if-shell", "-F", runsChat(options.command), tmuxCommandLine(markArgs(null, options))],
  ];
}

/**
 * The pane keeps its id and options. Only while its process is the one that was
 * looked at, and its shell is in front: tmux looks itself, right before it ends
 * them. So a program that somebody starts after our last look stays.
 */
function takeOverArgs(
  options: CreateChatPaneOptions,
  target: Extract<ChatPaneTarget, { inPlace: true }>,
  launch: readonly string[],
): string[] {
  const { pane, pid, shell } = target;
  const same = `#{==:#{pane_pid}#{${CHAT_PANE_OPTION}},${pid}}`;
  // Another name could mean something in a format. Then only the process counts.
  const plain = /^[\w.+-]+$/u.test(shell);
  const idle = plain ? `#{&&:${same},#{==:#{pane_current_command},${shell}}}` : same;
  const take = [
    // Before the placeholder runs: one that exits at once keeps its pane.
    ...["set-option", "-p", "-t", pane, "remain-on-exit", "on", ";"],
    ...["respawn-pane", "-k", "-t", pane, ...launch, ";"],
    ...markArgs(pane, options),
  ];
  return [
    ...["if-shell", "-F", "-t", pane, idle],
    ...[tmuxCommandLine(take), tmuxCommandLine(["display-message", "-p", PANE_CHANGED])],
  ];
}

/** Lists the pane that runs a chat's placeholder by its id, and every other one as `-`. */
const listRunning = (command: readonly string[]): string[] => [
  ...["list-panes", "-a", "-F", `#{?${runsChat(command)},#{pane_id},-}`],
];
const paneIn = (listing: string): string | undefined =>
  listing.split("\n").find((line) => PANE_ID.test(line));

/**
 * The pane that runs a chat's placeholder, marked as its pane, or null when no
 * pane does. Rejects with {@link TmuxOutcomeUnknownError} without an answer.
 */
export async function findChatPane(run: TmuxRun, chat: MarkedChat): Promise<ChatPaneResult | null> {
  const ask = async (args: readonly string[]): Promise<string | null> => {
    try {
      return await run(args);
    } catch (cause) {
      const error = sessionTmuxError(cause);
      if (tmuxUnanswered(error)) throw chatUnknown(error);
      return null;
    }
  };
  const listing = await ask(listRunning(chat.command));
  // No pane at all is no answer to which one it is.
  if (!listing?.trim()) throw chatUnknown(new Error("it listed no pane at all"));
  const pane = paneIn(listing);
  if (pane === undefined) return null;
  const marks = tmuxCommandLine(markArgs(pane, chat));
  return markedPane(
    (await ask(["if-shell", "-F", "-t", pane, runsChat(chat.command), marks])) ?? "",
  );
}

/**
 * After a takeover that failed: the pane gets a shell back only when what it
 * runs is ours (the chat's placeholder) or nothing (dead). A pane whose own
 * process still runs, because the respawn never happened, is left as it is.
 * The shell is named, so tmux never reruns the placeholder (#922 review N3).
 */
async function giveBack(
  run: TmuxRun,
  pane: string,
  { command, cwd }: CreateChatPaneOptions,
): Promise<void> {
  try {
    const shell = (await run(["show-options", "-gqv", "default-shell"])).trim() || "/bin/sh";
    const unset = ["set-option", "-p", "-u", "-t", pane];
    const own = [...unset, "remain-on-exit"];
    const shellAgain = ["respawn-pane", "-k", "-t", pane, "-c", cwd, shell];
    await run([
      ...["if-shell", "-F", "-t", pane, `#{||:#{pane_dead},${runsChat(command)}}`],
      // No chat any more: another one can take the pane.
      tmuxCommandLine([...own, ";", ...unset, CHAT_PANE_OPTION, ";", ...shellAgain]),
      tmuxCommandLine(own),
    ]);
  } catch {
    // The pane is gone; nothing to give back.
  }
}

/**
 * After a new pane that failed, as when a hook of the user failed: tmux can have
 * made it all the same, and its placeholder would wait for a chat that is gone.
 */
async function closePane(run: TmuxRun, command: readonly string[]): Promise<void> {
  try {
    const pane = paneIn(await run(listRunning(command)));
    if (pane === undefined) return;
    await run(["if-shell", "-F", "-t", pane, runsChat(command), `kill-pane -t ${pane}`]);
  } catch {
    // Nobody can close it now.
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
  run: TmuxRun;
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
    const { run } = this.options;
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
   * whose pane the user kept. The caller tracks the ones it restores. Rejects
   * when tmux does not answer, or lists no pane at all.
   */
  async discover(): Promise<DiscoveredChatPane[]> {
    const found: DiscoveredChatPane[] = [];
    const panes = parsePanes(await this.options.run(LIST_ARGS));
    if (panes.size === 0) throw new Error("tmux listed no pane at all");
    for (const listed of panes.values()) {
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
