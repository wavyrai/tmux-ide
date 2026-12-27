import { prepareProjection, type ProjectionBaseline } from "./terminal-projection-delivery.ts";
import {
  TerminalProjectionEnvelopeSchemaZ,
  TerminalProjectionReceiptSchemaZ,
  TerminalProjectionMaterializeSchemaZ,
  type TerminalProjectionEnvelope,
  type TerminalProjectionReceipt,
  type TerminalProjectionMaterialize,
  type TerminalProjectionPayload,
} from "@tmux-ide/contracts";
import { encodeTerminalProjectionCooperatively } from "@tmux-ide/core";
type DeliveryEnvelope = TerminalDeliveryEnvelope | TerminalProjectionEnvelope;
import type { KittyImage } from "../graphics/kitty-graphics.ts";
import { StockCaptureTabUnavailableError } from "./stock-capture-fidelity.ts";
import { logger } from "../../lib/log.ts";
import {
  MAX_RETAINED_NATIVE_BACKING_BYTES,
  takeNativeSeedBacking,
  type VerifiedNativeSeedBacking,
  type NativeBackingIdentity,
  type RetainedNativeBackingResult,
} from "./native-seed-backing.ts";
import {
  WorkspaceIdSchemaZ,
  TERMINAL_GRAPHICS_CAPABILITY_VERSION,
  type TerminalGraphicsState,
  TERMINAL_DELIVERY_PATCH_TO_SEED_BYTES,
  TERMINAL_DELIVERY_MAX_REPRESENTATION_BYTES,
  TerminalDeliveryEnvelopeSchemaZ,
  TerminalDeliveryAckSchemaZ,
  TerminalDeliveryNackSchemaZ,
  TerminalDeliveryOfferSchemaZ,
  TerminalDeliveryVisibilitySchemaZ,
  TerminalDeliveryHistoryRequestSchemaZ,
  TERMINAL_DELIVERY_HISTORY_TAIL_ROWS,
  TERMINAL_DELIVERY_MAX_PIPELINED,
  TERMINAL_DELIVERY_PIPELINING_CAPABILITY_VERSION,
  TERMINAL_DELIVERY_MAX_WARM_PANES,
  TERMINAL_DELIVERY_WARM_CADENCE_MS,
  PANE_STREAM_MANY_PANE_CAPABILITY_VERSION,
  TERMINAL_HISTORY_EMPTY_DIGEST,
  type TerminalDeliveryPressure,
  type TerminalDeliveryHistoryCommitment,
  type TerminalDeliveryHistoryRequest,
  type CanonicalTerminalReplicaUpdate,
  type CanonicalTerminalReplicaSeed,
  type SessionRuntimeGeneration,
  type TerminalDeliveryAck,
  type TerminalDeliveryEnvelope,
  type TerminalDeliveryNack,
  type TerminalDeliveryNegotiationResult,
  type TerminalDeliveryOffer,
  type TerminalDeliveryServerMessage,
  type TerminalDeliveryVisibility,
  type TerminalReplicaPatchPayload,
  type TerminalReplicaSnapshot,
  type TerminalReplicaRow,
  type TerminalDeliveryPatchPayload,
  type TerminalSemanticDeliveryPayload,
  type PaneStreamResumeCursor,
} from "@tmux-ide/contracts";
import {
  TerminalDeliveryStateTooLargeError,
  terminalReplicaRowsEqual,
  terminalReplicaHistoryShift,
  sliceTerminalReplicaRows,
  TERMINAL_COMPACT_COOPERATIVE_SEED_CELLS,
  applyTerminalReplicaUpdate,
  applyTerminalReplicaUpdateCooperatively,
  terminalReplicaUpdateNeedsCooperativeReduction,
  applyTerminalReplicaPatch,
  encodeBinarySemanticTerminalUpdate,
  encodeBinarySemanticTerminalUpdateCooperatively,
  encodeCompactSemanticTerminalUpdate,
  encodeCompactSemanticTerminalUpdateCooperatively,
  terminalSemanticUpdateNeedsCooperativeEncoding,
  encodeAnsiTerminalRepresentation,
  encodeSemanticTerminalUpdate,
  hashTerminalDeliveryRepresentation,
  negotiateTerminalDelivery,
  preaccountSemanticTerminalUpdateBytes,
  encodeSemanticTerminalHistory,
  terminalHistoryPrefixCommitment,
  dropTerminalHistoryCommitmentPrefix,
  popTerminalHistoryCommitmentSuffix,
  type TerminalReplicaState,
} from "@tmux-ide/core";
import type {
  TerminalReplicaCommittedRaw,
  TerminalReplicaSourceSubscription,
} from "./terminal-replica-owner.ts";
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
import { registerTerminalDeliveryObservationOrdinal } from "./terminal-delivery-observation-identity.ts";
import { createDeliveryTurn, type DeliveryTurn } from "./delivery-turn.ts";

export const MAX_CANONICAL_REVISIONS = 128;
export const MAX_RAW_JOURNAL_BYTES = 4 * 1024 * 1024;
/** Eight workload conditioning revisions fill the cache before measured samples begin. */
export const MAX_REPRESENTATION_CACHE_ENTRIES = 8;
export const MAX_REPRESENTATION_CACHE_BYTES = 16 * 1024 * 1024;
export const MAX_CLIENTS = 64;
/**
 * Capability 122: one history frame's encoded bytes, well under the
 * connection's unacknowledged budget, so history never holds live output.
 */
export const HISTORY_FRAME_MAX_BYTES = 128 * 1024;
const MAX_PANES = 32;
/** Panes one open goes through when each ends just as its source has started. */
const MAX_OPEN_PANES = 3;
const MAX_PENDING_CANONICAL_CELLS = 1_000_000;
const MAX_CONNECTIONS = MAX_CLIENTS * MAX_PANES;
const BACKGROUND_CADENCE_MS = 100;
/**
 * One connection's unacknowledged delivery bytes, across its panes, before a
 * pane other than the one it types into waits. A remote link (SSH) queues
 * every sent byte ahead of the next input-ack and echo; this bounds that queue
 * to about this much plus one delivery. Daemon policy only: nothing on the wire.
 */
export const TERMINAL_DELIVERY_CONNECTION_UNACKED_BYTES = 256 * 1024;
/** No pane is held longer than this: it is then sent behind whatever is in flight. */
export const TERMINAL_DELIVERY_CONNECTION_HOLD_MS = 250;
/**
 * A pane is held only once some delivery of its connection has gone this long
 * unacknowledged: a fast link acks bulk within a few round trips, and holding
 * there only bunches panes up behind each other.
 */
export const TERMINAL_DELIVERY_CONNECTION_CONGESTED_MS = 30;
/**
 * Capability 124 (TERMINAL_DELIVERY_PIPELINING_CAPABILITY_VERSION): over a
 * long link an echo commits while the previous echo's delivery is still
 * unacknowledged, and waiting for that ACK costs up to one more round trip
 * per key. A visible pane of a client that offers 124 sends up to this many
 * patches before the first is acknowledged. Daemon policy over that capability.
 */
export { TERMINAL_DELIVERY_MAX_PIPELINED };
/**
 * #978: how long the hub keeps a closed 126 delivery's acknowledged base, so a
 * client that reconnects in time gets a patch from it instead of a seed.
 */
export const TERMINAL_DELIVERY_RESUME_HOLD_MS = 60_000;
/** #978: the most bases held at once; a newer one replaces the oldest. */
export const TERMINAL_DELIVERY_MAX_RESUME_BASES = 2 * MAX_PANES;
/**
 * #978: estimated heap bytes per held cell, for `resumeBaseBytes`: a cell
 * object and its share of its row measured 72-74 bytes on Node 24. Rows a held
 * base shares with the pane's owner are counted too, so this is an upper bound.
 */
export const TERMINAL_DELIVERY_RESUME_BYTES_PER_CELL = 80;
/**
 * #978: the most estimated bytes held at once; newer bases replace the oldest,
 * and a base estimated larger than this alone is not held. A base is counted
 * whole: once its pane has no client the base is the only holder of its rows.
 * A pane at DAEMON_HISTORY_ROW_CAP (10,000 rows) 240 columns wide is 192 MB, so
 * the bound lets one such pane and a smaller one through, and drops the oldest
 * of more; a dropped pane seeds as before.
 */
export const TERMINAL_DELIVERY_MAX_RESUME_BYTES = 256 * 1024 * 1024;
/**
 * #978: the most cells a 126 diff compares by value (rows that are not the
 * same objects, as after a parked owner's return reseed) to prove a patch on
 * the client's base. Measured at about 11 ns a cell: some 12 ms.
 */
export const TERMINAL_DELIVERY_PROOF_CELLS = 1 << 20;
/**
 * #978: the largest coalesced 126 patch, in cells. A patch encodes in one
 * synchronous step (about 0.45 µs a cell, so some 30 ms here); a larger change
 * goes as a cooperatively encoded seed. Before 126 the bound is the
 * cooperative seed boundary, 8,192 cells.
 */
export const TERMINAL_DELIVERY_MAX_PATCH_CELLS = 1 << 16;

export interface TerminalDeliveryMetrics {
  /** Unique delivery subscribers, independent of their pane count. */
  readonly clients: number;
  readonly connections: number;
  readonly sourceSubscriptions: number;
  readonly sourceCloseFailures: number;
  readonly pendingSourceCloses: number;
  readonly pendingSourceSubscriptions: number;
  readonly pendingClients: number;
  readonly inFlight: number;
  readonly latestPointers: number;
  readonly coalesced: number;
  readonly reseeds: number;
  readonly nacks: number;
  readonly representationCacheBytes: number;
  readonly rawJournalBytes: number;
  /** Canonical snapshots reachable by current delivery baselines and transactions. */
  readonly canonicalRevisions: number;
  /** Encoded payload bytes plus metadata for retained native backing, not RSS. */
  readonly nativeBackingBytes: number;
  readonly maxSlowClientMs: number;
  readonly queueDepth: number;
  readonly maxQueueDepth: number;
  readonly inFlightBytes: number;
  /** #978: acknowledged bases held for a resume, one per closed delivery. */
  readonly resumeBases: number;
  /** #978: estimated bytes of those bases (TERMINAL_DELIVERY_RESUME_BYTES_PER_CELL). */
  readonly resumeBaseBytes: number;
}

export interface TerminalDeliveryConvergenceSnapshot {
  readonly panes: readonly {
    readonly semanticPaneId: string;
    readonly incarnation: string;
    readonly revision: number;
    readonly stateHash: string;
  }[];
  readonly clients: readonly {
    readonly clientId: string;
    readonly semanticPaneId: string;
    readonly visibility: TerminalDeliveryVisibility;
    readonly baselineRevision: number;
    readonly baselineHash: string | null;
    readonly inFlightRevision: number | null;
    readonly latestRevision: number | null;
    readonly queueDepth: number;
  }[];
}

/** Capability 126 (#975): how a pane opens; status (`hidden`) is not seeded. */
export interface TerminalDeliveryOpenOptions {
  /**
   * The stream carries a many-pane selection, the pane stream's own 126 gate.
   * 126 applies only with it and 126 in the offer, so a client gets all of
   * 126 or none of it.
   */
  readonly manyPane?: boolean;
  readonly initialVisibility?: TerminalDeliveryVisibility;
  /**
   * #978: the base the client still holds from an earlier delivery of this
   * pane. Used only under 126, and only when it matches a base the hub kept.
   */
  readonly resume?: TerminalDeliveryResumeCursor;
}

/** #978: a client's acknowledged base for one pane, as `manyPane.resume` names it. */
export type TerminalDeliveryResumeCursor = Omit<PaneStreamResumeCursor, "pane">;

export interface TerminalDeliveryConnection {
  /** Local lifecycle notification; sink failure requires transport reconnection. */
  readonly closed: Promise<"closed" | "sink-failed">;
  readonly negotiation: TerminalDeliveryNegotiationResult;
  ack(ack: TerminalDeliveryAck): void;
  projectionReceipt?(receipt: TerminalProjectionReceipt): void;
  materialize?(request: TerminalProjectionMaterialize): void;
  nack(nack: TerminalDeliveryNack): void;
  /** Capability 122: older history rows for a client holding a partial history. */
  historyRequest?(request: TerminalDeliveryHistoryRequest): void;
  setVisibility(visibility: TerminalDeliveryVisibility): void;
  /**
   * The client typed into this pane: its deliveries go ahead of the
   * connection's other panes and never wait for their acknowledgements.
   */
  prioritize?(): void;
  /**
   * Capability 126 (#975): the socket's buffer pressure, for the whole
   * connection. `pause-warm` holds warm panes; `demote-warm` makes them
   * status panes.
   */
  pressure?(level: TerminalDeliveryPressure): void;
  /** Capability 126: false while the pane is warm or a status pane. */
  onScreen?(): boolean;
  close(): Promise<void>;
  /** #978: present only when the hub accepted the open's resume cursor. */
  readonly resumed?: { readonly revision: number; readonly hash: string };
  /**
   * Kitty graphics side channel, present only when the client offered
   * TERMINAL_GRAPHICS_CAPABILITY_VERSION. Delivery is independent of the
   * canonical FIFO: renderers resolve state against cells they already hold.
   */
  readonly graphics?: TerminalDeliveryGraphics;
}

export interface TerminalDeliveryGraphics {
  subscribe(listener: (state: TerminalGraphicsState) => void): () => void;
  image(digest: string): KittyImage | null;
}

interface NativeBackingLease {
  backing: VerifiedNativeSeedBacking | null;
  committed: boolean;
}

interface RevisionRecord {
  readonly nativeBacking: NativeBackingLease | null;
  readonly update: CanonicalTerminalReplicaUpdate;
  readonly state: TerminalReplicaState;
  readonly trace: SessionRuntimeTraceContext | null;
}

/**
 * #978: one state a 126 client may hold when its delivery ends: its
 * acknowledged base, or a delivery sent in full that it may have committed
 * without its ACK arriving.
 */
interface ResumeBase {
  /** The revision, without its native backing. */
  readonly record: RevisionRecord;
  /** Capability 122: the client's unloaded and loaded rows at this revision. */
  readonly historyUnloadedRows: number;
  readonly historyUnloadedDigest: string;
  readonly historyLoadedRows: number;
}

/** #978: the states a 126 delivery's client may hold, for one resume. */
interface ResumeCandidate {
  readonly paneId: string;
  readonly deliveryWorkspaceName: string;
  /** The negotiated representation; a resume must negotiate the same one. */
  readonly representation: string;
  /** The acknowledged base first, then each delivery sent in full, oldest first. */
  readonly bases: readonly ResumeBase[];
}

/** #978: a closed 126 delivery's resume candidate, kept for one resume. */
interface HeldBase extends ResumeCandidate {
  readonly bytes: number;
  readonly timer: SessionRuntimeTimer;
}

interface PendingCanonicalUpdate {
  readonly nativeBacking: NativeBackingLease | null;
  readonly cells: number;
  readonly update: CanonicalTerminalReplicaUpdate;
  readonly trace: SessionRuntimeTraceContext | null;
}

interface PaneState {
  /** Resolved when the source is first wanted: a status pane makes no owner. */
  owner: TerminalDeliverySourceOwner | null;
  source: TerminalReplicaSourceSubscription | null;
  /** A live client wants the source (always, before capability 126). */
  wanted: boolean;
  /** Bumped on every retain and release; a stale subscription retires itself. */
  sourceEpoch: number;
  /** Capability 126: graphics subscribers waiting for the pane's owner. */
  readonly ownerWaiters: Set<() => void>;
  start: Promise<void>;
  current: TerminalReplicaState | null;
  latest: RevisionRecord | null;
  readonly revisions: Map<number, RevisionRecord>;
  readonly raw: Map<number, Uint8Array>;
  rawBytes: number;
  rawFloorRevision: number;
  lastRawRevision: number;
  readonly pendingCanonical: PendingCanonicalUpdate[];
  /** The update the drain is reducing; a large seed is reduced across turns. */
  activeCanonical: CanonicalTerminalReplicaUpdate | null;
  activeNativeBacking: NativeBackingLease | null;
  pendingCanonicalCells: number;
  canonicalScheduled: boolean;
  readonly canonicalAbort: AbortController;
  canonicalYieldStartedAt: number;
  pendingDeliveryTrace: SessionRuntimeTraceContext | null;
}

export interface TerminalDeliverySourceOwner {
  subscribeSource(
    listener: (
      update: CanonicalTerminalReplicaUpdate,
      trace: SessionRuntimeTraceContext | null,
    ) => void,
    onRaw: (record: TerminalReplicaCommittedRaw) => void,
  ): Promise<TerminalReplicaSourceSubscription>;
  subscribeGraphics?(listener: (state: TerminalGraphicsState) => void): () => void;
  graphicsImage?(digest: string): KittyImage | null;
  /** Someone opens the pane or reads back in it: fetch rows still left in tmux. */
  wantHistory?(): void;
  /** True from a park until its reseed lands: the retained frame is old. */
  readonly stale?: boolean;
}

interface ClientState {
  readonly deliveryWorkspaceName: string;
  readonly key: string;
  readonly clientId: string;
  readonly diagnosticClientId: string;
  readonly diagnosticSurface: string;
  readonly diagnosticLaneId: string;
  readonly diagnosticRequestId: string;
  readonly paneId: string;
  readonly negotiated: Extract<TerminalDeliveryNegotiationResult, { accepted: true }>["negotiated"];
  readonly accept: (message: TerminalDeliveryServerMessage) => void | Promise<void>;
  visibility: TerminalDeliveryVisibility;
  baselineRevision: number;
  baselineHash: string | null;
  projectionBaseline: ProjectionBaseline | null;
  materializeRequested: boolean;
  lastProjectionReceipt: TerminalProjectionReceipt | null;
  lastMaterialize: TerminalProjectionMaterialize | null;
  reseedRequired: boolean;
  /**
   * Capability 122: history rows the client lacks at its baseline (oldest
   * first), and the rows it holds. Both zero for a complete-history client.
   */
  historyUnloadedRows: number;
  /** The digest of those unloaded rows, kept so updates cost O(trim). */
  historyUnloadedDigest: string;
  historyLoadedRows: number;
  /** Rows the client asked for and has not been sent; null when none. */
  pendingHistoryRows: number | null;
  /** Encoded bytes per row of the last history frame: sizes the next one. */
  historyBytesPerRow: number | null;
  /** New output went out since the request: the history frame goes next. */
  revisionSinceHistoryRequest: boolean;
  /** The oldest unacknowledged delivery; `pipelined` holds the ones sent after it. */
  inFlight: {
    envelope: DeliveryEnvelope;
    projection: ProjectionBaseline | null;
    /** Capability 122: the client's unloaded and loaded rows once this is acknowledged. */
    historyRows: {
      readonly unloaded: number;
      readonly digest: string;
      readonly loaded: number;
    } | null;
    deliveryOrdinal: number;
    bytes: Uint8Array;
    nextChunk: number;
    sentAt: number;
  } | null;
  /** Capability 124: the client takes patches behind unacknowledged ones. */
  readonly pipelining: boolean;
  /**
   * Patches sent after `inFlight`, oldest first, each based on the one before
   * (TERMINAL_DELIVERY_MAX_PIPELINED). ACKs settle `inFlight` first.
   */
  pipelined: DeliveryFlight[];
  /**
   * Transactions dropped unacknowledged (by a NACK of an earlier flight, or a
   * fault). The client may still ACK or NACK them; that feedback is inert.
   */
  droppedTransactions: Set<string>;
  latestRevision: number | null;
  encoding: PendingClientEncoding | null;
  scheduled: boolean;
  closed: boolean;
  lifecycleOpenRecorded: boolean;
  readonly resolveClosed: (reason: "closed" | "sink-failed") => void;
  readonly outgoing: Array<() => TerminalDeliveryServerMessage>;
  sending: boolean;
  retireAfterDrain: boolean;
  /** A capture capability failure is terminal before the fault sink drains. */
  captureUnavailable: boolean;
  lastAck: TerminalDeliveryAck | null;
  /** Delivery displaced by authoritative source close; its racing ACK is benign. */
  sourceClosedFlight: DeliveryEnvelope | null;
  backgroundTimer: SessionRuntimeTimer | null;
  /** Waiting for its connection's other panes to be acknowledged. */
  budgetHeld: boolean;
  /** When the current hold began (it ends by TERMINAL_DELIVERY_CONNECTION_HOLD_MS). */
  budgetHeldSince: number | null;
  budgetTimer: SessionRuntimeTimer | null;
  /** Capability 126 (#975): visible, warm (`background`) or status (`hidden`). */
  readonly manyPane: boolean;
  /** When the pane last turned warm; orders the connection's warm cap. */
  warmOrdinal: number;
}

type DeliveryFlight = NonNullable<ClientState["inFlight"]>;
type SeedEncodingOutcome = { readonly bytes: Uint8Array } | { readonly error: unknown };
interface PendingSeedEncoding {
  readonly key: string;
  readonly pane: PaneState;
  readonly abort: AbortController;
  readonly clients: Set<ClientState>;
  yieldStartedAt: number;
}
interface PendingClientEncoding {
  readonly job: PendingSeedEncoding;
  readonly target: RevisionRecord;
  readonly baselineRevision: number;
  readonly baselineHash: string | null;
  readonly reseedRequired: boolean;
  readonly historyUnloadedRows: number;
  readonly traceStarted: number;
}
class DeferredProjectionEncoding extends Error {
  constructor(readonly payload: TerminalProjectionPayload) {
    super("Deferred projection encoding");
  }
}
class DeferredSeedEncoding extends Error {
  constructor(
    readonly payload: TerminalSemanticDeliveryPayload,
    /** Capability 122: the history tail this seed carries, part of its encoding key. */
    readonly variant = "complete",
  ) {
    super("Deferred compact seed encoding");
  }
}

interface CachedRepresentation {
  readonly bytes: Uint8Array;
  readonly encoding?:
    | "semantic-v1"
    | "semantic-compact-v1"
    | "semantic-binary-v1"
    | "alternate-projection-binary-v1";
  readonly projection?: ProjectionBaseline;
  readonly projectionBaseRevision?: number | null;
  readonly frame: "seed" | "patch" | "tombstone" | "history";
  readonly canonicalEquivalent: boolean;
  readonly history: "complete" | "partial" | "truncated" | "not-applicable" | "deferred";
  /** Capability 122: what the client will lack and hold once this is acknowledged. */
  readonly historyUnloaded?: TerminalDeliveryHistoryCommitment;
  readonly historyRows?: {
    readonly unloaded: number;
    readonly digest: string;
    readonly loaded: number;
  };
  readonly representationHash?: string;
  /** Internal reachability metadata; never serialized onto the wire. */
  readonly cachePaneId?: string;
  readonly cacheBaseRevision?: number;
  readonly cacheTargetRevision?: number;
  readonly selectionObservation?: Readonly<{
    attemptedPatchBytes: number | null;
    attemptedSeedBytes: number | null;
    attemptedLegacyPatchBytes: number | null;
    attemptedLegacySeedBytes: number | null;
    attemptedLegacyPatchAtLeastBytes: number | null;
    attemptedLegacySeedAtLeastBytes: number | null;
    attemptedLegacyPatchSizeCapped: boolean;
    attemptedLegacySeedSizeCapped: boolean;
    attemptedCompactPatchBytes: number | null;
    attemptedCompactSeedBytes: number | null;
    selectedEncoding: "semantic-v1" | "semantic-compact-v1" | "semantic-binary-v1";
    selectionStatus:
      | "patch-preferred"
      | "seed-preferred"
      | "patch-fallback"
      | "legacy-patch-fallback"
      | "legacy-seed-fallback"
      | "direct-seed"
      | "direct-tombstone";
  }>;
}

type SemanticSelectionObservation = NonNullable<CachedRepresentation["selectionObservation"]>;

type ExactSemanticSelectionObservation = Pick<
  SemanticSelectionObservation,
  "attemptedPatchBytes" | "attemptedSeedBytes" | "selectionStatus"
>;

class ExactSemanticRepresentationSelectionError extends TerminalDeliveryStateTooLargeError {
  readonly selectionObservation: ExactSemanticSelectionObservation;

  constructor(bytes: number, selectionObservation: ExactSemanticSelectionObservation) {
    super(bytes);
    this.name = "ExactSemanticRepresentationSelectionError";
    this.selectionObservation = selectionObservation;
  }
}

class TerminalDeliveryRepresentationSelectionError extends TerminalDeliveryStateTooLargeError {
  readonly selectionObservation: SemanticSelectionObservation;
  readonly sizeCapped: boolean;
  readonly atLeastBytes: number | null;

  constructor(bytes: number, selectionObservation: SemanticSelectionObservation) {
    super(bytes);
    this.name = "TerminalDeliveryRepresentationSelectionError";
    this.selectionObservation = selectionObservation;
    this.atLeastBytes =
      selectionObservation.attemptedLegacyPatchAtLeastBytes ??
      selectionObservation.attemptedLegacySeedAtLeastBytes;
    this.sizeCapped = this.atLeastBytes !== null;
    if (this.atLeastBytes !== null)
      this.message = `Terminal delivery representation is at least ${this.atLeastBytes} bytes; maximum is ${TERMINAL_DELIVERY_MAX_REPRESENTATION_BYTES}`;
  }
}

class TerminalDeliveryPreaccountLimitError extends TerminalDeliveryStateTooLargeError {
  readonly atLeastBytes: number;
  readonly sizeCapped = true;

  constructor(atLeastBytes: number) {
    super(atLeastBytes);
    this.name = "TerminalDeliveryPreaccountLimitError";
    this.message = `Terminal delivery representation is at least ${atLeastBytes} bytes; maximum is ${TERMINAL_DELIVERY_MAX_REPRESENTATION_BYTES}`;
    this.atLeastBytes = atLeastBytes;
  }
}

/** One bounded, renderer-independent delivery coordinator per SessionRuntime. */
export class SessionRuntimeTerminalDeliveryHub {
  readonly #ownerForPane: (semanticPaneId: string) => TerminalDeliverySourceOwner;
  readonly #scheduler: SessionRuntimeScheduler;
  readonly #observability: SessionRuntimeObservability;
  readonly #panes = new Map<string, PaneState>();
  readonly #clients = new Map<string, ClientState>();
  /** Per connection: the pane it last typed into. */
  readonly #priority = new Map<string, string>();
  readonly #turn: DeliveryTurn;
  #sourceCloseFailures = 0;
  #pendingSourceCloses = 0;
  /** Synchronous reservations held while an async pane source is starting. */
  readonly #pendingClients = new Map<string, { clientId: string; paneId: string }>();
  readonly #cache = new Map<string, CachedRepresentation>();
  readonly #pendingEncodings = new Map<string, PendingSeedEncoding>();
  #cacheBytes = 0;
  #nativeBackingBytes = 0;
  #coalesced = 0;
  #reseeds = 0;
  #nacks = 0;
  #maxSlowClientMs = 0;
  #maxQueueDepth = 0;
  #deliveryOrdinal = 0;
  #deliveryLifecycleOrdinal = 0;
  #deliveryStatusOrdinal = 0;
  #warmOrdinal = 0;
  /** Capability 126: each connection's socket buffer pressure (#975). */
  readonly #pressure = new Map<string, TerminalDeliveryPressure>();
  /** #978: held bases by the delivery nonce they were acknowledged under. */
  readonly #resumeBases = new Map<string, HeldBase>();
  #resumeBaseBytes = 0;
  #closed = false;
  readonly #holdMs: number;
  readonly #congestedMs: number;

  constructor(
    readonly generation: SessionRuntimeGeneration,
    readonly workspaceName: string,
    ownerForPane: (semanticPaneId: string) => TerminalDeliverySourceOwner,
    options: {
      readonly scheduler?: SessionRuntimeScheduler;
      readonly observability?: SessionRuntimeObservability;
      /** Tests only: the longest a pane waits for its connection's bulk. */
      readonly connectionHoldMs?: number;
      /** Tests only: how long unacked bulk takes to count as congestion. */
      readonly connectionCongestedMs?: number;
    } = {},
  ) {
    this.#ownerForPane = ownerForPane;
    this.#holdMs = options.connectionHoldMs ?? TERMINAL_DELIVERY_CONNECTION_HOLD_MS;
    this.#congestedMs = options.connectionCongestedMs ?? TERMINAL_DELIVERY_CONNECTION_CONGESTED_MS;
    this.#scheduler = options.scheduler ?? SYSTEM_SESSION_RUNTIME_SCHEDULER;
    this.#turn = createDeliveryTurn(this.#scheduler);
    this.#observability = options.observability ?? DISABLED_SESSION_RUNTIME_OBSERVABILITY;
  }

  async open(
    clientId: string,
    semanticPaneId: string,
    offerInput: TerminalDeliveryOffer,
    accept: (message: TerminalDeliveryServerMessage) => void | Promise<void>,
    diagnosticIdentity: Readonly<{
      clientId: string;
      surface: string;
      laneId: string;
      requestId?: string;
    }> = Object.freeze({ clientId, surface: "direct", laneId: clientId }),
    deliveryWorkspaceName: string = this.workspaceName,
    options: TerminalDeliveryOpenOptions = {},
  ): Promise<TerminalDeliveryConnection> {
    if (this.#closed) throw new Error("Terminal delivery hub is closed");
    // Public delivery identity is independent of the exact native source session.
    const address = WorkspaceIdSchemaZ.parse(deliveryWorkspaceName);
    const offer = TerminalDeliveryOfferSchemaZ.parse(offerInput);
    // Capability 126 (#975): a pane may open warm or as a status pane. Only a
    // stream with a many-pane selection gets 126, as on the pane stream.
    const manyPane =
      options.manyPane === true &&
      offer.protocolVersions.includes(PANE_STREAM_MANY_PANE_CAPABILITY_VERSION);
    const initialVisibility = manyPane
      ? TerminalDeliveryVisibilitySchemaZ.parse(options.initialVisibility ?? "visible")
      : "visible";
    const negotiation = negotiateTerminalDelivery(
      offer,
      this.generation,
      this.#scheduler.createId(),
    );
    if (!negotiation.accepted) return rejectedConnection(negotiation);
    const key = cacheKey([clientId, semanticPaneId]);
    if (this.#clients.has(key) || this.#pendingClients.has(key))
      throw new TypeError("Terminal delivery already open for client/pane");
    const uniqueClients = new Set([
      ...[...this.#clients.values()].map((client) => client.clientId),
      ...[...this.#pendingClients.values()].map((pending) => pending.clientId),
    ]);
    if (!uniqueClients.has(clientId) && uniqueClients.size >= MAX_CLIENTS)
      throw new Error("Terminal delivery client limit reached");
    if (this.#clients.size + this.#pendingClients.size >= MAX_CONNECTIONS)
      throw new Error("Terminal delivery connection limit reached");

    // Reserve before the first await. Without this reservation, a burst of
    // concurrent opens can all pass the capacity precheck while ensurePane is
    // awaiting the source and oversubscribe the hub together afterwards.
    this.#pendingClients.set(key, { clientId, paneId: semanticPaneId });
    try {
      // A status pane is neither subscribed nor seeded until it is shown.
      let pane: PaneState;
      let tried = 0;
      do {
        if (tried++ === MAX_OPEN_PANES)
          throw new Error("Terminal pane kept ending while it was opened");
        pane =
          initialVisibility === "hidden"
            ? this.#paneFor(semanticPaneId)
            : await this.#ensurePane(semanticPaneId);
        // The pane may have ended just as its source started: open the next one.
      } while (this.#panes.get(semanticPaneId) !== pane && !this.#closed);
      if (this.#closed) throw new Error("Terminal delivery hub is closed");
      let resolveClosed!: (reason: "closed" | "sink-failed") => void;
      const closed = new Promise<"closed" | "sink-failed">((resolve) => {
        resolveClosed = resolve;
      });
      const client: ClientState = {
        deliveryWorkspaceName: address,
        key,
        clientId,
        diagnosticClientId: diagnosticIdentity.clientId,
        diagnosticSurface: diagnosticIdentity.surface,
        diagnosticLaneId: diagnosticIdentity.laneId,
        diagnosticRequestId: diagnosticIdentity.requestId ?? diagnosticIdentity.laneId,
        paneId: semanticPaneId,
        negotiated: negotiation.negotiated,
        accept,
        visibility: initialVisibility,
        baselineRevision: -1,
        baselineHash: null,
        projectionBaseline: null,
        materializeRequested: false,
        lastProjectionReceipt: null,
        lastMaterialize: null,
        reseedRequired: false,
        historyUnloadedRows: 0,
        historyUnloadedDigest: TERMINAL_HISTORY_EMPTY_DIGEST,
        historyLoadedRows: 0,
        pendingHistoryRows: null,
        historyBytesPerRow: null,
        revisionSinceHistoryRequest: false,
        inFlight: null,
        pipelining: offer.protocolVersions.includes(
          TERMINAL_DELIVERY_PIPELINING_CAPABILITY_VERSION,
        ),
        pipelined: [],
        droppedTransactions: new Set(),
        latestRevision: pane.latest?.update.revision ?? null,
        encoding: null,
        scheduled: false,
        closed: false,
        lifecycleOpenRecorded: false,
        resolveClosed,
        outgoing: [],
        sending: false,
        retireAfterDrain: false,
        captureUnavailable: false,
        lastAck: null,
        sourceClosedFlight: null,
        backgroundTimer: null,
        budgetHeld: false,
        budgetHeldSince: null,
        budgetTimer: null,
        manyPane,
        warmOrdinal: 0,
      };
      const resumption =
        manyPane && options.resume
          ? this.#resume(client, pane, options.resume, negotiation.negotiated)
          : null;
      const resumed = resumption?.resumed ?? null;
      this.#clients.set(key, client);
      this.#pendingClients.delete(key);
      // #978: the cursor's delivery was still open: the client left it.
      if (resumption?.retire) void this.#closeClient(resumption.retire).catch(() => undefined);
      if (initialVisibility === "background") this.#admitWarm(client);
      client.lifecycleOpenRecorded = this.#recordDeliveryLifecycle(client, pane, "open");
      this.#schedule(client);
      this.#recordDeliveryStatus(client, pane);
      this.#wantHistory(client);
      return {
        negotiation,
        closed,
        ack: (ack) => this.#ack(client, ack),
        projectionReceipt: (receipt) => this.#projectionReceipt(client, receipt),
        materialize: (request) => this.#materialize(client, request),
        nack: (nack) => this.#nack(client, nack),
        historyRequest: (request) => this.#historyRequest(client, request),
        prioritize: () => {
          if (client.closed) return;
          this.#priority.set(client.clientId, client.paneId);
          this.#releaseBudget(client.clientId);
          this.#turn.markEcho(client);
        },
        setVisibility: (visibilityInput) => {
          if (client.closed) return;
          if (client.manyPane) {
            this.#setManyPaneVisibility(
              client,
              TerminalDeliveryVisibilitySchemaZ.parse(visibilityInput),
            );
            return;
          }
          client.visibility = TerminalDeliveryVisibilitySchemaZ.parse(visibilityInput);
          if (client.visibility === "hidden" || client.visibility === "frozen")
            this.#cancelEncoding(client);
          if (client.visibility === "visible" || client.visibility === "background")
            this.#schedule(client);
          this.#wantHistory(client);
          this.#recordDeliveryStatus(client, this.#panes.get(client.paneId));
        },
        close: async () => this.#closeClient(client),
        ...(resumed ? { resumed } : {}),
        ...(manyPane
          ? {
              pressure: (level: TerminalDeliveryPressure) =>
                this.#setPressure(client.clientId, level),
              onScreen: () => client.visibility === "visible" || client.visibility === "frozen",
            }
          : {}),
        ...(offer.protocolVersions.includes(TERMINAL_GRAPHICS_CAPABILITY_VERSION)
          ? {
              graphics: manyPane
                ? this.#lazyGraphicsFor(semanticPaneId, client, closed)
                : this.#graphicsFor(semanticPaneId, client, closed),
            }
          : {}),
      };
    } catch (error) {
      if (!(error instanceof StockCaptureTabUnavailableError)) throw error;
      // Negotiation still settles this pane; no invented canonical seed is published.
      logDeliveryFault(
        { paneId: semanticPaneId, deliveryWorkspaceName: address },
        "source-closed",
        "capture-unavailable",
      );
      await accept({
        type: "terminal.delivery.fault",
        reason: "source-closed",
        message: error.message,
        deliveryNonce: negotiation.negotiated.deliveryNonce,
      });
      return {
        negotiation,
        closed: Promise.resolve("closed" as const),
        ack: () => {},
        nack: () => {},
        setVisibility: () => {},
        close: async () => {},
      };
    } finally {
      // Still opening: it failed, and may have been all that wanted the source.
      if (this.#pendingClients.delete(key)) await this.#leavePane(semanticPaneId);
    }
  }

  /**
   * Capability 126 (#975): graphics for a pane that may still be a status
   * pane. Its owner is looked up only once the pane's source is wanted, so a
   * status pane's graphics never create an owner.
   */
  #lazyGraphicsFor(
    semanticPaneId: string,
    client: ClientState,
    closed: Promise<unknown>,
  ): TerminalDeliveryGraphics {
    const ownerNow = () => {
      const pane = this.#panes.get(semanticPaneId);
      return pane?.wanted ? pane.owner : null;
    };
    return {
      subscribe: (listener) => {
        if (client.closed) return () => {};
        let unsubscribe: (() => void) | null = null;
        let ended = false;
        const attach = () => {
          const owner = ownerNow();
          if (ended || client.closed || unsubscribe || !owner?.subscribeGraphics) return;
          unsubscribe = owner.subscribeGraphics((state) => {
            if (!client.closed) listener(state);
          });
        };
        const pane = this.#panes.get(semanticPaneId);
        attach();
        if (!unsubscribe) pane?.ownerWaiters.add(attach);
        const end = () => {
          ended = true;
          pane?.ownerWaiters.delete(attach);
          unsubscribe?.();
        };
        void closed.then(end);
        return end;
      },
      image: (digest) => (client.closed ? null : (ownerNow()?.graphicsImage?.(digest) ?? null)),
    };
  }

  /**
   * #978: start a reopened 126 delivery at a state its client still holds:
   * the acknowledged base of the cursor's delivery, or a delivery sent to it
   * in full. A closed delivery's states are used once. A delivery still open
   * on the same pane gives its states and is retired: its client moved here.
   * A state applies only when pane, incarnation, revision, hash and the
   * negotiated representation all match, and the pane has not moved to
   * another incarnation; otherwise the client opens at baseline -1 and gets a
   * seed.
   */
  #resume(
    client: ClientState,
    pane: PaneState,
    cursor: TerminalDeliveryResumeCursor,
    negotiated: ClientState["negotiated"],
  ): {
    readonly resumed: { readonly revision: number; readonly hash: string } | null;
    readonly retire: ClientState | null;
  } {
    let candidate: ResumeCandidate | null = this.#resumeBases.get(cursor.deliveryNonce) ?? null;
    let retire: ClientState | null = null;
    if (candidate) this.#dropResumeBase(cursor.deliveryNonce);
    else {
      retire =
        [...this.#clients.values()].find(
          (other) =>
            !other.closed &&
            other.paneId === client.paneId &&
            other.negotiated.deliveryNonce === cursor.deliveryNonce,
        ) ?? null;
      if (retire) {
        candidate = this.#resumeCandidate(retire);
        // Retired, not closed: its states go to this client, not to a hold.
        retire.retireAfterDrain = true;
      }
    }
    const held = candidate?.bases.find(
      ({ record }) =>
        record.update.incarnation === cursor.incarnation &&
        record.update.revision === cursor.revision &&
        record.update.stateHash === cursor.hash,
    );
    if (!candidate || !held) return { resumed: null, retire };
    const base = held.record.update;
    const latest = pane.latest?.update;
    const existing = pane.revisions.get(base.revision)?.update;
    if (
      candidate.paneId !== client.paneId ||
      candidate.deliveryWorkspaceName !== client.deliveryWorkspaceName ||
      candidate.representation !== resumeRepresentation(negotiated) ||
      (latest && (latest.incarnation !== base.incarnation || latest.revision < base.revision)) ||
      (existing &&
        (existing.incarnation !== base.incarnation || existing.stateHash !== base.stateHash))
    )
      return { resumed: null, retire };
    if (!existing) pane.revisions.set(base.revision, held.record);
    client.baselineRevision = base.revision;
    client.baselineHash = base.stateHash;
    client.historyUnloadedRows = held.historyUnloadedRows;
    client.historyUnloadedDigest = held.historyUnloadedDigest;
    client.historyLoadedRows = held.historyLoadedRows;
    return { resumed: { revision: base.revision, hash: base.stateHash }, retire };
  }

  /**
   * #978: the states a 126 client may hold: its acknowledged base, then each
   * canonical delivery sent to it in full and not yet acknowledged, with the
   * history rows the client holds once it commits that delivery.
   */
  #resumeCandidate(client: ClientState): ResumeCandidate | null {
    if (
      this.#closed ||
      !client.manyPane ||
      client.reseedRequired ||
      client.retireAfterDrain ||
      client.captureUnavailable
    )
      return null;
    const pane = this.#panes.get(client.paneId);
    if (!pane) return null;
    const bases: ResumeBase[] = [];
    let rows = {
      unloaded: client.historyUnloadedRows,
      digest: client.historyUnloadedDigest,
      loaded: client.historyLoadedRows,
    };
    const add = (revision: number, hash: string | null) => {
      const record = pane.revisions.get(revision);
      if (!record?.state.snapshot || record.update.stateHash !== hash) return;
      bases.push({
        // The live pane keeps its own native backing; a held base needs none.
        record: { ...record, nativeBacking: null },
        historyUnloadedRows: rows.unloaded,
        historyUnloadedDigest: rows.digest,
        historyLoadedRows: rows.loaded,
      });
    };
    if (client.baselineRevision >= 0) add(client.baselineRevision, client.baselineHash);
    for (const flight of client.inFlight ? [client.inFlight, ...client.pipelined] : []) {
      const envelope = flight.envelope;
      // A delivery not sent in full was never committed; nor was any after it.
      if (envelope.type !== "terminal.delivery" || flight.nextChunk !== envelope.chunkCount) break;
      if (flight.historyRows) rows = flight.historyRows;
      add(envelope.canonicalRevision, envelope.canonicalStateHash);
    }
    return bases.length > 0
      ? {
          paneId: client.paneId,
          deliveryWorkspaceName: client.deliveryWorkspaceName,
          representation: resumeRepresentation(client.negotiated),
          bases,
        }
      : null;
  }

  /** #978: keep a closing 126 client's resume candidate for one resume. */
  #holdResumeBase(client: ClientState): void {
    const candidate = this.#resumeCandidate(client);
    if (!candidate) return;
    // Successive states share their history rows: count the largest history
    // once and every screen. An estimate, as the per-cell cost is.
    let history = 0;
    let screens = 0;
    for (const { record } of candidate.bases) {
      const snapshot = record.state.snapshot!;
      history = Math.max(history, snapshot.cols * snapshot.history.length);
      screens += snapshot.cols * snapshot.grid.length;
    }
    const bytes = (history + screens) * TERMINAL_DELIVERY_RESUME_BYTES_PER_CELL;
    if (bytes > TERMINAL_DELIVERY_MAX_RESUME_BYTES) return;
    while (
      this.#resumeBases.size >= TERMINAL_DELIVERY_MAX_RESUME_BASES ||
      (this.#resumeBases.size > 0 &&
        this.#resumeBaseBytes + bytes > TERMINAL_DELIVERY_MAX_RESUME_BYTES)
    )
      this.#dropResumeBase(this.#resumeBases.keys().next().value!);
    const nonce = client.negotiated.deliveryNonce;
    const held: HeldBase = {
      ...candidate,
      bytes,
      timer: this.#scheduler.timer(() => {
        if (this.#resumeBases.get(nonce) === held) this.#dropResumeBase(nonce);
      }, TERMINAL_DELIVERY_RESUME_HOLD_MS),
    };
    this.#resumeBases.set(nonce, held);
    this.#resumeBaseBytes += bytes;
  }

  #dropResumeBase(nonce: string): void {
    const held = this.#resumeBases.get(nonce);
    if (!held) return;
    held.timer.cancel();
    this.#resumeBases.delete(nonce);
    this.#resumeBaseBytes -= held.bytes;
  }

  /** Capability 126: a status client is the only kind that does not want its source. */
  #live(client: ClientState): boolean {
    return !client.closed && (!client.manyPane || client.visibility !== "hidden");
  }

  #setManyPaneVisibility(client: ClientState, visibility: TerminalDeliveryVisibility): void {
    const wasWarm = client.visibility === "background";
    client.visibility = visibility;
    if (visibility === "background" && !wasWarm) this.#admitWarm(client);
    if (visibility !== "background") {
      client.backgroundTimer?.cancel();
      client.backgroundTimer = null;
    }
    if (visibility === "hidden" || visibility === "frozen") this.#cancelEncoding(client);
    this.#syncSource(client.paneId);
    if (visibility === "visible" || visibility === "background") this.#schedule(client);
    this.#wantHistory(client);
    this.#recordDeliveryStatus(client, this.#panes.get(client.paneId));
  }

  /**
   * A connection keeps at most TERMINAL_DELIVERY_MAX_WARM_PANES warm panes;
   * a newer warm pane makes the oldest a status pane.
   */
  #admitWarm(client: ClientState): void {
    client.warmOrdinal = ++this.#warmOrdinal;
    const warm = [...this.#clients.values()]
      .filter(
        (other) =>
          other.clientId === client.clientId &&
          other.manyPane &&
          !other.closed &&
          other.visibility === "background",
      )
      .sort((left, right) => left.warmOrdinal - right.warmOrdinal);
    for (const old of warm.slice(0, Math.max(0, warm.length - TERMINAL_DELIVERY_MAX_WARM_PANES)))
      this.#setManyPaneVisibility(old, "hidden");
  }

  #setPressure(clientId: string, level: TerminalDeliveryPressure): void {
    const previous = this.#pressure.get(clientId) ?? "clear";
    if (level === "clear") this.#pressure.delete(clientId);
    else this.#pressure.set(clientId, level);
    if (level === previous) return;
    for (const client of [...this.#clients.values()]) {
      if (client.clientId !== clientId || !client.manyPane || client.closed) continue;
      if (client.visibility !== "background") continue;
      if (level === "demote-warm") this.#setManyPaneVisibility(client, "hidden");
      else if (level === "pause-warm") {
        client.backgroundTimer?.cancel();
        client.backgroundTimer = null;
      } else this.#schedule(client);
    }
  }

  /** A client that is still opening waits for the pane's source. */
  #opening(semanticPaneId: string): boolean {
    return [...this.#pendingClients.values()].some(({ paneId }) => paneId === semanticPaneId);
  }

  /**
   * Subscribe or release a pane's source as its clients come and go on screen.
   *
   * A client is opening (in #pendingClients, waiting for the source), open and
   * live, open and hidden, or retired (closed). A pane's source is unwanted,
   * starting (`wanted`, no `source`), or running. The rule: it is wanted while
   * a client is opening or live, and only then. Whatever changes a client's
   * state calls this, or #leavePane, which does.
   */
  #syncSource(semanticPaneId: string): void {
    const pane = this.#panes.get(semanticPaneId);
    if (!pane || this.#closed) return;
    const live =
      this.#opening(semanticPaneId) ||
      [...this.#clients.values()].some(
        (client) => client.paneId === semanticPaneId && this.#live(client),
      );
    if (live && !pane.wanted) this.#retain(semanticPaneId, pane).catch(() => undefined);
    else if (!live && pane.wanted) this.#release(pane);
  }

  /** Stop listening to the source; with no other listener its owner parks. */
  #release(pane: PaneState): void {
    pane.wanted = false;
    pane.sourceEpoch += 1;
    const source = pane.source;
    pane.source = null;
    this.#clearPendingNativeBacking(pane);
    pane.pendingCanonical.length = 0;
    pane.pendingCanonicalCells = 0;
    if (source) void this.#closeSource(source).catch(() => undefined);
  }

  /** Capability 126: past 8 MiB buffered a connection's warm panes wait. */
  #warmPaused(client: ClientState): boolean {
    return (
      client.manyPane &&
      client.visibility === "background" &&
      (this.#pressure.get(client.clientId) ?? "clear") !== "clear"
    );
  }

  /** Hold a 126 delivery while its owner serves a frame from before its park. */
  #staleHold(client: ClientState): boolean {
    return client.manyPane && this.#panes.get(client.paneId)?.owner?.stale === true;
  }

  #graphicsFor(
    semanticPaneId: string,
    client: ClientState,
    closed: Promise<unknown>,
  ): TerminalDeliveryGraphics {
    const owner = this.#ownerForPane(semanticPaneId);
    return {
      subscribe: (listener) => {
        if (client.closed || !owner.subscribeGraphics) return () => {};
        const unsubscribe = owner.subscribeGraphics((state) => {
          if (!client.closed) listener(state);
        });
        void closed.then(unsubscribe);
        return unsubscribe;
      },
      image: (digest) => (client.closed ? null : (owner.graphicsImage?.(digest) ?? null)),
    };
  }

  /** Retire only this pane's delivery owners before its canonical owner is disposed. */
  failPaneCapture(semanticPaneId: string, error: StockCaptureTabUnavailableError): void {
    for (const client of this.#clients.values())
      if (client.paneId === semanticPaneId && !client.closed && !client.captureUnavailable) {
        client.captureUnavailable = true;
        this.#fault(client, "source-closed", error.message);
      }
  }

  retainedNativeBacking(
    paneId: string,
    expected: NativeBackingIdentity,
  ): RetainedNativeBackingResult | null {
    const pane = this.#panes.get(paneId);
    const record = pane?.revisions.get(expected.revision);
    const lease = record?.nativeBacking;
    const backing = lease?.backing;
    if (
      this.#closed ||
      !pane ||
      !record ||
      !backing ||
      expected.generation !== this.generation ||
      record.update.incarnation !== expected.incarnation ||
      record.update.stateHash !== expected.stateHash
    )
      return null;
    return {
      status: "retained",
      encodeBody: (prefix) => {
        const encoded = lease.backing?.encoded;
        if (!encoded) throw new Error("Native backing revision was retired");
        const body = new Uint8Array(prefix.byteLength + encoded.byteLength);
        body.set(prefix);
        body.set(encoded, prefix.byteLength);
        return body;
      },
      authority: {
        generation: this.generation,
        workspaceName: this.workspaceName,
        semanticPaneId: paneId,
        incarnation: expected.incarnation,
        revision: expected.revision,
        stateHash: expected.stateHash,
      },
      isCurrent: () =>
        !this.#closed &&
        this.#panes.get(paneId) === pane &&
        pane.revisions.get(expected.revision) === record &&
        lease.backing !== null,
    };
  }

  #releaseNativeBacking(lease: NativeBackingLease | null | undefined): void {
    if (!lease?.backing) return;
    this.#nativeBackingBytes -= lease.backing.chargedBytes;
    lease.backing = null;
  }

  #clearPendingNativeBacking(pane: PaneState): void {
    for (const pending of pane.pendingCanonical) this.#releaseNativeBacking(pending.nativeBacking);
    if (!pane.activeNativeBacking?.committed) this.#releaseNativeBacking(pane.activeNativeBacking);
  }

  #clearRetainedNativeBacking(pane: PaneState): void {
    for (const record of pane.revisions.values()) this.#releaseNativeBacking(record.nativeBacking);
  }

  metrics(): TerminalDeliveryMetrics {
    const now = this.#scheduler.nowMs();
    const currentSlow = [...this.#clients.values()].reduce(
      (max, client) => Math.max(max, client.inFlight ? now - client.inFlight.sentAt : 0),
      0,
    );
    return Object.freeze({
      clients: new Set([...this.#clients.values()].map((client) => client.clientId)).size,
      connections: this.#clients.size,
      sourceSubscriptions: [...this.#panes.values()].filter((pane) => pane.source !== null).length,
      pendingSourceSubscriptions: [...this.#panes.values()].filter(
        (pane) => pane.wanted && pane.source === null,
      ).length,
      pendingClients: this.#pendingClients.size,
      sourceCloseFailures: this.#sourceCloseFailures,
      pendingSourceCloses: this.#pendingSourceCloses,
      inFlight: [...this.#clients.values()].filter((client) => client.inFlight).length,
      latestPointers: [...this.#clients.values()].filter((client) => client.latestRevision !== null)
        .length,
      coalesced: this.#coalesced,
      reseeds: this.#reseeds,
      nacks: this.#nacks,
      canonicalRevisions: [...this.#panes.values()].reduce(
        (sum, pane) => sum + pane.revisions.size,
        0,
      ),
      nativeBackingBytes: this.#nativeBackingBytes,
      representationCacheBytes: this.#cacheBytes,
      rawJournalBytes: [...this.#panes.values()].reduce((sum, pane) => sum + pane.rawBytes, 0),
      maxSlowClientMs: Math.max(this.#maxSlowClientMs, currentSlow),
      queueDepth: [...this.#clients.values()].reduce(
        (sum, client) => sum + client.outgoing.length,
        0,
      ),
      maxQueueDepth: this.#maxQueueDepth,
      inFlightBytes: [...this.#clients.values()].reduce(
        (sum, client) => sum + this.#unackedBytes(client),
        0,
      ),
      resumeBases: this.#resumeBases.size,
      resumeBaseBytes: this.#resumeBaseBytes,
    });
  }

  convergenceSnapshot(): TerminalDeliveryConvergenceSnapshot {
    return Object.freeze({
      panes: Object.freeze(
        [...this.#panes.entries()].flatMap(([semanticPaneId, pane]) =>
          pane.latest
            ? [
                Object.freeze({
                  semanticPaneId,
                  incarnation: pane.latest.update.incarnation,
                  revision: pane.latest.update.revision,
                  stateHash: pane.latest.update.stateHash,
                }),
              ]
            : [],
        ),
      ),
      clients: Object.freeze(
        [...this.#clients.values()].map((client) =>
          Object.freeze({
            clientId: client.clientId,
            semanticPaneId: client.paneId,
            visibility: client.visibility,
            baselineRevision: client.baselineRevision,
            baselineHash: client.baselineHash,
            inFlightRevision: client.inFlight?.envelope.canonicalRevision ?? null,
            latestRevision: client.latestRevision,
            queueDepth: client.outgoing.length,
          }),
        ),
      ),
    });
  }

  async resetForSessionRestart(): Promise<void> {
    for (const client of this.#clients.values()) {
      this.#cancelEncoding(client);
      client.outgoing.length = 0;
      client.inFlight = null;
      client.pipelined.length = 0;
      client.budgetHeld = false;
      logDeliveryFault(client, "source-closed", "source-restarted");
      this.#enqueue(client, {
        type: "terminal.delivery.fault",
        reason: "source-closed",
        message: "Terminal source restarted",
        deliveryNonce: client.negotiated.deliveryNonce,
      });
      client.retireAfterDrain = true;
    }
    for (const nonce of [...this.#resumeBases.keys()]) this.#dropResumeBase(nonce);
    const panes = [...this.#panes.values()];
    this.#panes.clear();
    for (const pane of panes) {
      this.#clearRetainedNativeBacking(pane);
      pane.canonicalAbort.abort();
      this.#clearPendingNativeBacking(pane);
      pane.pendingCanonical.length = 0;
      pane.pendingCanonicalCells = 0;
      pane.canonicalScheduled = false;
    }
    await Promise.allSettled(panes.map((pane) => pane.source && this.#closeSource(pane.source)));
    this.#clearCache();
  }

  async #closeSource(source: TerminalReplicaSourceSubscription): Promise<void> {
    this.#pendingSourceCloses += 1;
    try {
      await source.close();
    } catch (error) {
      this.#sourceCloseFailures += 1;
      throw error;
    } finally {
      this.#pendingSourceCloses -= 1;
    }
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    await this.resetForSessionRestart();
    await Promise.allSettled(
      [...this.#clients.values()].map((client) => this.#closeClient(client)),
    );
  }

  async #ensurePane(semanticPaneId: string): Promise<PaneState> {
    const pane = this.#paneFor(semanticPaneId);
    await this.#retain(semanticPaneId, pane);
    return pane;
  }

  /** The pane's delivery state, made without an owner or a source. */
  #paneFor(semanticPaneId: string): PaneState {
    const existing = this.#panes.get(semanticPaneId);
    if (existing) return existing;
    if (this.#panes.size >= MAX_PANES) throw new Error("Terminal delivery pane limit reached");
    const pane: PaneState = {
      owner: null,
      source: null,
      wanted: false,
      sourceEpoch: 0,
      ownerWaiters: new Set(),
      start: Promise.resolve(),
      current: null,
      latest: null,
      revisions: new Map(),
      raw: new Map(),
      rawBytes: 0,
      rawFloorRevision: 0,
      lastRawRevision: -1,
      pendingCanonical: [],
      activeCanonical: null,
      activeNativeBacking: null,
      pendingCanonicalCells: 0,
      canonicalScheduled: false,
      canonicalAbort: new AbortController(),
      canonicalYieldStartedAt: -Infinity,
      pendingDeliveryTrace: null,
    };
    this.#panes.set(semanticPaneId, pane);
    return pane;
  }

  /** Subscribe the pane's source once; later callers wait for the same start. */
  #retain(semanticPaneId: string, pane: PaneState): Promise<void> {
    if (pane.wanted) return pane.start;
    pane.wanted = true;
    const epoch = ++pane.sourceEpoch;
    const owner = this.#ownerForPane(semanticPaneId);
    pane.owner = owner;
    for (const waiter of [...pane.ownerWaiters]) waiter();
    const current = () => this.#panes.get(semanticPaneId) === pane && pane.sourceEpoch === epoch;
    pane.start = owner
      .subscribeSource(
        (update, trace) => {
          if (current()) this.#observeCanonical(semanticPaneId, update, trace);
          else if (update.type === "terminal.seed") takeNativeSeedBacking(update.snapshot);
        },
        (record) => {
          if (current()) this.#observeRaw(semanticPaneId, record);
        },
      )
      .then(async (source) => {
        if (
          this.#closed ||
          this.#panes.get(semanticPaneId) !== pane ||
          pane?.canonicalAbort.signal.aborted
        ) {
          await this.#closeSource(source);
          throw new Error("Terminal delivery source retired during startup");
        }
        // Released while starting (capability 126): retire this subscription.
        if (pane.sourceEpoch !== epoch) {
          await this.#closeSource(source).catch(() => undefined);
          return;
        }
        pane.source = source;
      })
      .catch((error) => {
        if (this.#panes.get(semanticPaneId) === pane && pane.sourceEpoch === epoch) {
          this.#panes.delete(semanticPaneId);
          this.#clearPendingNativeBacking(pane);
          this.#clearRetainedNativeBacking(pane);
          // The opening clients get the error; these waited for the same start.
          for (const client of [...this.#clients.values()])
            if (client.paneId === semanticPaneId && !client.closed)
              this.#fault(
                client,
                "source-closed",
                error instanceof Error ? error.message : "Terminal source did not open",
              );
        }
        throw error;
      });
    return pane.start;
  }

  #observeCanonical(
    semanticPaneId: string,
    update: CanonicalTerminalReplicaUpdate,
    trace: SessionRuntimeTraceContext | null,
  ): void {
    // Consume even rejected source updates; an uncharged handoff must not
    // linger behind a still-reachable canonical snapshot.
    let backing =
      update.type === "terminal.seed" ? takeNativeSeedBacking(update.snapshot) : undefined;
    const pane = this.#panes.get(semanticPaneId);
    if (!pane || pane.canonicalAbort.signal.aborted || this.#closed) return;
    if (
      update.workspaceName !== this.workspaceName ||
      update.semanticPaneId !== semanticPaneId ||
      update.generation !== this.generation
    )
      return;
    let cells = canonicalUpdateCellCost(update);
    // A single authoritative state retains its existing representation limits
    // (including legacy fallback); this budget limits additional queued work.
    if (
      !Number.isSafeInteger(cells) ||
      cells < 0 ||
      pane.pendingCanonical.length >= MAX_CANONICAL_REVISIONS
    )
      return this.#faultPendingBudget(semanticPaneId, pane);
    if (
      pane.pendingCanonical.length > 0 &&
      update.type !== "terminal.tombstone" &&
      cells > MAX_PENDING_CANONICAL_CELLS - pane.pendingCanonicalCells
    ) {
      // #993: over the budget, the queue and this update become one update of
      // the newest state, so a flooding pane holds one state, not a backlog.
      // Like any single state it may pass the budget: a full history of a wide
      // pane does, and the source's history cap bounds it.
      const merged = mergeCanonicalUpdates(this.#pendingCanonicalBase(pane), [
        ...pane.pendingCanonical.map((pending) => pending.update),
        update,
      ]);
      if (!merged) return this.#faultPendingBudget(semanticPaneId, pane);
      // Publishing them in order would leave the newest trace to deliver.
      let queuedTrace: SessionRuntimeTraceContext | null = null;
      for (const pending of pane.pendingCanonical) {
        this.#releaseNativeBacking(pending.nativeBacking);
        queuedTrace = pending.trace ?? queuedTrace;
      }
      trace ??= queuedTrace;
      pane.pendingCanonical.length = 0;
      pane.pendingCanonicalCells = 0;
      if (merged !== update) {
        update = merged;
        backing = undefined;
        cells = canonicalUpdateCellCost(merged);
      }
    }
    const nativeBacking: NativeBackingLease | null =
      backing &&
      backing.chargedBytes <= MAX_RETAINED_NATIVE_BACKING_BYTES - this.#nativeBackingBytes
        ? { backing, committed: false }
        : null;
    if (nativeBacking) this.#nativeBackingBytes += backing!.chargedBytes;
    pane.pendingCanonical.push({ update, trace, cells, nativeBacking });
    pane.pendingCanonicalCells += cells;
    if (pane.canonicalScheduled) return;
    pane.canonicalScheduled = true;
    this.#scheduler.microtask(() => {
      void this.#drainCanonical(semanticPaneId, pane);
    });
  }

  #faultPendingBudget(semanticPaneId: string, pane: PaneState): void {
    this.#endPane(semanticPaneId, pane);
    for (const client of this.#clients.values())
      if (client.paneId === semanticPaneId && !client.closed)
        this.#fault(
          client,
          "state-too-large",
          "Terminal source exceeded the pending update budget; reopen for a fresh snapshot",
        );
  }

  /** A pane whose state is lost. Its clients are faulted; one that opens now gets a new pane. */
  #endPane(semanticPaneId: string, pane: PaneState): void {
    pane.canonicalAbort.abort();
    this.#release(pane);
    this.#clearRetainedNativeBacking(pane);
    this.#panes.delete(semanticPaneId);
    this.#clearCache();
  }

  /** The state the first queued patch applies to: a seed in reduction, else the published one. */
  #pendingCanonicalBase(pane: PaneState): CanonicalMergeBase | null {
    const active = pane.activeCanonical;
    if (active) return active.type === "terminal.seed" ? active : null;
    const current = pane.current;
    return current?.snapshot ? { ...current, snapshot: current.snapshot } : null;
  }

  async #drainCanonical(semanticPaneId: string, pane: PaneState): Promise<void> {
    try {
      while (
        !this.#closed &&
        this.#panes.get(semanticPaneId) === pane &&
        !pane.canonicalAbort.signal.aborted
      ) {
        const pending = pane.pendingCanonical.shift();
        if (!pending) break;
        pane.pendingCanonicalCells -= pending.cells;
        pane.activeCanonical = pending.update;
        pane.activeNativeBacking = pending.nativeBacking;
        try {
          const work = this.#applyCanonical(
            semanticPaneId,
            pane,
            pending.update,
            pending.trace,
            pending.nativeBacking,
          );
          // Keep the ordinary update burst synchronous; only large seeds yield.
          if (work) await work;
        } finally {
          if (!pending.nativeBacking?.committed) this.#releaseNativeBacking(pending.nativeBacking);
          pane.activeCanonical = null;
          pane.activeNativeBacking = null;
        }
      }
    } catch {
      if (!pane.canonicalAbort.signal.aborted && this.#panes.get(semanticPaneId) === pane) {
        this.#endPane(semanticPaneId, pane);
        for (const client of this.#clients.values())
          if (client.paneId === semanticPaneId && !client.closed)
            this.#faultPane(client, "Terminal source update could not be validated");
      }
    } finally {
      pane.canonicalScheduled = false;
    }
  }

  #yieldCanonical(pane: PaneState): Promise<void> {
    // Core checkpoints are finer than an event-loop turn. Preserve cancellation
    // checks there without paying a timer tick for every 256 cells.
    if (this.#scheduler.nowMs() - pane.canonicalYieldStartedAt < 2) return Promise.resolve();
    return new Promise((resolve) => {
      let timer: SessionRuntimeTimer | undefined;
      const finish = () => {
        timer?.cancel();
        pane.canonicalYieldStartedAt = this.#scheduler.nowMs();
        pane.canonicalAbort.signal.removeEventListener("abort", finish);
        resolve();
      };
      pane.canonicalAbort.signal.addEventListener("abort", finish, { once: true });
      if (pane.canonicalAbort.signal.aborted) finish();
      else
        timer = this.#scheduler.yieldTask
          ? this.#scheduler.yieldTask(finish)
          : this.#scheduler.timer(finish, 0);
    });
  }

  #applyCanonical(
    semanticPaneId: string,
    pane: PaneState,
    update: CanonicalTerminalReplicaUpdate,
    trace: SessionRuntimeTraceContext | null,
    nativeBacking: NativeBackingLease | null,
  ): void | Promise<void> {
    if (
      update.workspaceName !== this.workspaceName ||
      update.semanticPaneId !== semanticPaneId ||
      update.generation !== this.generation
    )
      return;
    if (terminalReplicaUpdateNeedsCooperativeReduction(update)) {
      const baseline = pane.current;
      pane.canonicalYieldStartedAt = -Infinity;
      return applyTerminalReplicaUpdateCooperatively(baseline, update, {
        yieldControl: () => this.#yieldCanonical(pane),
        signal: pane.canonicalAbort.signal,
      }).then((result) => {
        if (
          this.#closed ||
          pane.canonicalAbort.signal.aborted ||
          this.#panes.get(semanticPaneId) !== pane ||
          pane.current !== baseline
        )
          return;
        this.#publishCanonical(semanticPaneId, pane, update, trace, result, nativeBacking);
      });
    }
    this.#publishCanonical(
      semanticPaneId,
      pane,
      update,
      trace,
      applyTerminalReplicaUpdate(pane.current, update),
      nativeBacking,
    );
  }

  #publishCanonical(
    semanticPaneId: string,
    pane: PaneState,
    update: CanonicalTerminalReplicaUpdate,
    trace: SessionRuntimeTraceContext | null,
    result: ReturnType<typeof applyTerminalReplicaUpdate>,
    nativeBacking: NativeBackingLease | null,
  ): void {
    if (result.status !== "applied" && result.status !== "idempotent") return;
    pane.current = result.state;
    if (trace) pane.pendingDeliveryTrace = trace;
    const previous = pane.revisions.get(update.revision);
    // Idempotent replay may not carry a new handoff; preserve the existing lease.
    const retained = nativeBacking ?? previous?.nativeBacking ?? null;
    if (previous?.nativeBacking !== retained) this.#releaseNativeBacking(previous?.nativeBacking);
    if (retained) retained.committed = true;
    const record = {
      update,
      state: result.state,
      trace: pane.pendingDeliveryTrace,
      nativeBacking: retained,
    };
    pane.latest = record;
    pane.revisions.set(update.revision, record);
    this.#pruneCanonicalRevisions(semanticPaneId);
    // The pane is still there: only its owner is replaced (its output broke the
    // terminal model). A 126 client reopens the pane alone, once it is gone here.
    const ownerRestarted =
      update.type === "terminal.tombstone" && update.tombstone.reason === "session-restarted";
    for (const client of this.#clients.values()) {
      if (client.paneId !== semanticPaneId || client.closed || client.captureUnavailable) continue;
      if (ownerRestarted && client.manyPane) continue;
      if (!client.lifecycleOpenRecorded)
        client.lifecycleOpenRecorded = this.#recordDeliveryLifecycle(client, pane, "open");
      if (
        update.type === "terminal.tombstone" &&
        (client.inFlight !== null ||
          client.encoding !== null ||
          client.visibility !== "visible" ||
          client.projectionBaseline !== null)
      ) {
        this.#fault(client, "source-closed", "Terminal source closed before final state delivery");
        continue;
      }
      if (client.encoding && client.encoding.target.update.incarnation !== update.incarnation)
        this.#cancelEncoding(client);
      if (client.latestRevision !== null && client.latestRevision !== update.revision)
        this.#coalesced += 1;
      client.latestRevision = update.revision;
      this.#schedule(client);
    }
    if (update.type === "terminal.tombstone") {
      pane.canonicalAbort.abort();
      this.#clearPendingNativeBacking(pane);
      pane.pendingCanonical.length = 0;
      pane.pendingCanonicalCells = 0;
      this.#scheduler.timer(() => {
        const current = this.#panes.get(semanticPaneId) === pane;
        if (!current) return;
        this.#panes.delete(semanticPaneId);
        // Read now: a client may have finished opening since.
        if (ownerRestarted)
          for (const client of this.#clients.values())
            if (client.paneId === semanticPaneId && client.manyPane && !client.closed)
              this.#faultPane(client, "Terminal source restarted");
        this.#clearRetainedNativeBacking(pane);
        this.#clearPendingNativeBacking(pane);
        pane.pendingCanonical.length = 0;
        pane.pendingCanonicalCells = 0;
        pane.canonicalScheduled = false;
        void (pane.source && this.#closeSource(pane.source).catch(() => undefined));
        this.#clearCache();
      }, 0);
    }
  }

  #observeRaw(semanticPaneId: string, record: TerminalReplicaCommittedRaw): void {
    const pane = this.#panes.get(semanticPaneId);
    if (!pane || pane.canonicalAbort.signal.aborted) return;
    if (record.revision <= pane.lastRawRevision) return;
    if (
      record.baseRevision === record.revision ||
      record.baseRevision !== record.revision - 1 ||
      (pane.lastRawRevision >= 0 && record.baseRevision !== pane.lastRawRevision)
    ) {
      pane.raw.clear();
      pane.rawBytes = 0;
      pane.rawFloorRevision = Math.max(pane.rawFloorRevision, record.revision + 1);
      pane.lastRawRevision = record.revision;
      return;
    }
    if (!record.contiguous || record.bytes.byteLength > MAX_RAW_JOURNAL_BYTES) {
      pane.raw.clear();
      pane.rawBytes = 0;
      pane.rawFloorRevision = Math.max(pane.rawFloorRevision, record.revision + 1);
      pane.lastRawRevision = record.revision;
      return;
    }
    pane.raw.set(record.revision, record.bytes);
    pane.lastRawRevision = record.revision;
    pane.rawBytes += record.bytes.byteLength;
    while (pane.rawBytes > MAX_RAW_JOURNAL_BYTES || pane.raw.size > MAX_CANONICAL_REVISIONS) {
      const first = pane.raw.entries().next().value as [number, Uint8Array] | undefined;
      if (!first) break;
      pane.raw.delete(first[0]);
      pane.rawBytes -= first[1].byteLength;
      pane.rawFloorRevision = Math.max(pane.rawFloorRevision, first[0] + 1);
    }
  }

  #overBudget(client: ClientState): boolean {
    if (this.#priority.get(client.clientId) === client.paneId) return false;
    if (
      client.budgetHeldSince !== null &&
      this.#scheduler.nowMs() - client.budgetHeldSince >= this.#holdMs
    )
      return false;
    const now = this.#scheduler.nowMs();
    let bytes = 0;
    let oldest = now;
    for (const other of this.#clients.values())
      if (other !== client && other.clientId === client.clientId && other.inFlight) {
        bytes += this.#unackedBytes(other);
        oldest = Math.min(oldest, other.inFlight.sentAt);
      }
    return bytes >= TERMINAL_DELIVERY_CONNECTION_UNACKED_BYTES && now - oldest >= this.#congestedMs;
  }

  /** A pane's delivery settled or left: held panes of its connection try again, typed-into pane first. */
  #releaseBudget(clientId: string): void {
    const held = [...this.#clients.values()].filter(
      (other) => other.clientId === clientId && other.budgetHeld,
    );
    const priority = this.#priority.get(clientId);
    held.sort((a, b) => Number(b.paneId === priority) - Number(a.paneId === priority));
    for (const other of held) {
      other.budgetHeld = false;
      this.#schedule(other);
    }
  }

  /** Bytes the client has not acknowledged: every flight, pipelined ones included. */
  #unackedBytes(client: ClientState): number {
    let bytes = client.inFlight?.envelope.representationBytes ?? 0;
    for (const flight of client.pipelined) bytes += flight.envelope.representationBytes;
    return bytes;
  }

  /** The revision the client holds once every flight applies (its ACKed baseline if none). */
  #sentRevision(client: ClientState): number {
    const newest = client.pipelined.at(-1) ?? client.inFlight;
    return newest?.envelope.type === "terminal.delivery" && newest.envelope.frame !== "history"
      ? newest.envelope.canonicalRevision
      : client.baselineRevision;
  }

  /**
   * Whether another delivery may go out behind the unacknowledged ones. Only
   * for a client that offers 124, only a visible pane, only behind canonical patches whose chunks have all been
   * handed to the socket (a client takes one envelope's chunks at a time), and
   * within TERMINAL_DELIVERY_MAX_PIPELINED and the connection's unacknowledged
   * byte budget. Seeds, projections, history frames and history requests keep
   * one delivery in flight.
   */
  #canPipeline(client: ClientState): boolean {
    if (
      !client.pipelining ||
      !client.inFlight ||
      client.pipelined.length + 1 >= TERMINAL_DELIVERY_MAX_PIPELINED ||
      client.visibility !== "visible" ||
      client.reseedRequired ||
      client.materializeRequested ||
      client.pendingHistoryRows !== null ||
      client.encoding ||
      (client.negotiated.encoding !== "semantic-v1" &&
        client.negotiated.encoding !== "semantic-compact-v1" &&
        client.negotiated.encoding !== "semantic-binary-v1")
    )
      return false;
    for (const flight of [client.inFlight, ...client.pipelined])
      if (
        flight.envelope.type !== "terminal.delivery" ||
        flight.projection ||
        flight.envelope.frame !== "patch" ||
        !flight.envelope.canonicalEquivalent ||
        flight.nextChunk < flight.envelope.chunkCount
      )
        return false;
    return this.#unackedBytes(client) < TERMINAL_DELIVERY_CONNECTION_UNACKED_BYTES;
  }

  /**
   * The client as it will be once every flight applies: what its ACKs would
   * set (see #ack). Representations for a pipelined patch are based on it.
   */
  #pipelineBase(client: ClientState): ClientState {
    const newest = client.pipelined.at(-1) ?? client.inFlight!;
    const rows = newest.historyRows;
    return {
      ...client,
      baselineRevision: newest.envelope.canonicalRevision,
      baselineHash: newest.envelope.canonicalStateHash,
      projectionBaseline: null,
      lastProjectionReceipt: null,
      reseedRequired: false,
      ...(rows
        ? {
            historyUnloadedRows: rows.unloaded,
            historyUnloadedDigest: rows.digest,
            historyLoadedRows: rows.loaded,
          }
        : {}),
    };
  }

  /** A patch on `base`'s projected state, or null when only a seed (or an encoding job) would do. */
  #pipelinedRepresentation(
    base: ClientState,
    pane: PaneState,
    target: RevisionRecord,
  ): CachedRepresentation | null {
    if (
      target.update.type !== "terminal.patch" ||
      target.update.revision <= base.baselineRevision ||
      pane.revisions.get(base.baselineRevision)?.update.incarnation !== target.update.incarnation
    )
      return null;
    const reseeds = this.#reseeds;
    try {
      const representation = this.#representation(base, pane, target);
      if (
        representation.frame === "patch" &&
        representation.canonicalEquivalent &&
        !representation.projection
      )
        return representation;
    } catch (error) {
      if (!(error instanceof DeferredSeedEncoding || error instanceof DeferredProjectionEncoding))
        throw error;
    }
    // A seed waits for the ACKs and is then chosen again; it is counted then.
    this.#reseeds = reseeds;
    return null;
  }

  /** Flights behind a NACKed or faulted one: the client gets a reseed; their feedback is inert. */
  #dropPipelined(client: ClientState): void {
    for (const flight of client.pipelined)
      client.droppedTransactions.add(flight.envelope.transactionId);
    client.pipelined.length = 0;
  }

  #schedule(client: ClientState): void {
    if (
      client.closed ||
      client.captureUnavailable ||
      (client.inFlight && !this.#canPipeline(client)) ||
      client.encoding ||
      ((client.latestRevision === null || client.latestRevision === this.#sentRevision(client)) &&
        client.pendingHistoryRows === null) ||
      client.visibility === "hidden" ||
      client.visibility === "frozen"
    )
      return;
    if (this.#staleHold(client)) return;
    if (client.visibility === "background") {
      if (client.backgroundTimer || this.#warmPaused(client)) return;
      client.backgroundTimer = this.#scheduler.timer(
        () => {
          client.backgroundTimer = null;
          if (
            !client.closed &&
            !client.inFlight &&
            !this.#warmPaused(client) &&
            (client.latestRevision !== null || client.pendingHistoryRows !== null)
          )
            this.#deliver(client);
        },
        client.manyPane ? TERMINAL_DELIVERY_WARM_CADENCE_MS : BACKGROUND_CADENCE_MS,
      );
      return;
    }
    if (client.scheduled) return;
    client.scheduled = true;
    this.#turn.run(client, this.#priority.get(client.clientId) === client.paneId, () => {
      client.scheduled = false;
      if (
        !client.closed &&
        client.visibility === "visible" &&
        (!client.inFlight || this.#canPipeline(client))
      )
        this.#deliver(client);
    });
  }

  #deliver(
    client: ClientState,
    completed?: {
      readonly target: RevisionRecord;
      readonly outcome: SeedEncodingOutcome;
      readonly traceStarted: number;
    },
  ): void {
    const pane = this.#panes.get(client.paneId);
    if (!completed && pane && this.#historyDue(client)) {
      // History counts against the connection's byte budget like any delivery.
      if (this.#holdForBudget(client)) return;
      this.#deliverHistory(client, pane);
      return;
    }
    const target = completed?.target ?? pane?.latest;
    // Behind an unacknowledged delivery only a patch on the client's projected state goes out.
    const pipelining = !completed && client.inFlight !== null;
    if (
      !pane ||
      !target ||
      client.closed ||
      client.captureUnavailable ||
      (client.inFlight && (completed || !this.#canPipeline(client))) ||
      client.encoding ||
      client.visibility === "hidden" ||
      client.visibility === "frozen" ||
      (!completed && target.update.revision !== client.latestRevision)
    )
      return;
    if (!completed && (this.#staleHold(client) || this.#warmPaused(client))) return;
    if (!completed && this.#holdForBudget(client)) return;
    const traceStarted =
      completed?.traceStarted ??
      (this.#observability.enabled ? this.#observability.nowMicros() : 0);
    let deferred = false;
    let encodedRepresentation: CachedRepresentation | null = null;
    let failedSelectionObservation: SemanticSelectionObservation | null = null;
    let deliveryEnvelope: DeliveryEnvelope | null = null;
    let deliveryOrdinal: number | null = null;
    try {
      const base = pipelining ? this.#pipelineBase(client) : client;
      const representation = pipelining
        ? this.#pipelinedRepresentation(base, pane, target)
        : this.#representation(client, pane, target, completed?.outcome);
      if (!representation) {
        // Not a patch: it waits for the outstanding ACKs, then goes out as usual.
        deferred = true;
        return;
      }
      encodedRepresentation = representation;
      const transactionId = this.#scheduler.createId();
      const chunkCount = Math.max(1, Math.ceil(representation.bytes.byteLength / (256 * 1024)));
      const envelope = (
        representation.projection
          ? TerminalProjectionEnvelopeSchemaZ
          : TerminalDeliveryEnvelopeSchemaZ
      ).parse({
        type: representation.projection ? "terminal.projection" : "terminal.delivery",
        ...(representation.projection
          ? { projectionStateHash: representation.projection.hash }
          : {}),
        workspaceName: client.deliveryWorkspaceName,
        semanticPaneId: target.update.semanticPaneId,
        generation: target.update.generation,
        incarnation: target.update.incarnation,
        deliveryNonce: client.negotiated.deliveryNonce,
        transactionId,
        ...(target.trace ? { performanceTraceId: target.trace.traceId } : {}),
        protocolVersion: 1,
        encoding: representation.encoding ?? client.negotiated.encoding,
        frame: representation.frame,
        baseRevision: representation.projection
          ? representation.projectionBaseRevision
          : representation.frame === "seed"
            ? null
            : Math.max(0, base.baselineRevision),
        canonicalRevision: target.update.revision,
        canonicalStateHash: target.update.stateHash,
        representationHash:
          representation.representationHash ??
          hashTerminalDeliveryRepresentation(representation.bytes),
        representationBytes: representation.bytes.byteLength,
        chunkCount,
        canonicalEquivalent: representation.canonicalEquivalent,
        history: representation.history,
        ...(representation.historyUnloaded
          ? { historyUnloaded: representation.historyUnloaded }
          : {}),
        richPlacements: client.negotiated.richPlacements,
      });
      deliveryEnvelope = envelope;
      deliveryOrdinal = ++this.#deliveryOrdinal;
      registerTerminalDeliveryObservationOrdinal(envelope, deliveryOrdinal);
      if (client.pendingHistoryRows !== null) client.revisionSinceHistoryRequest = true;
      const flight: DeliveryFlight = {
        envelope,
        projection: representation.projection ?? null,
        historyRows: representation.historyRows ?? null,
        deliveryOrdinal,
        bytes: representation.bytes,
        nextChunk: 0,
        sentAt: this.#scheduler.nowMs(),
      };
      if (pipelining) client.pipelined.push(flight);
      else client.inFlight = flight;
      this.#enqueue(client, envelope);
      this.#recordDeliveryStatus(client, pane);
      if (target.trace?.traceId === pane.pendingDeliveryTrace?.traceId)
        pane.pendingDeliveryTrace = null;
    } catch (error) {
      if (error instanceof DeferredSeedEncoding || error instanceof DeferredProjectionEncoding) {
        deferred = true;
        this.#startEncoding(
          client,
          pane,
          target,
          error.payload,
          traceStarted,
          error instanceof DeferredProjectionEncoding,
          error instanceof DeferredSeedEncoding ? error.variant : "complete",
        );
        return;
      }
      failedSelectionObservation = semanticSelectionObservationFromError(error);
      this.#fault(
        client,
        client.manyPane || error instanceof TerminalDeliveryStateTooLargeError
          ? "state-too-large"
          : "protocol-violation",
        error instanceof Error ? error.message : String(error),
        failedSelectionObservation,
      );
    } finally {
      if (this.#observability.enabled && !deferred)
        try {
          const metrics = this.metrics();
          this.#observability.recordSpan(
            "transport",
            "terminal-delivery-encode-enqueue",
            traceStarted,
            this.#observability.nowMicros(),
            target.trace,
            undefined,
            Object.freeze({
              representationCacheBytes: metrics.representationCacheBytes,
              rawJournalBytes: metrics.rawJournalBytes,
              queueDepth: metrics.queueDepth,
              maxQueueDepth: metrics.maxQueueDepth,
              inFlight: metrics.inFlight,
              inFlightBytes: metrics.inFlightBytes,
              ...(encodedRepresentation
                ? {
                    representation: encodedRepresentation.frame as "seed" | "patch" | "tombstone",
                    representationBytes: encodedRepresentation.bytes.byteLength,
                  }
                : {}),
              attemptedPatchBytes:
                encodedRepresentation?.selectionObservation?.attemptedPatchBytes ??
                failedSelectionObservation?.attemptedPatchBytes ??
                null,
              attemptedSeedBytes:
                encodedRepresentation?.selectionObservation?.attemptedSeedBytes ??
                failedSelectionObservation?.attemptedSeedBytes ??
                null,
              ...((encodedRepresentation?.selectionObservation ?? failedSelectionObservation)
                ? terminalSelectionObservation(
                    encodedRepresentation?.selectionObservation ?? failedSelectionObservation!,
                  )
                : {}),
              ...(deliveryEnvelope && deliveryOrdinal !== null
                ? {
                    workspaceName: deliveryEnvelope.workspaceName,
                    semanticPaneId: deliveryEnvelope.semanticPaneId,
                    canonicalGeneration: deliveryEnvelope.generation,
                    canonicalIncarnation: deliveryEnvelope.incarnation,
                    canonicalRevision: deliveryEnvelope.canonicalRevision,
                    canonicalStateHash: deliveryEnvelope.canonicalStateHash,
                    deliveryOrdinal,
                    transactionId: deliveryEnvelope.transactionId,
                    deliveryClientId: client.diagnosticClientId,
                    deliverySurface: client.diagnosticSurface,
                    deliveryLaneId: client.diagnosticLaneId,
                    deliveryRequestId: client.diagnosticRequestId,
                    deliveryNonce: deliveryEnvelope.deliveryNonce,
                  }
                : {}),
            }),
          );
        } catch {
          // Detailed resource diagnostics never own terminal delivery.
        }
    }
  }

  #startEncoding(
    client: ClientState,
    pane: PaneState,
    target: RevisionRecord,
    payload: TerminalSemanticDeliveryPayload | TerminalProjectionPayload,
    traceStarted: number,
    projection = false,
    variant = "complete",
  ): void {
    const key = cacheKey([
      target.update.workspaceName,
      client.paneId,
      target.update.generation,
      target.update.incarnation,
      target.update.revision,
      target.update.stateHash,
      client.negotiated.encoding,
      client.negotiated.richPlacements ? "rich" : "plain",
      projection
        ? `projection:${client.projectionBaseline?.revision ?? -1}:${client.projectionBaseline?.hash ?? "none"}`
        : variant,
    ]);
    let job = this.#pendingEncodings.get(key);
    let created = false;
    if (!job) {
      if (this.#pendingEncodings.size >= MAX_PANES) {
        this.#fault(
          client,
          "state-too-large",
          "Too many terminal representations are pending; reopen to retry",
        );
        return;
      }
      job = {
        key,
        pane,
        abort: new AbortController(),
        clients: new Set(),
        yieldStartedAt: -Infinity,
      };
      this.#pendingEncodings.set(key, job);
      created = true;
    }
    const owned = job;
    client.encoding = {
      job: owned,
      target,
      baselineRevision: client.baselineRevision,
      baselineHash: client.baselineHash,
      reseedRequired: client.reseedRequired,
      historyUnloadedRows: client.historyUnloadedRows,
      traceStarted,
    };
    owned.clients.add(client);
    if (!created) return;
    const options = { signal: owned.abort.signal, yieldControl: () => this.#yieldEncoding(owned) };
    const result = projection
      ? encodeTerminalProjectionCooperatively(payload as TerminalProjectionPayload, options)
      : client.negotiated.encoding === "semantic-binary-v1"
        ? encodeBinarySemanticTerminalUpdateCooperatively(
            payload as TerminalSemanticDeliveryPayload,
            options,
          )
        : encodeCompactSemanticTerminalUpdateCooperatively(
            payload as TerminalSemanticDeliveryPayload,
            options,
          );
    void result.then(
      (bytes) => this.#completeEncoding(owned, { bytes }),
      (error) => this.#completeEncoding(owned, { error }),
    );
  }

  #yieldEncoding(job: PendingSeedEncoding): Promise<void> {
    if (this.#scheduler.nowMs() - job.yieldStartedAt < 2) return Promise.resolve();
    return new Promise((resolve) => {
      let timer: SessionRuntimeTimer | undefined;
      const finish = () => {
        timer?.cancel();
        job.yieldStartedAt = this.#scheduler.nowMs();
        job.abort.signal.removeEventListener("abort", finish);
        resolve();
      };
      job.abort.signal.addEventListener("abort", finish, { once: true });
      if (job.abort.signal.aborted) finish();
      else
        timer = this.#scheduler.yieldTask
          ? this.#scheduler.yieldTask(finish)
          : this.#scheduler.timer(finish, 0);
    });
  }

  #completeEncoding(job: PendingSeedEncoding, outcome: SeedEncodingOutcome): void {
    if (this.#pendingEncodings.get(job.key) === job) this.#pendingEncodings.delete(job.key);
    for (const client of job.clients) {
      const encoding = client.encoding;
      if (!encoding || encoding.job !== job) continue;
      client.encoding = null;
      if (
        job.abort.signal.aborted ||
        this.#closed ||
        client.closed ||
        this.#clients.get(client.key) !== client ||
        this.#panes.get(client.paneId) !== job.pane ||
        client.baselineRevision !== encoding.baselineRevision ||
        client.baselineHash !== encoding.baselineHash ||
        client.reseedRequired !== encoding.reseedRequired ||
        client.historyUnloadedRows !== encoding.historyUnloadedRows ||
        client.inFlight ||
        client.visibility === "hidden" ||
        client.visibility === "frozen" ||
        job.pane.latest?.update.incarnation !== encoding.target.update.incarnation
      )
        continue;
      this.#deliver(client, {
        target: encoding.target,
        outcome,
        traceStarted: encoding.traceStarted,
      });
      this.#pruneCanonicalRevisions(client.paneId);
    }
    job.clients.clear();
  }

  #cancelEncoding(client: ClientState): void {
    const encoding = client.encoding;
    if (!encoding) return;
    client.encoding = null;
    const job = encoding.job;
    job.clients.delete(client);
    if (job.clients.size === 0) {
      job.abort.abort();
      if (this.#pendingEncodings.get(job.key) === job) this.#pendingEncodings.delete(job.key);
    }
    this.#pruneCanonicalRevisions(client.paneId);
  }

  #representation(
    client: ClientState,
    pane: PaneState,
    target: RevisionRecord,
    seedOutcome?: SeedEncodingOutcome,
  ): CachedRepresentation {
    const snapshotForProjection = target.state.snapshot;
    if (
      client.negotiated.alternateScreenProjection &&
      !client.materializeRequested &&
      (client.baselineRevision < 0 || client.projectionBaseline !== null) &&
      snapshotForProjection?.modes.alternateScreen &&
      snapshotForProjection.history.length > 0
    ) {
      const { payload, retained } = prepareProjection(
        snapshotForProjection,
        target.update.revision,
        target.update.incarnation,
        client.reseedRequired ? null : client.projectionBaseline,
      );
      if (!seedOutcome) throw new DeferredProjectionEncoding(payload);
      if ("error" in seedOutcome) throw seedOutcome.error;
      return {
        bytes: seedOutcome.bytes,
        encoding: "alternate-projection-binary-v1",
        frame: payload.frame,
        history: "deferred",
        canonicalEquivalent: false,
        projection: retained,
        projectionBaseRevision: payload.frame === "seed" ? null : payload.baseRevision,
      };
    }
    if (client.negotiated.partialHistory === "tail-v1" && target.state.snapshot)
      return this.#partialRepresentation(client, pane, target, seedOutcome);
    const key = cacheKey([
      target.update.workspaceName,
      target.update.semanticPaneId,
      target.update.generation,
      target.update.incarnation,
      client.negotiated.encoding,
      client.negotiated.fallbackEncoding ?? "no-fallback",
      client.negotiated.richPlacements ? "rich" : "plain",
      client.baselineRevision,
      client.baselineHash ?? "none",
      client.reseedRequired ? "reseed" : "incremental",
      target.update.revision,
      target.update.stateHash,
      ...(client.manyPane ? ["many-pane"] : []),
    ]);
    const cached = this.#cache.get(key);
    if (cached) return cached;
    const baseline = client.reseedRequired
      ? null
      : (pane.revisions.get(client.baselineRevision)?.state.snapshot ?? null);
    const snapshot = target.state.snapshot;
    let result: CachedRepresentation | null = null;
    if (
      client.negotiated.encoding === "semantic-v1" ||
      client.negotiated.encoding === "semantic-compact-v1" ||
      client.negotiated.encoding === "semantic-binary-v1"
    ) {
      const encodeSemantic = (payload: TerminalSemanticDeliveryPayload): Uint8Array => {
        if (
          client.negotiated.encoding !== "semantic-compact-v1" &&
          client.negotiated.encoding !== "semantic-binary-v1"
        )
          return encodeSemanticTerminalUpdate(payload);
        if (
          payload.frame === "seed" &&
          (client.negotiated.encoding === "semantic-binary-v1" ||
            terminalSemanticUpdateNeedsCooperativeEncoding(payload))
        ) {
          if (!seedOutcome) throw new DeferredSeedEncoding(payload);
          if ("error" in seedOutcome) throw seedOutcome.error;
          return seedOutcome.bytes;
        }
        return client.negotiated.encoding === "semantic-binary-v1"
          ? encodeBinarySemanticTerminalUpdate(payload)
          : encodeCompactSemanticTerminalUpdate(payload);
      };
      if (client.reseedRequired) {
        const payload = semanticSeed(target);
        let bytes: Uint8Array;
        let actualEncoding = client.negotiated.encoding;
        let fallbackObservation: SemanticSelectionObservation | null = null;
        try {
          bytes = encodeSemantic(payload);
        } catch (error) {
          if (!(error instanceof TerminalDeliveryStateTooLargeError)) throw error;
          if (
            client.negotiated.encoding === "semantic-compact-v1" &&
            client.negotiated.fallbackEncoding === "semantic-v1"
          ) {
            try {
              bytes = encodeLegacySemanticCandidate(payload);
              actualEncoding = "semantic-v1";
              fallbackObservation = legacyFallbackObservation(
                "seed",
                error.bytes,
                bytes.byteLength,
              );
            } catch (legacyError) {
              if (!(legacyError instanceof TerminalDeliveryStateTooLargeError)) throw legacyError;
              throw new TerminalDeliveryRepresentationSelectionError(
                legacyError.bytes,
                failedCompactAndLegacyObservation("seed", error.bytes, legacyError),
              );
            }
          } else {
            throw new TerminalDeliveryRepresentationSelectionError(error.bytes, {
              attemptedPatchBytes: null,
              attemptedSeedBytes: error.bytes,
              attemptedLegacyPatchBytes: null,
              attemptedLegacySeedBytes:
                client.negotiated.encoding === "semantic-v1" ? error.bytes : null,
              attemptedLegacyPatchAtLeastBytes: null,
              attemptedLegacySeedAtLeastBytes: null,
              attemptedLegacyPatchSizeCapped: false,
              attemptedLegacySeedSizeCapped: false,
              attemptedCompactPatchBytes: null,
              attemptedCompactSeedBytes:
                client.negotiated.encoding === "semantic-compact-v1" ? error.bytes : null,
              selectedEncoding: client.negotiated.encoding,
              selectionStatus: "direct-seed",
            });
          }
        }
        const selectionObservation =
          fallbackObservation ??
          (this.#observability.enabled
            ? completeSemanticSelectionObservation(
                {
                  attemptedPatchBytes: null,
                  attemptedSeedBytes: bytes.byteLength,
                  selectionStatus: "direct-seed",
                },
                client.negotiated.encoding,
                null,
              )
            : null);
        result = {
          bytes,
          encoding: actualEncoding,
          frame: payload.frame,
          canonicalEquivalent: true,
          history: payload.frame === "tombstone" ? "not-applicable" : "complete",
          ...(selectionObservation ? { selectionObservation } : {}),
        };
        this.#reseeds += 1;
      } else {
        const plainPayload = semanticPayload(
          client.baselineRevision,
          baseline,
          target,
          pane.revisions.get(client.baselineRevision)?.update.incarnation,
          client.manyPane && snapshot
            ? {
                // #978: a patch up to the seed it replaces, within the patch bound.
                patchCells: Math.min(
                  TERMINAL_DELIVERY_MAX_PATCH_CELLS,
                  (snapshot.grid.length + snapshot.history.length) * snapshot.cols,
                ),
                proof: { cells: TERMINAL_DELIVERY_PROOF_CELLS },
                trimByValue: true,
              }
            : legacyDiffLimits(),
        );
        // Capability 126 (#975): binary patches may carry a scroll operation.
        const patchPayload: TerminalSemanticDeliveryPayload =
          client.manyPane &&
          client.negotiated.encoding === "semantic-binary-v1" &&
          plainPayload.frame === "patch" &&
          baseline &&
          snapshot
            ? { ...plainPayload, patch: scrollPatch(baseline, snapshot, plainPayload.patch) }
            : plainPayload;
        const seedPayload = patchPayload.frame === "tombstone" ? null : semanticSeed(target);
        const legacyAttempts = null;
        if (patchPayload.frame !== "patch") {
          let bytes: Uint8Array;
          let actualEncoding = client.negotiated.encoding;
          let fallbackObservation: SemanticSelectionObservation | null = null;
          try {
            bytes = encodeSemantic(patchPayload);
          } catch (error) {
            if (!(error instanceof TerminalDeliveryStateTooLargeError)) throw error;
            if (
              client.negotiated.encoding === "semantic-compact-v1" &&
              client.negotiated.fallbackEncoding === "semantic-v1" &&
              patchPayload.frame === "seed"
            ) {
              try {
                bytes = encodeLegacySemanticCandidate(patchPayload);
                actualEncoding = "semantic-v1";
                fallbackObservation = legacyFallbackObservation(
                  "seed",
                  error.bytes,
                  bytes.byteLength,
                );
              } catch (legacyError) {
                if (!(legacyError instanceof TerminalDeliveryStateTooLargeError)) throw legacyError;
                const directObservation = failedCompactAndLegacyObservation(
                  "seed",
                  error.bytes,
                  legacyError,
                );
                throw new TerminalDeliveryRepresentationSelectionError(
                  legacyError.bytes,
                  directObservation,
                );
              }
            } else {
              const directObservation = completeSemanticSelectionObservation(
                {
                  attemptedPatchBytes: null,
                  attemptedSeedBytes: patchPayload.frame === "seed" ? error.bytes : null,
                  selectionStatus:
                    patchPayload.frame === "seed" ? "direct-seed" : "direct-tombstone",
                },
                client.negotiated.encoding,
                legacyAttempts,
              );
              throw new TerminalDeliveryRepresentationSelectionError(
                error.bytes,
                directObservation,
              );
            }
          }
          const directObservation =
            fallbackObservation ??
            (this.#observability.enabled
              ? completeSemanticSelectionObservation(
                  {
                    attemptedPatchBytes: null,
                    attemptedSeedBytes: patchPayload.frame === "seed" ? bytes.byteLength : null,
                    selectionStatus:
                      patchPayload.frame === "seed" ? "direct-seed" : "direct-tombstone",
                  },
                  client.negotiated.encoding,
                  legacyAttempts,
                )
              : null);
          if (patchPayload.frame === "seed") this.#reseeds += 1;
          result = {
            bytes,
            encoding: actualEncoding,
            frame: patchPayload.frame,
            canonicalEquivalent: true,
            history: patchPayload.frame === "tombstone" ? "not-applicable" : "complete",
            ...(directObservation ? { selectionObservation: directObservation } : {}),
          };
        } else {
          let selected: ReturnType<
            typeof selectExactSemanticRepresentation<TerminalSemanticDeliveryPayload>
          > | null = null;
          try {
            selected = selectExactSemanticRepresentation(
              () => ({ payload: patchPayload, bytes: encodeSemantic(patchPayload) }),
              () => {
                if (!seedPayload) throw new TypeError("Patch has no seed representation");
                return { payload: seedPayload, bytes: encodeSemantic(seedPayload) };
              },
              this.#observability.enabled,
            );
          } catch (error) {
            if (!(error instanceof ExactSemanticRepresentationSelectionError)) throw error;
            if (
              client.negotiated.encoding === "semantic-compact-v1" &&
              client.negotiated.fallbackEncoding === "semantic-v1"
            ) {
              try {
                const legacySelected = selectExactSemanticRepresentation(
                  () => ({
                    payload: patchPayload,
                    bytes: encodeLegacySemanticCandidate(patchPayload),
                  }),
                  () => {
                    if (!seedPayload)
                      throw new TypeError("Patch has no legacy seed representation");
                    return {
                      payload: seedPayload,
                      bytes: encodeLegacySemanticCandidate(seedPayload),
                    };
                  },
                  true,
                );
                const fallbackObservation = legacyFallbackFromSelection(
                  legacySelected.observation!,
                  error.selectionObservation,
                  legacySelected.payload.frame,
                );
                if (legacySelected.payload.frame === "seed") this.#reseeds += 1;
                result = {
                  bytes: legacySelected.bytes,
                  encoding: "semantic-v1",
                  frame: legacySelected.payload.frame,
                  canonicalEquivalent: true,
                  history:
                    legacySelected.payload.frame === "tombstone" ? "not-applicable" : "complete",
                  selectionObservation: fallbackObservation,
                };
              } catch (legacyError) {
                if (!(legacyError instanceof ExactSemanticRepresentationSelectionError))
                  throw legacyError;
                throw new TerminalDeliveryRepresentationSelectionError(
                  legacyError.bytes,
                  failedCompactAndLegacySelectionObservation(
                    error.selectionObservation,
                    legacyError.selectionObservation,
                  ),
                );
              }
            } else {
              throw new TerminalDeliveryRepresentationSelectionError(
                error.bytes,
                completeSemanticSelectionObservation(
                  error.selectionObservation,
                  client.negotiated.encoding,
                  legacyAttempts,
                ),
              );
            }
          }
          if (selected) {
            if (selected.payload.frame === "seed") this.#reseeds += 1;
            const selectionObservation = selected.observation
              ? completeSemanticSelectionObservation(
                  selected.observation,
                  client.negotiated.encoding,
                  legacyAttempts,
                )
              : null;
            result = {
              bytes: selected.bytes,
              encoding: client.negotiated.encoding,
              frame: selected.payload.frame,
              canonicalEquivalent: true,
              history: selected.payload.frame === "tombstone" ? "not-applicable" : "complete",
              ...(selectionObservation ? { selectionObservation } : {}),
            };
          }
        }
      }
    } else if (client.negotiated.encoding === "ansi-diff-v1") {
      if (!snapshot) result = emptyTombstone();
      else {
        const patch = baseline !== null;
        result = {
          bytes: encodeAnsiTerminalRepresentation(patch ? baseline : null, snapshot),
          frame: patch ? "patch" : "seed",
          canonicalEquivalent: false,
          history: snapshot.history.length > 0 ? "truncated" : "complete",
        };
        if (!patch) this.#reseeds += 1;
      }
    } else result = this.#rawRepresentation(client, pane, target);
    if (!result) throw new TypeError("Terminal delivery representation selection was incomplete");
    const hashed = {
      ...result,
      representationHash: hashTerminalDeliveryRepresentation(result.bytes),
      cachePaneId: client.paneId,
      cacheBaseRevision: client.baselineRevision,
      cacheTargetRevision: target.update.revision,
    };
    this.#cacheSet(key, hashed);
    return hashed;
  }

  #rawRepresentation(
    client: ClientState,
    pane: PaneState,
    target: RevisionRecord,
  ): CachedRepresentation {
    if (client.baselineRevision >= pane.rawFloorRevision - 1) {
      const parts: Uint8Array[] = [];
      let contiguous = true;
      for (
        let revision = client.baselineRevision + 1;
        revision <= target.update.revision;
        revision += 1
      ) {
        const raw = pane.raw.get(revision);
        if (!raw) {
          contiguous = false;
          break;
        }
        parts.push(raw);
      }
      if (contiguous)
        return {
          bytes: joinBytes(parts),
          frame: "patch",
          canonicalEquivalent: false,
          history: "not-applicable",
        };
    }
    this.#reseeds += 1;
    return target.state.snapshot
      ? {
          bytes: encodeAnsiTerminalRepresentation(null, target.state.snapshot),
          frame: "seed",
          canonicalEquivalent: false,
          history: "not-applicable",
        }
      : emptyTombstone();
  }

  #ack(client: ClientState, input: TerminalDeliveryAck): void {
    const ack = TerminalDeliveryAckSchemaZ.parse(input);
    const flight = client.inFlight;
    if (client.droppedTransactions.has(ack.transactionId)) return;
    if (!flight) {
      if (client.lastAck && JSON.stringify(client.lastAck) === JSON.stringify(ack)) return;
      const closed = client.sourceClosedFlight;
      if (
        closed &&
        ack.workspaceName === closed.workspaceName &&
        ack.semanticPaneId === closed.semanticPaneId &&
        ack.generation === closed.generation &&
        ack.incarnation === closed.incarnation &&
        ack.deliveryNonce === closed.deliveryNonce &&
        ack.transactionId === closed.transactionId &&
        ack.canonicalRevision === closed.canonicalRevision &&
        ack.canonicalStateHash === closed.canonicalStateHash &&
        ack.representationHash === closed.representationHash
      )
        return;
      this.#fault(client, "protocol-violation", "ACK has no in-flight transaction");
      return;
    }
    const envelope = flight.envelope;
    if (envelope.type !== "terminal.delivery") {
      this.#fault(client, "protocol-violation", "Canonical ACK cannot acknowledge a projection");
      return;
    }
    if (
      flight.nextChunk !== envelope.chunkCount ||
      ack.workspaceName !== envelope.workspaceName ||
      ack.semanticPaneId !== envelope.semanticPaneId ||
      ack.generation !== envelope.generation ||
      ack.incarnation !== envelope.incarnation ||
      ack.deliveryNonce !== envelope.deliveryNonce ||
      ack.transactionId !== envelope.transactionId ||
      ack.canonicalRevision !== envelope.canonicalRevision ||
      ack.canonicalStateHash !== envelope.canonicalStateHash ||
      ack.representationHash !== envelope.representationHash
    ) {
      this.#fault(client, "protocol-violation", "ACK does not identify the in-flight delivery");
      return;
    }
    this.#maxSlowClientMs = Math.max(
      this.#maxSlowClientMs,
      this.#scheduler.nowMs() - flight.sentAt,
    );
    client.projectionBaseline = null;
    client.lastProjectionReceipt = null;
    client.baselineRevision = ack.canonicalRevision;
    client.baselineHash = ack.canonicalStateHash;
    client.reseedRequired = false;
    if (flight.historyRows) {
      client.historyUnloadedRows = flight.historyRows.unloaded;
      client.historyUnloadedDigest = flight.historyRows.digest;
      client.historyLoadedRows = flight.historyRows.loaded;
      this.#pushHistoryTail(client);
    }
    client.inFlight = client.pipelined.shift() ?? null;
    client.droppedTransactions.clear();
    this.#releaseBudget(client.clientId);
    client.lastAck = ack;
    if (client.latestRevision === ack.canonicalRevision) client.latestRevision = null;
    this.#pruneAckSupersededCache(client.paneId);
    this.#pruneCanonicalRevisions(client.paneId);
    if (this.#observability.enabled)
      try {
        const atMicros = this.#observability.nowMicros();
        const metrics = this.metrics();
        this.#observability.recordSpan(
          "transport",
          "terminal-delivery-settled",
          atMicros,
          atMicros,
          envelope.performanceTraceId
            ? Object.freeze({
                traceId: envelope.performanceTraceId,
                scenario: "terminal-input-to-paint",
                authority: Object.freeze({
                  generation: envelope.generation,
                  incarnation: envelope.incarnation,
                }),
              })
            : null,
          undefined,
          Object.freeze({
            representationCacheBytes: metrics.representationCacheBytes,
            rawJournalBytes: metrics.rawJournalBytes,
            queueDepth: metrics.queueDepth,
            maxQueueDepth: metrics.maxQueueDepth,
            inFlight: metrics.inFlight,
            inFlightBytes: metrics.inFlightBytes,
            workspaceName: envelope.workspaceName,
            semanticPaneId: envelope.semanticPaneId,
            canonicalGeneration: envelope.generation,
            canonicalIncarnation: envelope.incarnation,
            canonicalRevision: envelope.canonicalRevision,
            canonicalStateHash: envelope.canonicalStateHash,
            deliveryOrdinal: flight.deliveryOrdinal,
            transactionId: envelope.transactionId,
            deliveryClientId: client.diagnosticClientId,
            deliverySurface: client.diagnosticSurface,
            deliveryLaneId: client.diagnosticLaneId,
            deliveryRequestId: client.diagnosticRequestId,
            deliveryNonce: envelope.deliveryNonce,
          }),
        );
      } catch {
        // Detailed settlement diagnostics never own ACK adoption.
      }
    this.#schedule(client);
    this.#recordDeliveryStatus(client, this.#panes.get(client.paneId));
  }

  /**
   * Capability 122: the client's partial view of `target`. Its unloaded rows
   * follow the baseline's (a trim takes unloaded rows first); a seed carries
   * the newest TERMINAL_DELIVERY_HISTORY_TAIL_ROWS rows (none on the alternate
   * screen) or, after a reseed without 126, as many rows as the client held.
   * The full canonical hash still verifies: the commitment covers the rest.
   */
  #partialRepresentation(
    client: ClientState,
    pane: PaneState,
    target: RevisionRecord,
    seedOutcome?: SeedEncodingOutcome,
  ): CachedRepresentation {
    const full = target.state.snapshot!;
    const baselineRecord =
      client.reseedRequired || client.baselineRevision < 0
        ? undefined
        : pane.revisions.get(client.baselineRevision);
    const baselineFull = baselineRecord?.state.snapshot ?? null;
    const tail = full.modes.alternateScreen ? 0 : TERMINAL_DELIVERY_HISTORY_TAIL_ROWS;
    const heldRows = client.baselineRevision >= 0 ? client.historyLoadedRows : 0;
    const depthKeeping = (rows: number) => Math.max(0, full.history.length - Math.max(tail, rows));
    // The unloaded rows of a seed. #978: under 126 a seed carries the tail, as
    // on a fresh open, however many rows the client had loaded through 122;
    // it reloads older rows on demand. Before 126 a reseed keeps its depth.
    const seedDepth = () => depthKeeping(client.manyPane ? 0 : heldRows);
    let unloadedRows: number;
    let unloaded: TerminalDeliveryHistoryCommitment | null = null;
    let baseline: TerminalReplicaSnapshot | null = null;
    // #994: the trim between the loaded views, when the delta chain proves it.
    let loadedTrim: number | undefined;
    // #978: under 126 a patch up to a seed of the rows the client holds,
    // within the patch bound, and rows rebuilt by a reseed are proved by value
    // within a budget.
    const limits: DiffLimits = client.manyPane
      ? {
          patchCells: Math.min(
            TERMINAL_DELIVERY_MAX_PATCH_CELLS,
            (full.grid.length + full.history.length - depthKeeping(heldRows)) * full.cols,
          ),
          proof: { cells: TERMINAL_DELIVERY_PROOF_CELLS },
          trimByValue: true,
        }
      : legacyDiffLimits();
    if (baselineFull && baselineRecord!.update.incarnation === target.update.incarnation) {
      baseline =
        client.historyUnloadedRows === 0
          ? baselineFull
          : {
              ...baselineFull,
              history: sliceTerminalReplicaRows(baselineFull.history, client.historyUnloadedRows),
            };
      // A trim takes unloaded rows first. The rows still unloaded must be the
      // same row objects, so their commitment updates in O(trim). #994: a
      // shift the replica's delta chain proves keeps every retained row
      // object, so the rows need no compare, O(1) not O(history).
      const shift = terminalReplicaHistoryShift(baselineFull.history, full.history);
      const proved = shift !== null && shift < baselineFull.history.length;
      const trim = proved
        ? shift
        : historyTrim(baselineFull.history, full.history, limits.trimByValue);
      const kept = Math.max(0, client.historyUnloadedRows - trim);
      let same = kept <= full.history.length;
      for (let index = 0; same && !proved && index < kept; index++)
        if (
          baselineFull.history[trim + index] !== full.history[index] &&
          (!client.manyPane ||
            rowsEqualWithin(
              baselineFull.history[trim + index]!,
              full.history[index]!,
              limits.proof,
            ) !== true)
        )
          same = false;
      if (same) {
        unloadedRows = kept;
        // The views start at the client's unloaded rows and at `kept`: a proved
        // shift leaves the loaded rows the same objects, past the trimmed ones.
        if (proved) loadedTrim = Math.max(0, trim - client.historyUnloadedRows);
        const before = { rows: client.historyUnloadedRows, digest: client.historyUnloadedDigest };
        unloaded =
          trim === 0
            ? before
            : dropTerminalHistoryCommitmentPrefix(
                before,
                baselineFull.history.slice(0, Math.min(trim, client.historyUnloadedRows)),
              );
      } else {
        // Not a proved trim (a reflow, a clear): a seed at the seed depth. A
        // patch could not grow the unloaded rows.
        unloadedRows = seedDepth();
        baseline = null;
      }
    } else {
      unloadedRows = seedDepth();
    }
    // A client that holds everything and stays complete keeps the canonical
    // patch; otherwise diff the partial views (never the full-history patch).
    const viewAt = (rows: number): RevisionRecord =>
      rows === 0 && client.historyUnloadedRows === 0
        ? target
        : ({
            ...target,
            state: {
              ...target.state,
              snapshot:
                rows === 0
                  ? full
                  : { ...full, history: sliceTerminalReplicaRows(full.history, rows) },
            },
            update: { ...target.update, type: "terminal.seed" },
          } as RevisionRecord);
    let view = viewAt(unloadedRows);
    let plain = baseline
      ? semanticPayload(
          client.baselineRevision,
          baseline,
          view,
          baselineRecord!.update.incarnation,
          limits,
          loadedTrim,
        )
      : semanticSeed(view);
    // #978: a seed goes at the seed depth, not at the depth a proved trim kept:
    // after a long dwell, or in a flood, that is every row the pane printed
    // meanwhile. #1017: so does an adjacent canonical patch past the patch
    // bound. A client that held a short history whole was sent all of it, over
    // the representation limit, and its stream ended as `state-too-large`.
    if (
      baseline &&
      unloadedRows < seedDepth() &&
      (plain.frame === "seed" ||
        (plain.frame === "patch" &&
          patchRowCount(plain.patch) * full.cols >= TERMINAL_DELIVERY_MAX_PATCH_CELLS))
    ) {
      unloadedRows = seedDepth();
      unloaded = null;
      view = viewAt(unloadedRows);
      plain = semanticSeed(view);
      baseline = null;
    }
    // Capability 126 (#975): proved between the same loaded views the client
    // holds and will hold, so the scroll resolves against its loaded history.
    const payload: TerminalSemanticDeliveryPayload =
      client.manyPane &&
      client.negotiated.encoding === "semantic-binary-v1" &&
      plain.frame === "patch" &&
      baseline
        ? { ...plain, patch: scrollPatch(baseline, view.state.snapshot!, plain.patch) }
        : plain;
    const encode = (value: TerminalSemanticDeliveryPayload): Uint8Array => {
      if (
        value.frame === "seed" &&
        (client.negotiated.encoding === "semantic-binary-v1" ||
          terminalSemanticUpdateNeedsCooperativeEncoding(value))
      ) {
        if (!seedOutcome) throw new DeferredSeedEncoding(value, `partial:${unloadedRows}`);
        if ("error" in seedOutcome) throw seedOutcome.error;
        return seedOutcome.bytes;
      }
      return client.negotiated.encoding === "semantic-binary-v1"
        ? encodeBinarySemanticTerminalUpdate(value)
        : encodeCompactSemanticTerminalUpdate(value);
    };
    let frame = payload.frame;
    let bytes: Uint8Array;
    try {
      bytes = encode(payload);
    } catch (error) {
      if (!(error instanceof TerminalDeliveryStateTooLargeError) || payload.frame !== "patch")
        throw error;
      frame = "seed";
      bytes = encode(semanticSeed(view));
    }
    if (frame === "seed") this.#reseeds += client.reseedRequired ? 1 : 0;
    const commitment = unloaded ?? terminalHistoryPrefixCommitment(full.history, unloadedRows);
    return {
      bytes,
      encoding: client.negotiated.encoding as "semantic-compact-v1" | "semantic-binary-v1",
      frame,
      canonicalEquivalent: true,
      history: "partial",
      historyUnloaded: commitment,
      historyRows: {
        unloaded: unloadedRows,
        digest: commitment.digest,
        loaded: full.history.length - unloadedRows,
      },
    };
  }

  /** Hold the client while its connection's other panes are congested; true if held. */
  #holdForBudget(client: ClientState): boolean {
    if (this.#overBudget(client)) {
      client.budgetHeld = true;
      client.budgetHeldSince ??= this.#scheduler.nowMs();
      client.budgetTimer ??= this.#scheduler.timer(() => {
        client.budgetTimer = null;
        if (client.closed || !client.budgetHeld) return;
        client.budgetHeld = false;
        this.#schedule(client);
      }, this.#holdMs);
      return true;
    }
    client.budgetHeldSince = null;
    client.budgetTimer?.cancel();
    client.budgetTimer = null;
    return false;
  }

  /** Capability 122: a history frame goes next if asked for and no newer output waits (or one just went). */
  #historyDue(client: ClientState): boolean {
    return (
      client.pendingHistoryRows !== null &&
      !client.inFlight &&
      !client.encoding &&
      client.baselineRevision >= 0 &&
      !client.reseedRequired &&
      (client.latestRevision === null ||
        client.latestRevision === client.baselineRevision ||
        client.revisionSinceHistoryRequest) &&
      // Live output of another pane held by the connection's budget goes first.
      ![...this.#clients.values()].some(
        (other) => other !== client && other.clientId === client.clientId && other.budgetHeld,
      )
    );
  }

  #deliverHistory(client: ClientState, pane: PaneState): void {
    const asked = client.pendingHistoryRows!;
    client.pendingHistoryRows = null;
    client.revisionSinceHistoryRequest = false;
    const record = pane.revisions.get(client.baselineRevision);
    const full = record?.state.snapshot;
    if (!record || !full || client.historyUnloadedRows === 0) {
      this.#schedule(client);
      return;
    }
    const encoding = client.negotiated.encoding as "semantic-compact-v1" | "semantic-binary-v1";
    const unloadedRows = client.historyUnloadedRows;
    try {
      // Bound the frame by its encoded bytes. The event loop pays for every
      // row encoded, so encode about what is sent: size the frame from the
      // last frame's bytes per row (or a small sample of the rows next in
      // line), grow once if it came out well under, shrink until it fits.
      const limit = Math.max(1, Math.min(asked, unloadedRows));
      const encode = (count: number) => {
        const rows = full.history.slice(unloadedRows - count, unloadedRows);
        const bytes = encodeSemanticTerminalHistory(
          { frame: "history", revision: record.update.revision, rows },
          encoding,
        );
        return { count, rows, bytes };
      };
      const fit = (bytesPerRow: number) =>
        Math.max(
          1,
          Math.min(limit, Math.floor((HISTORY_FRAME_MAX_BYTES * 0.95) / Math.max(1, bytesPerRow))),
        );
      let frame = client.historyBytesPerRow === null ? encode(Math.min(limit, 32)) : null;
      const estimate = client.historyBytesPerRow ?? frame!.bytes.byteLength / frame!.count;
      if (!frame || fit(estimate) !== frame.count) frame = encode(fit(estimate));
      if (frame.count < limit && frame.bytes.byteLength < HISTORY_FRAME_MAX_BYTES * 0.6) {
        const grown = fit(frame.bytes.byteLength / frame.count);
        if (grown > frame.count) frame = encode(grown);
      }
      let { count, rows, bytes } = frame;
      while (bytes.byteLength > HISTORY_FRAME_MAX_BYTES && count > 1) {
        count = Math.max(
          1,
          Math.min(
            count - 1,
            Math.floor((count * HISTORY_FRAME_MAX_BYTES * 0.9) / bytes.byteLength),
          ),
        );
        ({ rows, bytes } = encode(count));
      }
      client.historyBytesPerRow = bytes.byteLength / count;
      const chunk = {
        rows,
        unloaded: popTerminalHistoryCommitmentSuffix(
          { rows: unloadedRows, digest: client.historyUnloadedDigest },
          rows,
        ),
      };
      const envelope = TerminalDeliveryEnvelopeSchemaZ.parse({
        type: "terminal.delivery",
        workspaceName: client.deliveryWorkspaceName,
        semanticPaneId: record.update.semanticPaneId,
        generation: record.update.generation,
        incarnation: record.update.incarnation,
        deliveryNonce: client.negotiated.deliveryNonce,
        transactionId: this.#scheduler.createId(),
        protocolVersion: 1,
        encoding,
        frame: "history",
        baseRevision: record.update.revision,
        canonicalRevision: record.update.revision,
        canonicalStateHash: record.update.stateHash,
        representationHash: hashTerminalDeliveryRepresentation(bytes),
        representationBytes: bytes.byteLength,
        chunkCount: Math.max(1, Math.ceil(bytes.byteLength / (256 * 1024))),
        canonicalEquivalent: true,
        history: "partial",
        historyUnloaded: chunk.unloaded,
        richPlacements: client.negotiated.richPlacements,
      });
      const deliveryOrdinal = ++this.#deliveryOrdinal;
      registerTerminalDeliveryObservationOrdinal(envelope, deliveryOrdinal);
      client.inFlight = {
        envelope,
        projection: null,
        historyRows: {
          unloaded: chunk.unloaded.rows,
          digest: chunk.unloaded.digest,
          loaded: full.history.length - chunk.unloaded.rows,
        },
        deliveryOrdinal,
        bytes,
        nextChunk: 0,
        sentAt: this.#scheduler.nowMs(),
      };
      this.#enqueue(client, envelope);
      this.#recordDeliveryStatus(client, pane);
    } catch (error) {
      this.#fault(
        client,
        client.manyPane || error instanceof TerminalDeliveryStateTooLargeError
          ? "state-too-large"
          : "protocol-violation",
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  /** Back on the normal screen with less than the tail loaded: send the tail unasked. */
  #pushHistoryTail(client: ClientState): void {
    if (client.pendingHistoryRows !== null || client.historyUnloadedRows === 0) return;
    const full = this.#panes.get(client.paneId)?.revisions.get(client.baselineRevision)
      ?.state.snapshot;
    if (!full || full.modes.alternateScreen) return;
    if (client.historyLoadedRows >= TERMINAL_DELIVERY_HISTORY_TAIL_ROWS) return;
    client.pendingHistoryRows = Math.min(
      client.historyUnloadedRows,
      TERMINAL_DELIVERY_HISTORY_TAIL_ROWS - client.historyLoadedRows,
    );
    client.revisionSinceHistoryRequest = false;
  }

  #historyRequest(client: ClientState, input: TerminalDeliveryHistoryRequest): void {
    if (client.closed) return;
    const parsed = TerminalDeliveryHistoryRequestSchemaZ.safeParse(input);
    if (
      !parsed.success ||
      client.negotiated.partialHistory !== "tail-v1" ||
      parsed.data.workspaceName !== client.deliveryWorkspaceName ||
      parsed.data.semanticPaneId !== client.paneId ||
      parsed.data.generation !== client.negotiated.generation ||
      parsed.data.deliveryNonce !== client.negotiated.deliveryNonce
    ) {
      this.#fault(client, "protocol-violation", "History request does not identify this delivery");
      return;
    }
    // The daemon knows what the client holds at its baseline; the newest
    // request replaces an unserved one and is served from that baseline.
    client.pendingHistoryRows = parsed.data.maxRows;
    client.revisionSinceHistoryRequest = false;
    this.#wantHistory(client);
    this.#schedule(client);
  }

  #wantHistory(client: ClientState): void {
    if (client.visibility === "visible") this.#panes.get(client.paneId)?.owner?.wantHistory?.();
  }

  #projectionReceipt(client: ClientState, input: TerminalProjectionReceipt): void {
    const receipt = TerminalProjectionReceiptSchemaZ.parse(input);
    if (
      client.lastProjectionReceipt &&
      JSON.stringify(client.lastProjectionReceipt) === JSON.stringify(receipt)
    )
      return;
    const flight = client.inFlight;
    const envelope = flight?.envelope;
    if (
      !flight ||
      !flight.projection ||
      envelope?.type !== "terminal.projection" ||
      flight.nextChunk !== envelope.chunkCount ||
      receipt.workspaceName !== envelope.workspaceName ||
      receipt.semanticPaneId !== envelope.semanticPaneId ||
      receipt.generation !== envelope.generation ||
      receipt.incarnation !== envelope.incarnation ||
      receipt.deliveryNonce !== envelope.deliveryNonce ||
      receipt.transactionId !== envelope.transactionId ||
      receipt.canonicalRevision !== envelope.canonicalRevision ||
      receipt.canonicalStateHash !== envelope.canonicalStateHash ||
      receipt.projectionStateHash !== envelope.projectionStateHash ||
      receipt.representationHash !== envelope.representationHash
    ) {
      this.#fault(
        client,
        "protocol-violation",
        "Projection receipt does not identify the in-flight projection",
      );
      return;
    }
    client.projectionBaseline = flight.projection;
    client.lastProjectionReceipt = receipt;
    client.reseedRequired = false;
    client.inFlight = null;
    this.#releaseBudget(client.clientId);
    if (client.latestRevision === receipt.canonicalRevision) client.latestRevision = null;
    if (client.materializeRequested)
      client.latestRevision = this.#panes.get(client.paneId)?.latest?.update.revision ?? null;
    this.#pruneCanonicalRevisions(client.paneId);
    this.#schedule(client);
    this.#recordDeliveryStatus(client, this.#panes.get(client.paneId));
  }

  #materialize(client: ClientState, input: TerminalProjectionMaterialize): void {
    const request = TerminalProjectionMaterializeSchemaZ.parse(input);
    if (
      client.lastMaterialize &&
      JSON.stringify(client.lastMaterialize) === JSON.stringify(request)
    )
      return;
    const baseline = client.projectionBaseline;
    if (
      !client.negotiated.alternateScreenProjection ||
      !baseline ||
      request.workspaceName !== client.deliveryWorkspaceName ||
      request.semanticPaneId !== client.paneId ||
      request.generation !== client.negotiated.generation ||
      request.incarnation !== baseline.incarnation ||
      request.deliveryNonce !== client.negotiated.deliveryNonce ||
      request.canonicalRevision !== baseline.revision ||
      request.projectionStateHash !== baseline.hash
    ) {
      this.#fault(
        client,
        "protocol-violation",
        "History request does not identify the retained projection",
      );
      return;
    }
    client.lastMaterialize = request;
    client.materializeRequested = true;
    this.#cancelEncoding(client);
    client.latestRevision = this.#panes.get(client.paneId)?.latest?.update.revision ?? null;
    // A queued projection still owns its transaction until its receipt arrives.
    // The following complete seed then supersedes it, including at the same revision.
    this.#schedule(client);
  }

  #nack(client: ClientState, input: TerminalDeliveryNack): void {
    const nack = TerminalDeliveryNackSchemaZ.parse(input);
    const closed = client.sourceClosedFlight;
    // A decoder may have sent this NACK before observing the pane-local fault.
    // Only the exact displaced transaction is inert; unrelated feedback still
    // follows the normal protocol-violation path below.
    if (
      client.captureUnavailable &&
      !client.inFlight &&
      closed &&
      nack.workspaceName === closed.workspaceName &&
      nack.semanticPaneId === closed.semanticPaneId &&
      nack.generation === closed.generation &&
      nack.incarnation === closed.incarnation &&
      nack.deliveryNonce === closed.deliveryNonce &&
      nack.transactionId === closed.transactionId
    )
      return;
    if (nack.transactionId !== null && client.droppedTransactions.has(nack.transactionId)) return;
    const envelope = client.inFlight?.envelope;
    if (
      !envelope ||
      nack.workspaceName !== envelope.workspaceName ||
      nack.semanticPaneId !== envelope.semanticPaneId ||
      nack.generation !== envelope.generation ||
      nack.incarnation !== envelope.incarnation ||
      nack.deliveryNonce !== envelope.deliveryNonce ||
      nack.transactionId !== envelope.transactionId
    ) {
      this.#fault(client, "protocol-violation", "NACK does not identify the in-flight delivery");
      return;
    }
    this.#nacks += 1;
    client.reseedRequired = true;
    client.inFlight = null;
    this.#dropPipelined(client);
    this.#releaseBudget(client.clientId);
    this.#pruneCanonicalRevisions(client.paneId);
    this.#schedule(client);
    this.#recordDeliveryStatus(client, this.#panes.get(client.paneId));
  }

  /**
   * One pane's state could not be published. A 126 stream reopens that pane from
   * a fresh seed, with its own backoff (`state-too-large` asks for that); any
   * other client gets a fault that ends its stream.
   */
  #faultPane(client: ClientState, message: string): void {
    this.#fault(client, client.manyPane ? "state-too-large" : "protocol-violation", message);
  }

  #fault(
    client: ClientState,
    reason: "state-too-large" | "source-closed" | "protocol-violation",
    message: string,
    selectionObservation: SemanticSelectionObservation | null = null,
  ): void {
    logDeliveryFault(client, reason);
    if (this.#observability.enabled)
      try {
        const atMicros = this.#observability.nowMicros();
        const flight = client.inFlight;
        const metrics = this.metrics();
        this.#observability.recordSpan(
          "transport",
          "terminal-delivery-fault",
          atMicros,
          atMicros,
          null,
          undefined,
          Object.freeze({
            representationCacheBytes: metrics.representationCacheBytes,
            rawJournalBytes: metrics.rawJournalBytes,
            queueDepth: metrics.queueDepth,
            maxQueueDepth: metrics.maxQueueDepth,
            inFlight: metrics.inFlight,
            inFlightBytes: metrics.inFlightBytes,
            workspaceName: client.deliveryWorkspaceName,
            semanticPaneId: client.paneId,
            faultReason: reason,
            ...(selectionObservation ? terminalSelectionObservation(selectionObservation) : {}),
            ...(flight
              ? {
                  canonicalGeneration: flight.envelope.generation,
                  canonicalIncarnation: flight.envelope.incarnation,
                  canonicalRevision: flight.envelope.canonicalRevision,
                  canonicalStateHash: flight.envelope.canonicalStateHash,
                  deliveryOrdinal: flight.deliveryOrdinal,
                  transactionId: flight.envelope.transactionId,
                }
              : {}),
          }),
        );
      } catch {
        // Detailed fault diagnostics never own delivery failure handling.
      }
    this.#cancelEncoding(client);
    client.outgoing.length = 0;
    if (reason === "source-closed") client.sourceClosedFlight = client.inFlight?.envelope ?? null;
    client.inFlight = null;
    this.#dropPipelined(client);
    this.#releaseBudget(client.clientId);
    const fault: TerminalDeliveryServerMessage = {
      type: "terminal.delivery.fault",
      reason,
      message: message.slice(0, 1024),
      deliveryNonce: client.negotiated.deliveryNonce,
    };
    if (reason === "source-closed" && client.sending) {
      // A data callback may be waiting for renderer credit. Source closure is
      // authoritative control state, so send it out-of-band and retire after
      // that small frame has reached the transport instead of waiting behind
      // a transaction which can no longer become current.
      void Promise.resolve(client.accept(fault)).then(
        () => this.#closeClient(client),
        () => this.#closeClient(client),
      );
      return;
    }
    this.#enqueue(client, fault);
    client.retireAfterDrain = true;
  }

  #enqueue(client: ClientState, message: TerminalDeliveryServerMessage): void {
    this.#enqueueFactory(client, () => message);
  }

  #enqueueFactory(client: ClientState, create: () => TerminalDeliveryServerMessage): void {
    if (client.closed) return;
    client.outgoing.push(create);
    this.#maxQueueDepth = Math.max(this.#maxQueueDepth, client.outgoing.length);
    if (client.sending) return;
    client.sending = true;
    this.#scheduler.microtask(async () => {
      try {
        while (!client.closed) {
          const queued = client.outgoing.shift();
          let next = queued?.();
          // Only the newest flight can still have chunks: a pipelined
          // delivery is created only once every earlier one is fully out.
          const flight = client.pipelined.at(-1) ?? client.inFlight;
          if (!next && flight && flight.nextChunk < flight.envelope.chunkCount) {
            const index = flight.nextChunk;
            flight.nextChunk += 1;
            // A newer revision may be waiting for this flight's last chunk.
            if (flight.nextChunk === flight.envelope.chunkCount && client.latestRevision !== null)
              this.#schedule(client);
            next = {
              type: "terminal.delivery.chunk",
              transactionId: flight.envelope.transactionId,
              index,
              bytes: flight.bytes.slice(
                index * 256 * 1024,
                Math.min(flight.bytes.byteLength, (index + 1) * 256 * 1024),
              ),
            };
          }
          if (!next) break;
          await this.#withDeadline(Promise.resolve(client.accept(next)), 5_000);
        }
      } catch {
        client.outgoing.length = 0;
        try {
          client.outgoing.length = 0;
          await this.#closeClient(client, "sink-failed");
        } catch {
          // Closing a failed source is best effort and cannot escape this task.
        }
      } finally {
        client.sending = false;
        if (client.retireAfterDrain) await this.#closeClient(client).catch(() => undefined);
      }
    });
  }

  async #closeClient(
    client: ClientState,
    reason: "closed" | "sink-failed" = "closed",
  ): Promise<void> {
    if (client.closed) return;
    this.#holdResumeBase(client);
    client.closed = true;
    this.#cancelEncoding(client);
    client.resolveClosed(reason);
    if (client.lifecycleOpenRecorded)
      this.#recordDeliveryLifecycle(client, this.#panes.get(client.paneId), "close");
    client.backgroundTimer?.cancel();
    client.budgetTimer?.cancel();
    client.budgetTimer = null;
    client.outgoing.length = 0;
    this.#clients.delete(client.key);
    if (![...this.#clients.values()].some((other) => other.clientId === client.clientId)) {
      this.#priority.delete(client.clientId);
      this.#pressure.delete(client.clientId);
    } else this.#releaseBudget(client.clientId);
    this.#pruneCanonicalRevisions(client.paneId);
    await this.#leavePane(client.paneId);
  }

  /** After a client left: release the source nobody watches, drop a pane nobody has. */
  async #leavePane(semanticPaneId: string): Promise<void> {
    if (
      this.#opening(semanticPaneId) ||
      [...this.#clients.values()].some((candidate) => candidate.paneId === semanticPaneId)
    ) {
      // The live client that left may have been the source's last (capability 126).
      this.#syncSource(semanticPaneId);
      return;
    }
    const pane = this.#panes.get(semanticPaneId);
    this.#panes.delete(semanticPaneId);
    if (pane) {
      this.#clearRetainedNativeBacking(pane);
      pane.canonicalAbort.abort();
      this.#clearPendingNativeBacking(pane);
      pane.pendingCanonical.length = 0;
      pane.pendingCanonicalCells = 0;
      pane.canonicalScheduled = false;
    }
    if (pane?.source) await this.#closeSource(pane.source).catch(() => undefined);
    this.#clearCache();
  }

  #recordDeliveryLifecycle(
    client: ClientState,
    pane: PaneState | undefined,
    event: "open" | "close",
  ): boolean {
    if (!this.#observability.enabled) return false;
    const canonical = pane?.latest?.update;
    if (!canonical) return false;
    try {
      const atMicros = this.#observability.nowMicros();
      this.#observability.recordSpan(
        "transport",
        "terminal-delivery-subscriber-lifecycle",
        atMicros,
        atMicros,
        null,
        undefined,
        Object.freeze({
          workspaceName: client.deliveryWorkspaceName,
          semanticPaneId: client.paneId,
          canonicalGeneration: this.generation,
          canonicalIncarnation: canonical.incarnation,
          canonicalRevision: canonical.revision,
          canonicalStateHash: canonical.stateHash,
          deliveryClientId: client.diagnosticClientId,
          deliverySurface: client.diagnosticSurface,
          deliveryLaneId: client.diagnosticLaneId,
          deliveryRequestId: client.diagnosticRequestId,
          deliveryLifecycleEvent: event,
          deliveryPurpose: "terminal-surface",
          deliveryLifecycleOrdinal: ++this.#deliveryLifecycleOrdinal,
        }),
      );
      return true;
    } catch {
      // Detailed lifecycle evidence is fail-open for product delivery.
      return false;
    }
  }

  #recordDeliveryStatus(client: ClientState, pane: PaneState | undefined): boolean {
    if (!this.#observability.enabled || client.closed) return false;
    const canonical = pane?.latest?.update;
    if (!canonical) return false;
    try {
      const atMicros = this.#observability.nowMicros();
      this.#observability.recordSpan(
        "transport",
        "terminal-delivery-subscriber-status",
        atMicros,
        atMicros,
        null,
        undefined,
        Object.freeze({
          workspaceName: client.deliveryWorkspaceName,
          semanticPaneId: client.paneId,
          canonicalGeneration: this.generation,
          canonicalIncarnation: canonical.incarnation,
          canonicalRevision: canonical.revision,
          canonicalStateHash: canonical.stateHash,
          deliveryClientId: client.diagnosticClientId,
          deliverySurface: client.diagnosticSurface,
          deliveryLaneId: client.diagnosticLaneId,
          deliveryRequestId: client.diagnosticRequestId,
          deliveryPurpose: "terminal-surface",
          deliveryStatusOrdinal: ++this.#deliveryStatusOrdinal,
          deliveryVisibility: client.visibility,
          deliveryBaselineRevision: client.baselineRevision,
          deliveryBaselineHash: client.baselineHash,
          deliveryInFlightRevision: client.inFlight?.envelope.canonicalRevision ?? null,
          deliveryInFlightHash: client.inFlight?.envelope.canonicalStateHash ?? null,
          deliveryLatestRevision: client.latestRevision,
          deliveryClientQueueDepth: client.outgoing.length,
        }),
      );
      return true;
    } catch {
      // Detailed readiness evidence never owns terminal delivery.
      return false;
    }
  }

  async #withDeadline<T>(promise: Promise<T>, milliseconds: number): Promise<T> {
    let timer: SessionRuntimeTimer | undefined;
    try {
      return await Promise.race([
        promise,
        new Promise<never>((_, reject) => {
          timer = this.#scheduler.timer(
            () => reject(new Error("Terminal delivery sink timed out")),
            milliseconds,
          );
        }),
      ]);
    } finally {
      timer?.cancel();
    }
  }

  #cacheSet(key: string, value: CachedRepresentation): void {
    if (value.bytes.byteLength > MAX_REPRESENTATION_CACHE_BYTES) return;
    const previous = this.#cache.get(key);
    if (previous) this.#cacheBytes -= previous.bytes.byteLength;
    this.#cache.set(key, value);
    this.#cacheBytes += value.bytes.byteLength;
    while (
      this.#cache.size > MAX_REPRESENTATION_CACHE_ENTRIES ||
      this.#cacheBytes > MAX_REPRESENTATION_CACHE_BYTES
    ) {
      const first = this.#cache.entries().next().value as
        | [string, CachedRepresentation]
        | undefined;
      if (!first) break;
      this.#cache.delete(first[0]);
      this.#cacheBytes -= first[1].bytes.byteLength;
    }
  }

  #clearCache(): void {
    this.#cache.clear();
    this.#cacheBytes = 0;
  }

  #pruneCanonicalRevisions(paneId: string): void {
    const pane = this.#panes.get(paneId);
    if (!pane?.latest) return;
    const latest = pane.latest.update;
    const reachable = new Set([latest.revision]);
    for (const client of this.#clients.values()) {
      if (client.closed || client.paneId !== paneId) continue;
      const baseline = pane.revisions.get(client.baselineRevision)?.update;
      if (
        !client.reseedRequired &&
        baseline?.incarnation === latest.incarnation &&
        baseline.stateHash === client.baselineHash
      )
        reachable.add(client.baselineRevision);
      const encoding = client.encoding?.target.update;
      if (encoding?.incarnation === latest.incarnation) reachable.add(encoding.revision);
      for (const flight of [client.inFlight, ...client.pipelined])
        if (flight?.envelope.incarnation === latest.incarnation)
          reachable.add(flight.envelope.canonicalRevision);
    }
    // A hidden or slow reader owns at most one baseline and its transactions
    // (one, or TERMINAL_DELIVERY_MAX_PIPELINED for a visible pane). Historical
    // redraws with no reader cannot help a future delivery: new readers and
    // skipped revisions already receive an atomic current seed. MAX_CLIENTS
    // bounds this set to (TERMINAL_DELIVERY_MAX_PIPELINED + 1) * MAX_CLIENTS + 1 per pane.
    for (const revision of pane.revisions.keys())
      if (!reachable.has(revision)) {
        this.#releaseNativeBacking(pane.revisions.get(revision)?.nativeBacking);
        pane.revisions.delete(revision);
      }
  }

  #pruneAckSupersededCache(paneId: string): void {
    const clients = [...this.#clients.values()].filter(
      (candidate) => !candidate.closed && candidate.paneId === paneId,
    );
    for (const [key, cached] of this.#cache) {
      if (cached.cachePaneId !== paneId) continue;
      const reachable = clients.some(
        (candidate) =>
          cached.cacheBaseRevision === candidate.baselineRevision ||
          (Number.isSafeInteger(cached.cacheTargetRevision) &&
            cached.cacheTargetRevision! > candidate.baselineRevision) ||
          cached.cacheTargetRevision === candidate.inFlight?.envelope.canonicalRevision ||
          candidate.pipelined.some(
            (flight) => cached.cacheTargetRevision === flight.envelope.canonicalRevision,
          ),
      );
      if (reachable) continue;
      this.#cache.delete(key);
      this.#cacheBytes -= cached.bytes.byteLength;
    }
  }
}

export function selectExactSemanticRepresentation<T extends { readonly frame: string }>(
  encodePatch: () => { readonly payload: T; readonly bytes: Uint8Array },
  encodeSeed: () => { readonly payload: T; readonly bytes: Uint8Array },
  observe = true,
): {
  readonly payload: T;
  readonly bytes: Uint8Array;
  readonly observation?: Readonly<{
    attemptedPatchBytes: number | null;
    attemptedSeedBytes: number | null;
    selectionStatus:
      | "patch-preferred"
      | "seed-preferred"
      | "patch-fallback"
      | "legacy-patch-fallback"
      | "legacy-seed-fallback"
      | "direct-seed"
      | "direct-tombstone";
  }>;
} {
  let patch: { readonly payload: T; readonly bytes: Uint8Array };
  try {
    patch = encodePatch();
  } catch (error) {
    if (!(error instanceof TerminalDeliveryStateTooLargeError)) throw error;
    let seed;
    try {
      seed = encodeSeed();
    } catch (seedError) {
      if (!(seedError instanceof TerminalDeliveryStateTooLargeError)) throw seedError;
      throw new ExactSemanticRepresentationSelectionError(seedError.bytes, {
        attemptedPatchBytes: error.bytes,
        attemptedSeedBytes: seedError.bytes,
        selectionStatus: "seed-preferred",
      });
    }
    if (!observe) return seed;
    return {
      ...seed,
      observation: Object.freeze({
        attemptedPatchBytes: error.bytes,
        attemptedSeedBytes: seed.bytes.byteLength,
        selectionStatus: "seed-preferred" as const,
      }),
    };
  }
  if (patch.payload.frame !== "patch") {
    if (!observe) return patch;
    return {
      ...patch,
      observation: Object.freeze({
        attemptedPatchBytes: null,
        attemptedSeedBytes: patch.payload.frame === "seed" ? patch.bytes.byteLength : null,
        selectionStatus:
          patch.payload.frame === "seed" ? ("direct-seed" as const) : ("direct-tombstone" as const),
      }),
    };
  }
  if (patch.bytes.byteLength <= TERMINAL_DELIVERY_PATCH_TO_SEED_BYTES) {
    if (!observe) return patch;
    return {
      ...patch,
      observation: Object.freeze({
        attemptedPatchBytes: patch.bytes.byteLength,
        attemptedSeedBytes: null,
        selectionStatus: "patch-preferred" as const,
      }),
    };
  }
  try {
    const seed = encodeSeed();
    const selected = patch.bytes.byteLength <= seed.bytes.byteLength ? patch : seed;
    if (!observe) return selected;
    return {
      ...selected,
      observation: Object.freeze({
        attemptedPatchBytes: patch.bytes.byteLength,
        attemptedSeedBytes: seed.bytes.byteLength,
        selectionStatus:
          selected === patch ? ("patch-preferred" as const) : ("seed-preferred" as const),
      }),
    };
  } catch (error) {
    if (!(error instanceof TerminalDeliveryStateTooLargeError)) throw error;
    if (!observe) return patch;
    return {
      ...patch,
      observation: Object.freeze({
        attemptedPatchBytes: patch.bytes.byteLength,
        attemptedSeedBytes: error.bytes,
        selectionStatus: "patch-fallback" as const,
      }),
    };
  }
}

function completeSemanticSelectionObservation(
  observation: ExactSemanticSelectionObservation,
  selectedEncoding: "semantic-v1" | "semantic-compact-v1" | "semantic-binary-v1",
  legacyAttempts: Readonly<{ patchBytes: number | null; seedBytes: number | null }> | null,
): SemanticSelectionObservation {
  const compact = selectedEncoding === "semantic-compact-v1";
  return Object.freeze({
    ...observation,
    attemptedLegacyPatchBytes: compact
      ? (legacyAttempts?.patchBytes ?? null)
      : observation.attemptedPatchBytes,
    attemptedLegacySeedBytes: compact
      ? (legacyAttempts?.seedBytes ?? null)
      : observation.attemptedSeedBytes,
    attemptedLegacyPatchAtLeastBytes: null,
    attemptedLegacySeedAtLeastBytes: null,
    attemptedLegacyPatchSizeCapped: false,
    attemptedLegacySeedSizeCapped: false,
    attemptedCompactPatchBytes: compact ? observation.attemptedPatchBytes : null,
    attemptedCompactSeedBytes: compact ? observation.attemptedSeedBytes : null,
    selectedEncoding,
  });
}

function legacyFallbackObservation(
  frame: "seed" | "patch",
  compactBytes: number,
  legacyBytes: number,
): SemanticSelectionObservation {
  return Object.freeze({
    attemptedPatchBytes: frame === "patch" ? legacyBytes : null,
    attemptedSeedBytes: frame === "seed" ? legacyBytes : null,
    attemptedLegacyPatchBytes: frame === "patch" ? legacyBytes : null,
    attemptedLegacySeedBytes: frame === "seed" ? legacyBytes : null,
    attemptedLegacyPatchAtLeastBytes: null,
    attemptedLegacySeedAtLeastBytes: null,
    attemptedLegacyPatchSizeCapped: false,
    attemptedLegacySeedSizeCapped: false,
    attemptedCompactPatchBytes: frame === "patch" ? compactBytes : null,
    attemptedCompactSeedBytes: frame === "seed" ? compactBytes : null,
    selectedEncoding: "semantic-v1",
    selectionStatus: frame === "patch" ? "legacy-patch-fallback" : "legacy-seed-fallback",
  });
}

function legacyFallbackFromSelection(
  legacy: ExactSemanticSelectionObservation,
  compact: ExactSemanticSelectionObservation,
  frame: string,
): SemanticSelectionObservation {
  return Object.freeze({
    attemptedPatchBytes: legacy.attemptedPatchBytes,
    attemptedSeedBytes: legacy.attemptedSeedBytes,
    attemptedLegacyPatchBytes: legacy.attemptedPatchBytes,
    attemptedLegacySeedBytes: legacy.attemptedSeedBytes,
    attemptedLegacyPatchAtLeastBytes: null,
    attemptedLegacySeedAtLeastBytes: null,
    attemptedLegacyPatchSizeCapped: false,
    attemptedLegacySeedSizeCapped: false,
    attemptedCompactPatchBytes: compact.attemptedPatchBytes,
    attemptedCompactSeedBytes: compact.attemptedSeedBytes,
    selectedEncoding: "semantic-v1",
    selectionStatus: frame === "patch" ? "legacy-patch-fallback" : "legacy-seed-fallback",
  });
}

function failedCompactAndLegacyObservation(
  frame: "seed" | "patch",
  compactBytes: number,
  legacyError: TerminalDeliveryStateTooLargeError,
): SemanticSelectionObservation {
  const capped = legacyError instanceof TerminalDeliveryPreaccountLimitError;
  return Object.freeze({
    attemptedPatchBytes: frame === "patch" ? compactBytes : null,
    attemptedSeedBytes: frame === "seed" ? compactBytes : null,
    attemptedLegacyPatchBytes: !capped && frame === "patch" ? legacyError.bytes : null,
    attemptedLegacySeedBytes: !capped && frame === "seed" ? legacyError.bytes : null,
    attemptedLegacyPatchAtLeastBytes: capped && frame === "patch" ? legacyError.atLeastBytes : null,
    attemptedLegacySeedAtLeastBytes: capped && frame === "seed" ? legacyError.atLeastBytes : null,
    attemptedLegacyPatchSizeCapped: capped && frame === "patch",
    attemptedLegacySeedSizeCapped: capped && frame === "seed",
    attemptedCompactPatchBytes: frame === "patch" ? compactBytes : null,
    attemptedCompactSeedBytes: frame === "seed" ? compactBytes : null,
    selectedEncoding: "semantic-compact-v1",
    selectionStatus: frame === "patch" ? "patch-preferred" : "direct-seed",
  });
}

function failedCompactAndLegacySelectionObservation(
  compact: ExactSemanticSelectionObservation,
  legacy: ExactSemanticSelectionObservation,
): SemanticSelectionObservation {
  return Object.freeze({
    attemptedPatchBytes: compact.attemptedPatchBytes,
    attemptedSeedBytes: compact.attemptedSeedBytes,
    attemptedLegacyPatchBytes: legacy.attemptedPatchBytes,
    attemptedLegacySeedBytes: legacy.attemptedSeedBytes,
    attemptedLegacyPatchAtLeastBytes: null,
    attemptedLegacySeedAtLeastBytes: null,
    attemptedLegacyPatchSizeCapped: false,
    attemptedLegacySeedSizeCapped: false,
    attemptedCompactPatchBytes: compact.attemptedPatchBytes,
    attemptedCompactSeedBytes: compact.attemptedSeedBytes,
    selectedEncoding: "semantic-compact-v1",
    selectionStatus: compact.selectionStatus,
  });
}

function terminalSelectionObservation(observation: SemanticSelectionObservation) {
  return Object.freeze({
    selectionStatus: observation.selectionStatus,
    selectedEncoding: observation.selectedEncoding,
    attemptedLegacyPatchBytes: observation.attemptedLegacyPatchBytes,
    attemptedLegacySeedBytes: observation.attemptedLegacySeedBytes,
    attemptedLegacyPatchAtLeastBytes: observation.attemptedLegacyPatchAtLeastBytes,
    attemptedLegacySeedAtLeastBytes: observation.attemptedLegacySeedAtLeastBytes,
    attemptedLegacyPatchSizeCapped: observation.attemptedLegacyPatchSizeCapped,
    attemptedLegacySeedSizeCapped: observation.attemptedLegacySeedSizeCapped,
    attemptedCompactPatchBytes: observation.attemptedCompactPatchBytes,
    attemptedCompactSeedBytes: observation.attemptedCompactSeedBytes,
  });
}

function semanticSelectionObservationFromError(
  error: unknown,
): SemanticSelectionObservation | null {
  return error instanceof TerminalDeliveryRepresentationSelectionError
    ? error.selectionObservation
    : null;
}

/**
 * How far a coalesced diff may go. Before 126 a patch stays under the
 * cooperative seed boundary and compares as many cells by value. Under 126
 * (#978) a patch may be as large as the seed it replaces, up to
 * TERMINAL_DELIVERY_MAX_PATCH_CELLS, and rows that are
 * not the same objects are compared up to TERMINAL_DELIVERY_PROOF_CELLS.
 */
interface DiffLimits {
  readonly patchCells: number;
  readonly proof: { cells: number };
  /** Find a history trim by row value when no row object is shared (126). */
  readonly trimByValue: boolean;
}

function legacyDiffLimits(): DiffLimits {
  return {
    patchCells: TERMINAL_COMPACT_COOPERATIVE_SEED_CELLS,
    proof: { cells: TERMINAL_COMPACT_COOPERATIVE_SEED_CELLS },
    trimByValue: false,
  };
}

/** The grid and history rows a patch carries. */
function patchRowCount(patch: TerminalReplicaPatchPayload): number {
  return (
    patch.rows.length + (patch.historyDelta?.append.length ?? 0) + (patch.history?.length ?? 0)
  );
}

function semanticPayload(
  baselineRevision: number,
  baseline: TerminalReplicaSnapshot | null,
  target: RevisionRecord,
  baselineIncarnation?: string,
  limits: DiffLimits = legacyDiffLimits(),
  provedTrim?: number,
): TerminalSemanticDeliveryPayload {
  const update = target.update;
  if (!target.state.snapshot) {
    if (update.type !== "terminal.tombstone") throw new TypeError("Missing tombstone update");
    return {
      frame: "tombstone",
      baseRevision: Math.max(0, baselineRevision),
      revision: update.revision,
      tombstone: update.tombstone,
    };
  }
  // Adjacent canonical patches are already the cheapest exact diff. Preserve
  // this direct path before considering an exact coalesced snapshot patch.
  if (baseline && update.type === "terminal.patch" && update.baseRevision === baselineRevision)
    return {
      frame: "patch",
      baseRevision: baselineRevision,
      revision: update.revision,
      patch: update.patch,
    };
  // A skipped revision may still have an exact small representation. Only
  // append-only history is proved here; trim/reflow and changed dimensions
  // retain the full seed boundary. Equality includes wrapped and all cells.
  const snapshot = target.state.snapshot;
  // #994: a trim the caller proved keeps every retained row the same object.
  const trim = baseline
    ? (provedTrim ?? historyTrim(baseline.history, snapshot.history, limits.trimByValue))
    : 0;
  if (
    baseline &&
    baselineIncarnation === update.incarnation &&
    baseline.cols === snapshot.cols &&
    baseline.rows === snapshot.rows &&
    baseline.history.length - trim <= snapshot.history.length
  ) {
    // Identity reuse is cheap, but detached equal histories must not turn a
    // cooperative seed into an unbounded synchronous cell comparison.
    const equal = (
      left: TerminalReplicaSnapshot["grid"][number],
      right: TerminalReplicaSnapshot["grid"][number],
    ) => rowsEqualWithin(left, right, limits.proof);
    for (let index = trim; provedTrim === undefined && index < baseline.history.length; index++)
      if (equal(baseline.history[index]!, snapshot.history[index - trim]!) !== true)
        return semanticSeed(target);
    const rows: { index: number; row: TerminalReplicaSnapshot["grid"][number] }[] = [];
    for (let index = 0; index < snapshot.grid.length; index++) {
      const same = equal(baseline.grid[index]!, snapshot.grid[index]!);
      if (same === null) return semanticSeed(target);
      if (!same) rows.push({ index, row: snapshot.grid[index]! });
    }
    const retained = baseline.history.length - trim;
    const appendedRows = snapshot.history.length - retained;
    // Compact patches serialize synchronously. Do not move a large appended
    // suffix or repaint across the seed-only cooperative encoding boundary.
    if ((rows.length + appendedRows) * snapshot.cols >= limits.patchCells)
      return semanticSeed(target);
    const append = snapshot.history.slice(retained);
    return {
      frame: "patch",
      baseRevision: baselineRevision,
      revision: update.revision,
      patch: {
        rows,
        ...(append.length || trim ? { historyDelta: { trim, append } } : {}),
        cursor: snapshot.cursor,
        modes: snapshot.modes,
        placements: snapshot.placements,
        bootstrap: snapshot.bootstrap,
      },
    };
  }
  return semanticSeed(target);
}

/**
 * Whether two rows are equal: free when they are the same object, otherwise a
 * value comparison charged to `proof`. Null once the proof budget is spent.
 */
function rowsEqualWithin(
  left: TerminalReplicaRow,
  right: TerminalReplicaRow,
  proof: { cells: number },
): boolean | null {
  if (left === right) return true;
  proof.cells -= right.cells.length;
  return proof.cells >= 0 ? terminalReplicaRowsEqual(left, right) : null;
}

/**
 * Capability 126 (#975): one scroll operation for the rows a scroll moved.
 * Proved row by row against the client's state: the rows that joined history
 * left the top of the client's screen, and every other unchanged row moved up
 * by as many. Anything not proved keeps the plain patch, so the alternate
 * screen (no rows join history) and resizes are never scrolled.
 */
function scrollPatch(
  baseline: TerminalReplicaSnapshot,
  target: TerminalReplicaSnapshot,
  patch: TerminalDeliveryPatchPayload,
): TerminalDeliveryPatchPayload {
  const append = patch.historyDelta?.append ?? [];
  const rows = baseline.rows;
  if (
    patch.scroll ||
    patch.dimensions ||
    patch.history ||
    append.length === 0 ||
    patch.rows.length < 2 ||
    baseline.cols !== target.cols ||
    rows !== target.rows ||
    baseline.grid.length !== rows ||
    target.grid.length !== rows
  )
    return patch;
  let comparisonCells = 0;
  const equal = (left: TerminalReplicaRow, right: TerminalReplicaRow) => {
    if (left === right) return true;
    comparisonCells += right.cells.length;
    return comparisonCells <= TERMINAL_COMPACT_COOPERATIVE_SEED_CELLS
      ? terminalReplicaRowsEqual(left, right)
      : null;
  };
  let up = 0;
  while (up < append.length && up < rows - 1) {
    const same = equal(baseline.grid[up]!, append[up]!);
    if (same === null) return patch;
    if (!same) break;
    up += 1;
  }
  if (up === 0) return patch;
  const residual: { index: number; row: TerminalReplicaRow }[] = [];
  for (let index = 0; index < rows; index++) {
    if (index >= rows - up) {
      residual.push({ index, row: target.grid[index]! });
      continue;
    }
    const same = equal(baseline.grid[index + up]!, target.grid[index]!);
    if (same === null) return patch;
    if (!same) residual.push({ index, row: target.grid[index]! });
  }
  if (residual.length >= patch.rows.length) return patch;
  const rest = append.slice(up);
  const trim = patch.historyDelta?.trim ?? 0;
  const { historyDelta: _replaced, ...others } = patch;
  void _replaced;
  return {
    ...others,
    rows: residual,
    ...(rest.length > 0 || trim > 0 ? { historyDelta: { trim, append: rest } } : {}),
    scroll: { up, intoHistory: true },
  };
}

/**
 * How many of the baseline's oldest history rows the target dropped, proved by
 * row identity only: the replica keeps each surviving row object when tmux
 * trims at its history-limit. Zero when nothing was trimmed or no shift is
 * proved; the caller still checks every retained row exactly.
 */
function historyTrim(
  baseline: TerminalReplicaSnapshot["history"],
  target: TerminalReplicaSnapshot["history"],
  byValue = false,
): number {
  const first = target[0];
  if (first === undefined || baseline[0] === first) return 0;
  const byIdentity = historyTrimByIdentity(baseline, target, first);
  if (byIdentity > 0 || !byValue) return byIdentity;
  return historyTrimByValue(baseline, target, first);
}

/**
 * #978: a trim as a reseeded history shows it: the rows are equal but no row
 * object is shared (a parked owner reseeds on thaw). It only proposes a trim:
 * the first row and the last retained row must match, and the callers prove
 * every retained row by value within their proof budget, else they seed. A
 * scan stops at a row's first differing cell, so it costs a few cells a row.
 */
function historyTrimByValue(
  baseline: TerminalReplicaSnapshot["history"],
  target: TerminalReplicaSnapshot["history"],
  first: TerminalReplicaRow,
): number {
  if (terminalReplicaRowsEqual(baseline[0]!, first)) return 0;
  let candidates = 0;
  for (let trim = 1; trim < baseline.length; trim++) {
    if (!terminalReplicaRowsEqual(baseline[trim]!, first)) continue;
    if (++candidates > 4) return 0;
    const retained = baseline.length - trim;
    if (retained > target.length) continue;
    if (terminalReplicaRowsEqual(baseline[baseline.length - 1]!, target[retained - 1]!))
      return trim;
  }
  return 0;
}

function historyTrimByIdentity(
  baseline: TerminalReplicaSnapshot["history"],
  target: TerminalReplicaSnapshot["history"],
  first: TerminalReplicaRow,
): number {
  // A shared row object (a blank row) can recur; prove at most a few shifts.
  let candidates = 0;
  for (let trim = 1; trim < baseline.length; trim++) {
    if (baseline[trim] !== first) continue;
    if (++candidates > 4) return 0;
    const retained = baseline.length - trim;
    if (retained > target.length) continue;
    let same = true;
    for (let index = 0; index < retained; index++)
      if (baseline[trim + index] !== target[index]) {
        same = false;
        break;
      }
    if (same) return trim;
  }
  return 0;
}

interface CanonicalMergeBase {
  readonly snapshot: TerminalReplicaSnapshot;
  readonly revision: number;
  readonly incarnation: string;
}

/**
 * #993: queued canonical updates, oldest first, as one update of the newest
 * state, or null when they do not chain. A newest seed replaces everything
 * before it. Otherwise each patch after the last queued seed (or after `base`)
 * must patch exactly the revision before it, and they fold into a seed of the
 * newest revision and hash. The reducer still checks that hash, so a fold
 * that differs from the source is refused, never published.
 */
function mergeCanonicalUpdates(
  base: CanonicalMergeBase | null,
  updates: readonly CanonicalTerminalReplicaUpdate[],
): CanonicalTerminalReplicaUpdate | null {
  const newest = updates.at(-1);
  if (!newest || newest.type === "terminal.tombstone") return null;
  if (newest.type === "terminal.seed")
    return updates.every((update) => update === newest || update.revision < newest.revision)
      ? newest
      : null;
  let seedAt = updates.length - 1;
  while (seedAt >= 0 && updates[seedAt]!.type !== "terminal.seed") seedAt -= 1;
  const from = seedAt >= 0 ? (updates[seedAt] as CanonicalTerminalReplicaSeed) : base;
  if (!from) return null;
  let { snapshot, revision } = from;
  for (const update of updates.slice(seedAt + 1)) {
    if (
      update.type !== "terminal.patch" ||
      update.incarnation !== from.incarnation ||
      update.baseRevision !== revision
    )
      return null;
    try {
      snapshot = applyTerminalReplicaPatch(snapshot, update.patch);
    } catch {
      return null;
    }
    revision = update.revision;
  }
  const { baseRevision: _base, patch: _patch, ...metadata } = newest;
  void _base;
  void _patch;
  return { ...metadata, type: "terminal.seed", snapshot };
}

/** Account represented cells without traversing/serializing the snapshot. */
function canonicalUpdateCellCost(update: CanonicalTerminalReplicaUpdate): number {
  if (update.type === "terminal.tombstone") return 0;
  if (update.type === "terminal.seed")
    return update.snapshot.cols * (update.snapshot.grid.length + update.snapshot.history.length);
  const rows =
    update.patch.rows.length +
    (update.patch.history?.length ?? 0) +
    (update.patch.historyDelta?.append.length ?? 0);
  return Math.max(update.cols, update.patch.dimensions?.cols ?? update.cols) * rows;
}

function encodeLegacySemanticCandidate(payload: TerminalSemanticDeliveryPayload): Uint8Array {
  const preaccounted = preaccountSemanticTerminalUpdateBytes(
    payload,
    TERMINAL_DELIVERY_MAX_REPRESENTATION_BYTES,
  );
  if (!preaccounted.exact)
    throw new TerminalDeliveryPreaccountLimitError(preaccounted.atLeastBytes);
  const bytes = encodeSemanticTerminalUpdate(payload);
  if (bytes.byteLength !== preaccounted.bytes)
    throw new TypeError("Legacy semantic byte preaccount did not match encoding");
  return bytes;
}

function semanticSeed(target: RevisionRecord): TerminalSemanticDeliveryPayload {
  if (!target.state.snapshot) throw new TypeError("Cannot seed a tombstone");
  return { frame: "seed", revision: target.update.revision, snapshot: target.state.snapshot };
}

function emptyTombstone(): CachedRepresentation {
  return {
    bytes: new Uint8Array(),
    frame: "tombstone",
    canonicalEquivalent: false,
    history: "not-applicable",
  };
}

/** #978: what a held base's history rows depend on; a resume must negotiate the same. */
function resumeRepresentation(
  negotiated: Extract<TerminalDeliveryNegotiationResult, { accepted: true }>["negotiated"],
): string {
  return cacheKey([
    negotiated.encoding,
    negotiated.fallbackEncoding ?? "no-fallback",
    negotiated.partialHistory ?? "complete",
    negotiated.alternateScreenProjection ?? "no-projection",
    negotiated.richPlacements ? "rich" : "plain",
  ]);
}

function cacheKey(parts: readonly (string | number)[]): string {
  return JSON.stringify(parts);
}

function rejectedConnection(
  negotiation: TerminalDeliveryNegotiationResult,
): TerminalDeliveryConnection {
  return {
    negotiation,
    closed: Promise.resolve("closed"),
    ack: () => undefined,
    nack: () => undefined,
    setVisibility: () => undefined,
    close: async () => undefined,
  };
}

function joinBytes(chunks: readonly Uint8Array[]): Uint8Array {
  const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  const joined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    joined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return joined;
}

/**
 * One info line per fault a client is sent, so a client's drop has a daemon-side
 * record. Ids and fixed reasons only: the fault message can carry source text.
 */
function logDeliveryFault(
  client: Pick<ClientState, "paneId" | "deliveryWorkspaceName">,
  reason: "state-too-large" | "source-closed" | "protocol-violation",
  cause?: "source-restarted" | "capture-unavailable",
): void {
  logger.info("terminal-delivery", "fault sent to client", {
    reason,
    ...(cause ? { cause } : {}),
    pane: client.paneId,
    workspace: client.deliveryWorkspaceName,
  });
}
