import { MirrorPaneHeldError } from "../mirror/pane-hold.ts";
import { logger } from "../../lib/log.ts";
import { paneOutputFaultOrigin } from "./pane-output-fault.ts";
import { StockCaptureTabUnavailableError } from "./stock-capture-fidelity.ts";
import {
  HistoryAnchorOwner,
  type HistoryAnchorIdentity,
  type HistoryAnchorProof,
} from "./history-anchor-owner.ts";
import { layoutContentRows } from "../mirror/layout-content-rows.ts";
import { nativeHistoryPieceRows, type NativeGridCapture } from "../mirror/native-grid-capture.ts";
import type { TmuxCellWidths } from "../cells/tmux-cell-widths.ts";
import type {
  CanonicalTerminalReplicaUpdate,
  CausalCellFailureReasonV1,
  CausalCellProbeV1,
  SessionRuntimeGeneration,
  TerminalReplicaSnapshot,
} from "@tmux-ide/contracts";
import type { MirrorStreamCut } from "../mirror/stream-cut.ts";
import type { MirrorLayoutEvent, MirrorPaneEvent, MirrorPaneHold } from "../mirror/events.ts";
import type { MirrorService, MirrorSubscription } from "../mirror/mirror-service.ts";
import { terminalReplicaRowsEqual } from "@tmux-ide/core";
import type { NativeGridReadResult } from "../mirror/native-grid-reader.ts";
import {
  BACKLOG_KEPT_UP_MS,
  BACKLOG_QUIET_MS,
  BACKLOG_RETRY_MS,
  BACKLOG_SKIP_HISTORY_ROWS,
  daemonOutputBacklog,
  type OutputBacklogBudget,
} from "./output-backlog.ts";
import { projectNativeGridRow } from "../mirror/native-grid-projection.ts";
import {
  TerminalReplicaInterpreter,
  parseTurnEnd,
  type TerminalReplicaInterpreterStats,
} from "./terminal-replica-interpreter.ts";
import {
  SYSTEM_SESSION_RUNTIME_SCHEDULER,
  type SessionRuntimeScheduler,
  type SessionRuntimeTimer,
} from "./runtime-scheduler.ts";
import type {
  SessionRuntimeObservability,
  SessionRuntimeReseedDiagnostic,
  SessionRuntimeTraceContext,
} from "./runtime-observability.ts";
import { DISABLED_SESSION_RUNTIME_OBSERVABILITY } from "./runtime-observability.ts";
import type { CausalCellLedgerResult } from "./causal-cell-ledger.ts";
import type { KittyImage } from "../graphics/kitty-graphics.ts";
import type { TerminalGraphicsState } from "@tmux-ide/contracts";

export interface TerminalReplicaSubscription {
  readonly generation: SessionRuntimeGeneration;
  readonly semanticPaneId: string;
  close(): Promise<void>;
}

export type TerminalReplicaSourceSubscription = TerminalReplicaSubscription;
/**
 * How long a pane may have no listener before it is parked (perf F2). Long
 * enough that switching away and back stays warm.
 */
export const PARK_AFTER_MS = 10_000;
/** Why a cut was asked for; only a skip is content with the newest rows. */
type CutPurpose = "skip" | "parser" | "history";
/** Unpaused captures tried for a parser that cannot go on, before a pausing one. */
const NATIVE_CUT_TRIES = 3;

/**
 * #873 backfill: a native seed can leave out the oldest history rows; the
 * owner then asks tmux for them piece by piece. A null answer (output crossed
 * the read) or a piece that no longer fits is asked again after
 * BACKFILL_FIRST_RETRY_MS, doubling up to BACKFILL_MAX_RETRY_MS. After
 * BACKFILL_MAX_FAILURES in a row (about 48 s of a pane that never pauses) the
 * owner stops until the next seed; the replica stays correct without the
 * older rows, it only lacks them. While the alternate screen is active it
 * checks again every BACKFILL_ALTERNATE_WAIT_MS without counting a failure.
 */
export const BACKFILL_FIRST_RETRY_MS = 250;
export const BACKFILL_MAX_RETRY_MS = 4_000;
export const BACKFILL_MAX_FAILURES = 16;
export const BACKFILL_ALTERNATE_WAIT_MS = 1_000;

export interface TerminalReplicaCommittedRaw {
  readonly baseRevision: number;
  readonly revision: number;
  readonly bytes: Uint8Array;
  readonly contiguous: boolean;
}

export interface TerminalReplicaQualificationSnapshot {
  readonly incarnation: string | null;
  readonly revision: number | null;
  readonly stateHash: string | null;
  readonly stats: TerminalReplicaInterpreterStats;
  readonly listeners: {
    readonly canonical: number;
    readonly raw: number;
    readonly upstream: number;
  };
}

/** Daemon-private backing admission; this is not a client transport schema. */
export type TerminalReplicaNativeBackingResult =
  | Exclude<NativeGridReadResult, { status: "captured" }>
  | { readonly status: "mismatch" }
  | (Extract<NativeGridReadResult, { status: "captured" }> & {
      readonly authority: {
        readonly generation: SessionRuntimeGeneration;
        readonly workspaceName: string;
        readonly semanticPaneId: string;
        readonly incarnation: string;
        readonly revision: number;
        readonly stateHash: string;
      };
    });

interface ReseedCandidate {
  native?: NativeGridCapture;
  requiresNativeRecapture?: boolean;
  readonly nativeCols: number;
  readonly nativeRows: number;
  readonly layoutLease: LayoutLease | null;
  readonly subscriptionEpoch: number;
  readonly chunks: Uint8Array[];
  readonly captureChunks: Uint8Array[];
  readonly trace: SessionRuntimeTraceContext | null;
}

/** One parser/replica owner for one semantic pane inside one SessionRuntime. */
export class SessionRuntimeTerminalReplicaOwner {
  readonly #interpreter: TerminalReplicaInterpreter;
  readonly #listeners = new Set<
    (update: CanonicalTerminalReplicaUpdate, trace: SessionRuntimeTraceContext | null) => void
  >();
  readonly #rawListeners = new Set<(record: TerminalReplicaCommittedRaw) => void>();
  readonly #onClosed: (() => void) | undefined;
  readonly #onFault: ((error: unknown) => void) | undefined;
  readonly #scheduler: SessionRuntimeScheduler;
  readonly #observability: SessionRuntimeObservability;
  #takeOutputTrace: (() => SessionRuntimeTraceContext | null) | undefined;
  readonly #start: Promise<void>;
  #upstream: MirrorSubscription | null = null;
  #disposed = false;
  readonly #onOutputFault: (() => void) | undefined;
  #outputFaulted = false;
  #parkTimer: SessionRuntimeTimer | null = null;
  #parked = false;
  // From the park until the next reseed lands, the replica is older than tmux.
  // Native backing and history anchors must not pair it with current tmux state.
  #stale = false;
  /**
   * The park that made the published frame old; null once a capture taken after
   * that park is published. `#stale` ends when such a capture arrives, but the
   * parser may still have older ones to publish first.
   */
  #framePark: object | null = null;
  /** The same for the capture that the parser publishes next. */
  #landingPark: object | null = null;
  readonly #historyAnchors = new HistoryAnchorOwner();
  #cols = 80;
  #rows = 24;
  #layoutEpoch = 0;
  #layoutLease: LayoutLease | null = null;
  #subscriptionEpoch = 1;
  #reseedRetryCount = 0;
  #reseed: ReseedCandidate | null = null;
  #bootstrapped = false;
  #publishedIncarnation: string | null = null;
  #waitingForGeometryCapture = false;
  /** The parser asked for that capture: tries left without a pause, or null. */
  #nativeCutTries: number | null = null;
  /** Cuts asked for and not answered; tmux answers them in order. */
  readonly #cutsAsked: { readonly purpose: CutPurpose; readonly rows: number }[] = [];
  /** History rows that may fit in one capture; fewer after one was too large. */
  #historyRowsLimit = Number.POSITIVE_INFINITY;
  /** When the last skip left history in tmux that is still to be read, or null. */
  #historyOwedSince: number | null = null;
  /** Someone reads that history now. */
  #historyWanted = false;
  /** What the pane showed before a capture that only reads more history. */
  #heldBeforeHistory: TerminalReplicaSnapshot | null = null;
  /** The same for the next patch, when it only adds a backfill piece's rows. */
  #heldBeforePiece: TerminalReplicaSnapshot | null = null;
  #lastOutputAt = 0;
  readonly #backlogBudget: OutputBacklogBudget;
  #historyTimer: SessionRuntimeTimer | null = null;
  #historyChecking = false;
  readonly #cellWidths: ReturnType<TmuxCellWidths["reader"]> | undefined;
  #historyDirty = false;
  #reconstructedHistoryGap: { readonly seed: number; readonly gap: number } | null = null;
  // #873 backfill. A new seed, resize, park or disposal starts a new token;
  // anything from an older token is ignored.
  #backfillToken = 0;
  // The token of each history request sent and not yet answered, oldest first.
  // Answers arrive in request order, so each one belongs to the first entry.
  readonly #backfillAsked: number[] = [];
  #backfillFailures = 0;
  #backfillTimer: SessionRuntimeTimer | null = null;

  constructor(
    readonly generation: SessionRuntimeGeneration,
    readonly session: string,
    readonly semanticPaneId: string,
    mirror: MirrorService,
    options: {
      readonly incarnation: string;
      readonly initialRevision: number;
      readonly onRevision?: (revision: number) => void;
      readonly onClosed?: () => void;
      readonly onFault?: (error: unknown) => void;
      /** Called once, before onFault, when the pane's own output broke its terminal model. */
      readonly onOutputFault?: () => void;
      /** Refuse this owner's start: the pane's output broke too many before it. */
      readonly hold?: MirrorPaneHold | null;
      readonly scheduler?: SessionRuntimeScheduler;
      readonly observability?: SessionRuntimeObservability;
      readonly takeOutputTrace?: () => SessionRuntimeTraceContext | null;
      /** #873: the most history rows held for this pane (DAEMON_HISTORY_ROW_CAP). */
      readonly historyRowCap?: number;
      /** What the queued output of every pane may add up to; the daemon's by default. */
      readonly backlogBudget?: OutputBacklogBudget;
    },
  ) {
    this.#onClosed = options.onClosed;
    this.#onFault = options.onFault;
    this.#onOutputFault = options.onOutputFault;
    this.#scheduler = options.scheduler ?? SYSTEM_SESSION_RUNTIME_SCHEDULER;
    this.#observability = options.observability ?? DISABLED_SESSION_RUNTIME_OBSERVABILITY;
    this.#takeOutputTrace = options.takeOutputTrace;
    this.#backlogBudget = options.backlogBudget ?? daemonOutputBacklog;
    this.#cellWidths = mirror.cellWidths?.reader(() => {
      if (!this.#disposed && !this.#parked) this.#upstream?.reseed("cell-widths");
    });
    this.#interpreter = new TerminalReplicaInterpreter({
      generation,
      workspaceName: session,
      semanticPaneId,
      incarnation: options.incarnation,
      initialRevision: options.initialRevision,
      cols: this.#cols,
      rows: this.#rows,
      scheduler: options.scheduler,
      observability: options.observability,
      ...(options.historyRowCap !== undefined ? { historyRowCap: options.historyRowCap } : {}),
      ...(this.#cellWidths ? { cellWidths: this.#cellWidths } : {}),
      onFault: (error) => this.#supervise(Promise.reject(error), "output"),
      backlogBudget: this.#backlogBudget,
      onBehind: (action) => {
        const upstream = this.#upstream;
        if (!upstream || this.#disposed || this.#parked || this.#recapturing()) return false;
        if (action === "skip") return this.#requestCut("skip");
        upstream.reseed("parser-behind");
        return true;
      },
      onNativeReseedRequired: () => {
        if (this.#disposed || this.#reseed || this.#waitingForGeometryCapture) return;
        this.#waitingForGeometryCapture = true;
        this.#historyAnchors.invalidate();
        this.#cancelBackfill();
        this.#nativeCutTries = NATIVE_CUT_TRIES;
        this.#supervise(this.#start.then(() => this.#recaptureNative()));
      },
      onUpdate: (update, trace) => {
        this.#historyAnchors.observe(
          update,
          update.type === "terminal.seed" ? this.#heldBeforeHistory : this.#heldBeforePiece,
        );
        this.#heldBeforePiece = null;
        this.#publishedIncarnation = update.incarnation;
        if (update.type === "terminal.seed") {
          this.#bootstrapped = true;
          this.#reseedRetryCount = 0;
          // Before the listeners: this seed may be what they are held for.
          if (this.#landingPark === this.#framePark) this.#framePark = null;
          this.#landingPark = null;
        }
        options.onRevision?.(update.revision);
        for (const listener of this.#listeners) {
          try {
            listener(update, trace);
          } catch {
            // A client projection cannot block sibling subscribers.
          }
        }
      },
      onRawCommit: (record) => {
        // Schedule observers outside the parser stack. Registration happens
        // before the matching canonical callback schedules delivery.
        this.#scheduler.microtask(() => {
          const size = record.chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
          const bytes = new Uint8Array(size);
          let offset = 0;
          for (const chunk of record.chunks) {
            bytes.set(chunk, offset);
            offset += chunk.byteLength;
          }
          for (const listener of this.#rawListeners) {
            try {
              listener({
                baseRevision: record.baseRevision,
                revision: record.revision,
                bytes,
                contiguous: record.contiguous,
              });
            } catch {
              // Compatibility observers are isolated from parser ownership.
            }
          }
        });
      },
    });
    this.#start = (
      options.hold
        ? Promise.reject(new MirrorPaneHeldError(options.hold))
        : mirror.subscribe({
            session,
            semanticPaneId,
            nativeBootstrap: this.#interpreter.supportsNativeBootstrap(),
            onEvent: (event) => this.#observePane(event),
            onLayout: (event) => this.#observeLayout(event),
          })
    ).then((subscription) => {
      if (this.#disposed) return subscription.close();
      this.#upstream = subscription;
      // An owner made for input alone has no listener to leave (#849).
      if (this.#listeners.size === 0) this.#schedulePark();
    });
    // Semantic delivery subscribes directly to this cached owner. A failed
    // bootstrap must retire its rejected start promise through the same
    // registry fault barrier as a parser failure, so the next open can retry.
    this.#supervise(this.#start);
  }

  installOutputTraceReader(reader: () => SessionRuntimeTraceContext | null): void {
    this.#takeOutputTrace ??= reader;
  }

  prioritizeNextWrite(): void {
    this.#interpreter.prioritizeNextWrite();
  }

  armCausalCellProbe(
    probe: CausalCellProbeV1,
    onResult: (result: CausalCellLedgerResult) => void,
  ): void {
    this.#interpreter.armCausalCellProbe(probe, onResult);
  }

  noteCausalCellControlReply(traceId: string, ok: boolean): void {
    this.#interpreter.noteCausalCellControlReply(traceId, ok);
  }

  failCausalCell(reason: CausalCellFailureReasonV1, traceId?: string): void {
    this.#interpreter.failCausalCell(reason, traceId);
  }

  captureHistoryAnchor(proof: HistoryAnchorProof, historyIndex: number) {
    if (this.#disposed || this.#stale || this.#reseed || this.#waitingForGeometryCapture)
      return { status: "unavailable" as const };
    this.wantHistory();
    return this.#historyAnchors.capture(proof, historyIndex);
  }

  resolveHistoryAnchor(proof: HistoryAnchorIdentity, token: string) {
    if (this.#disposed || this.#stale || this.#reseed || this.#waitingForGeometryCapture)
      return { status: "unavailable" as const };
    return this.#historyAnchors.resolve(proof, token);
  }

  /** Scalar diagnostic only: no seed construction, hashing, or owner creation. */
  inputDispatchIncarnation(): string | null {
    return this.#disposed ? null : this.#publishedIncarnation;
  }

  /** Screen recapture does not replace the terminal lifetime. Keep its input fence
   * while resizing; disposal or a new owner still invalidates held input. */
  inputAdmissionIncarnation(): string | null {
    return this.#disposed ? null : this.#publishedIncarnation;
  }

  qualificationSnapshot(): TerminalReplicaQualificationSnapshot {
    const seed = this.#interpreter.currentSeed();
    return Object.freeze({
      incarnation: seed?.incarnation ?? null,
      revision: seed?.revision ?? null,
      stateHash: seed?.stateHash ?? null,
      stats: this.#interpreter.stats(),
      listeners: Object.freeze({
        canonical: this.#listeners.size,
        raw: this.#rawListeners.size,
        upstream: this.#upstream ? 1 : 0,
      }),
    });
  }

  async captureNativeBacking(): Promise<TerminalReplicaNativeBackingResult> {
    await this.#start;
    await this.#interpreter.whenIdle();
    if (this.#disposed) return { status: "retired" };
    const upstream = this.#upstream;
    if (!upstream?.captureNativeBacking) return { status: "unsupported" };
    const initial = this.#interpreter.currentSeed();
    if (!initial || this.#stale || this.#reseed || this.#waitingForGeometryCapture)
      return { status: "changed" };
    this.wantHistory();
    // #873: tmux holds older rows than the replica; its rows cannot line up.
    if (this.#interpreter.omittedHistory() > 0) return { status: "mismatch" };
    const epoch = this.#subscriptionEpoch;
    const captured = await upstream.captureNativeBacking();
    if (captured.status !== "captured") return captured;
    await this.#interpreter.whenIdle();
    const isCurrent = () => {
      const current = this.#interpreter.currentSeed();
      return (
        !this.#disposed &&
        this.#upstream === upstream &&
        this.#subscriptionEpoch === epoch &&
        !this.#stale &&
        !this.#reseed &&
        !this.#waitingForGeometryCapture &&
        captured.isCurrent() &&
        current?.incarnation === initial.incarnation &&
        current.revision === initial.revision &&
        current.stateHash === initial.stateHash
      );
    };
    if (!isCurrent()) return { status: "changed" };
    const native = captured.snapshot;
    // v1 omits allocated BCE tails, so equality cannot establish paint fidelity.
    if (native.version === 1) return { status: "unsupported" };
    const canonical = initial.snapshot;
    if (
      native.cols !== canonical.cols ||
      native.rows !== canonical.rows ||
      native.history !== canonical.history.length ||
      Math.min(native.cursor[0], native.cols - 1) !== canonical.cursor.x ||
      native.cursor[1] !== canonical.cursor.y
    )
      return { status: "mismatch" };
    const rows = [...canonical.history, ...canonical.grid];
    for (let index = 0; index < rows.length; index++) {
      const projected = projectNativeGridRow(
        native.grid[index],
        native.cols,
        0,
        index > 0 && (native.grid[index - 1]!.flags & 1) !== 0,
      );
      if (!projected || !terminalReplicaRowsEqual(rows[index]!, projected))
        return { status: "mismatch" };
    }
    return Object.freeze({
      ...captured,
      isCurrent,
      authority: Object.freeze({
        generation: this.generation,
        workspaceName: initial.workspaceName,
        semanticPaneId: this.semanticPaneId,
        incarnation: initial.incarnation,
        revision: initial.revision,
        stateHash: initial.stateHash,
      }),
    });
  }

  async subscribe(
    listener: (
      update: CanonicalTerminalReplicaUpdate,
      trace: SessionRuntimeTraceContext | null,
    ) => void,
  ): Promise<TerminalReplicaSubscription> {
    if (this.#disposed) throw new Error("Terminal replica owner is disposed");
    try {
      await this.#start;
      await this.#interpreter.whenSeeded();
      this.#listeners.add(listener);
      const seed = this.#interpreter.currentSeed();
      if (!seed) throw new Error("Terminal replica bootstrap did not produce a seed");
      try {
        listener(seed, null);
      } catch {
        // Bootstrap delivery has the same client-isolation rule as live frames.
      }
      this.wantHistory();
      // The last frame is out; now ask for the reseed that makes it current.
      this.#unpark();
    } catch (error) {
      this.#listeners.delete(listener);
      throw error;
    }
    let closed = false;
    return {
      generation: this.generation,
      semanticPaneId: this.semanticPaneId,
      close: async () => {
        if (closed) return;
        closed = true;
        this.#listeners.delete(listener);
        if (this.#listeners.size === 0) this.#schedulePark();
      },
    };
  }

  /**
   * Park this pane PARK_AFTER_MS after its last listener leaves (perf F2).
   * The owner is the pane's only channel subscriber, so freezing it pauses the
   * pane's output to the daemon's control client (the channel's all-frozen
   * path). tmux keeps running the pane; nothing here is parsed or hashed. The
   * last committed seed stays, so the next listener sees it at once, and
   * thawing runs the channel's requested-pause recovery, which reseeds.
   * Until that reseed lands the replica is stale: history anchors and native
   * backing answer as they do during any reseed, and the reseed's reset then
   * drops every anchor taken before the park.
   */
  #schedulePark(): void {
    if (this.#disposed || this.#parked) return;
    this.#parkTimer?.cancel();
    this.#parkTimer = this.#scheduler.timer(() => {
      this.#parkTimer = null;
      if (this.#disposed || this.#parked || this.#listeners.size > 0 || !this.#upstream) return;
      this.#parked = true;
      this.#stale = true;
      this.#framePark = {};
      this.#cancelBackfill();
      this.#upstream.freeze();
    }, PARK_AFTER_MS);
  }

  #unpark(): void {
    this.#parkTimer?.cancel();
    this.#parkTimer = null;
    if (!this.#parked) return;
    this.#parked = false;
    this.#upstream?.thaw();
  }

  /** True from a park until the return reseed is published: the frame is old. */
  get stale(): boolean {
    return this.#framePark !== null;
  }

  /** True while the pane is parked (tests and qualification). */
  get parked(): boolean {
    return this.#parked;
  }

  /** Kitty graphics side channel: current state now (if any), then every change. */
  subscribeGraphics(listener: (state: TerminalGraphicsState) => void): () => void {
    const current = this.#interpreter.currentGraphics();
    if (current) listener(current);
    return this.#interpreter.onGraphics(listener);
  }

  /** The renderer's cell size, for image placements that give no `c`/`r` (group H). */
  setCellPixels(width: number, height: number, precise?: { width: number; height: number }): void {
    this.#interpreter.kittyImages().setCellPixels(width, height, precise);
  }

  /** Image bytes by content digest, while the pane's store still holds them. */
  graphicsImage(digest: string): KittyImage | null {
    return this.#interpreter.kittyImages().imageByDigest(digest) ?? null;
  }

  async subscribeSource(
    listener: (
      update: CanonicalTerminalReplicaUpdate,
      trace: SessionRuntimeTraceContext | null,
    ) => void,
    onRaw: (record: TerminalReplicaCommittedRaw) => void,
  ): Promise<TerminalReplicaSourceSubscription> {
    const canonical = await this.subscribe(listener);
    this.#rawListeners.add(onRaw);
    let closed = false;
    return {
      ...canonical,
      close: async () => {
        if (closed) return;
        closed = true;
        this.#rawListeners.delete(onRaw);
        await canonical.close();
      },
    };
  }

  async dispose(
    reason: "pane-closed" | "session-restarted" | "runtime-disposed" = "runtime-disposed",
  ): Promise<void> {
    if (this.#disposed) return;
    this.#noteLifecycle(`dispose-${reason}`);
    this.#disposed = true;
    this.#historyAnchors.invalidate();
    this.#cellWidths?.close();
    this.#historyTimer?.cancel();
    this.#historyTimer = null;
    this.#parkTimer?.cancel();
    this.#parkTimer = null;
    this.#cancelBackfill();
    this.#subscriptionEpoch += 1;
    await this.#interpreter.enqueue({ type: "close", reason });
    await this.#start.catch(() => undefined);
    await this.#upstream?.close();
    this.#upstream = null;
    this.#listeners.clear();
    this.#rawListeners.clear();
  }

  #scheduleHistoryCheck(): void {
    if (this.#disposed || this.#historyTimer || this.#historyChecking) return;
    this.#historyTimer = this.#scheduler.timer(() => {
      this.#historyTimer = null;
      void this.#checkHistory();
    }, 250);
  }

  async #checkHistory(): Promise<void> {
    if (this.#disposed || this.#historyChecking) return;
    this.#historyChecking = true;
    this.#historyDirty = false;
    try {
      await this.#start;
      const upstream = this.#upstream;
      if (this.#disposed || !upstream?.readHistorySize) return;
      const epoch = this.#subscriptionEpoch;
      const size = await upstream.readHistorySize();
      await this.#interpreter.whenIdle();
      if (
        this.#disposed ||
        epoch !== this.#subscriptionEpoch ||
        // Output received during the probe makes its count incomparable with
        // the newer parser state. The dirty flag schedules another check.
        this.#historyDirty ||
        this.#stale ||
        this.#reseed ||
        this.#waitingForGeometryCapture ||
        size === null
      )
        return;
      const seed = this.#interpreter.currentSeed();
      if (!seed) return;
      // A native seed can leave out tmux's oldest rows (#873): tmux then holds
      // that many more than the replica, until the backfill prepends them.
      const gap = size - seed.snapshot.history.length;
      // A seed with reconstructed tabs can differ from tmux in row count, and
      // a new capture would paint the same rows again. Accept the difference
      // that seed has at its first check, zero included, and reseed only when
      // the difference changes.
      const reconstructed = this.#interpreter.reconstructedSeed();
      if (reconstructed !== null) {
        if (this.#reconstructedHistoryGap?.seed !== reconstructed) {
          this.#reconstructedHistoryGap = { seed: reconstructed, gap };
          return;
        }
        if (this.#reconstructedHistoryGap.gap === gap) return;
      } else if (gap === this.#interpreter.omittedHistory()) return;
      upstream.reseed("history-gap");
    } catch {
      // Unavailable metadata is not evidence that history disappeared.
    } finally {
      this.#historyChecking = false;
      if (this.#historyDirty) this.#scheduleHistoryCheck();
    }
  }

  #requestCut(purpose: CutPurpose): boolean {
    const cap = Math.min(this.#interpreter.historyRowCap(), this.#historyRowsLimit);
    const few = purpose === "skip" && !this.#historyWanted;
    const rows = few ? Math.min(BACKLOG_SKIP_HISTORY_ROWS, cap) : cap;
    const asked = this.#upstream?.requestStreamCut?.(rows) ?? false;
    if (asked) this.#cutsAsked.push({ purpose, rows });
    return asked;
  }

  /**
   * Someone opens the pane or reads back in it. Rows that a skip left in tmux
   * are fetched now, not when the pane is quiet: until then the history would
   * end early, and nothing would say so.
   */
  wantHistory(): void {
    if (this.#historyOwedSince === null || this.#historyWanted || this.#disposed) return;
    this.#historyWanted = true;
    // No timer yet: the skip is still being read, and asks when it is done.
    if (!this.#backfillTimer) return;
    this.#backfillTimer.cancel();
    this.#backfillTimer = null;
    void this.#askForHistory(this.#backfillToken);
  }

  /** After a flood: the whole history once, which the skips left in tmux. */
  #askForSkippedHistory(token: number, skippedAt: number): void {
    const now = this.#scheduler.nowMs();
    const over =
      this.#historyWanted ||
      (this.#interpreter.queuedBytes() === 0 &&
        (now - this.#lastOutputAt >= BACKLOG_QUIET_MS || now - skippedAt >= BACKLOG_KEPT_UP_MS));
    if (over && this.#cutsAsked.length === 0 && this.#backlogBudget.takeHistoryTurn(now))
      this.#requestCut("history");
    // The cut's own reset cancels this; a refused one is asked again.
    this.#backfillTimer?.cancel();
    this.#backfillTimer = this.#scheduler.timer(
      () => {
        this.#backfillTimer = null;
        void this.#askForHistory(token);
      },
      this.#historyWanted ? BACKLOG_RETRY_MS : BACKLOG_QUIET_MS,
    );
  }

  /**
   * The parser cannot go on without a capture. Prefer one at an exact place in
   * the output: for a pausing one tmux discards the output it has not sent,
   * and a copy in it would be lost.
   */
  #recaptureNative(): void {
    if (this.#disposed || !this.#waitingForGeometryCapture || this.#reseed) return;
    if (this.#cutsAsked.length > 0) return;
    if (this.#nativeCutTries) {
      this.#nativeCutTries -= 1;
      if (this.#requestCut("parser")) return;
    }
    this.#nativeCutTries = null;
    this.#upstream?.reseed("native-recapture");
  }

  /** The replica waits for a capture, or is older than tmux until one lands. */
  #recapturing(): boolean {
    return this.#stale || this.#reseed !== null || this.#waitingForGeometryCapture;
  }

  /** Wide rows can make a capture too large (#872): the newest that fit will do. */
  #askForLessHistory(rows: number): void {
    if (rows > BACKLOG_SKIP_HISTORY_ROWS)
      this.#historyRowsLimit = Math.max(BACKLOG_SKIP_HISTORY_ROWS, Math.floor(rows / 2));
    else {
      this.#historyOwedSince = null;
      this.#historyWanted = false;
    }
  }

  /** Every write queued so far is in the cut; the next delta continues it. */
  #observeCut(cut: MirrorStreamCut | null, failed: boolean, unavailable = false): void {
    const asked = this.#cutsAsked.shift();
    const purpose = asked?.purpose;
    if (this.#disposed) return;
    if (failed && asked) this.#askForLessHistory(asked.rows);
    const forParser = this.#nativeCutTries !== null && !this.#stale && this.#reseed === null;
    if (!cut || (this.#recapturing() && !forParser)) {
      if (purpose === "skip") this.#interpreter.skipRefused();
      // Only a pausing capture can bring the rows that a skip left in tmux.
      if (purpose === "history" && unavailable && !this.#recapturing())
        this.#upstream?.reseed("history-gap");
      if (forParser) this.#scheduler.timer(() => this.#recaptureNative(), BACKLOG_RETRY_MS);
      return;
    }
    // Bounded pieces, so other panes' echo waits for one, not for the capture.
    const data = cut.seed.data;
    const pieces: Uint8Array[] = [];
    for (let start = 0; start < data.length && !cut.seed.native; ) {
      const end = parseTurnEnd(data, start);
      pieces.push(data.subarray(start, end));
      start = end;
    }
    const history = purpose === "history";
    this.#observePane(cut.reset, cut, history);
    if (cut.seed.native) this.#observePane(cut.seed);
    else for (const piece of pieces) this.#observePane({ type: "seed", data: piece });
    this.#observePane(cut.cursor, cut, history);
    // A native seed's missing rows come in pieces (#873).
    if (purpose === "skip" && !cut.seed.native && (cut.cursor.historySize ?? 0) > cut.historyRows)
      this.#historyOwedSince = this.#scheduler.nowMs();
    else this.#historyWanted = false;
  }

  /** `history`: a cut that only reads more of what the pane already shows. */
  #observePane(event: MirrorPaneEvent, cut?: MirrorStreamCut, history = false): void {
    if (event.type === "cut") {
      this.#observeCut(event.cut, event.failed === true, event.unavailable === true);
      return;
    }
    if (event.type === "history") {
      this.#observeHistoryPiece(event.piece);
      return;
    }
    if (event.type === "delta") {
      this.#historyDirty = true;
      this.#lastOutputAt = this.#scheduler.nowMs();
      this.#scheduleHistoryCheck();
    }
    if (event.type === "reset") {
      // Deterministic capture point: reset opens the atomic capture. A probe
      // armed after reset belongs to the next post-capture delta, never to this
      // already-started reseed.
      if (!history) {
        this.#historyAnchors.invalidate();
        this.#historyRowsLimit = Number.POSITIVE_INFINITY;
      }
      this.#heldBeforeHistory = null;
      this.#cancelBackfill();
      this.#historyOwedSince = null;
      // A history check under way compares tmux with the replica before this.
      this.#historyDirty = true;
      this.#reseed = {
        nativeCols: event.cols,
        nativeRows: event.rows,
        layoutLease: this.#layoutLease,
        subscriptionEpoch: this.#subscriptionEpoch,
        chunks: [],
        captureChunks: [],
        trace: this.#consumeOutputTrace(),
      };
    } else if (event.type === "seed" || event.type === "delta") {
      if (this.#waitingForGeometryCapture && !this.#reseed) {
        if (event.type === "delta")
          this.#supervise(
            this.#interpreter.enqueue({ type: "write", data: event.data, effectsOnly: true }),
            "output",
          );
        return;
      }
      if (this.#reseed) {
        if (event.type === "seed" && event.requiresNativeRecapture)
          this.#reseed.requiresNativeRecapture = true;
        if (event.type === "seed" && event.native) this.#reseed.native = event.native;
        else {
          const bytes = Uint8Array.from(event.data);
          this.#reseed.chunks.push(bytes);
          if (event.type === "seed") this.#reseed.captureChunks.push(bytes);
        }
      } else
        this.#supervise(
          this.#interpreter.enqueue({
            type: "write",
            data: event.data,
            trace: this.#consumeOutputTrace(),
          }),
          "output",
        );
    } else if (event.type === "cursor") {
      this.#waitingForGeometryCapture = false;
      this.#nativeCutTries = null;
      const reseed = this.#reseed;
      this.#reseed = null;
      // A completed capture after the park makes the replica current again.
      if (reseed && !this.#parked) this.#stale = false;
      const park = this.#parked ? null : this.#framePark;
      const lease = reseed ? this.#qualifyReseed(reseed, event.x, event.y) : null;
      this.#supervise(
        reseed && lease
          ? this.#interpreter
              .enqueue({
                type: "reseed",
                nativeCols: reseed.nativeCols,
                nativeRows: reseed.nativeRows,
                cols: reseed.nativeCols,
                rows: reseed.nativeRows,
                chunks: reseed.chunks,
                captureChunks: reseed.captureChunks,
                native: reseed.native,
                historyLimit: event.historyLimit,
                historySize: event.historySize,
                historyRows: event.historyRows,
                trace: reseed.trace,
                // tmux can retain an offscreen x after a non-reflow width shrink
                // (screen_resize_cursor), as well as x === cols for wrap pending.
                // Preserve wrap pending in the parser. The backend's canonical
                // projection, not its input cursor, clamps to the final cell.
                cursor: { x: event.x, y: event.y },
                wraparound: event.wraparound,
                observedModes: event.observedModes,
                ...(cut
                  ? {
                      cut: {
                        tabs: cut.tabs,
                        synchronizedOutput: cut.synchronizedOutput,
                        historyRows: cut.historyRows,
                        drawsQueue: history,
                      },
                    }
                  : {}),
                bootstrap: "painted-capture",
                validateBeforeCommit: () => {
                  if (history) this.#heldBeforeHistory = this.#interpreter.currentSnapshot();
                  this.#landingPark = park;
                  return this.#leaseIsCurrent(lease, reseed.subscriptionEpoch);
                },
                onInvalidated: () =>
                  this.#retryReseedOrFault(
                    "terminal reseed layout lease crossed",
                    reseed,
                    "before-commit",
                    "lease-crossed",
                  ),
              })
              .then(() => this.#startBackfill())
          : reseed
            ? (this.#retryReseedOrFault(
                `terminal reseed geometry is incompatible: capture ${reseed.nativeCols}x${reseed.nativeRows}, layout ${reseed.layoutLease?.pane.width}x${reseed.layoutLease?.pane.height}, border ${reseed.layoutLease?.paneBorderStatus}`,
                reseed,
                "capture-qualification",
                this.#reseedRejection(reseed, event.x, event.y)!,
              ),
              Promise.resolve())
            : this.#interpreter.enqueue({
                type: "cursor",
                x: event.x,
                y: event.y,
                wraparound: event.wraparound,
                observedModes: event.observedModes,
              }),
        "output",
      );
    } else if (event.type === "fault") {
      this.#noteLifecycle("upstream-fault");
      const error = event.hold
        ? new MirrorPaneHeldError(event.hold)
        : new Error("Native terminal recovery failed");
      this.#interpreter.abort(error);
      this.#onFault?.(error);
    } else if (event.type === "closed") {
      this.#noteLifecycle("upstream-closed");
      const closed = this.#interpreter.enqueue({ type: "close", reason: "pane-closed" });
      this.#supervise(closed);
      void closed.then(
        async () => {
          await this.dispose("pane-closed");
          this.#onClosed?.();
        },
        () => undefined,
      );
    }
  }

  #cancelBackfill(): void {
    this.#backfillToken += 1;
    this.#backfillFailures = 0;
    this.#backfillTimer?.cancel();
    this.#backfillTimer = null;
  }

  /** After a seed commits: ask for the rows it left out, if any. */
  #startBackfill(): void {
    this.#cancelBackfill();
    void this.#askForHistory(this.#backfillToken);
  }

  async #askForHistory(token: number): Promise<void> {
    await this.#interpreter.whenIdle();
    if (
      token !== this.#backfillToken ||
      this.#disposed ||
      this.#parked ||
      this.#stale ||
      this.#reseed ||
      this.#waitingForGeometryCapture
    )
      return;
    const omitted = this.#interpreter.omittedHistory();
    const upstream = this.#upstream;
    if (omitted <= 0 || !upstream) return;
    const snapshot = this.#interpreter.currentSnapshot();
    // tmux reads the normal screen's history; the piece is prepended there.
    if (snapshot.modes.alternateScreen) {
      this.#retryBackfill(token, false);
      return;
    }
    if (this.#historyOwedSince !== null) {
      this.#askForSkippedHistory(token, this.#historyOwedSince);
      return;
    }
    if (!upstream.requestNativeHistory) return;
    // #873: the daemon holds at most the cap; rows past it stay in tmux, left
    // out for good, and are never asked for.
    const room = this.#interpreter.historyRowCap() - snapshot.history.length;
    if (room <= 0) return;
    const sent = upstream.requestNativeHistory({
      endRow: omitted,
      rows: Math.min(room, nativeHistoryPieceRows(snapshot.cols)),
      historySize: omitted + snapshot.history.length,
    });
    if (sent) this.#backfillAsked.push(token);
    else this.#retryBackfill(token, true);
  }

  #observeHistoryPiece(piece: Extract<MirrorPaneEvent, { type: "history" }>["piece"]): void {
    const token = this.#backfillAsked.shift();
    if (token === undefined || token !== this.#backfillToken || this.#disposed) return;
    if (!piece) {
      this.#retryBackfill(token, true);
      return;
    }
    // Queued now, behind every delta tmux sent before it read the piece.
    this.#supervise(
      this.#interpreter
        .prependNativeHistory(piece, (held) => {
          this.#heldBeforePiece = held;
        })
        .then((applied) => {
          if (token !== this.#backfillToken) return;
          if (applied) {
            this.#backfillFailures = 0;
            void this.#askForHistory(token);
          } else this.#retryBackfill(token, true);
        }),
      "output",
    );
  }

  #retryBackfill(token: number, failed: boolean): void {
    if (token !== this.#backfillToken || this.#disposed) return;
    let delay = BACKFILL_ALTERNATE_WAIT_MS;
    if (failed) {
      this.#backfillFailures += 1;
      if (this.#backfillFailures >= BACKFILL_MAX_FAILURES) return;
      delay = Math.min(
        BACKFILL_MAX_RETRY_MS,
        BACKFILL_FIRST_RETRY_MS * 2 ** (this.#backfillFailures - 1),
      );
    }
    this.#backfillTimer?.cancel();
    this.#backfillTimer = this.#scheduler.timer(() => {
      this.#backfillTimer = null;
      void this.#askForHistory(token);
    }, delay);
  }

  #observeLayout(event: MirrorLayoutEvent): void {
    const observed = this.#readLayoutLease(event);
    if (observed.kind === "irrelevant") return;
    if (observed.kind === "invalid") {
      this.#layoutEpoch += 1;
      this.#layoutLease = null;
      return;
    }
    const lease = observed.lease;
    if (this.#layoutLease && layoutLeaseEqual(this.#layoutLease, lease)) return;
    const priorCols = this.#cols;
    const priorRows = this.#rows;
    this.#layoutEpoch += 1;
    this.#layoutLease = { ...lease, epoch: this.#layoutEpoch };
    this.#cols = lease.pane.width;
    this.#rows = nativeRowsForLease(lease);
    if (priorCols === this.#cols && priorRows === this.#rows) return;
    // A painted capture does not carry tmux's reflow/alternate-screen history.
    // Locally resizing it can turn native clipped rows into wrapped rows. Keep
    // the last coherent image until a capture at the new native size replaces it.
    // One outstanding capture also coalesces geometry bursts; crossed leases
    // request the latest capture through the normal qualification retry path.
    this.#reseedRetryCount = 0;
    this.#cancelBackfill();
    if (!this.#bootstrapped || this.#reseed || this.#waitingForGeometryCapture) return;
    this.#waitingForGeometryCapture = true;
    this.#historyAnchors.invalidate();
    void this.#start.then(() => {
      if (!this.#disposed && this.#waitingForGeometryCapture) this.#upstream?.reseed("geometry");
    });
  }

  #readLayoutLease(event: MirrorLayoutEvent): LayoutLeaseObservation {
    if (event.session !== this.session) return { kind: "irrelevant" };
    const targetCount = event.panes.filter(
      (pane) => pane.semanticPaneId === this.semanticPaneId,
    ).length;
    if (targetCount === 0 && event.semanticWindowId !== null) {
      if (
        this.#layoutLease === null ||
        event.semanticWindowId !== this.#layoutLease.semanticWindowId
      )
        return { kind: "irrelevant" };
    }
    if (event.semanticWindowId === null || targetCount !== 1) return { kind: "invalid" };
    const identities = event.panes.map((pane) => pane.semanticPaneId);
    if (identities.some((identity) => identity === null)) return { kind: "invalid" };
    if (new Set(identities).size !== identities.length) return { kind: "invalid" };
    const pane = event.panes.find((candidate) => candidate.semanticPaneId === this.semanticPaneId)!;
    if (
      !boundedPositive(event.cols) ||
      !boundedPositive(event.rows) ||
      !boundedPositive(pane.width) ||
      !boundedPositive(pane.height) ||
      !Number.isSafeInteger(pane.left) ||
      !Number.isSafeInteger(pane.top) ||
      pane.left < 0 ||
      pane.top < 0 ||
      pane.left + pane.width > event.cols ||
      pane.top + pane.height > event.rows
    )
      return { kind: "invalid" };
    return {
      kind: "valid",
      lease: {
        semanticWindowId: event.semanticWindowId,
        currentWindow: event.currentWindow,
        zoomed: event.zoomed,
        windowCols: event.cols,
        windowRows: event.rows,
        paneBorderStatus: event.paneBorderStatus,
        pane: { ...pane },
      },
    };
  }

  #qualifyReseed(reseed: ReseedCandidate, cursorX: number, cursorY: number): LayoutLease | null {
    return this.#reseedRejection(reseed, cursorX, cursorY) === null ? reseed.layoutLease : null;
  }

  #reseedRejection(
    reseed: ReseedCandidate,
    cursorX: number,
    cursorY: number,
  ): SessionRuntimeReseedDiagnostic["reason"] | null {
    if (
      reseed.native &&
      (reseed.native.cols !== reseed.nativeCols || reseed.native.rows !== reseed.nativeRows)
    )
      return "native-size-mismatch";
    if (reseed.requiresNativeRecapture) return "native-recapture-required";
    const lease = reseed.layoutLease;
    if (!lease) return "missing-lease";
    if (!this.#leaseIsCurrent(lease, reseed.subscriptionEpoch)) return "lease-crossed";
    if (lease.pane.width !== reseed.nativeCols) return "width-mismatch";
    if (!nativeRowsMatchLease(lease, reseed.nativeRows)) return "height-mismatch";
    if (
      !Number.isSafeInteger(cursorX) ||
      !Number.isSafeInteger(cursorY) ||
      cursorX < 0 ||
      cursorY < 0 ||
      cursorY >= reseed.nativeRows
    )
      return "invalid-cursor";
    return null;
  }

  #leaseIsCurrent(lease: LayoutLease, subscriptionEpoch: number): boolean {
    return (
      !this.#disposed &&
      subscriptionEpoch === this.#subscriptionEpoch &&
      this.#layoutLease !== null &&
      this.#layoutLease.epoch === lease.epoch &&
      layoutLeaseEqual(this.#layoutLease, lease)
    );
  }

  #retryReseedOrFault(
    message: string,
    reseed: ReseedCandidate,
    stage: SessionRuntimeReseedDiagnostic["stage"],
    reason: SessionRuntimeReseedDiagnostic["reason"],
  ): void {
    if (this.#disposed || this.#waitingForGeometryCapture) return;
    const diagnostic: SessionRuntimeReseedDiagnostic | undefined = this.#observability.enabled
      ? {
          reason,
          stage,
          captureCols: diagnosticInteger(reseed.nativeCols),
          captureRows: diagnosticInteger(reseed.nativeRows),
          nativeCols: diagnosticInteger(reseed.native?.cols),
          nativeRows: diagnosticInteger(reseed.native?.rows),
          layoutCols: diagnosticInteger(reseed.layoutLease?.pane.width),
          layoutRows: diagnosticInteger(
            reseed.layoutLease ? nativeRowsForLease(reseed.layoutLease) : undefined,
          ),
          currentLayoutCols: diagnosticInteger(this.#layoutLease?.pane.width),
          currentLayoutRows: diagnosticInteger(
            this.#layoutLease ? nativeRowsForLease(this.#layoutLease) : undefined,
          ),
          captureLeaseEpoch: diagnosticInteger(reseed.layoutLease?.epoch),
          currentLeaseEpoch: diagnosticInteger(this.#layoutLease?.epoch),
          captureSubscriptionEpoch: diagnosticInteger(reseed.subscriptionEpoch),
          currentSubscriptionEpoch: diagnosticInteger(this.#subscriptionEpoch),
        }
      : undefined;
    if (this.#reseedRetryCount >= 1) {
      this.#noteLifecycle("reseed-exhausted", diagnostic);
      const error = new Error(message);
      this.#interpreter.abort(error);
      this.#onFault?.(error);
      return;
    }
    this.#noteLifecycle("reseed-retry", diagnostic);
    this.#reseedRetryCount += 1;
    this.#waitingForGeometryCapture = true;
    this.#cancelBackfill();
    this.#historyAnchors.invalidate();
    void this.#start.then(() => {
      if (!this.#disposed) this.#upstream?.reseed("capture-retry");
    });
  }

  /** `source` "output": the operation parses or projects this pane's own output. */
  #supervise(operation: Promise<void>, source: "output" | "tmux" = "tmux"): void {
    void operation.catch((error) => {
      if (
        source === "output" &&
        !this.#outputFaulted &&
        !this.#disposed &&
        // A refused capture is not broken: it has its own message to clients.
        !(error instanceof StockCaptureTabUnavailableError)
      ) {
        this.#outputFaulted = true;
        logger.warn("terminal-replica", "pane output broke its terminal model; reseeding it", {
          pane: this.semanticPaneId,
          workspace: this.session,
          ...paneOutputFaultOrigin(error),
        });
        this.#onOutputFault?.();
      }
      this.#historyAnchors.invalidate();
      this.#noteLifecycle("interpreter-fault");
      this.#interpreter.abort(error);
      this.#onFault?.(error);
    });
  }

  #noteLifecycle(
    reason:
      | "dispose-pane-closed"
      | "dispose-session-restarted"
      | "dispose-runtime-disposed"
      | "upstream-fault"
      | "upstream-closed"
      | "reseed-exhausted"
      | "reseed-retry"
      | "interpreter-fault",
    diagnostic?: SessionRuntimeReseedDiagnostic,
  ): void {
    if (!this.#observability.enabled) return;
    try {
      const at = this.#observability.nowMicros();
      // Closed vocabulary only: never include terminal bytes or exception messages.
      this.#observability.recordSpan(
        "reduce",
        `terminal-replica-${reason}`,
        at,
        at,
        null,
        undefined,
        undefined,
        diagnostic,
      );
    } catch {
      // Optional qualification diagnostics must not affect lifecycle handling.
    }
  }

  #consumeOutputTrace(): SessionRuntimeTraceContext | null {
    const trace = this.#takeOutputTrace?.() ?? null;
    if (trace && this.#observability.enabled) {
      const atMicros = this.#observability.nowMicros();
      this.#observability.recordSpan("tmux", "first-output-observed", atMicros, atMicros, trace);
    }
    return trace;
  }
}

interface LayoutLease {
  readonly epoch: number;
  readonly semanticWindowId: string;
  readonly currentWindow: boolean;
  readonly zoomed: boolean;
  readonly windowCols: number;
  readonly windowRows: number;
  readonly paneBorderStatus: MirrorLayoutEvent["paneBorderStatus"];
  readonly pane: MirrorLayoutEvent["panes"][number];
}

type LayoutLeaseObservation =
  | { readonly kind: "irrelevant" }
  | { readonly kind: "invalid" }
  | { readonly kind: "valid"; readonly lease: Omit<LayoutLease, "epoch"> };

function boundedPositive(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0 && value <= 65_535;
}

function nativeRowsMatchLease(lease: LayoutLease, nativeRows: number): boolean {
  return nativeRowsForLease(lease) === nativeRows;
}

function nativeRowsForLease(lease: Omit<LayoutLease, "epoch">): number {
  return layoutContentRows(
    lease.pane.top,
    lease.pane.height,
    lease.windowRows,
    lease.paneBorderStatus,
  );
}

function layoutLeaseEqual(
  left: LayoutLease | Omit<LayoutLease, "epoch">,
  right: LayoutLease | Omit<LayoutLease, "epoch">,
): boolean {
  // Focus is ordinary mutable tmux state, not terminal geometry. A second
  // attached client can switch the current window or active pane while an
  // atomic capture is in flight without changing the bytes' dimensions or
  // identity. Treating those flags as part of the capture lease made that
  // harmless navigation invalidate bootstrap, eventually faulting the whole
  // pane stream after the single reseed retry.
  return (
    left.semanticWindowId === right.semanticWindowId &&
    left.zoomed === right.zoomed &&
    left.windowCols === right.windowCols &&
    left.windowRows === right.windowRows &&
    left.paneBorderStatus === right.paneBorderStatus &&
    left.pane.semanticPaneId === right.pane.semanticPaneId &&
    left.pane.left === right.pane.left &&
    left.pane.top === right.pane.top &&
    left.pane.width === right.pane.width &&
    left.pane.height === right.pane.height
  );
}

function diagnosticInteger(value: number | undefined): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}
