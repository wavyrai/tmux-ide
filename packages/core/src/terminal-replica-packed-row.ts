import type { TerminalReplicaCell, TerminalReplicaRow } from "@tmux-ide/contracts";

/**
 * #1000: a parser line as an immutable replica row that costs O(its text), not
 * an object graph per cell.
 *
 * A flood replaces a pane's whole history on every commit, and the client is
 * sent only its newest rows. So a packed row keeps the parser's words (three
 * per cell) and its digest, and builds `cells` only when somebody reads them.
 * To every reader it is an ordinary frozen `{ wrapped, cells }` row: `cells` is
 * an own enumerable accessor, so spreads, JSON and deep equality see it.
 *
 * A packed row is always schema-valid, with every wide cell followed by its
 * continuation cell: the reader (terminal-replica-packed-reader.ts) refuses any
 * other line. The brand below therefore stands in for the ownership, deep
 * frozen, validated and digest caches, which cost a WeakMap entry per row.
 */

/**
 * The rows whose built cells are kept. Built cells are a cache: a row that
 * leaves this ring builds equal cells again when it is next read. More rows
 * than a delivery reads (a screen and the 200-row history tail).
 */
export const PACKED_ROW_CELLS_KEPT = 512;

export interface PackedRowInit {
  readonly wrapped: boolean;
  readonly cols: number;
  /** Three words a cell from `offset`; the last stored cell repeats up to `cols`. */
  readonly words: Uint32Array;
  readonly offset: number;
  readonly stored: number;
  /** Text of cells whose content word does not hold it, by column. */
  readonly combined: ReadonlyMap<number, string> | null;
  readonly high: number;
  readonly low: number;
  readonly buildCells: (init: PackedRowInit) => readonly TerminalReplicaCell[];
}

class PackedTerminalReplicaRow {
  static readonly #kept: PackedTerminalReplicaRow[] = [];
  static #next = 0;
  static readonly #cellsProperty: PropertyDescriptor & ThisType<PackedTerminalReplicaRow> = {
    enumerable: true,
    get(this: PackedTerminalReplicaRow) {
      return this.#cells ?? this.#build();
    },
  };

  readonly wrapped: boolean;
  readonly #init: PackedRowInit;
  #cells: readonly TerminalReplicaCell[] | null = null;

  constructor(init: PackedRowInit) {
    this.wrapped = init.wrapped;
    this.#init = init;
    Object.defineProperty(this, "cells", PackedTerminalReplicaRow.#cellsProperty);
    Object.freeze(this);
  }

  static init(row: object): PackedRowInit | null {
    return #init in row ? row.#init : null;
  }

  #build(): readonly TerminalReplicaCell[] {
    const cells = this.#init.buildCells(this.#init);
    this.#cells = cells;
    const kept = PackedTerminalReplicaRow.#kept;
    const evicted = kept[PackedTerminalReplicaRow.#next];
    if (evicted) evicted.#cells = null;
    kept[PackedTerminalReplicaRow.#next] = this;
    PackedTerminalReplicaRow.#next = (PackedTerminalReplicaRow.#next + 1) % PACKED_ROW_CELLS_KEPT;
    return cells;
  }
}

/** Package-private: only the packed reader may brand a row (see above). */
export function createPackedTerminalReplicaRow(init: PackedRowInit): TerminalReplicaRow {
  return new PackedTerminalReplicaRow(init) as unknown as TerminalReplicaRow;
}

export function packedRowInit(row: unknown): PackedRowInit | null {
  return typeof row === "object" && row !== null ? PackedTerminalReplicaRow.init(row) : null;
}

export function isPackedTerminalReplicaRow(row: unknown): boolean {
  return packedRowInit(row) !== null;
}

/** `row.cells.length` without building the cells. */
export function terminalReplicaRowWidth(row: TerminalReplicaRow): number {
  return packedRowInit(row)?.cols ?? row.cells.length;
}

export function packedRowDigest(init: PackedRowInit): string {
  return `${init.high.toString(16).padStart(8, "0")}${init.low.toString(16).padStart(8, "0")}`;
}

/** Whether two packed rows are equal; null when only their cells can tell. */
export function packedRowsEqual(left: PackedRowInit, right: PackedRowInit): boolean | null {
  // The digest is a function of the width, the wrap flag and every cell.
  if (left.high !== right.high || left.low !== right.low) return false;
  if (
    left.cols !== right.cols ||
    left.wrapped !== right.wrapped ||
    left.stored !== right.stored ||
    left.combined ||
    right.combined
  )
    return null;
  for (let index = 0; index < left.stored * 3; index += 1)
    if (left.words[left.offset + index] !== right.words[right.offset + index]) return null;
  return true;
}
