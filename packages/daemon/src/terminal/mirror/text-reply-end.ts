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
 * cannot know. Nothing of the pane comes after the reply's real end, so that
 * end is the last matching one before the marker. Other lines may stand
 * between the two, such as the blocks of a hook, and are handed back in order.
 */
export class TextReplyEnd {
  #held: HeldLine[] = [];
  #heldBytes = 0;

  /** `maxHeldBytes`: after an end with more than this behind it, all of that is rows. */
  constructor(private readonly maxHeldBytes: number) {}

  /** `guard`: the time, number and flags the block began with. */
  take(line: string, at: number | null, guard: string, marker: string): TextReplyLines {
    if (line === marker) {
      const ended = this.#release();
      if (ended.length === 0) return { rows: [], lost: true };
      ended.push({ line, at });
      return { rows: [], ended };
    }
    if (line === `%end ${guard}` || line === `%error ${guard}`) {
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
