// #861 review round 1, item 1: the packed style key must stay injective up to
// both id limits. Each test is tolerant of the shared table's state: it checks
// every cell it builds against its own inputs, across many table restarts.
import { expect, it } from "vitest";
import type { TerminalReplicaColor } from "@tmux-ide/contracts";
import { createProjectedTerminalReplicaRowBuilder } from "./terminal-replica-owned-row.ts";

type Kind = TerminalReplicaColor["kind"];
type Input = [string, 0 | 1 | 2, number, Kind, number, Kind, number];

const color = (kind: Kind, value: number): TerminalReplicaColor =>
  kind === "default" ? { kind } : kind === "indexed" ? { kind, index: value } : { kind, value };

/** How many of the built cells differ from their inputs. */
function wrongCells(inputs: readonly Input[]): number {
  const builder = createProjectedTerminalReplicaRowBuilder();
  for (const input of inputs) builder.append(...input);
  const cells = builder.finish(false).cells;
  let wrong = 0;
  inputs.forEach(([grapheme, width, attributes, fgKind, fg, bgKind, bg], index) => {
    const cell = cells[index]!;
    if (
      cell.grapheme !== grapheme ||
      cell.width !== width ||
      cell.attributes !== attributes ||
      JSON.stringify(cell.foreground) !== JSON.stringify(color(fgKind, fg)) ||
      JSON.stringify(cell.background) !== JSON.stringify(color(bgKind, bg))
    )
      wrong += 1;
  });
  return wrong;
}

it("keeps every RGB colour apart from indexed colour 255", () => {
  let wrong = 0;
  for (let k = 0; k < 40_000; k++)
    wrong += wrongCells([
      ["x", 1, 0, "indexed", 255, "default", 0],
      ["x", 1, 0, "rgb", k, "default", 0],
    ]);
  expect(wrong).toBe(0);
});

it("keeps foreground and background ids apart while RGB ids run up to their limit", () => {
  let wrong = 0;
  for (let k = 0; k < 40_000; k++)
    wrong += wrongCells([
      ["x", 1, 0, "indexed", 0, "default", 0],
      ["x", 1, 0, "default", 0, "rgb", 1_000_000 + k],
      ["x", 1, 0, "indexed", 0, "rgb", 1_000_000 + k],
    ]);
  expect(wrong).toBe(0);
});

it("reads back 300,000 random cells exactly: every attribute, width and colour kind", () => {
  let seed = 861;
  const next = (n: number) => {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    return (seed >>> 0) % n;
  };
  const kinds: Kind[] = ["default", "indexed", "rgb"];
  const value = (kind: Kind) =>
    kind === "indexed" ? next(256) : kind === "rgb" ? next(0x1000000) : 0;
  let wrong = 0;
  for (let row = 0; row < 3_000; row++) {
    const inputs: Input[] = [];
    for (let column = 0; column < 100; column++) {
      const fgKind = kinds[next(3)]!;
      const bgKind = kinds[next(3)]!;
      inputs.push([
        String.fromCharCode(0x21 + next(8)),
        next(3) as 0 | 1 | 2,
        next(256),
        fgKind,
        value(fgKind),
        bgKind,
        value(bgKind),
      ]);
    }
    wrong += wrongCells(inputs);
  }
  expect(wrong).toBe(0);
});
