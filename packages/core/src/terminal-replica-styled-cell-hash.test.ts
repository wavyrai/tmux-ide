import { describe, expect, it } from "vitest";
import type { TerminalReplicaColor, TerminalReplicaRow } from "@tmux-ide/contracts";
import {
  hashCanonicalTerminalValue,
  hashTerminalReplicaRowCached,
} from "./terminal-replica-hash-cache.ts";
import { createProjectedTerminalReplicaRowBuilder } from "./terminal-replica-owned-row.ts";

// #980: a coloured flood hashes every styled cell of every new history row.
// Styled cells' bytes are now kept by cell identity when the cell and its
// colours are frozen. The digests must stay byte-identical to the generic
// canonical encoder, on the first hash and on every hash after it, and a cell
// that can still change must never be served stale bytes.
function reference(row: TerminalReplicaRow): string {
  return hashCanonicalTerminalValue([
    row.wrapped,
    row.cells.map((c) => [c.grapheme, c.width, c.foreground, c.background, c.attributes]),
  ]);
}

type Kind = TerminalReplicaColor["kind"];
type Scalars = [string, 0 | 1 | 2, number, Kind, number, Kind, number];
const COLOURS: [Kind, number][] = [
  ["default", 0],
  ["indexed", 0],
  ["indexed", 1],
  ["indexed", 255],
  ["rgb", 0],
  ["rgb", 1],
  ["rgb", 0x1c0378],
  ["rgb", 0xffffff],
];
const GRAPHEMES = ["0", "9", "a", " ", "", "~", "é", "\u0000", "\u007f", "ÿ"];
const ATTRIBUTES = [0, 1, 2, 3, 17, 128, 255];

function randomCells(seed: number, cols: number): Scalars[] {
  let state = seed;
  const next = () => (state = (state * 1103515245 + 12345) >>> 0);
  const cells: Scalars[] = [];
  while (cells.length < cols) {
    const [fk, fv] = COLOURS[next() % COLOURS.length]!;
    const [bk, bv] = COLOURS[next() % COLOURS.length]!;
    const attributes = ATTRIBUTES[next() % ATTRIBUTES.length]!;
    if (next() % 9 === 0 && cells.length + 2 <= cols) {
      cells.push(["日", 2, attributes, fk, fv, bk, bv], ["", 0, attributes, fk, fv, bk, bv]);
    } else cells.push([GRAPHEMES[next() % GRAPHEMES.length]!, 1, attributes, fk, fv, bk, bv]);
  }
  return cells;
}

function projected(cells: readonly Scalars[], wrapped = false): TerminalReplicaRow {
  const builder = createProjectedTerminalReplicaRowBuilder();
  for (const cell of cells) builder.append(...cell);
  return builder.finish(wrapped);
}

function plain(cells: readonly Scalars[], wrapped = false): TerminalReplicaRow {
  const colour = (kind: Kind, value: number): TerminalReplicaColor =>
    kind === "default" ? { kind } : kind === "indexed" ? { kind, index: value } : { kind, value };
  return {
    wrapped,
    cells: cells.map(([grapheme, width, attributes, fk, fv, bk, bv]) => ({
      grapheme,
      width,
      attributes,
      foreground: colour(fk, fv),
      background: colour(bk, bv),
    })),
  };
}

const SEEDS = Array.from({ length: 60 }, (_, i) => i + 1);

describe("styled cell bytes kept by identity hash byte-identically (#980)", () => {
  it.each(SEEDS)("seed %i: projected (interned, frozen) cells, first and repeated", (seed) => {
    const cells = randomCells(seed, [1, 7, 47, 80, 200, 1024][seed % 6]!);
    const expected = reference(plain(cells, seed % 2 === 0));
    // Two rows built from the same scalars share interned cells: the second
    // row's cells are all served from the identity cache.
    expect(hashTerminalReplicaRowCached(projected(cells, seed % 2 === 0))).toBe(expected);
    expect(hashTerminalReplicaRowCached(projected(cells, seed % 2 === 0))).toBe(expected);
  });

  it.each(SEEDS)("seed %i: the same cells as mutable objects", (seed) => {
    const cells = randomCells(seed, 80);
    hashTerminalReplicaRowCached(projected(cells));
    const value = plain(cells);
    expect(hashTerminalReplicaRowCached(value)).toBe(reference(value));
  });

  it("a coloured flood line hashes the same as its plain-object twin", () => {
    const line: Scalars[] = [..."1234567"].map((g) => [g, 1, 0, "rgb", 0x1c0378, "default", 0]);
    while (line.length < 47) line.push([" ", 1, 0, "rgb", 0x1c0378, "default", 0]);
    for (let i = 0; i < 3; i++)
      expect(hashTerminalReplicaRowCached(projected(line))).toBe(reference(plain(line)));
  });

  it.each(["foreground", "background"] as const)(
    "does not keep bytes for a frozen cell whose %s can still change",
    (side) => {
      const mutable = { kind: "rgb" as const, value: 0x010203 };
      const fixed = Object.freeze({ kind: "indexed" as const, index: 3 });
      const shared = Object.freeze({
        grapheme: "q",
        width: 1 as const,
        attributes: 1,
        foreground: side === "foreground" ? mutable : fixed,
        background: side === "background" ? mutable : fixed,
      });
      const first: TerminalReplicaRow = { wrapped: false, cells: [shared, shared] };
      expect(hashTerminalReplicaRowCached(first)).toBe(reference(first));
      mutable.value = 0x040506;
      const second: TerminalReplicaRow = { wrapped: false, cells: [shared, shared] };
      expect(hashTerminalReplicaRowCached(second)).toBe(reference(second));
    },
  );

  it("does not keep bytes for a styled cell that can still change", () => {
    const shared = {
      grapheme: "q",
      width: 1 as const,
      attributes: 3,
      foreground: Object.freeze({ kind: "indexed" as const, index: 4 }),
      background: Object.freeze({ kind: "default" as const }),
    };
    const first: TerminalReplicaRow = { wrapped: false, cells: [shared] };
    expect(hashTerminalReplicaRowCached(first)).toBe(reference(first));
    shared.attributes = 5;
    const second: TerminalReplicaRow = { wrapped: false, cells: [shared] };
    expect(hashTerminalReplicaRowCached(second)).toBe(reference(second));
  });
});
