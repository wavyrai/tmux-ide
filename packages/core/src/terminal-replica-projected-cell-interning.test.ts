import { describe, expect, it } from "vitest";
import { TerminalReplicaRowSchemaZ } from "@tmux-ide/contracts";
import {
  createProjectedTerminalReplicaRowBuilder,
  PROJECTED_CELL_INTERN_LIMIT,
} from "./terminal-replica-owned-row.ts";

type Scalars = Parameters<ReturnType<typeof createProjectedTerminalReplicaRowBuilder>["append"]>;

function row(cells: readonly Scalars[]) {
  const builder = createProjectedTerminalReplicaRowBuilder();
  for (const cell of cells) builder.append(...cell);
  return builder.finish(false);
}

describe("projected cells are shared values", () => {
  it("gives equal cells, in any row, one frozen object", () => {
    const styled: Scalars[] = [
      ["a", 1, 1, "indexed", 42, "default", 0],
      ["界", 2, 129, "rgb", 0x123456, "indexed", 7],
      ["", 0, 129, "rgb", 0x123456, "indexed", 7],
      ["é", 1, 2, "rgb", 0xabcdef, "rgb", 0x010203],
    ];
    const first = row(styled);
    const second = row([["z", 1, 0, "default", 0, "default", 0], ...styled]);
    for (let column = 0; column < styled.length; column++) {
      expect(second.cells[column + 1]).toBe(first.cells[column]);
      expect(Object.isFrozen(first.cells[column])).toBe(true);
    }
    expect(first.cells[0]!.foreground).toBe(second.cells[1]!.foreground);
    expect(TerminalReplicaRowSchemaZ.parse(first)).toEqual(first);
  });

  it("keeps cells that differ in any one value apart", () => {
    const base: Scalars = ["a", 1, 1, "indexed", 42, "rgb", 42];
    const variants: Scalars[] = [
      ["b", 1, 1, "indexed", 42, "rgb", 42],
      ["a", 2, 1, "indexed", 42, "rgb", 42],
      ["a", 0, 1, "indexed", 42, "rgb", 42],
      ["a", 1, 2, "indexed", 42, "rgb", 42],
      ["a", 1, 1, "indexed", 43, "rgb", 42],
      ["a", 1, 1, "rgb", 42, "rgb", 42],
      ["a", 1, 1, "default", 42, "rgb", 42],
      ["a", 1, 1, "indexed", 42, "rgb", 43],
      ["a", 1, 1, "indexed", 42, "indexed", 42],
      ["a", 1, 1, "indexed", 42, "default", 42],
      ["a", 1, 1, "rgb", 42, "indexed", 42],
    ];
    const built = row([base, ...variants]);
    const distinct = new Set(built.cells);
    expect(distinct.size).toBe(variants.length + 1);
    built.cells.forEach((cell, index) => {
      const [grapheme, width, attributes, fgKind, fgValue, bgKind, bgValue] = [base, ...variants][
        index
      ]!;
      expect(cell).toEqual({
        grapheme,
        width,
        attributes,
        foreground:
          fgKind === "default"
            ? { kind: "default" }
            : fgKind === "indexed"
              ? { kind: "indexed", index: fgValue }
              : { kind: "rgb", value: fgValue },
        background:
          bgKind === "default"
            ? { kind: "default" }
            : bgKind === "indexed"
              ? { kind: "indexed", index: bgValue }
              : { kind: "rgb", value: bgValue },
      });
    });
  });

  it("never shares a schema-invalid cell", () => {
    const invalid: Scalars = ["X", 3 as 1, 256, "indexed", -1, "default", 0];
    const built = row([invalid, invalid]);
    expect(built.cells[0]).not.toBe(built.cells[1]);
    expect(built.cells[0]).toEqual(built.cells[1]);
  });

  it("bounds the shared table: it starts over after its limit of distinct cells", () => {
    const kept = row([["k", 1, 3, "indexed", 9, "default", 0]]).cells[0];
    const builder = createProjectedTerminalReplicaRowBuilder();
    for (let n = 0; n < PROJECTED_CELL_INTERN_LIMIT; n++)
      builder.append(
        String.fromCodePoint(0x4e00 + (n % 20_000)),
        1,
        n % 3,
        "indexed",
        n % 256,
        "default",
        0,
      );
    builder.finish(false);
    const again = row([["k", 1, 3, "indexed", 9, "default", 0]]).cells[0];
    expect(again).toEqual(kept);
    expect(again).not.toBe(kept);
  });

  it("bounds the RGB color ids: thousands of true colours keep every cell exact", () => {
    const colors = 20_000;
    const builder = createProjectedTerminalReplicaRowBuilder();
    for (let n = 0; n < colors; n++) builder.append("x", 1, 0, "rgb", n, "rgb", colors - n);
    const built = builder.finish(false);
    built.cells.forEach((cell, n) => {
      expect(cell.foreground).toEqual({ kind: "rgb", value: n });
      expect(cell.background).toEqual({ kind: "rgb", value: colors - n });
    });
    const repeat = createProjectedTerminalReplicaRowBuilder();
    repeat.append("x", 1, 0, "rgb", colors - 1, "rgb", 1);
    expect(repeat.finish(false).cells[0]).toBe(built.cells[colors - 1]);
  });
});
