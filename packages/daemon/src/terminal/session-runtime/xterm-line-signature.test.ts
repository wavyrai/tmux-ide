// #861: the row cache keeps a short exact signature of each line instead of a
// copy of its words. Equal signatures must mean equal words.
import { describe, expect, it } from "vitest";
import { lineDataSignature } from "./xterm-terminal-interpreter-backend.ts";

describe("lineDataSignature", () => {
  const words = (...cells: [number, number, number][]) => Uint32Array.from(cells.flat());

  it("is equal for equal words and differs when any one word changes in any half", () => {
    const base = words([0x400061, 7, 0], [0x400062, 7, 0], [0x800000 | 0x754c, 0x2000001, 9]);
    expect(lineDataSignature(base.slice())).toBe(lineDataSignature(base));
    for (let index = 0; index < base.length; index++)
      for (const delta of [1, 0x10000, 0x80000000]) {
        const changed = base.slice();
        changed[index] = (changed[index]! ^ delta) >>> 0;
        expect(lineDataSignature(changed)).not.toBe(lineDataSignature(base));
      }
  });

  it("keeps where a run of styles ends", () => {
    const a = 0x400061;
    expect(lineDataSignature(words([a, 1, 0], [a, 1, 0], [a, 2, 0]))).not.toBe(
      lineDataSignature(words([a, 1, 0], [a, 2, 0], [a, 2, 0])),
    );
  });

  it("matches word equality on random lines from a small alphabet", () => {
    let seed = 7;
    const next = () => {
      seed ^= seed << 13;
      seed ^= seed >>> 17;
      seed ^= seed << 5;
      return seed >>> 0;
    };
    const pick = [0, 1, 0x10000, 0xffff, 0xffffffff, 0x400061, 0x10001];
    const lines = Array.from({ length: 400 }, () =>
      Uint32Array.from({ length: 3 * (1 + (next() % 3)) }, () => pick[next() % pick.length]!),
    );
    for (const left of lines)
      for (const right of lines) {
        const equal =
          left.length === right.length && left.every((word, index) => word === right[index]);
        expect(lineDataSignature(left) === lineDataSignature(right)).toBe(equal);
      }
  });

  it("refuses words that are not whole cells", () => {
    expect(lineDataSignature(new Uint32Array(4))).toBeNull();
  });
  it("differs when any one bit of any word of a line changes", () => {
    const base = words(
      [0x400061, 7, 0],
      [0x400062, 0x2000001, 9],
      [0x800000 | 0x754c, 0x2000001, 9],
    );
    const signature = lineDataSignature(base);
    for (let index = 0; index < base.length; index++)
      for (let bit = 0; bit < 32; bit++) {
        const changed = base.slice();
        changed[index] = (changed[index]! ^ (2 ** bit)) >>> 0;
        expect(lineDataSignature(changed), `word ${index} bit ${bit}`).not.toBe(signature);
      }
  });

  it("differs when any one word of a line longer than one string chunk changes", () => {
    // 1,200 cells of alternating styles give 8,402 units: just past one
    // 8,192-unit chunk, so the line is long enough and the sweep stays fast.
    const cells = 1_200;
    const line = new Uint32Array(cells * 3);
    for (let cell = 0; cell < cells; cell++)
      line.set([0x400041 + (cell % 26), cell % 2 ? 0x2000000 | cell : 0, cell % 3], cell * 3);
    const signature = lineDataSignature(line)!;
    expect(signature.length).toBeGreaterThan(8_192);
    // Each half of each word on its own: a chunking slip can drop one unit.
    for (let index = 0; index < line.length; index++)
      for (const half of [0xffff, 0xffff0000]) {
        const word = line[index]!;
        line[index] = (word ^ half) >>> 0;
        const changed = lineDataSignature(line);
        line[index] = word;
        if (changed === signature) expect.fail(`word ${index} half ${half}`);
      }
  });
  it("keeps run lengths of 256 cells and more", () => {
    const line = (first: number, second: number) => {
      const data = new Uint32Array((first + second) * 3);
      for (let cell = 0; cell < first + second; cell++)
        data.set([0x400020, 0, cell < first ? 0x2000001 : 0x2000004], cell * 3);
      return data;
    };
    expect(lineDataSignature(line(300, 44))).not.toBe(lineDataSignature(line(44, 300)));
  });
});
