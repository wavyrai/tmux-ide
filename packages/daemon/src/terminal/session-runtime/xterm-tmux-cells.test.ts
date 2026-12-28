import { describe, expect, it } from "vitest";
import * as headless from "@tmux-ide/xterm-headless";
import { GUESSED_CELL_WIDTHS } from "../cells/tmux-cell-widths.ts";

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
    ["repeat", ["🪿\u001b[2b"], "🪿/2 🪿/2 🪿/2 @6"],
  ])("%s", async (_name, parts, expected) => {
    expect(await print(parts)).toBe(expected);
  });

  it("uses the widths and the option it was given", async () => {
    const widths = { width: () => 1, selectorAlwaysWide: false };
    expect(await print(["🪿⚠\ufe0f"], widths)).toBe("🪿/1 ⚠\ufe0f/1 @2");
  });
});
