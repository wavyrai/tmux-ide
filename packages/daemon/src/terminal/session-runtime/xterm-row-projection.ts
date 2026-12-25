/** Reads the pinned xterm's buffer lines into canonical replica rows. */
import type { TerminalReplicaColor, TerminalReplicaRow } from "@tmux-ide/contracts";
import {
  createProjectedTerminalReplicaRowBuilder,
  type PackedLine,
  type PackedRowArena,
  projectedTerminalReplicaCell,
  TerminalReplicaPackedReader,
} from "@tmux-ide/core";
import type { XtermBuffer } from "./xterm-terminal-interpreter-backend.ts";

/** xterm's BG word: underline style, color or link kept beside the words. */
const XTERM_HAS_EXTENDED = 0x10000000;
/** xterm's content word: the cell's text is in the line's `_combined`. */
const XTERM_IS_COMBINED = 0x200000;

let decodingCell: PackedDecodingCell | null = null;

/**
 * #1000: every pane reads its rows through one packed reader. A cell with
 * extended attributes is refused, because a link or an underline style decides
 * whether it is underlined and the words don't hold them; its line is projected
 * cell by cell below.
 */
const PACKED_READER = new TerminalReplicaPackedReader({
  combinedMask: XTERM_IS_COMBINED,
  decode: (content, foreground, background, combined) => {
    const cell = decodingCell;
    if (!cell || (background & XTERM_HAS_EXTENDED) !== 0) return null;
    cell.content = content;
    cell.fg = foreground;
    cell.bg = background;
    cell.combinedData = combined ?? "";
    const projected = projectedTerminalReplicaCell(
      cell.getChars(),
      cell.getWidth() as 0 | 1 | 2,
      cellAttributes(cell),
      cellColorKind(cell, "foreground"),
      cell.getFgColor(),
      cellColorKind(cell, "background"),
      cell.getBgColor(),
    );
    return projected.valid ? projected.cell : null;
  },
});

/** Null when the pinned xterm's line or cell does not have the expected shape. */
function packedLine(buffer: XtermBuffer, line: { readonly isWrapped: boolean }): PackedLine | null {
  const inner = (line as { _line?: { _data?: unknown; _combined?: unknown } })._line;
  if (!(inner?._data instanceof Uint32Array) || !inner._combined) return null;
  if (!decodingCell) {
    const cell = buffer.getNullCell() as PackedDecodingCell;
    if (typeof cell.content !== "number" || typeof cell.combinedData !== "string") return null;
    decodingCell = cell;
  }
  return {
    words: inner._data,
    combined: inner._combined as Record<number, string>,
    wrapped: line.isWrapped,
  };
}

/**
 * The row of a parser line: `candidate` when it still says the same, else packed,
 * else built cell by cell (and remembered in `cache`).
 */
export function projectXtermRow(
  cache: WeakMap<object, CachedRow>,
  buffer: XtermBuffer,
  index: number,
  cols: number,
  candidate?: TerminalReplicaRow,
  arena?: PackedRowArena,
): TerminalReplicaRow {
  const line = buffer.getLine(index);
  const cacheKey = (line as unknown as { _line?: object } | undefined)?._line ?? line;
  let signature: string | null = null;
  if (line && cacheKey) {
    const packed = packedLine(buffer, line);
    if (packed) {
      if (candidate && PACKED_READER.matches(candidate, packed, cols)) return candidate;
      const row = PACKED_READER.read(packed, cols, arena);
      if (row) return row;
    }
    const prior = cache.get(cacheKey);
    const data = lineData(line);
    signature = data ? lineDataSignature(data) : null;
    if (
      prior &&
      // A narrower alternate screen keeps its lines' words, so equal words can
      // still be a row of the old width.
      prior.row.cells.length === cols &&
      signature !== null &&
      prior.signature === signature &&
      prior.combined === lineCombinedSignature(line) &&
      prior.wrapped === line.isWrapped
    )
      return prior.row;
  }
  const cell = buffer.getNullCell();
  const builder = createProjectedTerminalReplicaRowBuilder();
  for (let column = 0; column < cols; column += 1) {
    line?.getCell(column, cell);
    // Compute the same clipped cell values before selecting trusted blanks.
    const grapheme = line && column + cell.getWidth() <= cols ? cell.getChars() : "";
    const width = line && column + cell.getWidth() <= cols ? (cell.getWidth() as 0 | 1 | 2) : 1;
    const foregroundKind = line ? cellColorKind(cell, "foreground") : "default";
    const foregroundValue = line ? cell.getFgColor() : 0;
    const backgroundKind = line ? cellColorKind(cell, "background") : "default";
    const backgroundValue = line ? cell.getBgColor() : 0;
    const attributes = line ? cellAttributes(cell) : 0;
    builder.append(
      grapheme,
      width,
      attributes,
      foregroundKind,
      foregroundValue,
      backgroundKind,
      backgroundValue,
    );
  }
  const row = builder.finish(line?.isWrapped ?? false);
  if (line && cacheKey && signature !== null)
    cache.set(cacheKey, {
      signature,
      combined: lineCombinedSignature(line),
      wrapped: line.isWrapped,
      row,
    });
  return row;
}

type PackedDecodingCell = ReturnType<XtermBuffer["getNullCell"]> & {
  content: number;
  fg: number;
  bg: number;
  combinedData: string;
};

/** A row projected cell by cell; a packed row holds its own words instead. */
export interface CachedRow {
  /** lineDataSignature of the line's words when `row` was projected from them. */
  readonly signature: string;
  readonly combined: string;
  readonly wrapped: boolean;
  readonly row: TerminalReplicaRow;
}

function lineData(line: object): Uint32Array | null {
  const data = (line as { _line?: { _data?: Uint32Array } })._line?._data;
  return data instanceof Uint32Array ? data : null;
}

function lineCombinedSignature(line: object): string {
  const combined = (line as { _line?: { _combined?: Record<string, string> } })._line?._combined;
  if (!combined) return "";
  return Object.keys(combined)
    .sort((left, right) => Number(left) - Number(right))
    .map((key) => `${key.length}:${key}${combined[key]!.length}:${combined[key]}`)
    .join(";");
}

const SIGNATURE_UNITS: number[] = [];

/**
 * An exact string form of a line's cell words (three per cell: content, fg,
 * bg), so a cached row costs a short string instead of a copy of the words.
 * Equal signatures mean equal words: the string is the cell count (two
 * units), the low 16 bits of every content word, then runs of cells sharing
 * the rest of their words as (length, content >>> 16, fg low, fg high, bg
 * low, bg high). The words can be decoded back from it, so no two different
 * lines share a signature. Null when the words do not form whole cells.
 */
export function lineDataSignature(data: Uint32Array): string | null {
  const cells = data.length / 3;
  if (!Number.isInteger(cells) || cells > 0xffff) return null;
  const units = SIGNATURE_UNITS;
  units.length = 0;
  units.push(cells & 0xffff, 0);
  for (let cell = 0; cell < cells; cell += 1) units.push(data[cell * 3]! & 0xffff);
  let cell = 0;
  while (cell < cells) {
    const high = data[cell * 3]! >>> 16;
    const fg = data[cell * 3 + 1]!;
    const bg = data[cell * 3 + 2]!;
    let end = cell + 1;
    while (
      end < cells &&
      data[end * 3]! >>> 16 === high &&
      data[end * 3 + 1] === fg &&
      data[end * 3 + 2] === bg
    )
      end += 1;
    units.push(end - cell, high, fg & 0xffff, fg >>> 16, bg & 0xffff, bg >>> 16);
    cell = end;
  }
  let signature = "";
  for (let start = 0; start < units.length; start += 8192)
    signature += String.fromCharCode.apply(null, units.slice(start, start + 8192));
  return signature;
}

function cellColorKind(
  cell: ReturnType<XtermBuffer["getNullCell"]>,
  channel: "foreground" | "background",
): TerminalReplicaColor["kind"] {
  const rgb = channel === "foreground" ? cell.isFgRGB() : cell.isBgRGB();
  const palette = channel === "foreground" ? cell.isFgPalette() : cell.isBgPalette();
  if (rgb) return "rgb";
  if (palette) return "indexed";
  return "default";
}

function cellAttributes(cell: ReturnType<XtermBuffer["getNullCell"]>): number {
  return (
    (cell.isBold() ? 1 : 0) |
    (cell.isDim() ? 2 : 0) |
    (cell.isItalic() ? 4 : 0) |
    (cell.isUnderline() ? 8 : 0) |
    (cell.isBlink() ? 16 : 0) |
    (cell.isInverse() ? 32 : 0) |
    (cell.isInvisible() ? 64 : 0) |
    (cell.isStrikethrough() ? 128 : 0)
  );
}
