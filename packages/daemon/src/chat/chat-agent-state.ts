import { DEFAULT_TITLE, type ChatPhase } from "./chat-model.js";
import type { TmuxRunAsync } from "./chat-panes.js";
import { shellEscape } from "../lib/shell.ts";

/**
 * S6 (#896): a chat's pane carries the standard agent options, so Home, the
 * sidebar, the fleet catalog, the cockpit and `team --json` see a chat as an
 * agent through the same stamps a terminal agent writes:
 *
 * - `@agent_state` `<working|blocked|done|idle>:<epoch seconds>`
 * - `@agent_display_name` the chat's title
 * - `@agent_status_text` the waiting permission's title, or "Agent exited"
 */

export type ChatAgentState = "working" | "blocked" | "done" | "idle";

/** What the stamp is decided from. */
export interface ChatAgentFacts {
  readonly phase: ChatPhase;
  readonly title: string;
  /** The oldest waiting permission's title, or null when none waits. */
  readonly pendingPermissionTitle: string | null;
  /** The last turn ended while no app viewer was attached, and none has attached since. */
  readonly turnEndedUnviewed: boolean;
}

export interface ChatAgentStamp {
  readonly state: ChatAgentState;
  readonly displayName: string;
  /** Null unsets `@agent_status_text`. */
  readonly statusText: string | null;
}

export const AGENT_EXITED = "Agent exited";

/**
 * Working and blocked stamps older than 600 s count as stale
 * (`tui/detect/classify.ts`), so a long turn or a long wait is re-stamped
 * well inside that.
 */
export const RESTAMP_INTERVAL_MS = 60_000;

/** How soon a pane is asked again what became of a failed write. */
export const RETRY_MS = 1_000;

const TEXT_MAX = 160;

/**
 * One line: control characters become spaces. It is quoted when it is sent.
 */
function optionText(text: string): string {
  const line = text
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x1f\x7f]/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  return line.length > TEXT_MAX ? `${line.slice(0, TEXT_MAX - 1)}…` : line;
}

/** PURE: the stamp a chat shows for its facts. */
export function chatAgentStamp(facts: ChatAgentFacts): ChatAgentStamp {
  const displayName = optionText(facts.title) || DEFAULT_TITLE.text;
  const stamp = (state: ChatAgentState, statusText: string | null = null): ChatAgentStamp => ({
    state,
    displayName,
    statusText: statusText === null ? null : optionText(statusText) || null,
  });
  switch (facts.phase) {
    case "running":
    case "stopping":
      return stamp("working");
    case "waiting":
      return stamp("blocked", facts.pendingPermissionTitle);
    case "failed":
      return stamp("idle", AGENT_EXITED);
    case "idle":
      return stamp(facts.turnEndedUnviewed ? "done" : "idle");
    case "starting":
    case "stopped":
      return stamp("idle");
  }
}

export interface ChatAgentStamperOptions {
  readonly run: TmuxRunAsync;
  readonly pane: string;
  readonly facts: () => ChatAgentFacts;
  /** Calls the listener after each change of the chat; returns the unsubscribe. */
  readonly subscribe: (listener: () => void) => () => void;
  readonly nowSec?: () => number;
  /** Runs `fn` every `ms`; returns the cancel. Defaults to an unref'd setInterval. */
  readonly every?: (ms: number, fn: () => void) => () => void;
  readonly log?: (message: string) => void;
}

function defaultEvery(ms: number, fn: () => void): () => void {
  const timer = setInterval(fn, ms);
  timer.unref?.();
  return () => clearInterval(timer);
}

/**
 * Why a write failed, without the command: that holds the chat's title and
 * its permission's text, which do not belong in a log.
 */
function reason(error: unknown): string {
  const [first = "", ...rest] = String(error instanceof Error ? error.message : error).split("\n");
  if (!first.startsWith("Command failed")) return first;
  return rest.join(" ").trim() || "tmux refused it";
}

/** The number of the newest stamp a pane has; tmux refuses one that is not newer. */
const STAMP_NUMBER_OPTION = "@tmux_ide_chat_stamp";
const REFUSED = "newer stamp:";
/** A time in ms, until 2255. Anything else on a pane is not ours, and gives way. */
const STAMP_NUMBER_PATTERN = `^[0-8]${"[0-9]".repeat(12)}$`;

/**
 * Runs `commands` on `pane` only when `number` is newer than the pane's, in one
 * tmux command. So a write that we gave up on, and that a slow tmux carries out
 * late, can never land over a newer one, not even one of a later daemon. The
 * numbers are times in ms, all of equal length, so tmux can compare them as text.
 */
function numbered(pane: string, number: number, commands: readonly string[][]): string[] {
  const current = `#{${STAMP_NUMBER_OPTION}}`;
  const ours = `#{m/r:${STAMP_NUMBER_PATTERN},${current}}`;
  const all = [...commands, ["set-option", "-p", "-t", pane, STAMP_NUMBER_OPTION, String(number)]];
  return [
    ...["if-shell", "-F", "-t", pane, `#{?${ours},#{<:${current},${number}},1}`],
    all.map((command) => command.map(shellEscape).join(" ")).join(" ; "),
    `display-message -p -t ${pane} '${REFUSED}${current}'`,
  ];
}

/**
 * Keeps one chat pane's agent options in step with its chat, without blocking
 * the daemon. One write runs at a time, also when the pane changes. What
 * changes meanwhile waits as one mark, and the next write reads the chat
 * again, so a tmux that does not answer never builds up a queue. A write sends
 * only the options that changed, the state last.
 *
 * After a failed write, the pane is asked until it answers whether tmux carried
 * it out after all, and only then written to: sending it again blindly could
 * undo what the user did since, such as viewing a chat that was done.
 *
 * Only the last "idle" of a stopping daemon does not wait for a write that
 * still runs: its number is higher, so tmux keeps it whichever comes first.
 */
export class ChatAgentStamper {
  private pane: string;
  /** What this stamper last left on the pane; null when that is not known. */
  private written: ChatAgentStamp | null = null;
  /** A write that failed, or that nobody answered. */
  private doubtful: { readonly stamp: ChatAgentStamp; readonly number: number } | null = null;
  private lastNumber = 0;
  private retry: ReturnType<typeof setTimeout> | undefined;
  /** The failure is in the log already, and nothing has worked since. */
  private reported = false;
  private busy = false;
  private changed = false;
  /** The pane refused the last write: its number was not the newest. */
  private refused = false;
  private renewing = false;
  /** The chat moved while a write ran, maybe to a new process in the same pane. */
  private moved = false;
  private scheduled = false;
  private releasing = false;
  private stopped = false;
  private readonly cancel = new AbortController();
  private readonly unsubscribe: () => void;
  private readonly cancelTimer: () => void;

  constructor(private readonly options: ChatAgentStamperOptions) {
    this.pane = options.pane;
    this.unsubscribe = options.subscribe(() => this.schedule());
    this.cancelTimer = (options.every ?? defaultEvery)(RESTAMP_INTERVAL_MS, () => this.renew());
    this.update();
  }

  /** The chat's pane changed: stamp all of it there. */
  moveTo(pane: string): void {
    if (this.stopped || this.releasing) return;
    this.pane = pane;
    this.written = null;
    this.doubtful = null;
    this.refused = false;
    this.moved = this.busy;
    this.update();
  }

  /** Stops writing, also the write that runs; the pane is gone or the chat closed. */
  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.unsubscribe();
    this.cancelTimer();
    clearTimeout(this.retry);
    this.cancel.abort();
  }

  /** The daemon is stopping and the agent goes with it: stamp idle as the last write, then stop. */
  async release(): Promise<void> {
    if (this.stopped) return;
    this.releasing = true;
    clearTimeout(this.retry);
    await this.writeLast();
    this.stop();
  }

  private schedule(): void {
    if (this.scheduled || this.stopped) return;
    this.scheduled = true;
    queueMicrotask(() => {
      this.scheduled = false;
      if (!this.stopped) this.update();
    });
  }

  private renew(): void {
    if (this.stopped || this.busy) return;
    this.renewing = true;
    this.update();
  }

  /** Stamps idle, and once more when the pane has a higher number than this stamper knew. */
  private async writeLast(): Promise<void> {
    const stamp = this.wanted();
    const commands = this.commands(stamp);
    if (commands.length === 0) return;
    if ((await this.send(commands)).result === "refused") await this.send(commands);
  }

  /** Brings the pane up to date now, or right after the write that runs. */
  private update(): void {
    this.changed = true;
    if (!this.busy && !this.releasing) void this.writeChanges();
  }

  private async writeChanges(): Promise<void> {
    this.busy = true;
    clearTimeout(this.retry);
    try {
      while (this.changed && !this.stopped && !this.releasing) {
        this.changed = false;
        this.moved = false;
        if (this.doubtful && !(await this.settleDoubt(this.doubtful))) continue;
        await this.writeOnce();
      }
    } finally {
      this.busy = false;
    }
    if (this.stopped || this.releasing || !(this.doubtful || this.refused)) return;
    this.retry = setTimeout(() => this.update(), RETRY_MS);
    this.retry.unref?.();
  }

  /** Whether the pane says what became of a failed write; `written` then holds what it has. */
  private async settleDoubt(doubtful: { stamp: ChatAgentStamp; number: number }): Promise<boolean> {
    const format = `#{${STAMP_NUMBER_OPTION}}`;
    const number = await this.tryRun(["display-message", "-p", "-t", this.pane, format]);
    if (this.releasing) return false;
    if (this.moved) return true;
    if (number === null) return false;
    this.written = number.trim() === String(doubtful.number) ? doubtful.stamp : null;
    this.doubtful = null;
    return true;
  }

  private async writeOnce(): Promise<void> {
    this.moved = false;
    const stamp = this.wanted();
    const commands = this.commands(stamp);
    if (commands.length === 0) return;
    this.written = null;
    const refusedBefore = this.refused;
    this.refused = false;
    const { result, number } = await this.send(commands);
    if (this.moved) return;
    if (result === "unknown") this.doubtful = { stamp, number };
    else if (result === "written") this.written = stamp;
    else {
      // The clock went back since the pane's last stamp. Go on from there at
      // once; if that is refused too, someone else writes here, so wait first.
      this.refused = true;
      this.changed = !refusedBefore;
    }
  }

  private async send(
    commands: readonly string[][],
  ): Promise<{ readonly result: "written" | "refused" | "unknown"; readonly number: number }> {
    const number = Math.max(Date.now(), this.lastNumber + 1);
    this.lastNumber = number;
    const answer = await this.tryRun(numbered(this.pane, number, commands));
    if (answer === null) return { result: "unknown", number };
    if (!answer.startsWith(REFUSED)) return { result: "written", number };
    this.lastNumber = Math.max(this.lastNumber, Number(answer.slice(REFUSED.length)) || 0);
    return { result: "refused", number };
  }

  private wanted(): ChatAgentStamp {
    const stamp = chatAgentStamp(this.options.facts());
    return this.releasing ? { ...stamp, state: "idle", statusText: null } : stamp;
  }

  private commands(next: ChatAgentStamp): string[][] {
    const before = this.written;
    const renewing = this.renewing && (next.state === "working" || next.state === "blocked");
    this.renewing = false;
    const commands: string[][] = [];
    if (before === null || before.displayName !== next.displayName) {
      commands.push(this.setArgs("@agent_display_name", next.displayName));
    }
    if (before === null || before.statusText !== next.statusText) {
      commands.push(
        next.statusText === null
          ? ["set-option", "-p", "-u", "-t", this.pane, "@agent_status_text"]
          : this.setArgs("@agent_status_text", next.statusText),
      );
    }
    if (before === null || before.state !== next.state || renewing) {
      const now = Math.floor(this.options.nowSec?.() ?? Date.now() / 1000);
      commands.push(this.setArgs("@agent_state", `${next.state}:${now}`));
    }
    return commands;
  }

  private setArgs(option: string, value: string): string[] {
    return ["set-option", "-p", "-t", this.pane, option, value];
  }

  /** The answer, or null when tmux refused it or did not answer. */
  private async tryRun(args: readonly string[]): Promise<string | null> {
    try {
      const answer = await this.options.run(args, this.cancel.signal);
      this.reported = false;
      return answer;
    } catch (error) {
      if (!this.stopped && !this.reported)
        this.options.log?.(`chat pane ${this.pane}: could not set its status: ${reason(error)}`);
      this.reported = true;
      return null;
    }
  }
}
