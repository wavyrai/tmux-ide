import { describe, expect, it, vi } from "vitest";
import * as headless from "@tmux-ide/xterm-headless";
import { GUESSED_CELL_WIDTHS } from "../cells/tmux-cell-widths.ts";
import { parserCore } from "./xterm-parser-state.ts";

const { Terminal } = headless as unknown as typeof import("@xterm/headless-stock");

/** The first row as `text/cells`, after each part arrived in a write of its own. */
async function print(parts: string[], widths: object = GUESSED_CELL_WIDTHS): Promise<string> {
  const options = { cols: 12, rows: 3, allowProposedApi: true, tmuxCellWidths: widths };
  const terminal = new Terminal(options as ConstructorParameters<typeof Terminal>[0]);
  for (const part of parts) await new Promise<void>((done) => terminal.write(part, done));
  const line = terminal.buffer.active.getLine(0)!;
  const cells = Array.from({ length: 12 }, (_, x) => line.getCell(x)!)
    .filter((cell) => cell.getWidth() > 0 && cell.getChars() !== "")
    .map((cell) => `${cell.getChars()}/${cell.getWidth()}`);
  const at = terminal.buffer.active.cursorX;
  terminal.dispose();
  return `${cells.join(" ")} @${at}`;
}

/** Each expected value was read from tmux 3.7c and 3.8a: terminal-cell-widths-live.test.ts. */
describe("the parser joins characters as tmux does (#1157)", () => {
  it.each([
    ["a selector widens", ["⚠\ufe0f"], "⚠\ufe0f/2 @2"],
    ["a selector after a colour change", ["⚠", "\u001b[31m\ufe0f"], "⚠\ufe0f/2 @2"],
    ["a selector after a cursor move", ["⚠x", "\u001b[1;2H\ufe0f"], "⚠\ufe0f/2 @2"],
    ["a joined pair in three writes", ["👩", "\u200d", "💻"], "👩‍💻/2 @2"],
    ["inserted characters", ["abc\r\u001b[4h─漢"], "─/1 漢/2 a/1 b/1 c/1 @3"],
    ["a mark on an empty cell", ["\u001b[3G\u0301"], " \u0301/1 @2"],
    [
      "more marks than a cell holds",
      [`a${"\u0301".repeat(20)}b`],
      `a${"\u0301".repeat(15)}/1 b/1 @2`,
    ],
    [
      "a joiner at the edge without autowrap",
      ["\u001b[?7l\u001b[11Ga\u200d─é"],
      // Only #1159's option keeps the cursor on the last column, as tmux does.
      "a\u200d─/1 é/1 @12",
    ],
    // The cursor stays inside 漢, so `a` takes its second half and 漢 goes.
    ["half of a wide character at the edge", ["\u001b[?7l\u001b[11G漢漢a"], "a/1 @12"],
    // One cell is left in the row, so 漢 goes to the next one.
    ["chinese with one cell left", [`${"a".repeat(11)}漢`], `${"a/1 ".repeat(11)}@2`],
    ["a skin tone", ["👍", "🏽"], "👍🏽/2 @2"],
    ["a skin tone that comes first", ["🏽👍"], "🏽👍/2 @2"],
    ["a tone does not join a letter", ["a🏽"], "a/1 🏽/2 @3"],
    ["two flags", ["🇳🇱🇯🇵"], "🇳🇱/2 🇯🇵/2 @4"],
    ["hangul from its parts", ["\u1112\u1161\u11ab"], "\u1112\u1161\u11ab/2 @2"],
    ["a tail without a vowel", ["\u1112\u11ab"], "\u1112/2 @2"],
    ["a filler", ["a\u3164b"], "a/1 b/1 @2"],
    ["a mark at the left edge", ["\u0301a"], "a/1 @1"],
    ["a mark inside a wide character", ["漢\u001b[1;2H\u0301"], "漢/2 @1"],
    ["a vowel over the second half of a wide character", ["漢\b\u1161"], "\u1161/1 @2"],
    ["a cell of exactly 32 bytes", ["👩\u200d".repeat(4) + "👩|"], "|/1 @3"],
    ["a box line after a joiner", ["a\u200d", "─"], "a\u200d─/1 @1"],
    ["chinese after a wide character with a joiner", ["漢\u200d字"], "漢\u200d字/2 @2"],
    ["boxes, accents and chinese", ["─é漢─字ü│"], "─/1 é/1 漢/2 ─/1 字/2 ü/1 │/1 @9"],
    ["repeat", ["🪿\u001b[2b"], "🪿/2 🪿/2 🪿/2 @6"],
  ])("%s", async (_name, parts, expected) => {
    expect(await print(parts)).toBe(expected);
  });

  // Interfaces draw boxes all day: this text was built for every character (#1157).
  it("doesn't build the text to the left of characters that never join", async () => {
    const terminal = new Terminal({
      ...{ cols: 40, rows: 3, allowProposedApi: true, tmuxCellWidths: GUESSED_CELL_WIDTHS },
    } as ConstructorParameters<typeof Terminal>[0]);
    const lines = parserCore(terminal).buffers.active as unknown as {
      lines: { get(row: number): object };
    };
    const built = vi.spyOn(Object.getPrototypeOf(lines.lines.get(0)), "getString");
    const write = (text: string) => new Promise<void>((done) => terminal.write(text, done));
    try {
      await write("┌──┐ │█▓⠋● éüñ 漢字ｶ한글");
      expect(built).not.toHaveBeenCalled();
      await write("👍🏽");
      expect(built).toHaveBeenCalled();
    } finally {
      built.mockRestore();
      terminal.dispose();
    }
  });

  it("asks for a width only when it isn't known yet", async () => {
    const known = new Uint8Array(0x10000);
    known[0x4e00] = 2 | 4;
    // Not known yet, whatever it says.
    known[0x4e01] = 1;
    const width = vi.fn(() => 2);
    const terminal = new Terminal({
      ...{ cols: 10, rows: 2, allowProposedApi: true },
      tmuxCellWidths: { width, selectorAlwaysWide: true, known },
    } as ConstructorParameters<typeof Terminal>[0]);
    await new Promise<void>((done) => terminal.write("\u4e00\u4e01\u{20000}", done));
    expect(width.mock.calls).toEqual([[0x4e01], [0x20000]]);
    expect(terminal.buffer.active.cursorX).toBe(6);
    terminal.dispose();
  });

  it("keeps the texts of many different joined characters apart", async () => {
    const terminal = new Terminal({
      ...{ cols: 100, rows: 40, allowProposedApi: true, tmuxCellWidths: GUESSED_CELL_WIDTHS },
    } as ConstructorParameters<typeof Terminal>[0]);
    // More than the parser shares, and each twice.
    const texts = Array.from({ length: 1_500 }, (_, n) =>
      String.fromCodePoint(0x61 + (n % 25), 0x300 + (Math.floor(n / 25) % 60), 0x300 + (n % 7)),
    );
    // The same letter with marks that differ in their high byte only.
    texts.push("a\u0310", "a\u0610", "a\u0311", "a\u0611");
    for (let round = 0; round < 2; round++)
      await new Promise<void>((done) => terminal.write(`\x1b[H${texts.join("")}`, done));
    const cells = texts.map((_, n) =>
      terminal.buffer.active
        .getLine(Math.floor(n / 100))!
        .getCell(n % 100)!
        .getChars(),
    );
    expect(cells).toEqual(texts);
    terminal.dispose();
  });

  // Such a cell keeps its two columns but has no text, so its row looked empty.
  it.each([
    ["after a full row", "x".repeat(39)],
    ["after a wide character", `${"x".repeat(37)}漢`],
  ])("a pane gets narrower with a cell of exactly 32 bytes %s", async (_name, before) => {
    const terminal = new Terminal({
      ...{ cols: 40, rows: 8, allowProposedApi: true, tmuxCellWidths: GUESSED_CELL_WIDTHS },
    } as ConstructorParameters<typeof Terminal>[0]);
    const text = `${before}${"👩\u200d".repeat(4)}👩\r\nsecond\r\n`;
    await new Promise<void>((done) => terminal.write(text, done));
    terminal.resize(39, 8);
    const buffer = terminal.buffer.active;
    const rows = [0, 1, 2].map((y) => buffer.getLine(y)!.translateToString(true).trimEnd());
    expect(rows).toEqual([before, "", "second"]);
    expect(buffer.getLine(1)!.isWrapped).toBe(true);
    expect(buffer.getLine(1)!.getCell(0)!.getWidth()).toBe(2);
    expect(buffer.cursorY).toBe(3);
    terminal.dispose();
  });

  it("uses the widths and the option it was given", async () => {
    const widths = { width: () => 1, selectorAlwaysWide: false };
    expect(await print(["🪿⚠\ufe0f"], widths)).toBe("🪿/1 ⚠\ufe0f/1 @2");
  });
});
