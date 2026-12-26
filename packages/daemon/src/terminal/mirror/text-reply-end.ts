import { logger } from "../../lib/log.ts";

/** A line of the control stream, with when it was received if that is known. */
export interface HeldLine {
  readonly line: string;
  readonly at: number | null;
}

/** What a line turned out to be: rows of the text, or tmux's own lines after its end. */
export interface TextReplyLines {
  readonly rows: readonly string[];
  /** From the real end to the marker. Read these as the protocol. */
  readonly ended?: readonly HeldLine[];
  /** The marker came, but the end before it was not kept. */
  readonly lost?: true;
}

const HELD: TextReplyLines = { rows: [] };

/**
 * Finds the end of a tmux reply that holds a pane's text (`capture-pane -p`
 * without `-R`).
 *
 * tmux does not escape that text, and a running program can guess the time and
 * number of the block it will be in: its own `%end` line then reads like
 * tmux's. So a random marker is printed after the reply, which the program
 * cannot know. The reply's rows are all printed before its real end, so that
 * end is the last matching one before the marker. Other lines may stand
 * between the two, such as other panes' output and the blocks of a user's
 * after-capture-pane hook, and are handed back in order. (A hook that prints
 * text of the pane could still move the end; that is for its author to avoid.)
 */
export class TextReplyEnd {
  #held: HeldLine[] = [];
  #heldBytes = 0;
  #ends = 0;

  /** `maxHeldBytes`: after an end with more than this behind it, all of that is rows. */
  constructor(private readonly maxHeldBytes: number) {}

  /** How many lines so far may have been the end. */
  get ends(): number {
    return this.#ends;
  }

  /** `guard`: the time, number and flags the block began with. */
  take(line: string, at: number | null, guard: string, marker: string): TextReplyLines {
    if (line === marker) {
      const ended = this.#release();
      if (ended.length === 0) return { rows: [], lost: true };
      ended.push({ line, at });
      return { rows: [], ended };
    }
    if (line === `%end ${guard}` || line === `%error ${guard}`) {
      this.#ends += 1;
      const rows = this.#release().map((held) => held.line);
      this.#held.push({ line, at });
      return rows.length === 0 ? HELD : { rows };
    }
    if (this.#held.length === 0) return { rows: [line] };
    this.#held.push({ line, at });
    this.#heldBytes += line.length + 1;
    if (this.#heldBytes <= this.maxHeldBytes) return HELD;
    return { rows: this.#release().map((held) => held.line) };
  }

  #release(): HeldLine[] {
    this.#heldBytes = 0;
    return this.#held.splice(0);
  }
}

/** Why a channel closed whose marker did not come; the lines of the failed reply. */
export const TEXT_REPLY_STUCK = "a text reply's end was not proven";
const TICK_MS = 1_000;
const STUCK_TICKS = 5;

/**
 * Until the marker comes, the output of the session's other panes is held too.
 * Something that tmux waits for, such as a hook, can keep the marker back for
 * ever. Counted in ticks, not in time, so that a daemon that was busy reads
 * what has arrived before it gives up. Returns the function that ends the watch.
 */
export function watchTextReplyEnd(options: {
  readonly session: string;
  readonly end: Pick<TextReplyEnd, "ends">;
  readonly schedule: (callback: () => void, delayMs: number) => () => void;
  readonly onStuck: () => void;
}): () => void {
  let seen = 0;
  let ticks = 0;
  let cancel = options.schedule(tick, TICK_MS);
  function tick(): void {
    const { ends } = options.end;
    ticks = ends > 0 && ends === seen ? ticks + 1 : 0;
    seen = ends;
    if (ticks < STUCK_TICKS) {
      cancel = options.schedule(tick, TICK_MS);
      return;
    }
    logger.warn("terminal-mirror", "a text reply's end was not proven; closing its channel", {
      session: options.session,
      waitedMs: ticks * TICK_MS,
    });
    options.onStuck();
  }
  return () => cancel();
}
