import { assertStockCaptureRepresentable } from "./stock-capture-fidelity.ts";
import {
  daemonRemoteClipboardHub,
  type RemoteClipboardSink,
} from "../remote-bridge/clipboard-hub.ts";
import { OSC_CLIPBOARD, parseOsc52 } from "../remote-bridge/osc52.ts";
import { logger } from "../../lib/log.ts";
import { rememberNativeSeedBacking } from "./native-seed-backing.ts";
import type { TmuxCellWidthReader } from "../cells/tmux-cell-widths.ts";
import type { NativeGridCapture, NativeHistoryPiece } from "../mirror/native-grid-capture.ts";
import type { MirrorObservedTerminalModes } from "../mirror/events.ts";
import {
  detectWidgetMarkerFromReplicaRows,
  type CanonicalTerminalReplicaPatch,
  type CanonicalTerminalReplicaSeed,
  type CanonicalTerminalReplicaTombstone,
  type CanonicalTerminalReplicaUpdate,
  type CausalCellFailureReasonV1,
  type CausalCellProbeV1,
  type SessionRuntimeGeneration,
  type TerminalReplicaRow,
  type TerminalReplicaSnapshot,
} from "@tmux-ide/contracts";
import {
  applyTerminalReplicaPatch,
  assembleTerminalReplicaSnapshot,
  blankTerminalReplicaSnapshot,
  hashTerminalReplicaSnapshot,
  hashTerminalReplicaTombstone,
  hashTerminalWidgetContent,
  terminalReplicaRowsEqual,
} from "@tmux-ide/core";
import {
  SYSTEM_SESSION_RUNTIME_SCHEDULER,
  type SessionRuntimeScheduler,
  type SessionRuntimeTimer,
} from "./runtime-scheduler.ts";
import {
  DISABLED_SESSION_RUNTIME_OBSERVABILITY,
  type SessionRuntimeObservability,
  type SessionRuntimeTraceContext,
} from "./runtime-observability.ts";
import {
  DAEMON_HISTORY_ROW_CAP,
  type TerminalInterpreterBackend,
  type TerminalInterpreterBackendFactory,
} from "./terminal-interpreter-backend.ts";
import { createXtermTerminalInterpreterBackend } from "./xterm-terminal-interpreter-backend.ts";
import {
  CAUSAL_CELL_OSC,
  CausalCellLedger,
  cellsEqual,
  type CausalCellLedgerResult,
} from "./causal-cell-ledger.ts";
import {
  KITTY_PLACEMENT_OSC,
  KittyApcScanner,
  KittyImageStore,
  type KittyCommand,
  type KittyImageBudget,
} from "../graphics/kitty-graphics.ts";
import {
  BACKLOG_AGE_MIN_BYTES,
  BACKLOG_PANE_BYTES,
  OutputBacklog,
  type BacklogAction,
  type OutputBacklogBudget,
} from "./output-backlog.ts";
import { SkippedOutput } from "./skipped-output.ts";
import type { InheritedParserState } from "./xterm-parser-state.ts";
import type { TerminalGraphicsState } from "@tmux-ide/contracts";

// Bound parser work per turn without changing byte-stream semantics. This is a
// batch bound, not a producer queue cap: upstream pressure must preserve bytes.
const MAX_INGEST_BATCH_BYTES = 256 * 1024;
/**
 * #1000: the bytes and line feeds the parser takes in one turn. It parses a
 * chunk without a pause. A line feed that scrolls costs far more than a byte of
 * text (about 4 µs), so 32 KiB of short lines alone took over 20 ms.
 * A turn is about 3 ms, which leaves room for a garbage collection beside it.
 */
const MAX_PARSE_TURN_BYTES = 16 * 1024;
const MAX_PARSE_TURN_LINES = 192;

/** Where the parser turn that starts at `start` ends. */
export function parseTurnEnd(data: Uint8Array, start: number): number {
  const end = Math.min(data.length, start + MAX_PARSE_TURN_BYTES);
  let lines = 0;
  for (let index = start; index < end; index += 1)
    if (data[index] === 0x0a && ++lines === MAX_PARSE_TURN_LINES) return index + 1;
  return end;
}

/**
 * #1000: a flood's commit reads the rows that joined history in turns of about
 * this long, so other panes' input and output wait for one turn, not for the
 * whole commit.
 */
export const COMMIT_TURN_MS = 3;
/** Rows read between two looks at the clock: well under 1 ms at 300 columns. */
const COMMIT_TURN_ROWS = 64;
/**
 * Under a flood, publish at most one commit per display interval (daemon perf
 * F1). Each commit projects, diffs and hashes the replica; committing after
 * every parsed chunk kept the daemon off tmux's control pipe, so tmux itself
 * ran about 4× slower while a pane was viewed. Rows that scroll through
 * history between two commits are never projected or hashed. A write with no
 * output queued behind it (a keystroke echo, the end of a burst) still
 * commits at once.
 */
export const COALESCED_COMMIT_INTERVAL_MS = 16;
/**
 * A flood commit costs far more than the display interval (about 35 ms with a
 * full 2,000-row history), so an interval counted from the commit's start
 * alone never skips anything: the next chunk always arrives "late". After a
 * commit the interpreter therefore also reads queued output for this many
 * times the commit's own cost before it commits again, so at most one part in
 * (1 + factor) of a flood goes to commits (a quarter, at 3).
 *
 * The cost is wall time, other panes' work between the commit's turns included,
 * so floods also commit less often on a busy daemon. The factor was 1 while a
 * commit took 200 ms; #1000 made commits about ten times cheaper, and at 1 the
 * daemon spent the gain on ten times as many frames, each a full screen and
 * history tail on the wire.
 */
export const COALESCED_COMMIT_REST_FACTOR = 3;
/**
 * Upper bound of that rest. A skipped frame can still wait longer when the
 * queued write behind it opens a synchronized update: then it is published
 * with that update, at its end or by the 250 ms sync recovery.
 */
export const COALESCED_COMMIT_MAX_REST_MS = 100;
type PendingWrite = {
  data: Uint8Array;
  offset: number;
  resolve: () => void;
  reject: (error: unknown) => void;
};
type WriteGroup = {
  /** tmux's state replaces these bytes: keep their effects, draw nothing. */
  skipped: boolean;
  entries: PendingWrite[];
  bytes: number;
  scheduled: boolean;
  flushQueued: boolean;
  trace: SessionRuntimeTraceContext | null;
};

type CloseReason = "pane-closed" | "session-restarted" | "runtime-disposed";
export type TerminalReplicaInterpreterOperation =
  | {
      readonly type: "write";
      readonly data: Uint8Array;
      readonly trace?: SessionRuntimeTraceContext | null;
      /** A capture on its way replaces what this draws; do only the rest. */
      readonly effectsOnly?: boolean;
    }
  | {
      readonly type: "cursor";
      readonly x: number;
      readonly y: number;
      readonly wraparound?: boolean;
      readonly observedModes?: MirrorObservedTerminalModes;
    }
  | { readonly type: "resize"; readonly cols: number; readonly rows: number }
  | {
      readonly type: "reseed";
      readonly native?: NativeGridCapture;
      /** Retention configured on the native pane, carried by its capture probe. */
      readonly historyLimit?: number;
      /** Actual captured retention can exceed the native limit after reflow. */
      readonly historySize?: number;
      /** The most history rows the capture asked for, when not all of them. */
      readonly historyRows?: number;
      /** Raw tmux pane dimensions at which capture bytes were painted. */
      readonly nativeCols?: number;
      readonly nativeRows?: number;
      /** Canonical visible dimensions published by the semantic layout. */
      readonly cols: number;
      readonly rows: number;
      readonly chunks: readonly Uint8Array[];
      /** Explicit capture provenance; excludes post-capture live data. Legacy callers capture all chunks. */
      readonly captureChunks?: readonly Uint8Array[];
      readonly cursor: { readonly x: number; readonly y: number };
      readonly wraparound?: boolean;
      readonly observedModes?: MirrorObservedTerminalModes;
      readonly trace?: SessionRuntimeTraceContext | null;
      /** capture-pane is painted truth, not proof of hidden pre-existing VT modes. */
      readonly bootstrap: "painted-capture" | "authoritative-stream";
      /** Exact owner lease fence, sampled immediately before replacement. */
      readonly validateBeforeCommit?: () => boolean;
      readonly onInvalidated?: () => void;
      /**
       * A stream cut: tmux's state after every write queued so far. Those
       * writes are not drawn, and the new parser continues exactly there.
       */
      readonly cut?: Omit<InheritedParserState, "savedCursorMoved" | "savedScreenCursorMoved"> & {
        /** The most history rows the capture could hold. */
        readonly historyRows: number;
        /** Read for its history: writes before it are drawn, unless they are many. */
        readonly drawsQueue: boolean;
      };
    }
  | { readonly type: "close"; readonly reason: CloseReason };

export interface TerminalReplicaInterpreterOptions {
  readonly generation: SessionRuntimeGeneration;
  readonly workspaceName: string;
  readonly semanticPaneId: string;
  readonly incarnation: string;
  readonly initialRevision?: number;
  readonly cols: number;
  readonly rows: number;
  readonly scrollback?: number;
  /** #873: the most history rows held per pane; DAEMON_HISTORY_ROW_CAP by default. */
  readonly historyRowCap?: number;
  /** #1157: the cells of a character as the pane's tmux counts them. */
  readonly cellWidths?: TmuxCellWidthReader;
  readonly onUpdate?: (
    update: CanonicalTerminalReplicaUpdate,
    trace: SessionRuntimeTraceContext | null,
  ) => void;
  readonly onRawCommit?: (record: {
    readonly baseRevision: number;
    readonly revision: number;
    readonly chunks: readonly Uint8Array[];
    /** Explicit capture provenance; excludes post-capture live data. Legacy callers capture all chunks. */
    readonly captureChunks?: readonly Uint8Array[];
    readonly contiguous: boolean;
  }) => void;
  /** Request native truth without publishing an unknown saved-buffer projection. */
  readonly onNativeReseedRequired?: () => void;
  /**
   * The parser is too far behind this pane's output. `skip`: answer with a
   * reseed that carries a `cut`, or `skipRefused`. `pause`: reseed the pane
   * even at the cost of output. False when neither can start now.
   */
  readonly onBehind?: (action: BacklogAction) => boolean;
  readonly backlogBudget?: OutputBacklogBudget;
  /** Work no caller waits for (the synchronized-output recovery) failed. */
  readonly onFault?: (error: unknown) => void;
  readonly scheduler?: SessionRuntimeScheduler;
  readonly observability?: SessionRuntimeObservability;
  /** Parser implementation only; SessionRuntime remains the sole state authority. */
  readonly backendFactory?: TerminalInterpreterBackendFactory;
  /** Shared kitty image byte quotas; defaults to the daemon-wide budget. */
  readonly kittyImageBudget?: KittyImageBudget;
  /** Where OSC 52 clipboard writes go; defaults to the daemon-wide bridge hub. */
  readonly clipboardSink?: RemoteClipboardSink;
}

export interface TerminalReplicaInterpreterStats {
  readonly fullWalks: number;
  readonly gridRowsRead: number;
  readonly historyRowsRead: number;
  readonly placementRowsRead: number;
  readonly cellsRead: number;
  readonly parseBatches: number;
  readonly historyKeyVisits: number;
}

/** Daemon-owned, sans-I/O VT interpreter with one FIFO for bytes and geometry. */
export class TerminalReplicaInterpreter {
  #nativeSeedBackingCandidate: NativeGridCapture | undefined;
  readonly #generation: SessionRuntimeGeneration;
  readonly #workspaceName: string;
  #stockTabsNoted = false;
  #seedOrdinal = 0;
  #reconstructedSeed: number | null = null;
  readonly #semanticPaneId: string;
  readonly #incarnation: string;
  #scrollback: number;
  readonly #historyRowCap: number;
  readonly #listeners = new Set<
    (update: CanonicalTerminalReplicaUpdate, trace: SessionRuntimeTraceContext | null) => void
  >();
  readonly #onRawCommit: TerminalReplicaInterpreterOptions["onRawCommit"];
  readonly #scheduler: SessionRuntimeScheduler;
  readonly #observability: SessionRuntimeObservability;
  readonly #backendFactory: TerminalInterpreterBackendFactory;
  #backend: TerminalInterpreterBackend;
  #prioritizeNextWrite = false;
  #nativeReseedRequested = false;
  readonly #onNativeReseedRequired: (() => void) | undefined;
  readonly #onFault: ((error: unknown) => void) | undefined;
  #causalCell: CausalCellLedger | null = null;
  #releaseCausalOsc: (() => void) | null = null;
  #tail: Promise<void> = Promise.resolve();
  #revision = 0;
  #snapshot: TerminalReplicaSnapshot;
  // Only committed, immutable snapshots enter this slot; backend resets do not
  // change its hash until their validated projection is committed.
  #snapshotHash: string | null = null;
  #needsSeed = true;
  #closed = false;
  #walkCount = 0;
  #lastCommitAtMs = Number.NEGATIVE_INFINITY;
  #lastCommitEndMs = Number.NEGATIVE_INFINITY;
  #lastCommitCostMs = 0;
  // A coalesced write skipped its commit and counts on a queued write to publish.
  #coalescedCommitOwed = false;
  #pendingWrites: WriteGroup | null = null;
  readonly #unfinishedGroups = new Set<WriteGroup>();
  readonly #backlog: OutputBacklog;
  readonly #cellWidths: TmuxCellWidthReader | undefined;
  readonly #skippedOutput = new SkippedOutput();
  /** Output since the last capture was not drawn. */
  #undrawnOutput = false;
  #widgetGate = false;
  // kitty graphics: images outlive reseeds; the scanner owns split APCs.
  readonly #kittyScanner = new KittyApcScanner();
  readonly #kitty: KittyImageStore;
  readonly #clipboard: RemoteClipboardSink;
  readonly #kittyPending = new Map<number, KittyCommand>();
  readonly #graphicsListeners = new Set<(state: TerminalGraphicsState) => void>();
  #graphics: TerminalGraphicsState | null = null;
  #graphicsKey = "";
  #markerTail = "";
  #pendingResize: { cols: number; rows: number } | null = null;
  // null: no unpublished writes; undefined: a write requires full projection.
  #pendingWriteDirty: { start: number; end: number } | null | undefined = null;
  #pendingRaw: Uint8Array[] = [];
  #pendingRawBytes = 0;
  #rawContinuityLost = false;
  #syncRecovery: SessionRuntimeTimer | null = null;
  #bootstrap: TerminalReplicaSnapshot["bootstrap"] = {
    kind: "painted-capture",
    hiddenState: "unknown",
  };
  #projectedHistoryDelta: CanonicalTerminalReplicaPatch["patch"]["historyDelta"] | null = null;
  #stats = {
    fullWalks: 0,
    gridRowsRead: 0,
    historyRowsRead: 0,
    placementRowsRead: 0,
    cellsRead: 0,
    parseBatches: 0,
    historyKeyVisits: 0,
  };
  readonly #seedReady: Promise<void>;
  #resolveSeedReady!: () => void;
  #rejectSeedReady!: (error: unknown) => void;

  constructor(options: TerminalReplicaInterpreterOptions) {
    this.#generation = options.generation;
    this.#workspaceName = options.workspaceName;
    this.#semanticPaneId = options.semanticPaneId;
    this.#incarnation = options.incarnation;
    this.#revision = options.initialRevision ?? 0;
    this.#scrollback = options.scrollback ?? 5000;
    this.#historyRowCap = options.historyRowCap ?? DAEMON_HISTORY_ROW_CAP;
    this.#onRawCommit = options.onRawCommit;
    this.#onNativeReseedRequired = options.onNativeReseedRequired;
    this.#onFault = options.onFault;
    this.#scheduler = options.scheduler ?? SYSTEM_SESSION_RUNTIME_SCHEDULER;
    this.#backlog = new OutputBacklog(
      () => this.#scheduler.nowMs(),
      (action) => !this.#closed && !this.#needsSeed && (options.onBehind?.(action) ?? false),
      options.backlogBudget,
    );
    this.#observability = options.observability ?? DISABLED_SESSION_RUNTIME_OBSERVABILITY;
    this.#cellWidths = options.cellWidths;
    this.#backendFactory = options.backendFactory ?? createXtermTerminalInterpreterBackend;
    this.#backend = this.#backendFactory({
      cols: options.cols,
      rows: options.rows,
      scrollback: this.#scrollback,
      historyRowCap: this.#historyRowCap,
      cellWidths: this.#cellWidths,
    });
    this.#backend.startHistoryCollection?.();
    this.#kitty = new KittyImageStore(
      options.kittyImageBudget ? { budget: options.kittyImageBudget } : {},
    );
    this.#clipboard = options.clipboardSink ?? daemonRemoteClipboardHub;
    this.#attachKitty(this.#backend);
    this.#attachClipboard(this.#backend);
    this.#snapshot = blankTerminalReplicaSnapshot(options.cols, options.rows);
    this.#seedReady = new Promise((resolve, reject) => {
      this.#resolveSeedReady = resolve;
      this.#rejectSeedReady = reject;
    });
    void this.#seedReady.catch(() => undefined);
    if (options.onUpdate) this.#listeners.add(options.onUpdate);
  }

  onUpdate(
    listener: (
      update: CanonicalTerminalReplicaUpdate,
      trace: SessionRuntimeTraceContext | null,
    ) => void,
  ): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  enqueue(operation: TerminalReplicaInterpreterOperation): Promise<void> {
    if (operation.type === "write") {
      const data = operation.data.slice();
      const trace = operation.trace ?? null;
      const skipped = operation.effectsOnly === true;
      if (
        this.#pendingWrites &&
        ((this.#pendingWrites.trace?.traceId ?? null) !== (trace?.traceId ?? null) ||
          this.#pendingWrites.skipped !== skipped)
      )
        this.#flushWrites();
      const group = (this.#pendingWrites ??= {
        entries: [],
        bytes: 0,
        skipped,
        scheduled: false,
        flushQueued: false,
        trace,
      });
      const promise = new Promise<void>((resolve, reject) => {
        group.entries.push({ data, offset: 0, resolve, reject });
        group.bytes += data.length;
      });
      this.#unfinishedGroups.add(group);
      // Leave this group open while the parser awaits its callback. Scheduling
      // it once on the FIFO lets later arrivals join the next bounded batch.
      if (!group.scheduled && !group.flushQueued) {
        group.flushQueued = true;
        this.#scheduler.microtask(() => this.#scheduleWriteGroup(group));
      }
      this.#backlog.arrived(data.length);
      return promise;
    }
    this.#flushWrites();
    // A capture replaces what these writes would draw. A small queue in front
    // of an ordinary recapture is still drawn: its bytes may not be in it.
    if (
      operation.type === "reseed" &&
      ((operation.cut && !operation.cut.drawsQueue) ||
        this.#backlog.bytes > (operation.cut ? BACKLOG_AGE_MIN_BYTES : BACKLOG_PANE_BYTES))
    )
      for (const group of this.#unfinishedGroups) group.skipped = true;
    const admitted =
      operation.type === "reseed"
        ? {
            ...operation,
            chunks: operation.chunks.map((chunk) => Uint8Array.from(chunk)),
            ...(operation.captureChunks
              ? { captureChunks: operation.captureChunks.map((chunk) => Uint8Array.from(chunk)) }
              : {}),
          }
        : operation;
    const applied = this.#append(admitted);
    if (operation.type === "reseed") {
      const settled = () => this.#backlog.skipped();
      void applied.then(settled, settled);
    }
    return applied;
  }

  /**
   * #873: prepend the older history rows of a piece read from tmux, in order
   * with the writes queued before it. True when the rows were prepended and a
   * new revision published; false when the piece does not fit the replica as
   * it is at that point of the stream (see the backend's prependNativeHistory).
   * `onPrepended` gets what was published before it, just before the update that
   * only adds the piece's rows.
   */
  prependNativeHistory(
    piece: NativeHistoryPiece,
    onPrepended?: (held: TerminalReplicaSnapshot) => void,
  ): Promise<boolean> {
    this.#flushWrites();
    const run = this.#tail.then(() => this.#applyHistoryPiece(piece, onPrepended));
    this.#tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /**
   * #873: tmux history rows older than the replica's oldest history row; tmux's
   * history size is this plus the replica's history rows. Set by a native seed
   * that left them out, zero after any other seed.
   */
  omittedHistory(): number {
    return this.#backend.omittedHistory?.() ?? 0;
  }

  /** #873: the most history rows the replica holds; the backfill stops there. */
  historyRowCap(): number {
    return this.#historyRowCap;
  }

  /** Output received and not yet parsed. */
  queuedBytes(): number {
    return this.#backlog.bytes;
  }

  /** tmux's state could not be read or placed; the queue is parsed on. */
  skipRefused(): void {
    this.#backlog.refused();
  }

  whenIdle(): Promise<void> {
    this.#flushWrites();
    return this.#tail;
  }

  currentSnapshot(): TerminalReplicaSnapshot {
    return this.#snapshot;
  }

  currentSeed(): CanonicalTerminalReplicaSeed | null {
    return this.#needsSeed ? null : this.#seed();
  }

  /**
   * Names the current seed when its tab cells were reconstructed from a stock
   * capture; null otherwise. Such a seed can wrap a reflowed line at other
   * places than tmux does, so its history can differ from tmux's in length.
   */
  reconstructedSeed(): number | null {
    return this.#reconstructedSeed;
  }

  /** Prioritize one future parser admission, independent of diagnostic tracing. */
  prioritizeNextWrite(): void {
    if (!this.#closed) this.#prioritizeNextWrite = true;
  }

  armCausalCellProbe(
    probe: CausalCellProbeV1,
    onResult: (result: CausalCellLedgerResult) => void,
  ): void {
    if (this.#closed) throw new Error("Terminal replica is closed");
    if (this.#causalCell) throw new Error("A causal-cell probe is already active");
    const seed = this.currentSeed();
    if (
      !seed ||
      seed.revision !== probe.baselineRevision ||
      seed.stateHash !== probe.baselineStateHash ||
      seed.incarnation !== probe.incarnation ||
      this.#snapshot.cols !== probe.geometry.cols ||
      this.#snapshot.rows !== probe.geometry.rows ||
      !cellsEqual(
        this.#snapshot.grid[probe.geometry.row]?.cells[probe.geometry.column],
        probe.before,
      )
    )
      throw new Error("Causal-cell baseline drifted before admission");
    const ledger = new CausalCellLedger({
      probe,
      baseline: this.#snapshot,
      scheduler: this.#scheduler,
      onResult: (result) => {
        if (this.#causalCell === ledger) this.#clearCausalCell();
        onResult(result);
      },
    });
    this.#causalCell = ledger;
    this.#releaseCausalOsc = this.#backend.registerOscHandler(CAUSAL_CELL_OSC, (data) =>
      ledger.observeOsc(data),
    );
  }

  noteCausalCellControlReply(traceId: string, ok: boolean): void {
    if (this.#causalCell?.traceId === traceId) this.#causalCell.observeControlReply(ok);
  }

  failCausalCell(reason: CausalCellFailureReasonV1, traceId?: string): void {
    if (traceId === undefined || this.#causalCell?.traceId === traceId) {
      this.#causalCell?.fail(reason);
    }
  }

  whenSeeded(): Promise<void> {
    return this.#seedReady;
  }

  abort(error: unknown): void {
    this.#causalCell?.fail("transport-closed");
    if (this.#needsSeed) this.#rejectSeedReady(error);
  }

  gridWalkCount(): number {
    return this.#walkCount;
  }

  stats(): TerminalReplicaInterpreterStats {
    return Object.freeze({ ...this.#stats });
  }

  #append(
    operation: Exclude<TerminalReplicaInterpreterOperation, { type: "write" }>,
  ): Promise<void> {
    const run = this.#tail.then(() => this.#apply(operation));
    this.#tail = run.catch(() => undefined);
    return run;
  }

  supportsNativeBootstrap(): boolean {
    return this.#backend.canImportNativeGrid?.() === true;
  }

  async #apply(
    operation: Exclude<TerminalReplicaInterpreterOperation, { type: "write" }>,
  ): Promise<void> {
    if (this.#closed) return;
    if (operation.type === "reseed") {
      // A stock capture prints a saved tab cell as one HT and drops its width.
      // Paint it to the next tab stop; refuse only when the parser cannot say
      // where its cursor is.
      const paintCapturedTabs = operation.bootstrap === "painted-capture" && !operation.native;
      let seedReconstructed: boolean;
      if (paintCapturedTabs && !this.#backend.graphicsCursor)
        assertStockCaptureRepresentable(operation.captureChunks ?? operation.chunks);
      this.#causalCell?.fail("reseeded");
      const nativeCols = operation.nativeCols ?? operation.cols;
      const nativeRows = operation.nativeRows ?? operation.rows;
      const scrollback = Math.max(
        operation.historyLimit ?? this.#scrollback,
        operation.historySize ?? 0,
        (operation.native?.history ?? 0) + (operation.native?.omittedHistory ?? 0),
      );
      const replacement = this.#backendFactory({
        cols: nativeCols,
        rows: nativeRows,
        scrollback,
        historyLimit: operation.historyLimit ?? scrollback,
        historyRowCap: this.#historyRowCap,
        cellWidths: this.#cellWidths,
      });
      try {
        if (operation.native && !replacement.importNativeGrid?.(operation.native))
          throw new Error("Native bootstrap requires a compatible interpreter");
        // Capture chunks come first and in order; anything else is live output,
        // where HT stays cursor motion.
        const captured = operation.captureChunks ?? operation.chunks;
        let nextCaptured = 0;
        // `capture-pane -e` prints line drawing between SO and SI and leaves it
        // to the terminal's setup to have made G1 that set.
        const shifts = paintCapturedTabs && captured.some((chunk) => chunk.includes(0x0e));
        if (shifts) await this.#writeToBackend(replacement, "\x1b)0");
        let reconstructed = false;
        for (const chunk of operation.chunks) {
          const fromCapture =
            paintCapturedTabs &&
            nextCaptured < captured.length &&
            Buffer.compare(chunk, captured[nextCaptured]!) === 0;
          if (fromCapture) nextCaptured += 1;
          if (fromCapture && chunk.includes(9)) {
            reconstructed = true;
            await this.#writeStockCapture(replacement, chunk, operation.cut?.tabs ?? null);
          } else await this.#writeToBackend(replacement, chunk);
          if (operation.cut) await this.#nextParseTurn(replacement);
        }
        if (shifts) await this.#writeToBackend(replacement, "\x0f\x1b)B");
        seedReconstructed = reconstructed;
        if (operation.wraparound !== undefined)
          replacement.setAuthoritativeWraparound(operation.wraparound);
        if (operation.observedModes) replacement.setAuthoritativeModes(operation.observedModes);
        replacement.setAuthoritativeCursor(operation.cursor.x, operation.cursor.y);
        if (operation.cut) {
          replacement.inheritParserState?.(this.#backend, {
            ...operation.cut,
            savedCursorMoved: this.#skippedOutput.savedCursorMoved,
            savedScreenCursorMoved: this.#skippedOutput.savedScreenCursorMoved,
          });
          // The capture held the newest rows only.
          if (!operation.native && (operation.historySize ?? 0) > operation.cut.historyRows)
            replacement.setHistorySize?.(operation.historySize!);
        }
        if (nativeCols !== operation.cols || nativeRows !== operation.rows)
          replacement.resize(operation.cols, operation.rows);
        // The capture held the newest rows only. Collecting starts from this size.
        if (!operation.native && (operation.historySize ?? 0) > (operation.historyRows ?? Infinity))
          replacement.setHistorySize?.(operation.historySize!);
        // Read the captured history here, while readers and the queue still
        // have the old parser: the commit after the swap must be one turn.
        replacement.startHistoryCollection?.();
        await this.#prepareHistory(replacement);
        // Readers compare the capture with everything drawn before it.
        if (operation.cut?.drawsQueue && this.#coalescedCommitOwed) this.#commit(false);
        if (operation.validateBeforeCommit && !operation.validateBeforeCommit()) {
          replacement.dispose();
          operation.onInvalidated?.();
          return;
        }
      } catch (error) {
        replacement.dispose();
        throw error;
      }
      if (operation.cut) this.#skippedOutput.replaced();
      else this.#skippedOutput.reset();
      for (const chunk of operation.chunks) {
        this.#admitRaw(chunk);
        this.#observeMarkerBytes(chunk);
      }
      const previous = this.#backend;
      this.#backend = replacement;
      this.#attachKitty(replacement);
      // After the replay: bytes a reseed replays were reported when first seen.
      this.#attachClipboard(replacement);
      // A capture replay does not erase graphics already observed by this owner.
      // Keep anchors only when both backends agree on their coordinate basis;
      // reflow, history replacement and authoritative stream resets are ambiguous.
      const alternate = previous.modes().alternateScreen;
      const top = previous.graphicsViewportTop?.();
      const nextTop = replacement.graphicsViewportTop?.();
      const comparable =
        operation.bootstrap === "painted-capture" &&
        previous.cols === replacement.cols &&
        previous.rows === replacement.rows &&
        top !== undefined &&
        nextTop !== undefined &&
        alternate === replacement.modes().alternateScreen;
      // A cut whose whole queue was drawn shows the same screen, below more
      // history. After any other, output was skipped: it scrolled by an unknown
      // number of rows. The alternate screen says nothing about the normal one.
      const drawn = operation.cut?.drawsQueue && !this.#undrawnOutput;
      this.#undrawnOutput = false;
      if (comparable && drawn && !alternate) this.#kitty.moveCursorPlacements(nextTop - top);
      else if (!comparable || operation.cut || top !== nextTop) this.#kitty.dropCursorPlacements();
      this.#nativeReseedRequested = false;
      this.#seedOrdinal += 1;
      this.#reconstructedSeed = seedReconstructed ? this.#seedOrdinal : null;
      this.#scrollback = scrollback;
      this.#bootstrap = {
        kind: operation.bootstrap,
        hiddenState:
          operation.bootstrap === "authoritative-stream" ? "observed-from-start" : "unknown",
      };
      this.#nativeSeedBackingCandidate = operation.native;
      try {
        this.#commit(true, undefined, operation.trace ?? null);
      } catch (error) {
        try {
          previous.dispose();
        } catch {
          // Preserve the commit failure; replacement remains owned until close.
        }
        throw error;
      } finally {
        this.#nativeSeedBackingCandidate = undefined;
      }
      previous.dispose();
      this.#publishGraphics();
      return;
    }
    if (operation.type === "cursor") {
      // Cursor truth is an overlay. Never inject CUP: DECOM/margins would make
      // it relative and mutate the parser's saved/wrap state.
      if (operation.wraparound !== undefined)
        this.#backend.setAuthoritativeWraparound(operation.wraparound);
      if (operation.observedModes) this.#backend.setAuthoritativeModes(operation.observedModes);
      this.#backend.setAuthoritativeCursor(operation.x, operation.y);
      this.#commit(false, { start: 1, end: 0 });
      return;
    }
    if (operation.type === "resize") {
      if (operation.cols !== this.#backend.cols || operation.rows !== this.#backend.rows)
        this.#kitty.dropCursorPlacements();
      this.#causalCell?.fail("geometry-drift");
      if (this.#backend.modes().synchronizedOutput) {
        // Geometry is part of the admitted FIFO even while publication is
        // atomic. Later bytes must parse at the new size.
        this.#backend.resize(operation.cols, operation.rows);
        this.#pendingResize = { cols: operation.cols, rows: operation.rows };
        this.#scheduleSyncRecovery();
        return;
      }
      this.#backend.resize(operation.cols, operation.rows);
      this.#commit(false);
      this.#publishGraphics();
      return;
    }
    const baseRevision = this.#revision;
    const revision = baseRevision + 1;
    const update: CanonicalTerminalReplicaTombstone = {
      type: "terminal.tombstone",
      ...this.#address(),
      baseRevision,
      revision,
      cols: this.#snapshot.cols,
      rows: this.#snapshot.rows,
      stateHash: hashTerminalReplicaTombstone(operation.reason),
      hashAlgorithm: "fnv1a64-v1",
      tombstone: { reason: operation.reason },
    };
    this.#revision = revision;
    this.#closed = true;
    this.#kitty.dispose();
    this.#causalCell?.fail("transport-closed");
    this.#clearSyncRecovery();
    if (this.#needsSeed)
      this.#rejectSeedReady(new Error("Terminal replica closed before bootstrap"));
    this.#backend.dispose();
    this.#emit(update);
  }

  #applyHistoryPiece(
    piece: NativeHistoryPiece,
    onPrepended?: (held: TerminalReplicaSnapshot) => void,
  ): boolean {
    if (
      this.#closed ||
      this.#needsSeed ||
      this.#nativeReseedRequested ||
      this.#pendingResize !== null ||
      this.#backend.requiresNativeReseed() ||
      // A synchronized update publishes nothing until it ends.
      this.#backend.modes().synchronizedOutput
    )
      return false;
    // Output parsed but not published yet goes out first: the piece's own
    // update then only adds rows, and a reader's place moves with them.
    if (this.#coalescedCommitOwed) this.#commit(false);
    const held = this.#snapshot;
    if (!this.#backend.prependNativeHistory?.(piece)) return false;
    onPrepended?.(held);
    // Image anchors are absolute buffer lines; prepended rows moved them all.
    this.#kitty.dropCursorPlacements();
    this.#commit(false);
    this.#publishGraphics();
    return true;
  }

  async #write(
    data: Uint8Array,
    continuedTrace: SessionRuntimeTraceContext | null,
    hasBacklog: () => boolean = () => false,
  ): Promise<void> {
    if (this.#closed) return;
    // The parser waits for a capture, but a copy in this output still counts.
    if (this.#nativeReseedRequested) return this.#skip(data);
    // This optional id is only a controlled next-output probe. It is not a
    // causal assertion: unrelated external tmux output arriving first may
    // consume the armed probe and become the measured output.
    const trace = continuedTrace;
    this.#admitRaw(data);
    this.#stats.parseBatches += 1;
    this.#observeMarkerBytes(data);
    const scanned = this.#kittyScanner.scan(data);
    for (const command of scanned.commands) this.#kittyPending.set(command.marker, command);
    const parseStarted = this.#observability.enabled ? this.#observability.nowMicros() : 0;
    // Always forward the scanner's output: tmux splits %output (~2 KiB) inside
    // kitty APCs (~4 KiB chunks), so a chunk with no completed command can still
    // be all image payload that must never reach the VT parser as text.
    // A chunk entirely inside image payload changes nothing the parser can
    // see. Skipping it matters: every parser write settles on a later timer
    // turn, so a frame split into dozens of %output chunks would otherwise
    // serialize dozens of turns and fall behind a 30 fps image stream.
    const forward = this.#skippedOutput.resume(scanned.forward);
    if (forward.byteLength === 0) {
      // The queued write a coalesced commit was counting on turned out to be
      // all image payload, and nothing else is queued: publish what it skipped.
      // Not inside a synchronized update: its end, or the sync recovery,
      // publishes the owed commit with the whole frame.
      if (this.#coalescedCommitOwed && !hasBacklog() && !this.#backend.modes().synchronizedOutput) {
        this.#commit(false, this.#pendingWriteDirty ?? undefined, trace);
        this.#publishGraphics();
      }
      return;
    }
    // Scanning can prepend an escape retained from the previous chunk. Bound
    // the actual parser calls too, and union damage across every fragment.
    for (let offset = 0; offset < forward.length; ) {
      const end = parseTurnEnd(forward, offset);
      if (offset > 0) await this.#nextParseTurn(this.#backend);
      const turn = forward.subarray(offset, end);
      await this.#writeToBackend(this.#backend, turn);
      this.#skippedOutput.observe(turn, this.#backend.parserAtGround?.() ?? false);
      offset = end;
      // The parser resets its dirty tracker per write. Synchronized output and
      // bounded fragments can both span writes before canonical publication.
      const dirty = this.#backend.dirtyRange();
      const pending = this.#pendingWriteDirty;
      this.#pendingWriteDirty =
        pending === null
          ? dirty
          : pending === undefined || dirty === undefined
            ? undefined
            : {
                start: Math.min(pending.start, dirty.start),
                end: Math.max(pending.end, dirty.end),
              };
    }
    if (this.#observability.enabled)
      this.#observability.recordSpan(
        "parse",
        "terminal-replica-write",
        parseStarted,
        this.#observability.nowMicros(),
        trace,
      );
    // DEC synchronized-output is atomic: no intermediate frame leaks.
    if (this.#backend.requiresNativeReseed()) {
      this.#commit(false);
      return;
    }
    if (this.#backend.modes().synchronizedOutput) {
      this.#scheduleSyncRecovery();
      return;
    }
    this.#clearSyncRecovery();
    const pendingResize = this.#pendingResize;
    this.#pendingResize = null;
    if (pendingResize) {
      this.#commit(false, undefined, trace);
    } else {
      // Coalesce under a flood: more output is already queued, the last commit
      // is recent, and nobody is timing this write. The dirty range stays in
      // #pendingWriteDirty and the next commit (the queued write's, or any
      // control operation's) merges it, so nothing is dropped. The bootstrap
      // seed is never held: before it no commit has run, so one is always due.
      if (
        trace === null &&
        this.#causalCell === null &&
        hasBacklog() &&
        !this.#coalescedCommitIsDue()
      ) {
        this.#coalescedCommitOwed = true;
        return;
      }
      const startedAt = this.#scheduler.nowMs();
      const dirty = this.#backend.dirtyRange();
      const turns = this.#prepareHistory();
      if (turns) {
        await turns;
        if (this.#closed) return;
      }
      this.#commit(false, dirty, trace, startedAt);
    }
    this.#publishGraphics();
  }

  /**
   * Lets other work run between two parser turns of one write. The parser
   * starts a write on a 1 ms timer unless told not to; that wait, once a turn,
   * would cost a flood more than the parsing.
   */
  async #nextParseTurn(backend: TerminalInterpreterBackend): Promise<void> {
    const yieldTask = this.#scheduler.yieldTask;
    if (!yieldTask) return;
    await new Promise<void>((resolve) => yieldTask(resolve));
    backend.prioritizeNextWrite();
  }

  /** Output tmux's next state already holds: only its effects still happen. */
  async #skip(data: Uint8Array): Promise<void> {
    if (this.#closed) return;
    this.#pendingRaw = [];
    this.#pendingRawBytes = 0;
    this.#rawContinuityLost = true;
    this.#undrawnOutput = true;
    this.#observeMarkerBytes(data);
    const scanned = this.#kittyScanner.scan(data);
    for (const command of scanned.commands) this.#kittyPending.set(command.marker, command);
    const effects = this.#skippedOutput.skip(scanned.forward);
    for (let offset = 0; offset < effects.length; ) {
      const end = parseTurnEnd(effects, offset);
      if (offset > 0) await this.#nextParseTurn(this.#backend);
      await this.#writeToBackend(this.#backend, effects.subarray(offset, end));
      offset = end;
    }
    this.#pendingWriteDirty = undefined;
    const yieldTask = this.#scheduler.yieldTask;
    if (yieldTask) await new Promise<void>((resolve) => yieldTask(resolve));
  }

  /**
   * Reads a large commit's history rows ahead of it, over several turns. The
   * operation queue waits for this operation, so nothing changes the backend or
   * the snapshot meanwhile; readers keep seeing the last published state.
   * Null, without a turn, when the commit is small: a keystroke's echo never
   * waits here.
   */
  #prepareHistory(backend = this.#backend): Promise<void> | null {
    const yieldTask = this.#scheduler.yieldTask;
    if (!backend.prepareHistory || !yieldTask) return null;
    const turn = (): boolean => {
      const startedAt = this.#scheduler.nowMs();
      do {
        if (!backend.prepareHistory!(this.#snapshot, COMMIT_TURN_ROWS)) return false;
      } while (this.#scheduler.nowMs() - startedAt < COMMIT_TURN_MS);
      return true;
    };
    if (!backend.prepareHistory(this.#snapshot, 0)) return null;
    return (async () => {
      // The parser has just used this turn.
      do await new Promise<void>((resolve) => yieldTask(resolve));
      while (turn());
      await new Promise<void>((resolve) => yieldTask(resolve));
    })();
  }

  #scheduleSyncRecovery(): void {
    if (this.#syncRecovery || this.#closed) return;
    this.#syncRecovery = this.#scheduler.timer(() => {
      this.#syncRecovery = null;
      this.#flushWrites();
      const run = this.#tail.then(async () => {
        if (this.#closed || !this.#backend.modes().synchronizedOutput) return;
        // Recovery is synthetic parser maintenance, not pane output caused by
        // the user's input. Preserve the one-shot for the next real stream or
        // reseed byte instead of consuming it here.
        await this.#backend.write("\u001b[?2026l");
        this.#pendingResize = null;
        this.#commit(false);
      });
      this.#tail = run.catch((error) => this.#onFault?.(error));
    }, 250);
  }

  /**
   * Replay one stock `capture-pane -e` chunk. tmux stores a tab as one wide
   * cell and prints it as a single HT, without its width. Blank the cells up
   * to the next tab stop instead (ECH, then CUF): the pane's own stops when
   * known, else the default ones. That is the cell tmux made when the tab was
   * written at this column, and erased cells take the rendition the capture
   * set for it, as tmux's blank tab cell does. tmux never tabs into the last
   * column (`input_c0_dispatch`).
   * Where this differs from tmux: a row edited after its tab was written
   * (insert or delete character) or written under custom tab stops is columns
   * off in that row. A line reflowed by a resize is worse: tmux keeps the tab
   * cell's width, this measures it again from the new column, so the line can
   * wrap at other places and the pane can hold other rows than tmux shows,
   * until that output scrolls away or is redrawn. The owner accepts the
   * resulting difference in history length (`reconstructedSeed`).
   */
  async #writeStockCapture(
    backend: TerminalInterpreterBackend,
    chunk: Uint8Array,
    tabs: readonly number[] | null,
  ): Promise<void> {
    let start = 0;
    for (;;) {
      const tab = chunk.indexOf(9, start);
      if (tab < 0) break;
      if (tab > start) await this.#writeToBackend(backend, chunk.subarray(start, tab));
      const column = backend.graphicsCursor!().x;
      const next = tabs
        ? (tabs.find((stop) => stop > column) ?? backend.cols)
        : (Math.floor(column / 8) + 1) * 8;
      const stop = Math.min(backend.cols - 1, next);
      if (stop > column)
        await this.#writeToBackend(backend, `\x1b[${stop - column}X\x1b[${stop - column}C`);
      start = tab + 1;
    }
    if (!this.#stockTabsNoted) {
      this.#stockTabsNoted = true;
      // Once per pane: its saved rows are not tmux's exact cells on this server.
      logger.info("terminal-replica", "stock capture: tab positions reconstructed", {
        pane: this.#semanticPaneId,
        workspace: this.#workspaceName,
      });
    }
    if (start < chunk.length) await this.#writeToBackend(backend, chunk.subarray(start));
  }

  #writeToBackend(backend: TerminalInterpreterBackend, data: Uint8Array | string): Promise<void> {
    if (this.#prioritizeNextWrite) {
      this.#prioritizeNextWrite = false;
      backend.prioritizeNextWrite();
    }
    return backend.write(data);
  }

  #clearSyncRecovery(): void {
    if (!this.#syncRecovery) return;
    this.#syncRecovery.cancel();
    this.#syncRecovery = null;
  }

  /** True once a queued flood may publish again: see the two constants above. */
  #coalescedCommitIsDue(): boolean {
    const now = this.#scheduler.nowMs();
    if (now - this.#lastCommitAtMs < COALESCED_COMMIT_INTERVAL_MS) return false;
    const rest = Math.min(
      COALESCED_COMMIT_MAX_REST_MS,
      COALESCED_COMMIT_REST_FACTOR * this.#lastCommitCostMs,
    );
    return now - this.#lastCommitEndMs >= rest;
  }

  #commit(
    forceSeed: boolean,
    dirty?: { start: number; end: number },
    trace: SessionRuntimeTraceContext | null = null,
    startedAtMs = this.#scheduler.nowMs(),
  ): void {
    this.#lastCommitAtMs = startedAtMs;
    this.#coalescedCommitOwed = false;
    try {
      this.#commitNow(forceSeed, dirty, trace);
    } finally {
      this.#lastCommitEndMs = this.#scheduler.nowMs();
      this.#lastCommitCostMs = this.#lastCommitEndMs - this.#lastCommitAtMs;
    }
  }

  #commitNow(
    forceSeed: boolean,
    dirty: { start: number; end: number } | undefined,
    trace: SessionRuntimeTraceContext | null,
  ): void {
    if (this.#backend.requiresNativeReseed()) {
      if (!this.#nativeReseedRequested) {
        this.#nativeReseedRequested = true;
        this.#pendingRaw = [];
        this.#pendingRawBytes = 0;
        this.#rawContinuityLost = true;
        this.#causalCell?.fail("reseeded");
        this.#onNativeReseedRequired?.();
      }
      return;
    }
    const reduceStarted = this.#observability.enabled ? this.#observability.nowMicros() : 0;
    const pending = this.#pendingWriteDirty;
    if (pending !== null) {
      dirty =
        pending === undefined || dirty === undefined
          ? undefined
          : {
              start: Math.min(pending.start, dirty.start),
              end: Math.max(pending.end, dirty.end),
            };
    }
    const projected = this.#project(forceSeed ? undefined : dirty);
    this.#pendingWriteDirty = null;
    const previous = this.#snapshot;
    const dirtyRows: CanonicalTerminalReplicaPatch["patch"]["rows"] = [];
    for (let index = 0; index < projected.grid.length; index += 1) {
      const row = projected.grid[index]!;
      if (!terminalReplicaRowsEqual(previous.grid[index], row)) dirtyRows.push({ index, row });
    }
    const historyChanged = previous.history !== projected.history;
    const historyDelta = historyChanged ? this.#projectedHistoryDelta : null;
    const next = applyTerminalReplicaPatch(previous, {
      ...(projected.cols !== previous.cols || projected.rows !== previous.rows
        ? { dimensions: { cols: projected.cols, rows: projected.rows } }
        : {}),
      rows: dirtyRows,
      ...(historyChanged ? (historyDelta ? { historyDelta } : { history: projected.history }) : {}),
      cursor: projected.cursor,
      modes: projected.modes,
      placements: projected.placements,
      bootstrap: projected.bootstrap,
    });
    const nextHash = hashTerminalReplicaSnapshot(next);
    if (!forceSeed && nextHash === this.#currentSnapshotHash()) {
      this.#causalCell?.observeCommit(next, this.#revision, nextHash);
      this.#recordReduceSpan(reduceStarted, trace, "terminal-replica-project-noop");
      return;
    }
    if (forceSeed || this.#needsSeed) {
      const revision = this.#needsSeed ? this.#revision : this.#revision + 1;
      this.#revision = revision;
      this.#snapshot = next;
      this.#snapshotHash = nextHash;
      this.#needsSeed = false;
      this.#resolveSeedReady();
      this.#emitRaw(revision, revision);
      this.#emit(this.#seed(), trace);
      this.#causalCell?.observeCommit(next, revision, nextHash);
      this.#recordReduceSpan(reduceStarted, trace);
      return;
    }
    const baseRevision = this.#revision;
    const revision = baseRevision + 1;
    const update: CanonicalTerminalReplicaPatch = {
      type: "terminal.patch",
      ...this.#address(),
      baseRevision,
      revision,
      cols: next.cols,
      rows: next.rows,
      stateHash: nextHash,
      hashAlgorithm: "fnv1a64-v1",
      patch: {
        ...(next.cols !== previous.cols || next.rows !== previous.rows
          ? { dimensions: { cols: next.cols, rows: next.rows } }
          : {}),
        // Publish the validated row identities whose hashes were just computed.
        rows: dirtyRows.map(({ index }) => ({ index, row: next.grid[index]! })),
        ...(historyChanged ? (historyDelta ? { historyDelta } : { history: next.history }) : {}),
        cursor: next.cursor,
        modes: next.modes,
        placements: next.placements,
        bootstrap: next.bootstrap,
      },
    };
    this.#revision = revision;
    this.#snapshot = next;
    this.#snapshotHash = nextHash;
    this.#emitRaw(baseRevision, revision);
    this.#emit(update, trace);
    this.#causalCell?.observeCommit(next, revision, nextHash);
    this.#recordReduceSpan(reduceStarted, trace);
  }

  #clearCausalCell(): void {
    this.#causalCell = null;
    this.#releaseCausalOsc?.();
    this.#releaseCausalOsc = null;
  }

  #recordReduceSpan(
    startedAtMicros: number,
    trace: SessionRuntimeTraceContext | null = null,
    operation = "terminal-replica-project-commit",
  ): void {
    if (!this.#observability.enabled) return;
    this.#observability.recordSpan(
      "reduce",
      operation,
      startedAtMicros,
      this.#observability.nowMicros(),
      trace,
    );
  }

  #emitRaw(baseRevision: number, revision: number): void {
    const chunks = this.#pendingRaw;
    this.#pendingRaw = [];
    this.#pendingRawBytes = 0;
    const contiguous = !this.#rawContinuityLost;
    this.#rawContinuityLost = false;
    if (!this.#onRawCommit || (chunks.length === 0 && contiguous)) return;
    this.#onRawCommit({ baseRevision, revision, chunks, contiguous });
  }

  #admitRaw(data: Uint8Array): void {
    if (this.#pendingRawBytes + data.byteLength <= 4 * 1024 * 1024) {
      this.#pendingRaw.push(data);
      this.#pendingRawBytes += data.byteLength;
    } else {
      this.#rawContinuityLost = true;
    }
  }

  #project(dirty?: { start: number; end: number }): TerminalReplicaSnapshot {
    this.#walkCount += 1;
    const projection = this.#backend.project(this.#snapshot, dirty);
    this.#stats.fullWalks += projection.stats.fullWalks;
    this.#stats.gridRowsRead += projection.stats.gridRowsRead;
    this.#stats.historyRowsRead += projection.stats.historyRowsRead;
    this.#stats.cellsRead += projection.stats.cellsRead;
    this.#projectedHistoryDelta = projection.historyDelta;
    const scanPlacements = this.#widgetGate || this.#snapshot.placements.length > 0;
    const placementRows = scanPlacements ? [...projection.history, ...projection.grid] : [];
    if (scanPlacements) this.#stats.placementRowsRead += placementRows.length;
    const placements = scanPlacements
      ? projectPlacements(placementRows, projection.grid.length, projection.cols)
      : [];
    if (scanPlacements && placements.length === 0) this.#widgetGate = false;
    return assembleTerminalReplicaSnapshot({
      cols: projection.cols,
      rows: projection.rows,
      grid: projection.grid as TerminalReplicaRow[],
      history: projection.history as TerminalReplicaRow[],
      cursor: projection.cursor,
      modes: projection.modes,
      placements,
      bootstrap: this.#bootstrap,
    });
  }

  /** The pane's kitty image store (bytes for the graphics side channel). */
  kittyImages(): KittyImageStore {
    return this.#kitty;
  }

  /** Latest graphics state, or null while the pane has never held an image. */
  currentGraphics(): TerminalGraphicsState | null {
    return this.#graphics;
  }

  onGraphics(listener: (state: TerminalGraphicsState) => void): () => void {
    this.#graphicsListeners.add(listener);
    return () => this.#graphicsListeners.delete(listener);
  }

  /** Publish graphics state when the store or the viewport-relative placements moved. */
  #publishGraphics(): void {
    if (this.#graphics === null && this.#kitty.revision === 0) return;
    const state = this.#kitty.state(
      this.#backend.graphicsViewportTop?.() ?? 0,
      this.#backend.rows,
      this.#backend.cols,
      this.#backend.modes().alternateScreen,
    );
    const key = JSON.stringify([state.revision, state.placements]);
    if (key === this.#graphicsKey) return;
    this.#graphicsKey = key;
    this.#graphics = state;
    for (const listener of this.#graphicsListeners) {
      try {
        listener(state);
      } catch {
        // Renderer callbacks never poison the authoritative parser FIFO.
      }
    }
  }

  #attachKitty(backend: TerminalInterpreterBackend): void {
    // Minimal test backends omit the OSC seam; they simply never place images.
    if (typeof backend.registerOscHandler !== "function") return;
    backend.registerOscHandler(KITTY_PLACEMENT_OSC, (data) => {
      const command = this.#kittyPending.get(Number(data));
      if (!command) return true;
      this.#kittyPending.delete(Number(data));
      this.#kitty.apply(command, backend.graphicsCursor?.() ?? null);
      return true;
    });
  }

  /** OSC 52: report clipboard writes; a query is consumed and never answered. */
  #attachClipboard(backend: TerminalInterpreterBackend): void {
    if (typeof backend.registerOscHandler !== "function") return;
    backend.registerOscHandler(OSC_CLIPBOARD, (data) => {
      if (this.#closed || backend !== this.#backend) return true;
      const parsed = parseOsc52(data);
      const address = {
        session: this.#workspaceName,
        paneId: this.#semanticPaneId,
        incarnation: this.#incarnation,
      };
      try {
        if (parsed.kind === "text")
          this.#clipboard.publish({
            type: "clipboard.write",
            ...address,
            bytes: parsed.bytes,
            text: parsed.text,
          });
        else if (parsed.kind === "too-large")
          this.#clipboard.publish({
            type: "clipboard.refused",
            ...address,
            bytes: parsed.bytes,
            reason: "too-large",
          });
      } catch {
        // A bridge failure never poisons the authoritative parser FIFO.
      }
      return true;
    });
  }

  #currentSnapshotHash(): string {
    return (this.#snapshotHash ??= hashTerminalReplicaSnapshot(this.#snapshot));
  }

  #seed(): CanonicalTerminalReplicaSeed {
    const snapshot = this.#snapshot;
    if (this.#nativeSeedBackingCandidate)
      rememberNativeSeedBacking(snapshot, this.#nativeSeedBackingCandidate);
    return {
      type: "terminal.seed",
      ...this.#address(),
      revision: this.#revision,
      cols: snapshot.cols,
      rows: snapshot.rows,
      stateHash: this.#currentSnapshotHash(),
      hashAlgorithm: "fnv1a64-v1",
      snapshot,
    };
  }

  #address() {
    return {
      workspaceName: this.#workspaceName,
      semanticPaneId: this.#semanticPaneId,
      generation: this.#generation,
      incarnation: this.#incarnation,
    } as const;
  }

  #emit(
    update: CanonicalTerminalReplicaUpdate,
    trace: SessionRuntimeTraceContext | null = null,
  ): void {
    for (const listener of this.#listeners) {
      try {
        listener(update, trace);
      } catch {
        // Renderer callbacks never poison the authoritative parser FIFO.
      }
    }
  }

  /** Seal the current group at every trace, control and idle barrier. */
  #flushWrites(): void {
    const group = this.#pendingWrites;
    this.#pendingWrites = null;
    if (group) this.#scheduleWriteGroup(group);
  }

  #scheduleWriteGroup(group: WriteGroup): void {
    if (group.scheduled) return;
    group.scheduled = true;
    const run = this.#tail.then(async () => {
      try {
        while (group.entries.length > 0) {
          const length = Math.min(group.bytes, MAX_INGEST_BATCH_BYTES);
          const data = new Uint8Array(length);
          const completed: PendingWrite[] = [];
          let offset = 0;
          for (const entry of group.entries) {
            const take = Math.min(entry.data.length - entry.offset, length - offset);
            data.set(entry.data.subarray(entry.offset, entry.offset + take), offset);
            offset += take;
            entry.offset += take;
            if (entry.offset === entry.data.length) completed.push(entry);
            else break;
            if (offset === length && length > 0) break;
          }
          group.entries.splice(0, completed.length);
          group.bytes -= length;
          this.#backlog.left(length);
          this.#backlog.check();
          try {
            if (group.skipped) await this.#skip(data);
            else
              // Backlog: bytes still in this group, or a newer untraced group
              // already waiting behind it (a group that has not run yet always
              // holds an entry). A traced group is a boundary: its commit must
              // not carry these external bytes. Checked after parsing, when it
              // is current.
              await this.#write(
                data,
                group.trace,
                () =>
                  group.entries.length > 0 ||
                  (this.#pendingWrites !== null &&
                    this.#pendingWrites !== group &&
                    this.#pendingWrites.trace === null),
              );
          } catch (error) {
            for (const entry of completed) entry.reject(error);
            throw error;
          }
          for (const entry of completed) entry.resolve();
        }
      } catch (error) {
        // Reject every remaining fragment in the failed group; later FIFO
        // controls (including recovery reseeds and close) still execute.
        for (const entry of group.entries) entry.reject(error);
        group.entries.length = 0;
        this.#backlog.left(group.bytes);
        group.bytes = 0;
        throw error;
      } finally {
        this.#unfinishedGroups.delete(group);
        if (this.#pendingWrites === group) this.#pendingWrites = null;
      }
    });
    this.#tail = run.catch(() => undefined);
  }

  #observeMarkerBytes(data: Uint8Array): void {
    if (this.#widgetGate) return;
    const text = this.#markerTail + new TextDecoder().decode(data);
    if (text.includes("TMUXIDE-WIDGET/1")) this.#widgetGate = true;
    this.#markerTail = text.slice(-32);
  }
}

function projectPlacements(
  rows: readonly TerminalReplicaRow[],
  viewportRows: number,
  cols: number,
): TerminalReplicaSnapshot["placements"] {
  const marker = detectWidgetMarkerFromReplicaRows(rows);
  if (!marker) return [];
  return [
    {
      id: marker.id,
      kind: "widget",
      // A pane widget replaces the terminal viewport while its authenticated
      // marker remains present. The marker's physical row is transport detail,
      // not widget geometry: projecting only that row gives the host enough
      // room for chrome but clips every content row below it.
      row: 0,
      column: 0,
      columns: Math.max(1, cols),
      rows: Math.max(1, viewportRows),
      contentDigest: hashTerminalWidgetContent(marker.id, marker.args),
    },
  ];
}
