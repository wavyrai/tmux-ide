// Found while fuzzing #1000: xterm does not cut an alternate screen's lines when
// the terminal gets narrower, so the row cache answered with rows of the old
// width, the commit threw, and the pane's stream closed as `source-closed`.
import { expect, it } from "vitest";
import { TerminalReplicaInterpreter } from "./terminal-replica-interpreter.ts";

const generation = "00000000-0000-4000-8000-000000000001";
const encoder = new TextEncoder();

// An underline style is kept beside the line's words, so that row takes the
// cell-by-cell path; the plain one is read packed.
it.each([
  ["plain", "abcdefghij"],
  ["extended attributes", "\u001b[4:3mabcdefghij"],
])("keeps an alternate screen open as it gets narrower and wider (%s)", async (_, text) => {
  const interpreter = new TerminalReplicaInterpreter({
    generation,
    workspaceName: "workspace",
    semanticPaneId: "pane-a",
    incarnation: `${generation}:0`,
    cols: 10,
    rows: 3,
    onUpdate: () => {},
  });
  await interpreter.enqueue({
    type: "reseed",
    cols: 10,
    rows: 3,
    chunks: [encoder.encode("")],
    cursor: { x: 0, y: 0 },
    bootstrap: "authoritative-stream",
  });
  await interpreter.enqueue({ type: "write", data: encoder.encode(`\u001b[?1049h${text}`) });
  for (const cols of [8, 6, 4, 7]) {
    await interpreter.enqueue({ type: "resize", cols, rows: 3 });
    const { grid } = interpreter.currentSnapshot();
    expect(grid.map((row) => row.cells.length)).toEqual([cols, cols, cols]);
    expect(grid[0]!.cells.map((cell) => cell.grapheme).join("")).toBe("abcdefghij".slice(0, cols));
  }
  await interpreter.enqueue({ type: "close", reason: "runtime-disposed" });
});
