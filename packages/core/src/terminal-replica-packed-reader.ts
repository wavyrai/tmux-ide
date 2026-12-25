import type { TerminalReplicaCell, TerminalReplicaRow } from "@tmux-ide/contracts";
import { fnv64Bytes, Fnv64CellTables } from "./terminal-fnv64-cells.ts";
import {
  encodeCanonicalCellStyle,
  encodeCanonicalCellText,
} from "./terminal-replica-hash-cache.ts";
import {
  createPackedTerminalReplicaRow,
  packedRowInit,
  type PackedRowInit,
} from "./terminal-replica-packed-row.ts";

/**
 * A parser's line: three words a cell, and the text the content words leave out.
 * It may be longer than the terminal is wide: xterm does not cut an alternate
 * screen's lines when the terminal gets narrower.
 */
export interface PackedLine {
  readonly words: Uint32Array;
  readonly combined: Readonly<Record<number, string>>;
  readonly wrapped: boolean;
}

export interface PackedLineFormat {
  /** Set in the content word of a cell whose text is in `combined`. */
  readonly combinedMask: number;
  /**
   * The schema-valid cell of three words (and its combined text), a pure
   * function of them: its grapheme and width come from the content word and
   * text alone, its colors and attributes from the other two words alone. Null
   * when that does not hold for these words (whatever the content, if a style
   * word is the reason): the caller then projects the line itself.
   */
  readonly decode: (
    content: number,
    foreground: number,
    background: number,
    combined: string | undefined,
  ) => TerminalReplicaCell | null;
}

/** Storage for many rows that are read together and dropped together. */
export class PackedRowArena {
  #words = new Uint32Array(0);
  #used = 0;
  #expected: number;

  /** `words`: the most the rows can need; blocks are at most 64 KiB of it. */
  constructor(words: number) {
    this.#expected = words;
  }

  store(
    source: Uint32Array,
    length: number,
  ): { readonly words: Uint32Array; readonly offset: number } {
    if (this.#words.length - this.#used < length) {
      this.#words = new Uint32Array(Math.max(length, Math.min(16_384, this.#expected)));
      this.#used = 0;
    }
    const offset = this.#used;
    // An indexed copy beats set(subarray) at a line's size: no view is allocated.
    for (let index = 0; index < length; index += 1) this.#words[offset + index] = source[index]!;
    this.#used += length;
    this.#expected -= length;
    return { words: this.#words, offset };
  }
}

/** Bytes hashed as one step: a cell's text part, its style part, or both. */
class Segment {
  /** Its table in Fnv64CellTables; -1 while it is hashed byte by byte. */
  table = -1;
  uses = 0;

  /** The word it was made from, for the direct-mapped lookups. */
  readonly key: number;
  readonly width: 0 | 1 | 2;
  readonly bytes: Uint8Array;

  constructor(key: number, width: 0 | 1 | 2, bytes: Uint8Array) {
    this.key = key;
    this.width = width;
    this.bytes = bytes;
  }
}

/** A segment gets a table on this use: rare text and colors never pay for one. */
const TABLE_AFTER_USES = 4;
/** The most distinct segments remembered before the lookups start over. */
export const PACKED_SEGMENT_LIMIT = 16_384;
/** Byte-hashed cells while the tables are full before the tables start over. */
const FULL_TABLE_CELLS = 1 << 20;
const RECENT = 256;
const HEADER_ENCODER = new TextEncoder();

/**
 * Reads parser lines into packed rows. The digest equals
 * hashTerminalReplicaRowCached of the same cells.
 *
 * A cell is hashed as its text part, then its style part, so colorful output
 * needs a table per character and per style, not per pair. A cell in the
 * default style (both style words zero) is one segment, and a run of them,
 * such as a line's blank end, is hashed by doubling.
 */
export class TerminalReplicaPackedReader {
  readonly #format: PackedLineFormat;
  readonly #tables = new Fnv64CellTables();
  #fullTableCells = 0;
  #segments = 0;
  #plain = new Map<number, Segment>();
  #plainRecent: (Segment | undefined)[] = new Array(RECENT);
  #texts = new Map<number, Segment>();
  #textsRecent: (Segment | undefined)[] = new Array(RECENT);
  #combined = new Map<string, Segment>();
  #styles = new Map<number, Map<number, Segment>>();
  readonly #headers = new Map<number, readonly [number, number]>();
  readonly #buildCells = (init: PackedRowInit) => this.#build(init);
  #low = 0;
  #high = 0;

  constructor(format: PackedLineFormat) {
    this.#format = format;
  }

  /** Null when the line is not one packed row can hold: see PackedLineFormat.decode. */
  read(line: PackedLine, cols: number, arena?: PackedRowArena): TerminalReplicaRow | null {
    const { words, wrapped } = line;
    const end = cols * 3;
    if (cols < 1 || words.length < end) return null;
    if (this.#segments > PACKED_SEGMENT_LIMIT || this.#fullTableCells > FULL_TABLE_CELLS)
      this.#restart();
    const combinedMask = this.#format.combinedMask;
    let combined: Map<number, string> | null = null;
    [this.#low, this.#high] = this.#header(cols, wrapped);
    let style: Segment | null = null;
    let styleForeground = 0;
    let styleBackground = 0;
    let stored = cols;
    let previousWidth = 1;
    let column = 0;
    while (column < cols) {
      const at = column * 3;
      const content = words[at]!;
      const foreground = words[at + 1]!;
      const background = words[at + 2]!;
      if (foreground !== styleForeground || background !== styleBackground) {
        styleForeground = foreground;
        styleBackground = background;
        style = null;
        if (foreground !== 0 || background !== 0) {
          style = this.#style(content, foreground, background, line.combined[column]);
          if (!style) return null;
        }
      }
      let segment: Segment | null | undefined;
      let run = 1;
      if ((content & combinedMask) !== 0) {
        const text = line.combined[column];
        if (text === undefined) return null;
        (combined ??= new Map()).set(column, text);
        segment = this.#combinedText(content, foreground, background, text, style === null);
      } else {
        segment = (style ? this.#textsRecent : this.#plainRecent)[content & (RECENT - 1)];
        if (segment?.key !== content)
          segment = this.#text(content, foreground, background, style === null);
        let next = at + 3;
        while (
          next < end &&
          words[next] === content &&
          words[next + 1] === foreground &&
          words[next + 2] === background
        )
          next += 3;
        run = next / 3 - column;
      }
      if (!segment) return null;
      const width = segment.width;
      // A wide cell and its continuation come in pairs, so neither repeats.
      if (
        (width !== 1 || previousWidth === 2) &&
        (run > 1 || (previousWidth === 2) !== (width === 0))
      )
        return null;
      previousWidth = width;
      column += run;
      if (column === cols) stored = cols - run + 1;
      if (!style) this.#hash(segment, run);
      else
        for (let count = 0; count < run; count += 1) {
          this.#hash(segment, 1);
          this.#hash(style, 1);
        }
    }
    if (previousWidth === 2) return null;
    this.#hashBytes(ROW_TRAILER);
    const length = stored * 3;
    const kept = arena?.store(words, length) ?? { words: words.slice(0, length), offset: 0 };
    return createPackedTerminalReplicaRow({
      wrapped,
      cols,
      words: kept.words,
      offset: kept.offset,
      stored,
      combined,
      high: this.#high,
      low: this.#low,
      buildCells: this.#buildCells,
    });
  }

  /** Whether `row` is what `read` returns for this line now. */
  matches(row: TerminalReplicaRow, line: PackedLine, cols: number): boolean {
    const init = packedRowInit(row);
    if (!init || init.cols !== cols || init.wrapped !== line.wrapped) return false;
    const { words, offset, stored, combined } = init;
    const source = line.words;
    const end = cols * 3;
    if (source.length < end) return false;
    const last = (stored - 1) * 3;
    for (let index = 0; index < last; index += 1)
      if (source[index] !== words[offset + index]) return false;
    for (let index = last; index < end; index += 3)
      if (
        source[index] !== words[offset + last] ||
        source[index + 1] !== words[offset + last + 1] ||
        source[index + 2] !== words[offset + last + 2]
      )
        return false;
    if (combined)
      for (const [column, text] of combined) if (line.combined[column] !== text) return false;
    return true;
  }

  /** Takes the state past `run` copies of the segment's bytes. */
  #hash(segment: Segment, run: number): void {
    const tables = this.#tables;
    if (segment.table < 0) {
      segment.uses += run;
      if (tables.full) this.#fullTableCells += run;
      else if (segment.uses >= TABLE_AFTER_USES) segment.table = tables.add(segment.bytes);
      if (segment.table < 0) {
        for (let count = 0; count < run; count += 1) this.#hashBytes(segment.bytes);
        return;
      }
    }
    let low = this.#low;
    let high = this.#high;
    for (let count = run, table = segment.table; ; table = tables.double(table)) {
      if ((count & 1) === 1) {
        // Fnv64CellTables.apply, inlined: this is the flood's inner loop.
        const l = low & 0xff;
        if (tables.filled[256 * table + l] === 0) tables.fill(table, l);
        const multiplier = tables.multipliers[2 * table]!;
        const a0 = low & 0xffff;
        const a1 = low >>> 16;
        const b0 = multiplier & 0xffff;
        const b1 = multiplier >>> 16;
        const middle = a0 * b1 + a1 * b0 + ((a0 * b0) >>> 16);
        const entry = 512 * table + 2 * l;
        const sum = (Math.imul(low, multiplier) >>> 0) + tables.tables[entry]!;
        high =
          (a1 * b1 +
            Math.floor(middle / 0x1_0000) +
            (Math.imul(high, multiplier) >>> 0) +
            (Math.imul(low, tables.multipliers[2 * table + 1]!) >>> 0) +
            tables.tables[entry + 1]! +
            (sum > 0xffffffff ? 1 : 0)) >>>
          0;
        low = sum >>> 0;
      }
      count >>>= 1;
      if (count === 0) break;
    }
    this.#low = low;
    this.#high = high;
  }

  #hashBytes(bytes: Uint8Array): void {
    [this.#low, this.#high] = fnv64Bytes(this.#low, this.#high, bytes);
  }

  #build({ words, offset, stored, cols, combined }: PackedRowInit): readonly TerminalReplicaCell[] {
    const cells: TerminalReplicaCell[] = [];
    let cell: TerminalReplicaCell | null = null;
    for (let column = 0; column < stored; column += 1) {
      const at = offset + column * 3;
      cell = this.#format.decode(words[at]!, words[at + 1]!, words[at + 2]!, combined?.get(column));
      if (!cell) throw new TypeError("A packed terminal row lost its cell decoding");
      cells.push(cell);
    }
    while (cells.length < cols) cells.push(cell!);
    return Object.freeze(cells);
  }

  #restart(): void {
    this.#tables.clear();
    this.#fullTableCells = 0;
    this.#segments = 0;
    this.#plain = new Map();
    this.#plainRecent = new Array(RECENT);
    this.#texts = new Map();
    this.#textsRecent = new Array(RECENT);
    this.#combined = new Map();
    this.#styles = new Map();
  }

  /** Null when the format refuses the cell. */
  #text(content: number, foreground: number, background: number, plain: boolean): Segment | null {
    const known = plain ? this.#plain : this.#texts;
    let segment = known.get(content);
    if (!segment) {
      const cell = this.#format.decode(content, foreground, background, undefined);
      if (!cell) return null;
      segment = textSegment(content, cell, plain);
      known.set(content, segment);
      this.#segments += 1;
    }
    (plain ? this.#plainRecent : this.#textsRecent)[content & (RECENT - 1)] = segment;
    return segment;
  }

  #combinedText(
    content: number,
    foreground: number,
    background: number,
    text: string,
    plain: boolean,
  ): Segment | null {
    const key = `${plain ? "p" : "s"}${content}:${text}`;
    let segment = this.#combined.get(key);
    if (!segment) {
      const cell = this.#format.decode(content, foreground, background, text);
      if (!cell) return null;
      segment = textSegment(content, cell, plain);
      this.#combined.set(key, segment);
      this.#segments += 1;
    }
    return segment;
  }

  #style(
    content: number,
    foreground: number,
    background: number,
    text: string | undefined,
  ): Segment | null {
    let byBackground = this.#styles.get(foreground);
    let segment = byBackground?.get(background);
    if (!segment) {
      const cell = this.#format.decode(content, foreground, background, text);
      if (!cell) return null;
      segment = new Segment(foreground, 1, encodeCanonicalCellStyle(cell));
      if (!byBackground) this.#styles.set(foreground, (byBackground = new Map()));
      byBackground.set(background, segment);
      this.#segments += 1;
    }
    return segment;
  }

  /** The state after a row's `a2:<wrapped>a<cols>:`. */
  #header(cols: number, wrapped: boolean): readonly [number, number] {
    const key = cols * 2 + (wrapped ? 1 : 0);
    let state = this.#headers.get(key);
    if (!state) {
      const header = HEADER_ENCODER.encode(`a2:${wrapped ? "b1;" : "b0;"}a${cols}:`);
      state = fnv64Bytes(0x84222325, 0xcbf29ce4, header);
      if (this.#headers.size >= 256) this.#headers.clear();
      this.#headers.set(key, state);
    }
    return state;
  }
}

const ROW_TRAILER = HEADER_ENCODER.encode(";;");

function textSegment(content: number, cell: TerminalReplicaCell, whole: boolean): Segment {
  const text = encodeCanonicalCellText(cell);
  if (!whole) return new Segment(content, cell.width, text);
  const style = encodeCanonicalCellStyle(cell);
  const bytes = new Uint8Array(text.length + style.length);
  bytes.set(text);
  bytes.set(style, text.length);
  return new Segment(content, cell.width, bytes);
}
