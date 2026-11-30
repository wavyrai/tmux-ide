// Its own file, so the shared intern table starts empty and RGB colours get
// ids in the order they first appear.
import { expect, it } from "vitest";
import { createProjectedTerminalReplicaRowBuilder } from "./terminal-replica-owned-row.ts";

it("never lets two colour pairs share a cell once thousands of RGB colours have ids", () => {
  const colors = 9_000;
  const builder = createProjectedTerminalReplicaRowBuilder();
  for (let n = 0; n < colors; n++) builder.append("x", 1, 0, "rgb", n, "rgb", n);
  builder.finish(false);
  // Were ids allowed past 8,191, (fg n, bg 8,500) and (fg n + 1, bg 308) would
  // pack into the same style key.
  for (let n = 0; n < 100; n++) {
    const pair = createProjectedTerminalReplicaRowBuilder();
    pair.append("x", 1, 0, "rgb", n, "rgb", 8_500);
    pair.append("x", 1, 0, "rgb", n + 1, "rgb", 8_500 - 8_192);
    const [first, second] = pair.finish(false).cells;
    expect(first!.foreground).toEqual({ kind: "rgb", value: n });
    expect(first!.background).toEqual({ kind: "rgb", value: 8_500 });
    expect(second!.foreground).toEqual({ kind: "rgb", value: n + 1 });
    expect(second!.background).toEqual({ kind: "rgb", value: 308 });
  }
});
