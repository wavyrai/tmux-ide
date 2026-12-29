import { TWO_CELLS, ZERO_CELLS } from "./tmux-cell-width-table.ts";

/**
 * The cells a character takes, as the tmux that owns the grid counts them (#1157).
 *
 * That depends on the server: its Unicode version, its exceptions and the user's
 * `codepoint-widths`. So the table is a first guess, and tmux is asked about every
 * character a pane really prints, once per connection. When it answers something
 * else, the panes that printed the character are read from tmux again.
 */
export interface TmuxCellWidthReader {
  /** Cells for a code point from U+007F: 0, 1 or 2. */
  width(codepoint: number): number;
  /** tmux's variation-selector-always-wide: U+FE0F makes its character two cells wide. */
  readonly selectorAlwaysWide: boolean;
  /** Widths that need no question, plus 4: the parser looks here before it calls `width`. */
  readonly known?: Uint8Array;
}

/** Sends one command to the server and returns its reply lines. */
export type AskTmux = (command: string) => Promise<readonly string[]>;

/** Planes 0 to 3. Above them are only private use, tags and variation selectors. */
const TABLE_SIZE = 0x40000;
const FIRST = 0xa0;
const WIDTH = 3;
/** tmux has been asked, or needs no asking. */
const KNOWN = 4;
const BATCH = 128;
/** The most characters that wait for an answer. The others are asked when printed again. */
const MAX_WAITING = 4096;
/** The most answers held for characters past the table; the others keep the guess. */
const MAX_BEYOND_TABLE = 8192;
const SELECTOR = 0xfe0f;
/** Read with the identity of a new connection, so a pane starts with it. */
export const SELECTOR_OPTION = "#{variation-selector-always-wide}";

let guesses: Uint8Array | null = null;
const highZero: [number, number][] = [];

function fill(table: Uint8Array, entries: string, width: number): void {
  let at = 0;
  for (const entry of entries.split(" ")) {
    const [distance, more = "0"] = entry.split("+") as [string, string?];
    const start = at + Number.parseInt(distance, 16);
    at = start + Number.parseInt(more, 16);
    if (start < TABLE_SIZE) table.fill(width, start, Math.min(at + 1, TABLE_SIZE));
    else if (width === 0) highZero.push([start, at]);
  }
}

function guessTable(): Uint8Array {
  if (guesses) return guesses;
  guesses = new Uint8Array(TABLE_SIZE).fill(1);
  fill(guesses, ZERO_CELLS, 0);
  fill(guesses, TWO_CELLS, 2);
  // Controls never reach a cell.
  guesses.fill(KNOWN, 0, FIRST);
  return guesses;
}

/** What the table says without asking any server. */
export function guessedCellWidth(codepoint: number): number {
  if (codepoint < TABLE_SIZE) return guessTable()[codepoint]! & WIDTH;
  return highZero.some(([start, end]) => codepoint >= start && codepoint <= end) ? 0 : 1;
}

/** For a parser without a server: tests and recorded output. */
export const GUESSED_CELL_WIDTHS: TmuxCellWidthReader = {
  width: guessedCellWidth,
  selectorAlwaysWide: true,
};

/** What the readers of a server share with it. */
interface Shared {
  table: Uint8Array;
  selectorAlwaysWide: boolean;
}

/**
 * One pane's reader. It is asked for every character past ASCII, so the usual
 * case must stay a method the engine can inline: with a getter in an object
 * literal, or a function per pane, each question costs several times more.
 */
class Reader implements TmuxCellWidthReader {
  constructor(
    private readonly shared: Shared,
    /** Asks tmux about a character of the table. */
    private readonly note: (codepoint: number, reader: Reader) => void,
    private readonly beyondTable: (codepoint: number, reader: Reader) => number,
    readonly corrected: () => void,
    private readonly closed: (reader: Reader) => void,
  ) {}

  width(codepoint: number): number {
    if (codepoint >= TABLE_SIZE) return this.beyondTable(codepoint, this);
    const value = this.shared.table[codepoint]!;
    if ((value & KNOWN) === 0) this.note(codepoint, this);
    return value & WIDTH;
  }

  get known(): Uint8Array {
    return this.shared.table;
  }

  get selectorAlwaysWide(): boolean {
    return this.shared.selectorAlwaysWide;
  }

  close(): void {
    this.closed(this);
  }
}

/** One tmux server's widths, shared by its panes. */
export class TmuxCellWidths {
  readonly #shared: Shared = {
    table: Uint8Array.from(guessTable()),
    selectorAlwaysWide: true,
  };
  #high = new Map<number, number>();
  #server: string | null = null;
  /** Open control connections to that server; any of them can answer. */
  readonly #connections = new Set<{ readonly send: AskTmux }>();
  #asking = false;
  /** Characters to ask about, and who printed them. */
  #unasked = new Map<number, Set<Reader>>();

  /**
   * A control connection to `server` is open; it answers until `disconnected`.
   * Options can have changed since the last one, so everything is asked again.
   */
  connected(
    server: string,
    selectorOption: string | undefined,
    send: AskTmux,
  ): { disconnected(): void } {
    if (this.#server !== server) {
      this.#server = server;
      this.#connections.clear();
      this.#shared.table = Uint8Array.from(guessTable());
      this.#high.clear();
    } else {
      for (let code = FIRST; code < TABLE_SIZE; code++) this.#shared.table[code]! &= WIDTH;
      for (const [code, value] of this.#high) this.#high.set(code, value & WIDTH);
    }
    this.#setSelector(selectorOption);
    const connection = { send };
    this.#connections.add(connection);
    this.#flush();
    return { disconnected: () => void this.#connections.delete(connection) };
  }

  /** The widths for one pane. `corrected` runs when tmux gave another answer than the pane got. */
  reader(corrected: () => void): TmuxCellWidthReader & { close(): void } {
    return new Reader(
      this.#shared,
      (codepoint, reader) => this.#note(codepoint, reader),
      (codepoint, reader) => {
        const held = this.#high.get(codepoint);
        const value = held ?? guessedCellWidth(codepoint);
        const full = held === undefined && this.#high.size >= MAX_BEYOND_TABLE;
        if ((value & KNOWN) === 0 && !full) this.#note(codepoint, reader);
        return value & WIDTH;
      },
      corrected,
      (reader) => {
        for (const [code, readers] of this.#unasked)
          if (readers.delete(reader) && readers.size === 0) this.#unasked.delete(code);
      },
    );
  }

  /** How many characters are held besides the table, for tests and diagnostics. */
  held(): { waiting: number; beyondTable: number } {
    return { waiting: this.#unasked.size, beyondTable: this.#high.size };
  }

  #note(codepoint: number, reader: Reader): void {
    let readers = this.#unasked.get(codepoint);
    if (!readers) {
      if (this.#unasked.size >= MAX_WAITING) return;
      this.#unasked.set(codepoint, (readers = new Set()));
      this.#flush();
    }
    readers.add(reader);
  }

  #flush(): void {
    if (this.#asking || this.#connections.size === 0 || this.#unasked.size === 0) return;
    this.#asking = true;
    // After the output now being parsed: ask for all its new characters at once.
    setImmediate(() => void this.#askNext());
  }

  async #askNext(): Promise<void> {
    const [connection] = this.#connections;
    const batch: [number, Set<Reader>][] = [];
    for (const waiting of this.#unasked) if (batch.push(waiting) === BATCH) break;
    try {
      if (!connection || batch.length === 0) return;
      const format = batch
        .map(([code]) => `#{w:#{l:${String.fromCodePoint(code)}}}`)
        .concat(SELECTOR_OPTION)
        .join(" ");
      const reply = (await connection.send(`display-message -p '${format}'`))[0]?.split(" ") ?? [];
      // Another server answers for itself.
      if (!this.#connections.has(connection)) return;
      if (reply.length !== batch.length + 1) throw new Error("tmux gave no character widths");
      const wrong = new Set<Reader>();
      batch.forEach(([code, readers], index) => {
        this.#unasked.delete(code);
        const valid = /^[012]$/u.test(reply[index]!);
        const width = Number(reply[index]);
        const before = this.#stored(code) & WIDTH;
        this.#store(code, (valid ? width : before) | KNOWN);
        if (valid && width !== before) for (const reader of readers) wrong.add(reader);
        if (code === SELECTOR && this.#setSelector(reply.at(-1)))
          for (const reader of readers) wrong.add(reader);
      });
      for (const reader of wrong) reader.corrected();
    } catch {
      // The connection is going away; the next one asks again.
      if (connection) this.#connections.delete(connection);
    } finally {
      this.#asking = false;
      this.#flush();
    }
  }

  /** True when the option changed. A tmux without it always widens. */
  #setSelector(value: string | undefined): boolean {
    const wide = value?.trim() !== "0";
    if (wide === this.#shared.selectorAlwaysWide) return false;
    this.#shared.selectorAlwaysWide = wide;
    return true;
  }

  #stored(code: number): number {
    return code < TABLE_SIZE
      ? this.#shared.table[code]!
      : (this.#high.get(code) ?? guessedCellWidth(code));
  }

  #store(code: number, value: number): void {
    if (code < TABLE_SIZE) this.#shared.table[code] = value;
    else if (this.#high.size < MAX_BEYOND_TABLE || this.#high.has(code))
      this.#high.set(code, value);
  }
}
