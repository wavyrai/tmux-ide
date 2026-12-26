import type { MirrorPaneHold } from "../mirror/events.ts";

/**
 * A pane whose own output broke its terminal model (the parser or the
 * projection threw) is reseeded from tmux. A program that keeps printing the
 * same bytes would break every reseed, so after this many faults in a row the
 * pane is held first, as a pane whose tmux recoveries fail is (session-channel).
 */
const HOLD_AFTER_FAULTS = 2;
const HOLD_BASE_MS = 2_000;
const HOLD_MAX_MS = 30_000;
/** A pane that ran this long after its last reseed was allowed starts afresh. */
const STREAK_RESET_MS = 60_000;

export class PaneOutputFaults {
  readonly #panes = new Map<string, { faults: number; allowedAtMs: number }>();
  readonly #nowMs: () => number;

  constructor(nowMs: () => number) {
    this.#nowMs = nowMs;
  }

  note(semanticPaneId: string): void {
    const now = this.#nowMs();
    const pane = this.#panes.get(semanticPaneId);
    const faults = pane && now - pane.allowedAtMs < STREAK_RESET_MS ? pane.faults + 1 : 1;
    const repeats = faults - HOLD_AFTER_FAULTS;
    const holdMs = repeats < 0 ? 0 : Math.min(HOLD_MAX_MS, HOLD_BASE_MS * 2 ** repeats);
    this.#panes.set(semanticPaneId, { faults, allowedAtMs: now + holdMs });
  }

  /** The time left before this pane may be reseeded; null when it may be now. */
  hold(semanticPaneId: string): MirrorPaneHold | null {
    const pane = this.#panes.get(semanticPaneId);
    const retryInMs = pane ? Math.ceil(pane.allowedAtMs - this.#nowMs()) : 0;
    return retryInMs > 0 ? { retryInMs, why: "failed" } : null;
  }

  forget(semanticPaneId: string): void {
    this.#panes.delete(semanticPaneId);
  }
}

/**
 * What a log may say about such a fault: the error's class and the code that
 * threw. Never its message, which can quote terminal text.
 */
export function paneOutputFaultOrigin(error: unknown): { error: string; at: string | null } {
  if (!(error instanceof Error)) return { error: typeof error, at: null };
  const stack = error.stack ?? "";
  const messageAt = stack.indexOf(error.message);
  const frames = messageAt < 0 ? "" : stack.slice(messageAt + error.message.length);
  const frame = /\n\s+at (?:async )?([\w$.#<> ]{1,80}) \([^\n]*?:(\d+):\d+\)/u.exec(frames);
  return {
    error: /^\w{1,40}$/u.test(error.name) ? error.name : "Error",
    at: frame ? `${frame[1]}:${frame[2]}` : null,
  };
}
