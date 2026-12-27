import { expect, it } from "vitest";
import { OutputOrder, readStreamCut } from "./stream-cut.ts";

const probe = (sync: string, tabs: string) =>
  `3 1 0 0 0 0 0 0 0 0 0 0 10 2 0 0 1 1 0|${sync}|${tabs}`;

it("places a reply only where no newer output can have overtaken it", () => {
  const order = new OutputOrder();
  order.output("%1");
  const sent = order.count("%1");
  // Nothing since the question: any sibling output is beside the point.
  expect(order.exact("%1", sent)).toBe(true);
  order.output("%2");
  expect(order.exact("%1", sent)).toBe(true);
  // Newer output, and a sibling's was what the reply waited for.
  order.output("%1");
  order.output("%2");
  expect(order.exact("%1", sent)).toBe(false);
  // The reply came right after the pane's own output.
  order.output("%1");
  expect(order.exact("%1", sent)).toBe(true);
  order.forget("%1");
  expect(order.count("%1")).toBe(0);
});

it("refuses a reply it cannot read in full", () => {
  expect(readStreamCut({ lines: ["a", "b"] }, "", 10)).toBeNull();
  expect(readStreamCut({ lines: ["a", "b"] }, "3 1|0", 10)).toBeNull();
  expect(
    readStreamCut({ lines: ["a", "b"] }, probe("0", "8").replace(/^3 1/u, "x y"), 10),
  ).toBeNull();
});
