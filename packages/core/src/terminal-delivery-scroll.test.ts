import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type {
  TerminalDeliveryPatchPayload,
  TerminalReplicaRow,
  TerminalReplicaSnapshot,
} from "@tmux-ide/contracts";
import {
  applyTerminalReplicaPatch,
  blankTerminalReplicaSnapshot,
  decodeBinarySemanticTerminalUpdate,
  decodeCompactSemanticTerminalUpdate,
  encodeBinarySemanticTerminalUpdate,
  encodeCompactSemanticTerminalUpdate,
  hashTerminalReplicaSnapshot,
  resolveTerminalDeliveryScroll,
} from "./index.ts";

const COLS = 4;

function row(text: string): TerminalReplicaRow {
  const blank = blankTerminalReplicaSnapshot(COLS, 1).grid[0]!;
  return {
    wrapped: false,
    cells: blank.cells.map((cell, index) => ({ ...cell, grapheme: text[index] ?? " " })),
  };
}

function screen(grid: string[], history: string[]): TerminalReplicaSnapshot {
  const blank = blankTerminalReplicaSnapshot(COLS, grid.length);
  return {
    ...blank,
    grid: grid.map(row),
    history: history.map(row),
  };
}

/** Three rows A B C scroll by one: B C D on screen, A joins history. */
function oneLineScroll() {
  const before = screen(["AAAA", "BBBB", "CCCC"], ["0000"]);
  const after: TerminalReplicaSnapshot = {
    ...before,
    grid: [before.grid[1]!, before.grid[2]!, row("DDDD")],
    history: [...before.history, before.grid[0]!],
  };
  const patch: TerminalDeliveryPatchPayload = {
    rows: [{ index: 2, row: after.grid[2]! }],
    scroll: { up: 1, intoHistory: true },
  };
  return { before, after, patch };
}

describe("capability 126: the scroll operation (#975)", () => {
  it("round-trips a binary scroll patch that applies to the target's exact hash", () => {
    const { before, after, patch } = oneLineScroll();
    const bytes = encodeBinarySemanticTerminalUpdate({
      frame: "patch",
      baseRevision: 1,
      revision: 2,
      patch,
    });
    const decoded = decodeBinarySemanticTerminalUpdate(bytes);
    if (decoded.frame !== "patch") throw new Error("expected a patch");
    expect(decoded.patch.scroll).toEqual({ up: 1, intoHistory: true });
    expect(decoded.patch.rows).toHaveLength(1);
    const plain = resolveTerminalDeliveryScroll(before, decoded.patch);
    expect(hashTerminalReplicaSnapshot(applyTerminalReplicaPatch(before, plain))).toBe(
      hashTerminalReplicaSnapshot(after),
    );
  });

  it("encodes a patch without a scroll exactly as before: eight elements", () => {
    const { patch } = oneLineScroll();
    const { scroll: _scroll, ...plain } = patch;
    void _scroll;
    const withScroll = encodeBinarySemanticTerminalUpdate({
      frame: "patch",
      baseRevision: 1,
      revision: 2,
      patch,
    });
    const without = encodeBinarySemanticTerminalUpdate({
      frame: "patch",
      baseRevision: 1,
      revision: 2,
      patch: plain,
    });
    expect(withScroll.byteLength).toBeGreaterThan(without.byteLength);
    const compact = JSON.parse(
      new TextDecoder().decode(
        encodeCompactSemanticTerminalUpdate({
          frame: "patch",
          baseRevision: 1,
          revision: 2,
          patch: plain,
        }),
      ),
    ) as { p: unknown[] };
    expect(compact.p).toHaveLength(8);
  });

  it("keeps the scroll out of compact delivery", () => {
    const { patch } = oneLineScroll();
    expect(() =>
      encodeCompactSemanticTerminalUpdate({ frame: "patch", baseRevision: 1, revision: 2, patch }),
    ).toThrow(/binary/);
    const nine = JSON.stringify({
      b: 1,
      f: "p",
      k: "terminal-semantic-compact",
      p: [null, [], null, null, null, null, null, null, [1, 1]],
      r: 2,
      v: 1,
    });
    expect(() => decodeCompactSemanticTerminalUpdate(new TextEncoder().encode(nine))).toThrow(
      /Invalid compact patch/,
    );
  });

  it("refuses a scroll that leaves a bottom row unnamed, or scrolls the whole screen", () => {
    const { before } = oneLineScroll();
    expect(() =>
      resolveTerminalDeliveryScroll(before, { rows: [], scroll: { up: 1, intoHistory: true } }),
    ).toThrow(/unnamed/);
    expect(() =>
      resolveTerminalDeliveryScroll(before, {
        rows: [0, 1, 2].map((index) => ({ index, row: row("XXXX") })),
        scroll: { up: 3, intoHistory: false },
      }),
    ).toThrow(/fit/);
  });

  it("refuses a scroll that names a row twice or off the screen, as the Rust client does", () => {
    const { before, patch } = oneLineScroll();
    for (const rows of [
      [...patch.rows, { index: 2, row: row("XXXX") }],
      [...patch.rows, { index: 3, row: row("XXXX") }],
    ])
      expect(() => resolveTerminalDeliveryScroll(before, { ...patch, rows })).toThrow(
        "Scroll names a row twice or off the screen",
      );
  });

  it("scrolls without touching history when the rows do not join it", () => {
    const { before } = oneLineScroll();
    const plain = resolveTerminalDeliveryScroll(before, {
      rows: [{ index: 2, row: row("DDDD") }],
      scroll: { up: 1, intoHistory: false },
    });
    const next = applyTerminalReplicaPatch(before, plain);
    expect(next.history).toBe(before.history);
    expect(next.grid.map((line) => line.cells.map((cell) => cell.grapheme).join(""))).toEqual([
      "BBBB",
      "CCCC",
      "DDDD",
    ]);
  });
});

describe("capability 126: the Rust client's scroll vectors (#975)", () => {
  const vectors = JSON.parse(
    readFileSync(
      new URL(
        "../../../apps/tmux-gpui/upstream/crates/herdr-client/src/tmux_delivery/tests/scroll-vectors.json",
        import.meta.url,
      ),
      "utf8",
    ),
  ) as Record<
    "seed" | "scroll" | "missingBottomRow" | "repeatedRow",
    { bytes: number[]; canonicalHash?: string }
  >;
  const decode = (name: keyof typeof vectors) =>
    decodeBinarySemanticTerminalUpdate(Uint8Array.from(vectors[name].bytes));

  it("lands the shared scroll vector on its canonical hash, and refuses the one missing a row", () => {
    const seed = decode("seed");
    if (seed.frame !== "seed") throw new Error("expected a seed");
    expect(hashTerminalReplicaSnapshot(seed.snapshot)).toBe(vectors.seed.canonicalHash);
    const scroll = decode("scroll");
    if (scroll.frame !== "patch") throw new Error("expected a patch");
    const next = applyTerminalReplicaPatch(
      seed.snapshot,
      resolveTerminalDeliveryScroll(seed.snapshot, scroll.patch),
    );
    expect(hashTerminalReplicaSnapshot(next)).toBe(vectors.scroll.canonicalHash);
    const missing = decode("missingBottomRow");
    if (missing.frame !== "patch") throw new Error("expected a patch");
    expect(() => resolveTerminalDeliveryScroll(seed.snapshot, missing.patch)).toThrow(
      "Scroll leaves a row unnamed",
    );
    const repeated = decode("repeatedRow");
    if (repeated.frame !== "patch") throw new Error("expected a patch");
    expect(() => resolveTerminalDeliveryScroll(seed.snapshot, repeated.patch)).toThrow(
      "Scroll names a row twice or off the screen",
    );
  });
});
