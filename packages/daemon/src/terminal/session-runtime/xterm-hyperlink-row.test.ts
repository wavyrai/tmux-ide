// A link is not underlined unless the program asked for it, as in tmux's own
// grid, so a pane looks the same however it was read (#1142). xterm itself
// reports every link as underlined.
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

it("adds no underline to a link, on the screen or in history", async () => {
  const pane = await openPane();
  await pane.write(`a ${link("link")} b`);
  expect(underlined(pane.snapshot().grid[0]!)).toBe("");
  await pane.write("\r\n1\r\n2\r\n3");
  const { history } = pane.snapshot();
  expect(history[0]!.cells.map((cell) => cell.grapheme).join("")).toContain("a link b");
  expect(underlined(history[0]!)).toBe("");
  await pane.close();
});

it.each(["4", "4:3", "4;58;5;9"])("keeps the underline SGR %s asked for", async (sgr) => {
  const pane = await openPane();
  await pane.write(`\u001b[${sgr}ma${link("b")}c\u001b[24md${link("e")}`);
  expect(underlined(pane.snapshot().grid[0]!)).toBe("abc");
  await pane.write("\r\n1\r\n2\r\n3");
  expect(underlined(pane.snapshot().history[0]!)).toBe("abc");
  // Put on and taken off, over text that stays the same.
  await pane.write(`\r${link("3")}`);
  expect(underlined(pane.snapshot().grid[1]!)).toBe("");
  await pane.write(`\r\u001b[4m${link("3")}`);
  expect(underlined(pane.snapshot().grid[1]!)).toBe("3");
  await pane.write("\r\u001b[24m3");
  expect(underlined(pane.snapshot().grid[1]!)).toBe("");
  await pane.close();
});
