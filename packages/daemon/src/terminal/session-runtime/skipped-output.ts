/**
 * Reads output the parser will not draw, and keeps what must still happen.
 *
 * A pane that skips to tmux's current state drops its queued bytes, but the
 * daemon acts on some of them (OSC 52, image markers) and some set state tmux
 * does not report (the rendition, character sets, hyperlink and cursor style
 * that the next byte is written with). `skip` returns only those sequences,
 * for the parser that is about to be replaced; text, line feeds and cursor
 * motion cost nothing.
 *
 * A sequence or UTF-8 character can be unfinished where the skip begins or
 * ends. `observe` therefore remembers the unfinished end of ordinary output
 * too, and `resume` puts it in front of the first byte the new parser gets.
 */

const ESC = 0x1b;
const BEL = 0x07;
const CAN = 0x18;
const SUB = 0x1a;
const SO = 0x0e;
const SI = 0x0f;
const BACKSLASH = 0x5c;

/** An unfinished sequence longer than this is dropped up to its end. */
export const MAX_UNFINISHED_BYTES = 2 * 1024 * 1024;
/** Renditions kept since the last reset; past it they go to the parser. */
const MAX_RENDITIONS = 4096;
/** Puts a parser inside a sequence of this kind whose content it ignores. */
const IGNORED_START = { osc: "\x1b]6975;", string: "\x1b_", csi: "\x1b[>" } as const;
const STRING_END = Buffer.from("\x1b\\", "latin1");
const EMPTY = new Uint8Array(0);

type LongKind = keyof typeof IGNORED_START;
type Kind = LongKind | "esc" | "text";

interface Sequence {
  readonly kind: Kind;
  /** First byte after the sequence, or -1 when the data ends inside it. */
  readonly end: number;
  /** A string that another ESC cut off: it has no terminator of its own. */
  readonly cut?: boolean;
}

/** PURE: the sequence that starts with the ESC at `start`. */
function readSequence(data: Uint8Array, start: number): Sequence {
  const intro = data[start + 1];
  if (intro === undefined) return { kind: "esc", end: -1 };
  if (intro === 0x5d) return readString(data, start + 2, "osc");
  if (intro === 0x50 || intro === 0x58 || intro === 0x5e || intro === 0x5f)
    return readString(data, start + 2, "string");
  const csi = intro === 0x5b;
  const kind = csi ? "csi" : "esc";
  for (let index = csi ? start + 2 : start + 1; index < data.length; index += 1) {
    const byte = data[index]!;
    if (byte === ESC) return { kind: "text", end: index };
    if (byte === CAN || byte === SUB || byte >= 0x80) return { kind: "text", end: index + 1 };
    if (byte >= (csi ? 0x40 : 0x30) && byte < 0x7f) return { kind, end: index + 1 };
  }
  return { kind, end: -1 };
}

function readString(data: Uint8Array, from: number, kind: "osc" | "string"): Sequence {
  for (let index = from; index < data.length; index += 1) {
    const byte = data[index]!;
    if (byte === ESC) {
      if (index + 1 === data.length) return { kind, end: -1 };
      return data[index + 1] === BACKSLASH
        ? { kind, end: index + 2 }
        : { kind, end: index, cut: true };
    }
    if (byte === CAN || byte === SUB) return { kind: "text", end: index + 1 };
    if (byte === BEL && kind === "osc") return { kind, end: index + 1 };
  }
  return { kind, end: -1 };
}

/** PURE: where an unfinished UTF-8 character at the end starts, or the length. */
function unfinishedCharacter(data: Uint8Array): number {
  for (let back = 1; back <= 3 && back <= data.length; back += 1) {
    const byte = data[data.length - back]!;
    if (byte >= 0xc0) {
      const length = byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : 2;
      return back < length ? data.length - back : data.length;
    }
    if (byte < 0x80) break;
  }
  return data.length;
}

function nextControl(data: Uint8Array, from: number, shifts: boolean): number {
  const escape = data.indexOf(ESC, from);
  let next = escape < 0 ? data.length : escape;
  if (!shifts) return next;
  for (let index = from; index < next; index += 1)
    if (data[index] === SO || data[index] === SI) next = index;
  return next;
}

export class SkippedOutput {
  /** The unfinished end of the output so far. */
  #open: Uint8Array = EMPTY;
  /** How much of it the current parser already has. */
  #fed = 0;
  /** The unfinished sequence passed its limit; its bytes are dropped. */
  #overflow: LongKind | null = null;
  #savedCursorMoved = false;
  #savedScreenCursorMoved = false;
  #renditions: Uint8Array[] = [];

  /** DECSC ran while the cursor's position was unknown. */
  get savedCursorMoved(): boolean {
    return this.#savedCursorMoved;
  }

  /** The alternate screen was entered while the cursor's position was unknown. */
  get savedScreenCursorMoved(): boolean {
    return this.#savedScreenCursorMoved;
  }

  /** The parser has taken these bytes; `ground` when it ended outside a sequence. */
  observe(chunk: Uint8Array, ground: boolean): void {
    if (chunk.length === 0) return;
    if (ground && unfinishedCharacter(chunk) === chunk.length) {
      this.reset();
      return;
    }
    const data = this.#join(chunk);
    if (!data) return;
    let index = 0;
    for (;;) {
      index = nextControl(data, index, false);
      if (index === data.length) break;
      const sequence = readSequence(data, index);
      if (sequence.end < 0) {
        this.#keep(data, index, sequence.kind, true);
        return;
      }
      index = sequence.end;
    }
    this.#keep(data, unfinishedCharacter(data), "text", true);
  }

  /** What the replaced parser must still be given of these dropped bytes. */
  skip(chunk: Uint8Array): Uint8Array {
    const data = this.#join(chunk);
    if (!data) return EMPTY;
    const fed = this.#fed;
    const kept: Uint8Array[] = [];
    let index = 0;
    // The parser is inside this one: it needs the rest, whatever it is.
    const rest = (end: number) => kept.push(data.subarray(fed, end));
    if (fed > 0 && data[0] !== ESC) {
      let end = 1;
      while (end < data.length && end < 4 && data[end]! >= 0x80 && data[end]! < 0xc0) end += 1;
      if (end === data.length && unfinishedCharacter(data) === 0) {
        this.#keep(data, 0, "text", false, fed);
        return EMPTY;
      }
      rest(end);
      index = end;
    }
    while ((index = nextControl(data, index, true)) < data.length) {
      const start = index;
      if (data[start] !== ESC) {
        this.#flushRenditions(kept);
        index += 1;
        kept.push(data.subarray(start, index));
        continue;
      }
      const sequence = readSequence(data, start);
      if (sequence.end < 0) {
        this.#flushRenditions(kept);
        this.#keep(data, start, sequence.kind, false, start === 0 ? fed : 0);
        return Buffer.concat(kept);
      }
      index = sequence.end;
      if (start === 0 && fed > 0) {
        rest(sequence.end);
        if (sequence.cut) kept.push(STRING_END);
        if (sequence.kind === "text") kept.push(Uint8Array.of(CAN));
        this.#noteSavedCursor(data, 0, sequence);
        continue;
      }
      this.#keepEffect(data, start, sequence, kept);
    }
    this.#flushRenditions(kept);
    this.#keep(data, unfinishedCharacter(data), "text", false);
    return kept.length === 0 ? EMPTY : Buffer.concat(kept);
  }

  /** A new parser took over: it has none of the unfinished sequence. */
  replaced(): void {
    this.#fed = 0;
    this.#savedCursorMoved = false;
    this.#savedScreenCursorMoved = false;
  }

  /** The bytes for the parser, with what it still lacks of an unfinished one. */
  resume(chunk: Uint8Array): Uint8Array {
    if (chunk.length === 0 || this.#fed >= this.#open.length) return chunk;
    const missing = this.#open.subarray(this.#fed);
    if (this.#fed === 0) this.reset();
    else this.#open = this.#open.subarray(0, this.#fed);
    return Buffer.concat([missing, chunk]);
  }

  /** Output was lost, or none is open: nothing before the next byte counts. */
  reset(): void {
    this.#open = EMPTY;
    this.#fed = 0;
    this.#overflow = null;
  }

  /** The unfinished end with `chunk` after it; null while it is all dropped. */
  #join(chunk: Uint8Array): Uint8Array | null {
    if (this.#overflow) {
      const kind = this.#overflow;
      const start = Buffer.from(IGNORED_START[kind], "latin1");
      // A split `ESC \` is the only state a dropped sequence needs.
      const held = this.#open.at(-1) === ESC ? Uint8Array.of(ESC) : EMPTY;
      const data = Buffer.concat([start, held, chunk]);
      const end = readSequence(data, 0).end;
      const fed = this.#fed > 0 ? start.length + held.length : 0;
      this.#open = EMPTY;
      this.#fed = 0;
      if (end < 0) {
        this.#open = chunk.at(-1) === ESC ? Buffer.concat([start, Uint8Array.of(ESC)]) : start;
        this.#fed = fed > 0 ? this.#open.length : 0;
        return null;
      }
      this.#overflow = null;
      this.#fed = fed;
      return data;
    }
    return this.#open.length === 0 ? chunk : Buffer.concat([this.#open, chunk]);
  }

  #keep(data: Uint8Array, start: number, kind: Kind, taken: boolean, fed = 0): void {
    const length = data.length - start;
    if (length > MAX_UNFINISHED_BYTES && kind !== "text" && kind !== "esc") {
      this.#overflow = kind;
      const head = Buffer.from(IGNORED_START[kind], "latin1");
      this.#open = data.at(-1) === ESC ? Buffer.concat([head, Uint8Array.of(ESC)]) : head;
      this.#fed = taken || fed > 0 ? this.#open.length : 0;
      return;
    }
    this.#open = length === 0 ? EMPTY : data.slice(start);
    this.#fed = taken ? length : fed;
  }

  #flushRenditions(kept: Uint8Array[]): void {
    kept.push(...this.#renditions);
    this.#renditions = [];
  }

  #noteSavedCursor(data: Uint8Array, start: number, sequence: Sequence): void {
    const body = Buffer.from(data.subarray(start + 1, sequence.end)).toString("latin1");
    if (body === "7" || body === "[s") this.#savedCursorMoved = true;
    else if (/^\[\?(?:[0-9]*;)*1049(?:;[0-9]*)*h$/u.test(body)) this.#savedScreenCursorMoved = true;
    else if (body === "c") this.#savedCursorMoved = false;
  }

  #keepEffect(data: Uint8Array, start: number, sequence: Sequence, kept: Uint8Array[]): void {
    const { kind, end } = sequence;
    const bytes = data.subarray(start, end);
    const final = data[end - 1]!;
    const first = data[start + 2]!;
    if (kind === "csi" && final === 0x6d && (first < 0x3c || first === final)) {
      // A reset ends every rendition before it. `0`, `0;…` and no parameter.
      const second = data[start + 3]!;
      if (
        first === 0x6d ||
        first === 0x3b ||
        (first === 0x30 && (second === 0x6d || second === 0x3b))
      )
        this.#renditions = [];
      this.#renditions.push(bytes);
      if (this.#renditions.length > MAX_RENDITIONS) this.#flushRenditions(kept);
      return;
    }
    let keep = kind === "osc";
    if (kind === "esc")
      // Save, restore, reset, and the character sets.
      keep = bytes.length > 2 || "78cno|}~".includes(String.fromCharCode(final));
    else if (kind === "csi") {
      const body = Buffer.from(data.subarray(start + 2, end)).toString("latin1");
      keep =
        body === "s" ||
        body === "u" ||
        body.endsWith(" q") ||
        // Leaving the alternate screen restores the rendition saved on entry.
        /^\?[0-9;]*(?:47|104[789])[0-9;]*[hl]$/u.test(body);
    }
    if (!keep) return;
    this.#flushRenditions(kept);
    this.#noteSavedCursor(data, start, sequence);
    kept.push(bytes);
    if (sequence.cut) kept.push(STRING_END);
  }
}
