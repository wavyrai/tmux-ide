import { afterEach, describe, expect, it, vi } from "vitest";
import type { TerminalReplicaRow, TerminalReplicaSnapshot } from "@tmux-ide/contracts";
import * as rowHash from "./terminal-replica-hash-cache.ts";
import {
  applyTerminalReplicaPatch,
  blankTerminalReplicaSnapshot,
  deriveTerminalReplicaHistory,
  hashTerminalReplicaRows,
  hashTerminalReplicaSnapshot,
  registerTerminalReplicaRowsDeltaHash,
  sliceTerminalReplicaRows,
  terminalReplicaHistoryShift,
} from "./terminal-replica.ts";

// #994: every history append checked every history row for deep immutability,
// O(history) per patch, although a cached previous history already proves its
// rows deeply frozen. Only the appended rows need the check.

const COLS = 8;
let counter = 0;

/** A row with its own text; mutable until frozen. */
function mutableRow(text = `r${counter++}`): TerminalReplicaRow {
  const blank = blankTerminalReplicaSnapshot(COLS, 1).grid[0]!;
  return structuredClone({
    ...blank,
    cells: blank.cells.map((cell, index) => ({ ...cell, grapheme: text[index] ?? " " })),
  });
}

function deepFreeze(row: TerminalReplicaRow): TerminalReplicaRow {
  for (const cell of row.cells) {
    Object.freeze(cell.foreground);
    Object.freeze(cell.background);
    Object.freeze(cell);
  }
  Object.freeze(row.cells);
  return Object.freeze(row);
}

const frozenRow = (text?: string) => deepFreeze(mutableRow(text));

/** A cached history of `length` distinct deeply frozen rows. */
function cachedHistory(length: number): readonly TerminalReplicaRow[] {
  const history = Object.freeze(Array.from({ length }, () => frozenRow()));
  hashTerminalReplicaRows(history);
  return history;
}

/** The digest of the same rows in a fresh, uncached array (#708's full fold). */
const fullHash = (rows: readonly TerminalReplicaRow[]) => hashTerminalReplicaRows([...rows]);

function withHistory(length: number): TerminalReplicaSnapshot {
  return applyTerminalReplicaPatch(blankTerminalReplicaSnapshot(COLS, 3), {
    rows: [],
    history: Array.from({ length }, () => mutableRow()),
  });
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("history delta digest (#994)", () => {
  it("checks only the appended rows of a warm history append, O(append) not O(history)", () => {
    let snapshot = withHistory(5_000);
    hashTerminalReplicaSnapshot(snapshot);
    const frozenChecks = vi.spyOn(rowHash, "isTerminalReplicaRowDeeplyFrozen");
    for (let step = 0; step < 3; step++)
      snapshot = applyTerminalReplicaPatch(snapshot, {
        rows: [],
        historyDelta: { trim: 2, append: [mutableRow(), mutableRow()] },
      });
    expect(snapshot.history).toHaveLength(5_000);
    // 3 patches of 2 appended rows each; the 5,000 retained rows are proved.
    expect(frozenChecks.mock.calls.length).toBeLessThanOrEqual(3 * 2);
    frozenChecks.mockRestore();
    const rowHashes = vi.spyOn(rowHash, "hashTerminalReplicaRowCached");
    const digest = hashTerminalReplicaRows(snapshot.history);
    expect(rowHashes).not.toHaveBeenCalled();
    rowHashes.mockRestore();
    expect(digest).toBe(fullHash(snapshot.history));
    expect(hashTerminalReplicaSnapshot(snapshot)).toBe(
      hashTerminalReplicaSnapshot({ ...snapshot, history: [...snapshot.history] }),
    );
  });

  it("keeps #708's digest byte-identical across trims, appends and a trim of everything", () => {
    let history = cachedHistory(40);
    for (const [trim, append] of [
      [0, 3],
      [5, 0],
      [7, 7],
      [1, 64],
      [history.length + 66, 2],
    ] as const) {
      const rows = Array.from({ length: append }, () => frozenRow());
      history = deriveTerminalReplicaHistory(history, Math.min(trim, history.length), rows);
      expect(hashTerminalReplicaRows(history)).toBe(fullHash(history));
    }
  });

  it("does not cache a derived history whose appended row is mutable", () => {
    const previous = cachedHistory(50);
    const appended = mutableRow("before");
    const next = deriveTerminalReplicaHistory(previous, 1, [frozenRow(), appended]);
    hashTerminalReplicaRows(next);
    appended.cells[0]!.grapheme = "Z";
    expect(hashTerminalReplicaRows(next)).toBe(fullHash(next));
  });

  it("falls back to the full check when the previous history is not cached", () => {
    const shared = mutableRow("shared");
    const previous = Object.freeze([frozenRow(), shared, frozenRow()]);
    const next = deriveTerminalReplicaHistory(previous, 1, [frozenRow()]);
    hashTerminalReplicaRows(next);
    shared.cells[0]!.grapheme = "Z";
    expect(hashTerminalReplicaRows(next)).toBe(fullHash(next));
  });

  it("warms the chain from a cold, deeply frozen previous history", () => {
    const previous = Object.freeze(Array.from({ length: 20 }, () => frozenRow()));
    const next = deriveTerminalReplicaHistory(previous, 2, [frozenRow()]);
    const rowHashes = vi.spyOn(rowHash, "hashTerminalReplicaRowCached");
    const digest = hashTerminalReplicaRows(next);
    expect(rowHashes).not.toHaveBeenCalled();
    rowHashes.mockRestore();
    expect(digest).toBe(fullHash(next));
  });

  // An external caller builds `next` itself, so every row is still checked.
  it("still checks every row of a history an external caller registers", () => {
    const previous = cachedHistory(50);
    const appended = frozenRow();
    for (const position of ["first", "middle", "last", "extra"] as const) {
      const intruder = mutableRow("intruder");
      const kept = [...previous.slice(3)];
      if (position === "first") kept[0] = intruder;
      if (position === "middle") kept[20] = intruder;
      if (position === "last") kept[kept.length - 1] = intruder;
      const next = Object.freeze(
        position === "extra" ? [...kept, appended, intruder] : [...kept, appended],
      );
      registerTerminalReplicaRowsDeltaHash(previous, next, 3, [appended]);
      intruder.cells[0]!.grapheme = "Z";
      expect(hashTerminalReplicaRows(next), position).toBe(fullHash(next));
    }
    const appendedMutable = mutableRow("appended");
    const withMutable = Object.freeze([...previous.slice(1), appendedMutable]);
    registerTerminalReplicaRowsDeltaHash(previous, withMutable, 1, [appendedMutable]);
    appendedMutable.cells[0]!.grapheme = "Z";
    expect(hashTerminalReplicaRows(withMutable)).toBe(fullHash(withMutable));
    const unfrozen = [...previous.slice(1), appended];
    registerTerminalReplicaRowsDeltaHash(previous, unfrozen, 1, [appended]);
    unfrozen[0] = frozenRow("swapped");
    expect(hashTerminalReplicaRows(unfrozen)).toBe(fullHash(unfrozen));
  });
});

describe("history shift between windows of one delta chain (#994)", () => {
  it("proves the cumulative trim with the same row objects", () => {
    const root = cachedHistory(30);
    const first = deriveTerminalReplicaHistory(root, 4, [frozenRow()]);
    const second = deriveTerminalReplicaHistory(first, 0, [frozenRow(), frozenRow()]);
    const third = deriveTerminalReplicaHistory(second, 6, []);
    expect(terminalReplicaHistoryShift(root, root)).toBe(0);
    // The same array is no shift even when no delta ever derived it (a seed).
    const seeded = cachedHistory(5);
    expect(terminalReplicaHistoryShift(seeded, seeded)).toBe(0);
    expect(terminalReplicaHistoryShift(root, first)).toBe(4);
    expect(terminalReplicaHistoryShift(first, second)).toBe(0);
    expect(terminalReplicaHistoryShift(root, third)).toBe(10);
    expect(terminalReplicaHistoryShift(first, third)).toBe(6);
    for (const [baseline, target] of [
      [root, third],
      [first, third],
      [root, second],
    ] as const) {
      const shift = terminalReplicaHistoryShift(baseline, target)!;
      for (let index = 0; shift + index < baseline.length; index++)
        expect(target[index]).toBe(baseline[shift + index]);
    }
  });

  it("proves nothing backwards, across a branch, or for an unrelated or replaced history", () => {
    const root = cachedHistory(20);
    const first = deriveTerminalReplicaHistory(root, 2, [frozenRow()]);
    expect(terminalReplicaHistoryShift(first, root)).toBeNull();
    // A second child of `root` puts other rows where `first` has its own.
    const branch = deriveTerminalReplicaHistory(root, 1, [frozenRow(), frozenRow()]);
    expect(terminalReplicaHistoryShift(first, branch)).toBeNull();
    expect(terminalReplicaHistoryShift(branch, first)).toBeNull();
    expect(terminalReplicaHistoryShift(root, branch)).toBe(1);
    const afterBranch = deriveTerminalReplicaHistory(first, 1, [frozenRow()]);
    expect(terminalReplicaHistoryShift(branch, afterBranch)).toBeNull();
    expect(terminalReplicaHistoryShift(first, afterBranch)).toBe(1);
    expect(terminalReplicaHistoryShift(root, cachedHistory(20))).toBeNull();
    const unfrozen = [...root];
    const fromUnfrozen = deriveTerminalReplicaHistory(unfrozen, 1, [frozenRow()]);
    expect(terminalReplicaHistoryShift(unfrozen, fromUnfrozen)).toBeNull();
    // A replaced history (a reflow, a clear) starts no window of the chain.
    let snapshot = withHistory(10);
    const before = snapshot.history;
    snapshot = applyTerminalReplicaPatch(snapshot, {
      rows: [],
      historyDelta: { trim: 1, append: [mutableRow()] },
    });
    expect(terminalReplicaHistoryShift(before, snapshot.history)).toBe(1);
    const derived = snapshot.history;
    snapshot = applyTerminalReplicaPatch(snapshot, { rows: [], history: [...derived] });
    expect(terminalReplicaHistoryShift(derived, snapshot.history)).toBeNull();
    expect(terminalReplicaHistoryShift(before, snapshot.history)).toBeNull();
  });
});

describe("sliceTerminalReplicaRows (#994)", () => {
  it("equals Array.prototype.slice on frozen and mutable rows, as a fresh array", () => {
    // 100 rows: a slice of up to 6 rows is copied by a loop, a longer one whole.
    for (const length of [9, 100]) {
      const rows = Array.from({ length }, () => frozenRow());
      const bounds = [0, 1, 4, 5, 6, 7, 8, 9, 12, 50, 93, 94, 95, 99, 100, 104];
      for (const source of [rows, Object.freeze([...rows])])
        for (const start of bounds)
          for (const end of [undefined, ...bounds]) {
            const slice = sliceTerminalReplicaRows(source, start, end);
            expect(slice, `${length}: ${start}..${end}`).toEqual(source.slice(start, end));
            expect(slice.every((row, index) => row === source[start + index])).toBe(true);
            expect(slice).not.toBe(source);
            expect(Object.isFrozen(slice)).toBe(false);
          }
    }
  });
});
