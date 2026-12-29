import { afterEach, expect, it } from "vitest";
import { blankTerminalReplicaSnapshot } from "@tmux-ide/core";
import { TMUX_CURSOR_CASES } from "./tmux-cursor-cases.ts";
import { XtermTerminalInterpreterBackend } from "./xterm-terminal-interpreter-backend.ts";

const KEPT = {
  tabs: null,
  synchronizedOutput: false,
  savedCursorMoved: false,
  savedScreenCursorMoved: false,
};
const open: XtermTerminalInterpreterBackend[] = [];
afterEach(() => open.splice(0).forEach((backend) => backend.dispose()));

async function backend(text = ""): Promise<XtermTerminalInterpreterBackend> {
  const made = new XtermTerminalInterpreterBackend({ cols: 10, rows: 4, scrollback: 100 });
  open.push(made);
  made.setAuthoritativeModes({ scrollOnClear: true }); // tmux's default
  await made.write(text);
  return made;
}

/** The history and the screen, and the cursor as the viewers get it: never past the last column. */
function shown(from: XtermTerminalInterpreterBackend): string {
  const { history, grid, cursor } = from.project(blankTerminalReplicaSnapshot(10, 4));
  const rows = [...history, ...grid].map((row) =>
    row.cells
      .map((cell) => (cell.width === 0 ? "" : cell.grapheme || " "))
      .join("")
      .trimEnd(),
  );
  return `${rows.join("|").replace(/\|+$/u, "")} @${cursor.x + 1},${cursor.y + 1}`;
}
const inside = (expected: string) => expected.replace("@11,", "@10,");

it.each(TMUX_CURSOR_CASES)("moves the cursor as tmux does: %s", async (_name, text, expected) => {
  expect(shown(await backend(text))).toBe(inside(expected));
});

it("hands both saved cursors to a new parser, also after a scroll", async () => {
  const from = await backend("a\x1b[31m\x1b7\n\n\n\n\nb\x1b[1;7H\x1b[32m\x1b[?1049h\x1b[m");
  const to = await backend("\x1b[?1049h");
  to.inheritParserState(from, KEPT);
  for (const parser of [from, to]) await parser.write("\x1b[?1049lS\x1b8R");
  const cells = [from, to].map((parser) => {
    const row = parser.project(blankTerminalReplicaSnapshot(10, 4)).grid[0]!.cells;
    return [row[6], row[1]].map((cell) => [cell!.grapheme, JSON.stringify(cell)]);
  });
  expect(cells[0]!.map(([text]) => text)).toEqual(["S", "R"]);
  expect(cells[1]).toEqual(cells[0]);
});

it("restores to the captured cursor only what was saved at an unknown place", async () => {
  const from = await backend("\x1b[2;2H\x1b7\x1b[3;3H\x1b[?1049h");
  const restored = async (moved: Partial<typeof KEPT>) => {
    const to = await backend("\x1b[?1049h");
    to.setAuthoritativeCursor(5, 3);
    to.inheritParserState(from, { ...KEPT, ...moved });
    await to.write("\x1b8");
    const own = shown(to);
    await to.write("\x1b[?1049l");
    return [own, shown(to)];
  };
  expect(await restored({})).toEqual([" @2,2", " @3,3"]);
  expect(await restored({ savedCursorMoved: true })).toEqual([" @6,4", " @3,3"]);
  expect(await restored({ savedScreenCursorMoved: true })).toEqual([" @2,2", " @6,4"]);
});
