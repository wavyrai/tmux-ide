// #1000: a packed row is the same row, and has the same digest, as the object
// row it stands for.
import { describe, expect, it } from "vitest";
import type { TerminalReplicaCell, TerminalReplicaColor } from "@tmux-ide/contracts";
import { PACKED_ROW_CELLS_KEPT } from "./terminal-replica-packed-row.ts";
import { PACKED_SEGMENT_LIMIT } from "./terminal-replica-packed-reader.ts";
import { FNV64_CELL_TABLE_LIMIT } from "./terminal-fnv64-cells.ts";
import {
  hashCanonicalTerminalValue,
  hashTerminalReplicaRowCached,
  isTerminalReplicaRowDeeplyFrozen,
} from "./terminal-replica-hash-cache.ts";
import {
  PackedRowArena,
  hashTerminalReplicaRows,
  projectedTerminalReplicaCell,
  TerminalReplicaPackedReader,
  terminalReplicaRowsEqual,
  type PackedLine,
} from "./terminal-replica.ts";

const COMBINED = 0x200000;
const REFUSED = 0x80000000;

/** A small stand-in for xterm's words: rgb colors in the low 24 bits, 0 = default. */
const color = (word: number): [TerminalReplicaColor["kind"], number] =>
  word === 0 ? ["default", 0] : ["rgb", word & 0xffffff];
function decode(
  content: number,
  foreground: number,
  background: number,
  combined: string | undefined,
): TerminalReplicaCell | null {
  if (background >= REFUSED) return null;
  const code = content & 0x1fffff;
  const text = combined ?? (code ? String.fromCodePoint(code) : "");
  const { cell, valid } = projectedTerminalReplicaCell(
    text,
    (content >>> 22) as 0 | 1 | 2,
    (foreground >>> 24) & 0x3,
    ...color(foreground),
    ...color(background),
  );
  return valid ? cell : null;
}
const reader = () => new TerminalReplicaPackedReader({ combinedMask: COMBINED, decode });

type Cell = [content: number, foreground: number, background: number, text?: string];
function line(cells: readonly Cell[], wrapped = false): PackedLine {
  const combined: Record<number, string> = {};
  cells.forEach((cell, index) => {
    if (cell[3] !== undefined) combined[index] = cell[3];
  });
  return {
    words: Uint32Array.from(cells.flatMap((cell) => cell.slice(0, 3) as number[])),
    combined,
    wrapped,
  };
}
const plainRow = (cells: readonly Cell[], wrapped = false) => ({
  wrapped,
  cells: cells.map(([content, fg, bg, text]) => structuredClone(decode(content, fg, bg, text)!)),
});
const char = (value: string, width = 1) => value.codePointAt(0)! | (width << 22);

function random(seed: number) {
  return (bound: number) => {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    return (seed >>> 0) % bound;
  };
}
function randomCells(next: (bound: number) => number): Cell[] {
  const cells: Cell[] = [];
  const cols = 1 + next(180);
  while (cells.length < cols) {
    const fg = next(3) ? 0 : (next(4) << 24) | next(1 << (1 + next(24)));
    const bg = next(4) ? 0 : 1 + next(300);
    const kind = next(12);
    if (kind === 0 && cells.length + 2 <= cols)
      cells.push([char(["界", "🙂"][next(2)]!, 2), fg, bg], [0, fg, bg]);
    else if (kind === 1)
      cells.push([COMBINED | char("e"), fg, bg, `e${["\u0301", "\u0302\u0301"][next(2)]}`]);
    else {
      const run = kind < 5 ? 1 + next(140) : 1;
      const content = next(4) ? 0x20 + next(95) : 0;
      for (let count = 0; count < run && cells.length < cols; count += 1)
        cells.push([content | (1 << 22), fg, bg]);
    }
  }
  return cells;
}

describe("packed terminal rows", () => {
  it("equals the object row, digest included, on random lines", () => {
    const next = random(1000);
    const packed = reader();
    const arena = new PackedRowArena(200_000);
    for (let index = 0; index < 1_500; index += 1) {
      const cells = randomCells(next);
      const wrapped = next(2) === 1;
      const row = packed.read(line(cells, wrapped), cells.length, next(2) ? arena : undefined)!;
      const plain = plainRow(cells, wrapped);
      expect(hashTerminalReplicaRowCached(row)).toBe(
        hashCanonicalTerminalValue([
          plain.wrapped,
          plain.cells.map((cell) => [
            cell.grapheme,
            cell.width,
            cell.foreground,
            cell.background,
            cell.attributes,
          ]),
        ]),
      );
      if (index % 10 === 0) {
        expect(row).toEqual(plain);
        expect(JSON.stringify(row)).toBe(JSON.stringify(plain));
        expect({ ...row }).toEqual(plain);
      }
      expect(terminalReplicaRowsEqual(row, plain)).toBe(true);
      expect(terminalReplicaRowsEqual(plain, row)).toBe(true);
    }
  });

  it("keeps its digests when the tables and the lookups fill and start over", () => {
    const packed = reader();
    const distinct = PACKED_SEGMENT_LIMIT + 2 * FNV64_CELL_TABLE_LIMIT;
    for (let start = 0; start < distinct; start += 100) {
      // Six uses of each color, so each earns a table while there is room.
      const cells = Array.from(
        { length: 600 },
        (_, index): Cell => [char("x"), 1 + start + (index % 100), 0],
      );
      const row = packed.read(line(cells), cells.length)!;
      if (start % 1_000 === 0)
        expect(hashTerminalReplicaRowCached(row)).toBe(
          hashTerminalReplicaRowCached(plainRow(cells)),
        );
    }
  });

  it("is frozen, and builds equal cells again after they were dropped", () => {
    const packed = reader();
    const cells: Cell[] = [
      [char("a"), 5, 0],
      [char("b"), 5, 0],
      [char(" "), 0, 0],
    ];
    const row = packed.read(line(cells), 3)!;
    expect(isTerminalReplicaRowDeeplyFrozen(row)).toBe(true);
    expect(Object.isFrozen(row) && Object.isFrozen(row.cells)).toBe(true);
    const first = row.cells;
    expect(row.cells).toBe(first);
    for (let index = 0; index < PACKED_ROW_CELLS_KEPT; index += 1)
      void packed.read(line(cells), 3)!.cells;
    expect(row.cells).not.toBe(first);
    expect(row.cells).toEqual(first);
  });

  it("does not follow the parser's later writes to the line", () => {
    const packed = reader();
    const source = line([
      [COMBINED | char("e"), 0, 0, "e\u0301"],
      [char("b"), 0, 0],
    ]);
    const row = packed.read(source, 2)!;
    expect(packed.matches(row, source, 2)).toBe(true);
    (source.combined as Record<number, string>)[0] = "e\u0302";
    expect(packed.matches(row, source, 2)).toBe(false);
    source.words.fill(0);
    expect(row.cells.map((cell) => cell.grapheme)).toEqual(["e\u0301", "b"]);
  });

  it("matches only a line with the same words, wrap flag and width", () => {
    const packed = reader();
    const cells: Cell[] = [
      [char("a"), 0, 0],
      [char(" "), 0, 0],
      [char(" "), 0, 0],
      [char(" "), 0, 0],
    ];
    const row = packed.read(line(cells), 4)!;
    expect(packed.matches(row, line(cells), 4)).toBe(true);
    expect(packed.matches(row, line(cells, true), 4)).toBe(false);
    expect(packed.matches(row, line(cells.slice(1)), 3)).toBe(false);
    for (let index = 0; index < 12; index += 1) {
      const changed = line(cells);
      changed.words[index]! ^= 1;
      expect(packed.matches(row, changed, 4)).toBe(false);
    }
  });

  it("reads the first columns of a line longer than the terminal is wide", () => {
    const packed = reader();
    const cells = [..."abcd"].map((value): Cell => [char(value), 0, 0]);
    const row = packed.read(line(cells), 3)!;
    expect(row).toEqual(plainRow(cells.slice(0, 3)));
    expect(packed.matches(row, line(cells), 3)).toBe(true);
    expect(packed.matches(row, line(cells), 4)).toBe(false);
  });

  it("refuses a line it cannot hold", () => {
    const packed = reader();
    const wide: Cell = [char("界", 2), 0, 0];
    const continuation: Cell = [0, 0, 0];
    const a: Cell = [char("a"), 0, 0];
    expect(packed.read(line([a, wide]), 2)).toBeNull(); // clipped at the edge
    expect(packed.read(line([wide, a]), 2)).toBeNull();
    expect(packed.read(line([continuation, a]), 2)).toBeNull();
    expect(packed.read(line([wide, wide, continuation]), 3)).toBeNull();
    expect(packed.read(line([wide, continuation, continuation]), 3)).toBeNull();
    expect(packed.read(line([a, [char("a"), 0, REFUSED]]), 2)).toBeNull();
    expect(packed.read(line([a]), 2)).toBeNull();
    expect(packed.read(line([wide, continuation]), 2)).not.toBeNull();
  });

  it("folds packed and object rows into the digest that 64-bit integers give", () => {
    const next = random(17);
    const packed = reader();
    const rows = Array.from({ length: 300 }, (_, index) => {
      const cells = randomCells(next);
      return index % 3 ? packed.read(line(cells), cells.length)! : plainRow(cells);
    });
    let expected = 0n;
    for (const row of rows)
      expected = BigInt.asUintN(
        64,
        expected * 0x100000001b3n + BigInt(`0x${hashTerminalReplicaRowCached(row)}`),
      );
    expect(hashTerminalReplicaRows(rows)).toBe(expected.toString(16).padStart(16, "0"));
  });
});
