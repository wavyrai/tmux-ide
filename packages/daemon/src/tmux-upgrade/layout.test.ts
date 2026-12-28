import { describe, expect, it } from "vitest";
import { layoutChecksum, layoutGeometry, textLayout } from "./layout.ts";

const pane = (w: number, h: number, x: number, y: number, i: number, more = {}) => ({
  t: "p",
  w,
  h,
  x,
  y,
  i,
  I: `%${i + 4}`,
  ...more,
});
const json = (root: object) => JSON.stringify({ V: 2, L: root });

describe("textLayout", () => {
  it("has tmux's own checksum", () => {
    // Read from tmux 3.7c.
    expect(layoutChecksum("80x24,0,0{40x24,0,0,0,39x24,41,0,1}")).toBe("8205");
  });

  it("writes splits both ways", () => {
    const layout = json({
      t: "h",
      w: 80,
      h: 24,
      x: 0,
      y: 0,
      c: [
        pane(40, 24, 0, 0, 0, { a: true }),
        { t: "v", w: 39, h: 24, x: 41, y: 0, c: [pane(39, 12, 41, 0, 1), pane(39, 11, 41, 13, 2)] },
      ],
    });
    const body = "80x24,0,0{40x24,0,0,0,39x24,41,0[39x12,41,0,1,39x11,41,13,2]}";
    expect(textLayout(layout)).toBe(`${layoutChecksum(body)},${body}`);
    expect(layoutGeometry(layout)).toBe(layoutGeometry(`ffff,${body.replace("0,0,0,", "0,0,9,")}`));
  });

  it("returns null for what the text form can't say, and for anything else", () => {
    const row = (...c: object[]) => json({ t: "h", w: 80, h: 24, x: 0, y: 0, c });
    expect(textLayout(row(pane(40, 24, 0, 0, 0), pane(20, 9, 4, 2, 1, { z: 0 })))).toBeNull();
    expect(textLayout(row(pane(40, 24, 0, 0, 1), pane(39, 24, 41, 0, 0)))).toBeNull();
    for (const other of ["8205,80x24,0,0,1", "", "{}", '{"V":3,"L":{}}']) {
      expect(textLayout(other)).toBeNull();
    }
  });
});
