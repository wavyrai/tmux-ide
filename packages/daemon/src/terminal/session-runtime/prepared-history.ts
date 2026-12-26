import type { PackedRowArena } from "@tmux-ide/core";
import type { TerminalReplicaRow, TerminalReplicaSnapshot } from "@tmux-ide/contracts";

/** The history rows a projection has to read. */
export interface HistoryAppend {
  /** Rows dropped from the start of the previous history. */
  readonly trim: number;
  readonly retained: number;
  readonly nextLength: number;
}

/** History rows read ahead of the projection that publishes them. */
export interface PreparedHistory {
  readonly previous: TerminalReplicaSnapshot;
  readonly scrollEpoch: number;
  readonly retained: number;
  readonly nextLength: number;
  readonly arena: PackedRowArena | undefined;
  readonly rows: TerminalReplicaRow[];
}

/** A parser that has published nothing yet: every row is still to be read. */
export function wholeHistory(previous: TerminalReplicaSnapshot, length: number): HistoryAppend {
  return { trim: previous.history.length, retained: 0, nextLength: length };
}
