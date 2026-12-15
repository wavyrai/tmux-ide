// Capability 126 (#975) scroll conformance vectors for the Rust client, made
// by the TypeScript reference in packages/core. Run from the repository root:
//   node --import tsx apps/tmux-gpui/upstream/crates/herdr-client/src/tmux_delivery/tests/generate-scroll-vectors.ts
// It writes scroll-vectors.json beside this file.
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  applyTerminalReplicaPatch,
  blankTerminalReplicaSnapshot,
  encodeBinarySemanticTerminalUpdate,
  hashTerminalReplicaSnapshot,
  resolveTerminalDeliveryScroll,
} from "../../../../../../../../packages/core/src/index.ts";

type Snap = ReturnType<typeof blankTerminalReplicaSnapshot>;
type Row = Snap["grid"][number];
const COLS = 4;
function row(text: string): Row {
  const blank = blankTerminalReplicaSnapshot(COLS, 1).grid[0]!;
  return {
    wrapped: false,
    cells: blank.cells.map((cell, index) => ({ ...cell, grapheme: text[index] ?? " " })),
  };
}
// Four rows; two scroll off the top, one is trimmed from history, one
// unchanged row in between is not resent, and a third history row follows.
const before: Snap = {
  ...blankTerminalReplicaSnapshot(COLS, 4),
  grid: ["AAAA", "BBBB", "CCCC", "DDDD"].map(row),
  history: ["0000", "1111"].map(row),
};
const scroll = {
  rows: [
    { index: 2, row: row("EEEE") },
    { index: 3, row: row("FFFF") },
  ],
  historyDelta: { trim: 1, append: [row("XXXX")] },
  scroll: { up: 2, intoHistory: true },
};
const after = applyTerminalReplicaPatch(before, resolveTerminalDeliveryScroll(before, scroll));
const seedBytes = encodeBinarySemanticTerminalUpdate({
  frame: "seed",
  revision: 1,
  snapshot: before,
});
const patch = (value: typeof scroll) =>
  encodeBinarySemanticTerminalUpdate({
    frame: "patch",
    baseRevision: 1,
    revision: 2,
    patch: value,
  });
const vectors = {
  seed: { bytes: [...seedBytes], canonicalHash: hashTerminalReplicaSnapshot(before) },
  scroll: { bytes: [...patch(scroll)], canonicalHash: hashTerminalReplicaSnapshot(after) },
  // The row the scroll brings in at the bottom is not named: invalid.
  missingBottomRow: { bytes: [...patch({ ...scroll, rows: [scroll.rows[0]!] })] },
  // A row named twice: invalid, never the last one silently.
  repeatedRow: {
    bytes: [...patch({ ...scroll, rows: [...scroll.rows, { index: 3, row: row("GGGG") }] })],
  },
};
writeFileSync(
  join(dirname(fileURLToPath(import.meta.url)), "scroll-vectors.json"),
  `${JSON.stringify(vectors, null, 2)}\n`,
);
