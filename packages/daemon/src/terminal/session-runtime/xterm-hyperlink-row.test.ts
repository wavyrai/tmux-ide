// A hyperlinked cell is underlined, but only the line's extended attributes say
// so: its packed words carry just the XTERM_HAS_EXTENDED flag. Read packed, the
// row would lose the underline, so it takes the cell-by-cell path (#1000).
import { expect, it } from "vitest";
import { TerminalReplicaInterpreter } from "./terminal-replica-interpreter.ts";

const generation = "00000000-0000-4000-8000-000000000001";
const encoder = new TextEncoder();
const UNDERLINE = 8;
const link = (text: string) => `\u001b]8;;https://example.com\u001b\\${text}\u001b]8;;\u001b\\`;

async function openPane() {
  const interpreter = new TerminalReplicaInterpreter({
    generation,
    workspaceName: "workspace",
    semanticPaneId: "pane-a",
    incarnation: `${generation}:0`,
    cols: 10,
    rows: 2,
    onUpdate: () => {},
  });
  await interpreter.enqueue({
    type: "reseed",
    cols: 10,
    rows: 2,
    chunks: [encoder.encode("")],
    cursor: { x: 0, y: 0 },
    bootstrap: "authoritative-stream",
  });
  return {
    write: (text: string) => interpreter.enqueue({ type: "write", data: encoder.encode(text) }),
    snapshot: () => interpreter.currentSnapshot(),
    close: () => interpreter.enqueue({ type: "close", reason: "runtime-disposed" }),
  };
}

type Row = ReturnType<Awaited<ReturnType<typeof openPane>>["snapshot"]>["grid"][number];

const underlined = (row: Row) =>
  row.cells
    .filter((cell) => (cell.attributes & UNDERLINE) !== 0)
    .map((cell) => cell.grapheme)
    .join("");

it("underlines exactly the linked cells, on the screen and in history", async () => {
  const pane = await openPane();
  await pane.write(`a ${link("link")} b`);
  expect(underlined(pane.snapshot().grid[0]!)).toBe("link");
  await pane.write("\r\n1\r\n2\r\n3");
  const { history } = pane.snapshot();
  expect(history[0]!.cells.map((cell) => cell.grapheme).join("")).toContain("a link b");
  expect(underlined(history[0]!)).toBe("link");
  await pane.close();
});

it("follows a link put on, then taken off, text that stays the same", async () => {
  const pane = await openPane();
  await pane.write("a link b");
  expect(underlined(pane.snapshot().grid[0]!)).toBe("");
  await pane.write(`\r${link("a link b")}`);
  expect(underlined(pane.snapshot().grid[0]!)).toBe("a link b");
  await pane.write("\ra link b");
  expect(underlined(pane.snapshot().grid[0]!)).toBe("");
  await pane.close();
});
