import { DEFAULT_TITLE, type ChatPhase } from "./chat-model.js";
import type { TmuxRunAsync } from "./chat-panes.js";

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

const TEXT_MAX = 160;

/**
 * One line: control characters become spaces. The daemon's runners quote each
 * argument, so a ";" at the end is safe; only an argument that is ";" and
 * nothing else separates two commands.
 */
function optionText(text: string): string {
  const line = text
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x1f\x7f]/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  const clamped = line.length > TEXT_MAX ? `${line.slice(0, TEXT_MAX - 1)}…` : line;
  return clamped === ";" ? "; " : clamped;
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

/**
 * Keeps one chat pane's agent options in step with its chat, without blocking
 * the daemon. One write runs at a time. What changes meanwhile waits as one
 * mark, and the next write reads the chat again, so a tmux that does not
 * answer never builds up a queue. A write sends only the options that changed,
 * the state last. After a failed one the whole stamp is sent again, on the
 * next change or renewal.
 */
export class ChatAgentStamper {
  private pane: string;
  /** What the pane shows; null when that is not known. */
  private written: ChatAgentStamp | null = null;
  private writing: Promise<void> = Promise.resolve();
  private busy = false;
  private changed = false;
  private renewing = false;
  /** The chat moved while a write ran, maybe to a new process in the same pane. */
  private moved = false;
  /**
   * A write failed, and tmux may still carry it out after a newer one: once
   * a write has worked, the next renewal sends the whole stamp again.
   */
  private unsettled = false;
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
    if (this.stopped) return;
    this.pane = pane;
    this.written = null;
    this.moved = this.busy;
    this.update();
  }

  /** Stops writing, also the write that runs; the pane is gone or the chat closed. */
  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.unsubscribe();
    this.cancelTimer();
    this.cancel.abort();
  }

  /**
   * The daemon is stopping and the agent goes with it: after the write that
   * runs, stamp idle, then stop. `stop()` ends the wait.
   */
  async release(): Promise<void> {
    if (this.stopped) return;
    this.releasing = true;
    this.update();
    await this.writing;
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
    // A write that failed is retried here when no chat event comes to retry it.
    if (this.unsettled) this.written = null;
    this.unsettled = false;
    this.renewing = true;
    this.update();
  }

  /** Brings the pane up to date now, or right after the write that runs. */
  private update(): void {
    this.changed = true;
    if (!this.busy) this.writing = this.writeChanges();
  }

  private async writeChanges(): Promise<void> {
    this.busy = true;
    try {
      while (this.changed && !this.stopped) {
        this.changed = false;
        this.moved = false;
        const next = this.wanted();
        const commands = this.commands(next);
        if (commands.length === 0) continue;
        this.written = null;
        const worked = await this.tryRun(
          commands.flatMap((command, index) => (index === 0 ? command : [";", ...command])),
        );
        if (!worked) this.unsettled = true;
        else if (!this.moved) this.written = next;
      }
    } finally {
      this.busy = false;
    }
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

  private async tryRun(args: readonly string[]): Promise<boolean> {
    try {
      await this.options.run(args, this.cancel.signal);
      return true;
    } catch (error) {
      if (!this.stopped)
        this.options.log?.(`chat pane ${this.pane}: could not set its status: ${reason(error)}`);
      return false;
    }
  }
}
