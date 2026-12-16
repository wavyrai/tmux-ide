// #994: V8 slices a frozen array element by element, so a projection that
// cut its frozen previous history with Array.prototype.slice cost O(history)
// per scroll. The projection cuts through sliceTerminalReplicaRows instead.
import { afterEach, describe, expect, it, vi } from "vitest";
import * as core from "@tmux-ide/core";
import type { TerminalReplicaRow } from "@tmux-ide/contracts";
import { createXtermTerminalInterpreterBackend } from "./xterm-terminal-interpreter-backend.ts";

const COLS = 40;
const ROWS = 10;
const LIMIT = 200;

const lines = (from: number, count: number) => {
  let out = "";
  for (let n = from; n < from + count; n++) out += `line ${n}\r\n`;
  return out;
};
const text = (row: TerminalReplicaRow) =>
  row.cells
    .map((cell) => cell.grapheme)
    .join("")
    .trimEnd();

afterEach(() => vi.restoreAllMocks());

describe("projecting a scroll onto a frozen history (#994)", () => {
  it("cuts the frozen previous history with sliceTerminalReplicaRows", async () => {
    const backend = createXtermTerminalInterpreterBackend({
      cols: COLS,
      rows: ROWS,
      scrollback: LIMIT,
      historyLimit: LIMIT,
    });
    backend.startHistoryCollection?.();
    try {
      await backend.write(lines(0, LIMIT + 50));
      let snapshot = backend.project(core.blankTerminalReplicaSnapshot(COLS, ROWS));
      const slice = vi.spyOn(core, "sliceTerminalReplicaRows");
      let written = LIMIT + 50;
      for (let round = 0; round < 20; round++) {
        const previous = { ...snapshot, history: Object.freeze([...snapshot.history]) };
        await backend.write(lines(written, 7));
        written += 7;
        snapshot = backend.project(previous);
        const trim = snapshot.historyDelta?.trim ?? 0;
        expect(slice).toHaveBeenLastCalledWith(previous.history, trim);
        expect(snapshot.history.slice(0, previous.history.length - trim)).toEqual(
          previous.history.slice(trim),
        );
        expect(text(snapshot.history.at(-1)!)).toBe(`line ${written - ROWS}`);
      }
      expect(slice.mock.calls.some(([, start]) => start > 0)).toBe(true);
    } finally {
      backend.dispose();
    }
  });
});
