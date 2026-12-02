import { DEFAULT_TITLE, type ChatPhase } from "./chat-model.js";
import type { TmuxRun } from "./chat-panes.js";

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
 * One line, as tmux stores it: control characters become spaces, and a
 * trailing ";" is escaped, because tmux reads an argument ending in ";" as a
 * command separator and drops it.
 */
function optionText(text: string): string {
  const line = text
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x1f\x7f]/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  const clamped = line.length > TEXT_MAX ? `${line.slice(0, TEXT_MAX - 1)}…` : line;
  return clamped.endsWith(";") ? `${clamped.slice(0, -1)}\\;` : clamped;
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
  readonly run: TmuxRun;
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
 * Keeps one chat pane's agent options in step with its chat. It writes only
 * the options that changed, the state last; a burst of chat events in one
 * tick writes once. A failed write is logged, and the next change writes the
 * whole stamp again.
 */
export class ChatAgentStamper {
  private pane: string;
  private written: ChatAgentStamp | null = null;
  private scheduled = false;
  private stopped = false;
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
    this.update();
  }

  /** Stops writing; the pane is gone or the chat closed. */
  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.unsubscribe();
    this.cancelTimer();
  }

  /** The daemon is stopping and the agent goes with it: stamp idle, then stop. */
  release(): void {
    if (this.stopped) return;
    const current = this.options.facts();
    this.write({
      state: "idle",
      displayName: chatAgentStamp(current).displayName,
      statusText: null,
    });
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

  private update(): void {
    this.write(chatAgentStamp(this.options.facts()));
  }

  private renew(): void {
    if (this.stopped) return;
    // A write that failed is retried here when no chat event comes to retry it.
    if (this.written === null) return this.update();
    const { state } = this.written;
    if (state !== "working" && state !== "blocked") return;
    this.tryRun(this.stateArgs(state));
  }

  private write(next: ChatAgentStamp): void {
    const before = this.written;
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
    if (before === null || before.state !== next.state) commands.push(this.stateArgs(next.state));
    if (commands.length === 0) return;
    this.written = null;
    for (const command of commands) if (!this.tryRun(command)) return;
    this.written = next;
  }

  private stateArgs(state: ChatAgentState): string[] {
    const now = Math.floor(this.options.nowSec?.() ?? Date.now() / 1000);
    return this.setArgs("@agent_state", `${state}:${now}`);
  }

  private setArgs(option: string, value: string): string[] {
    return ["set-option", "-p", "-t", this.pane, option, value];
  }

  private tryRun(args: readonly string[]): boolean {
    try {
      this.options.run(args);
      return true;
    } catch (error) {
      this.options.log?.(
        `chat pane ${this.pane}: could not set ${args.find((arg) => arg.startsWith("@")) ?? args[0]}: ${String(error)}`,
      );
      return false;
    }
  }
}
