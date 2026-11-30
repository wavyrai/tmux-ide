// #861: the daemon holds a pane's history as compact rows: equal cells share
// one object, and the row cache stays exact without a copy of each line.
import { describe, expect, it } from "vitest";
import { blankTerminalReplicaSnapshot } from "@tmux-ide/core";
import type { TerminalReplicaRow } from "@tmux-ide/contracts";
import { createXtermTerminalInterpreterBackend } from "./xterm-terminal-interpreter-backend.ts";

const COLS = 80;
const ROWS = 24;

function colouredLines(from: number, count: number): string {
  let out = "";
  for (let n = from; n < from + count; n++)
    out += `\x1b[38;5;${n % 256};1m${`line ${n} `.padEnd(COLS, "abcdefgh").slice(0, COLS)}\x1b[0m\r\n`;
  return out;
}

const text = (row: TerminalReplicaRow) => row.cells.map((cell) => cell.grapheme).join("");

function backend(limit: number) {
  const created = createXtermTerminalInterpreterBackend({
    cols: COLS,
    rows: ROWS,
    scrollback: limit,
    historyLimit: limit,
  });
  created.startHistoryCollection?.();
  return created;
}

describe("a pane's history in compact rows", () => {
  it("holds a 10,000-line coloured history in a few thousand cell objects, not one per cell", async () => {
    const replica = backend(10_000);
    try {
      await replica.write(colouredLines(0, 10_500));
      const { history } = replica.project(blankTerminalReplicaSnapshot(COLS, ROWS));
      expect(history.length).toBeGreaterThan(9_000);
      const cells = new Set(history.flatMap((row) => row.cells));
      expect(history.length * COLS).toBeGreaterThan(700_000);
      expect(cells.size).toBeLessThan(10_000);
      expect(text(history.at(-1)!)).toContain(`line ${10_500 - ROWS}`);
    } finally {
      replica.dispose();
    }
  });

  it("re-reads every history row exactly after leaving the alternate screen at the limit", async () => {
    const limit = 300;
    const replica = backend(limit);
    const fresh = backend(limit);
    try {
      let bytes = colouredLines(0, 400);
      await replica.write(bytes);
      let previous = replica.project(blankTerminalReplicaSnapshot(COLS, ROWS));
      const more = `\x1b[?1049hfull screen\x1b[?1049l${colouredLines(400, 37)}\x1b[?1049h\x1b[?1049l`;
      await replica.write(more);
      bytes += more;
      previous = replica.project({ ...previous, history: previous.history });
      await fresh.write(bytes);
      const expected = fresh.project(blankTerminalReplicaSnapshot(COLS, ROWS));
      expect(previous.history.map(text)).toEqual(expected.history.map(text));
      expect(previous.history).toEqual(expected.history);
    } finally {
      replica.dispose();
      fresh.dispose();
    }
  });
  it("re-reads a cell whose combining text changed while its words did not", async () => {
    const replica = createXtermTerminalInterpreterBackend({
      cols: 10,
      rows: 3,
      scrollback: 10,
      historyLimit: 10,
    });
    try {
      await replica.write("e\u0301xyz\r\n");
      const first = replica.project(blankTerminalReplicaSnapshot(10, 3));
      expect(first.grid[0]!.cells[0]!.grapheme).toBe("e\u0301");
      await replica.write("\x1b[1;1Ha\u0301");
      const second = replica.project(first);
      expect(second.grid[0]!.cells[0]!.grapheme).toBe("a\u0301");
    } finally {
      replica.dispose();
    }
  });
  it("re-reads a row whose wrap flag changed while its words did not", async () => {
    const replica = createXtermTerminalInterpreterBackend({
      cols: 10,
      rows: 3,
      scrollback: 10,
      historyLimit: 10,
    });
    try {
      await replica.write("aaaaaaaaaab");
      const first = replica.project(blankTerminalReplicaSnapshot(10, 3));
      expect(first.grid[1]!.wrapped).toBe(true);
      // EL from column 0 clears the wrap; the same "b" then gives the same words.
      await replica.write("\x1b[2;1H\x1b[Kb");
      const second = replica.project(first);
      expect(second.grid[1]!.cells[0]!.grapheme).toBe("b");
      expect(second.grid[1]!.wrapped).toBe(false);
    } finally {
      replica.dispose();
    }
  });
  it("re-reads a row whose style runs moved but whose run lengths agree below 256", async () => {
    const cols = 344;
    const replica = createXtermTerminalInterpreterBackend({
      cols,
      rows: 3,
      scrollback: 10,
      historyLimit: 10,
    });
    try {
      await replica.write(`\x1b[41m${" ".repeat(300)}\x1b[44m${" ".repeat(44)}`);
      const first = replica.project(blankTerminalReplicaSnapshot(cols, 3));
      expect(first.grid[0]!.cells[100]!.background).toEqual({ kind: "indexed", index: 1 });
      await replica.write(`\x1b[1;1H\x1b[41m${" ".repeat(44)}\x1b[44m${" ".repeat(300)}`);
      const second = replica.project(first);
      expect(second.grid[0]!.cells[100]!.background).toEqual({ kind: "indexed", index: 4 });
    } finally {
      replica.dispose();
    }
  });
});
