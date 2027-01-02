import { afterEach, describe, expect, it, vi } from "vitest";
import { askedFor, madeJustNow, unfinishedMark } from "./pane-request-marks.ts";

describe("the mark of a pane that isn't finished", () => {
  const asked = askedFor({ kind: "agent" });
  const now = 1_800_000_000_000;
  afterEach(() => void vi.restoreAllMocks());

  it("says what was asked for, and when", () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const mark = unfinishedMark(asked);
    expect(madeJustNow(mark, asked)).toBe(true);
    expect(madeJustNow(mark, askedFor({ kind: "terminal" }))).toBe(false);
    clock.mockReturnValue(now + 120_000);
    expect(madeJustNow(mark, asked)).toBe(true);
    clock.mockReturnValue(now + 120_001);
    expect(madeJustNow(mark, asked)).toBe(false);
  });

  it.each(["", asked, `${asked}.`, `${asked}.soon`, `${asked}.${now + 1}`])(
    "is too old when nobody knows its time: %j",
    (mark) => {
      vi.spyOn(Date, "now").mockReturnValue(now);
      expect(madeJustNow(mark, asked)).toBe(false);
    },
  );
});
