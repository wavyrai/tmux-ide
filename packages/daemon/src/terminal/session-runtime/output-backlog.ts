/**
 * How far a pane's parser may fall behind its output (#1000 follow-up).
 *
 * The parser's queue must keep every byte, so without a limit a pane that
 * prints faster than it is parsed grows the queue for as long as it prints
 * (230 MB after 45 s) and stays that far behind when it stops. Past these
 * limits the pane skips to tmux's current state instead: tmux has already
 * applied the queued bytes.
 */

/** Queued output this old means the screen is late, whatever its size. */
export const BACKLOG_MAX_AGE_MS = 500;
/** Age alone never skips a queue smaller than this: parsing it is as fast. */
export const BACKLOG_AGE_MIN_BYTES = 1024 * 1024;
/** One pane's queue. */
export const BACKLOG_PANE_BYTES = 8 * 1024 * 1024;
/** Every pane's queues together; past it the largest queue skips. */
export const BACKLOG_DAEMON_BYTES = 32 * 1024 * 1024;
/** From one skip to the next request, so a long flood shows parsed frames. */
export const BACKLOG_SKIP_INTERVAL_MS = 1_000;
/**
 * The history a skip captures. tmux runs on one thread, and capturing 10,000
 * rows holds it for about 50 ms: every other pane's echo waits. During a flood
 * those rows are gone by the next skip, so the rest is read once, after it.
 */
export const BACKLOG_SKIP_HISTORY_ROWS = 256;
/** The flood is over when the pane printed nothing for this long, */
export const BACKLOG_QUIET_MS = 250;
/** or when it still prints and has kept up since the last skip for this long. */
export const BACKLOG_KEPT_UP_MS = 3_000;
/** Between two panes' reads of that rest: input goes to tmux in between. */
export const BACKLOG_HISTORY_SPACING_MS = 100;
/** tmux's reply could not be placed in the stream: ask again after this. */
export const BACKLOG_RETRY_MS = 50;
/**
 * The skip keeps failing and the queue still grows. The pausing recapture
 * bounds memory without needing a place in the stream, but tmux discards the
 * output it has not sent yet, so this is the last resort.
 */
export const BACKLOG_PANE_HARD_BYTES = 32 * 1024 * 1024;
export const BACKLOG_DAEMON_HARD_BYTES = 96 * 1024 * 1024;
const PAUSE_INTERVAL_MS = 10_000;

/** Arrivals this close share one record, so the record list stays short. */
const ARRIVAL_BUCKET_MS = 10;

export type BacklogAction = "skip" | "pause";

export interface OutputBacklogMember {
  readonly bytes: number;
  /** Look at the limits now: another pane's output passed the daemon's. */
  check(): void;
}

/** The queues of every pane in this process. */
export class OutputBacklogBudget {
  readonly #members = new Set<OutputBacklogMember>();
  #bytes = 0;
  #nextHistoryAt = Number.NEGATIVE_INFINITY;

  constructor(
    readonly limitBytes = BACKLOG_DAEMON_BYTES,
    readonly hardBytes = BACKLOG_DAEMON_HARD_BYTES,
    readonly skipIntervalMs = BACKLOG_SKIP_INTERVAL_MS,
  ) {}

  get bytes(): number {
    return this.#bytes;
  }

  add(member: OutputBacklogMember, bytes: number): void {
    this.#members.add(member);
    this.#bytes += bytes;
    if (this.#bytes <= this.limitBytes) return;
    const largest = this.largest();
    if (largest !== member) largest?.check();
  }

  remove(member: OutputBacklogMember, bytes: number): void {
    this.#bytes -= bytes;
    if (member.bytes === 0) this.#members.delete(member);
  }

  /** Whether a pane may read its whole history now; true takes the turn. */
  takeHistoryTurn(now: number): boolean {
    if (now < this.#nextHistoryAt) return false;
    this.#nextHistoryAt = now + BACKLOG_HISTORY_SPACING_MS;
    return true;
  }

  largest(): OutputBacklogMember | null {
    let largest: OutputBacklogMember | null = null;
    for (const member of this.#members)
      if (!largest || member.bytes > largest.bytes) largest = member;
    return largest;
  }
}

export const daemonOutputBacklog = new OutputBacklogBudget();

/** One pane's queued output: its size, its age and when to act on them. */
export class OutputBacklog implements OutputBacklogMember {
  readonly #arrivals: { at: number; bytes: number }[] = [];
  #bytes = 0;
  #asked = false;
  #nextSkipAt = Number.NEGATIVE_INFINITY;
  #nextPauseAt = Number.NEGATIVE_INFINITY;

  constructor(
    private readonly now: () => number,
    /** Starts the action; false when it cannot be started now. */
    private readonly act: (action: BacklogAction) => boolean,
    private readonly budget: OutputBacklogBudget = daemonOutputBacklog,
  ) {}

  get bytes(): number {
    return this.#bytes;
  }

  /** Age of the oldest queued byte. */
  ageMs(): number {
    const oldest = this.#arrivals[0];
    return oldest ? this.now() - oldest.at : 0;
  }

  arrived(bytes: number): void {
    if (bytes === 0) return;
    const at = this.now();
    const last = this.#arrivals.at(-1);
    if (last && at - last.at < ARRIVAL_BUCKET_MS) last.bytes += bytes;
    else this.#arrivals.push({ at, bytes });
    this.#bytes += bytes;
    this.budget.add(this, bytes);
    this.check();
  }

  /** These bytes left the queue: parsed, skipped or refused. */
  left(bytes: number): void {
    const taken = Math.min(bytes, this.#bytes);
    this.#bytes -= taken;
    this.budget.remove(this, taken);
    let rest = taken;
    while (rest > 0) {
      const oldest = this.#arrivals[0]!;
      if (oldest.bytes > rest) {
        oldest.bytes -= rest;
        return;
      }
      rest -= oldest.bytes;
      this.#arrivals.shift();
    }
  }

  check(): void {
    const now = this.now();
    if (
      (this.#bytes > BACKLOG_PANE_HARD_BYTES ||
        (this.budget.bytes > this.budget.hardBytes && this.budget.largest() === this)) &&
      now >= this.#nextPauseAt
    ) {
      this.#nextPauseAt = now + PAUSE_INTERVAL_MS;
      this.act("pause");
      return;
    }
    if (this.#asked || now < this.#nextSkipAt || !this.#behind()) return;
    this.#asked = true;
    if (!this.act("skip")) this.refused();
  }

  #behind(): boolean {
    return (
      this.#bytes > BACKLOG_PANE_BYTES ||
      (this.#bytes > BACKLOG_AGE_MIN_BYTES && this.ageMs() > BACKLOG_MAX_AGE_MS) ||
      (this.budget.bytes > this.budget.limitBytes && this.budget.largest() === this)
    );
  }

  /** A capture replaced the pane's state, by a skip or otherwise. */
  skipped(): void {
    this.#asked = false;
    this.#nextSkipAt = this.now() + this.budget.skipIntervalMs;
  }

  /** tmux's state could not be used; the queue is parsed on meanwhile. */
  refused(): void {
    this.#asked = false;
    this.#nextSkipAt = this.now() + BACKLOG_RETRY_MS;
  }
}
