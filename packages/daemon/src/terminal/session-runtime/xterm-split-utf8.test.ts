import { describe, expect, it } from "vitest";
import * as headless from "@tmux-ide/xterm-headless";
import { GUESSED_CELL_WIDTHS } from "../cells/tmux-cell-widths.ts";

const { Terminal } = headless as unknown as typeof import("@xterm/headless-stock");

/** Each write on a row of its own, in one terminal; returns the rows. */
async function rows(lines: Uint8Array[][]): Promise<string[]> {
  const options = {
    cols: 12,
    rows: 2,
    scrollback: lines.length + 2,
    allowProposedApi: true,
    tmuxCellWidths: GUESSED_CELL_WIDTHS,
  };
  const terminal = new Terminal(options as ConstructorParameters<typeof Terminal>[0]);
  for (const parts of lines) {
    for (const part of parts) terminal.write(part);
    terminal.write("\r\n");
  }
  await new Promise<void>((done) => terminal.write("", done));
  const text = lines.map((_, y) => terminal.buffer.active.getLine(y)!.translateToString(true));
  terminal.dispose();
  return text;
}

const range = (start: number, end: number, step: number) =>
  Array.from({ length: Math.ceil((end - start) / step) }, (_, index) => start + index * step);
/** Steps that reach every value of the first bytes, with a last byte of 80 and of others. */
const characters = [
  ["2 bytes", range(0xa0, 0x800, 1)],
  [
    "3 bytes",
    [...range(0x800, 0xd800, 64), ...range(0x801, 0xd800, 61), ...range(0xe000, 0xfe00, 64)],
  ],
  ["4 bytes", [...range(0x10000, 0x40000, 64), ...range(0x1f300, 0x1fb00, 1)]],
] as const;

/** tmux passes output on as it reads it, so a write can end inside any character. */
describe("a character split over writes (#1157)", () => {
  it.each(characters)("arrives whole after every split of %s", async (_name, codes) => {
    const whole: Uint8Array[][] = [];
    const split: Uint8Array[][] = [];
    for (const code of codes) {
      const bytes = new TextEncoder().encode(`a${String.fromCodePoint(code)}b`);
      for (let at = 2; at < bytes.length - 1; at++) {
        whole.push([bytes]);
        split.push([bytes.subarray(0, at), bytes.subarray(at)]);
      }
      whole.push([bytes]);
      split.push([...bytes].map((byte) => Uint8Array.of(byte)));
    }
    const [expected, actual] = [await rows(whole), await rows(split)];
    const wrong = expected.flatMap((row, index) =>
      row === actual[index] ? [] : [`${row} became ${actual[index]}`],
    );
    expect(wrong.slice(0, 5)).toEqual([]);
  });

  it("keeps a joined emoji, a dash and quotes at every split", async () => {
    const bytes = new TextEncoder().encode("👩‍💻—’…|");
    const splits = Array.from({ length: bytes.length - 1 }, (_, at) => [
      bytes.subarray(0, at + 1),
      bytes.subarray(at + 1),
    ]);
    expect(new Set(await rows(splits))).toEqual(new Set(["👩‍💻—’…|"]));
  });
});
