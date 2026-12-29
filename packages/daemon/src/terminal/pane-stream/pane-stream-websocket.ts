import type { SurfaceViewerDemand } from "../graphics/native-surface-demand.ts";
import {
  TERMINAL_SURFACE_MAX_CONTROL_BYTES,
  TERMINAL_SURFACE_CAPABILITY_VERSION,
  type TerminalSurfaceReceiver,
} from "@tmux-ide/contracts";
import {
  PANE_STREAM_PANE_FAULT_MAX_RETRY_MS,
  type PaneStreamPaneFaultFrame,
} from "@tmux-ide/contracts";
import type {
  NativeSurfaceProviderRegistry,
  NativeSurfaceSession,
} from "../graphics/native-surface-provider.ts";
import { NativeSurfaceViewer } from "../graphics/native-surface-viewer.ts";
import { compressGraphicsChunk } from "../graphics/compress-chunk.ts";
import {
  TERMINAL_GRAPHICS_COMPRESSED_CAPABILITY_VERSION,
  TERMINAL_GRAPHICS_COMPRESSED_LOCAL_CAPABILITY_VERSION,
  TERMINAL_PROJECTION_CAPABILITY_VERSION,
  TERMINAL_PROJECTION_LOCAL_CAPABILITY_VERSION,
  type TerminalProjectionReceipt,
  type TerminalProjectionMaterialize,
  type TerminalDeliveryHistoryRequest,
} from "@tmux-ide/contracts";
import type { LocalImageOwner } from "../graphics/local-image-owner.ts";
import {
  PANE_STREAM_INPUT_LIFETIME_CAPABILITY_VERSION,
  PANE_STREAM_INPUT_BYTES_CAPABILITY_VERSION,
  PANE_STREAM_BROWSER_ICON_CAPABILITY_VERSION,
  PANE_STREAM_READER_CAPABILITY_VERSION,
  PANE_STREAM_MANY_PANE_CAPABILITY_VERSION,
  PANE_STREAM_BROWSER_KIND_CAPABILITY_VERSION,
  PANE_STREAM_CHAT_BADGE_CAPABILITY_VERSION,
  PANE_STREAM_READER_TOPOLOGY_BUNDLE_CAPABILITY_VERSION,
  PANE_STREAM_TOPOLOGY_IN_PLACE_CAPABILITY_VERSION,
  PANE_STREAM_PANE_HELD_CLOSE_CODE,
  paneHeldCloseReason,
  type PaneStreamInputLifetime,
  type PaneStreamPaneHold,
} from "@tmux-ide/contracts";
import { MirrorPaneHeldError } from "../mirror/pane-hold.ts";
import { inflateSync } from "node:zlib";
import { type WindowLinkTopology } from "@tmux-ide/contracts";
import type {
  TerminalDeliveryGraphics,
  TerminalDeliveryResumeCursor,
} from "../session-runtime/terminal-delivery-hub.ts";
import { z } from "zod";
import type { DeviceGrant } from "../../command-center/device-access.ts";
import { logger } from "../../lib/log.ts";
import type { TmuxServerOwnerRetirement } from "../../lib/tmux-server-owners.ts";
import {
  PANE_STREAM_MAX_HELD_DELTAS,
  PANE_STREAM_MAX_OUTPUT_BYTES,
  PANE_STREAM_MAX_PANES,
  PANE_STREAM_MAX_SEED_BYTES,
  PANE_STREAM_PROTOCOL_VERSION,
  PANE_STREAM_REDEEM_PATH,
  PANE_STREAM_WEBSOCKET_SUBPROTOCOL,
  TERMINAL_GRAPHICS_BLOB_CHUNK_BYTES,
  TERMINAL_DELIVERY_BINARY_CAPABILITY_VERSION,
  TERMINAL_DELIVERY_BINARY_LOCAL_CAPABILITY_VERSION,
  TERMINAL_GRAPHICS_BINARY_CAPABILITY_VERSION,
  TERMINAL_GRAPHICS_LOCAL_CAPABILITY_VERSION,
  encodeTerminalGraphicsBinary,
  encodeTerminalDeliveryBinaryChunk,
  TERMINAL_GRAPHICS_CELL_PIXELS_CAPABILITY_VERSION,
  TERMINAL_GRAPHICS_PRECISE_PIXELS_CAPABILITY_VERSION,
  TERMINAL_GRAPHICS_LEGACY_MAX_IMAGE_BYTES,
  TERMINAL_GRAPHICS_ZLIB_CAPABILITY_VERSION,
  type TerminalGraphicsState,
  PaneStreamClientFrameSchemaZ,
  PaneStreamLoopbackWebSocketUrlSchemaZ,
  PaneStreamRedeemFrameSchemaZ,
  PaneStreamServerFrameSchemaZ,
  sharedMonotonicMicros,
  type PaneStreamErrorFrameCode,
  type PaneStreamServerFrame,
  type PaneStreamLeaseRequest,
  type PaneStreamRedeemFrame,
  type PaneStreamViewerMode,
  type PaneStreamDiagnosticCapability,
  type SessionRuntimeSemanticIntent,
  type SessionRuntimeTerminalInput,
  type CausalCellProbeV1,
  type SessionRuntimeActivityKind,
  type SessionRuntimeAuthorityKind,
  type SessionRuntimeAuthorityLease,
  type SessionRuntimeAuthoritySnapshot,
  type SessionRuntimePresenceState,
  type TerminalDeliveryAck,
  type TerminalDeliveryNack,
  type TerminalDeliveryOffer,
  type TerminalDeliveryNegotiationResult,
  type TerminalDeliveryServerMessage,
  type TerminalDeliveryVisibility,
  type TerminalDeliveryPressure,
  type WorkspaceMultiplexerMutationResult,
} from "@tmux-ide/contracts";
import type {
  MirrorLayoutAuthoritySnapshot,
  MirrorLayoutEvent,
  MirrorPaneEvent,
  MirrorSessionDescription,
} from "../mirror/events.ts";
import type {
  MirrorLayoutSubscription,
  MirrorSubscribeRequest,
  MirrorSubscription,
} from "../mirror/mirror-service.ts";
import type { CausalCellLedgerResult } from "../session-runtime/causal-cell-ledger.ts";
import {
  canonicalOriginOrNull,
  digestSecret,
  digestsEqual,
  rawDataByteLength,
  rawDataToBuffer,
  safeCloseSocket,
  strictJsonParse,
} from "../attachments/admission-util.ts";
import type { DirectTerminalSocket } from "../attachments/direct-websocket.ts";
import type { SessionRuntimeObservability } from "../session-runtime/runtime-observability.ts";
import {
  type SessionDropCause,
  SessionRuntimeControllerLeaseError,
  SessionRuntimeInputLifetimeEndedError,
} from "../session-runtime/registry.ts";
import { terminalDeliveryObservationOrdinal } from "../session-runtime/terminal-delivery-observation-identity.ts";
import {
  PaneStreamLeaseError,
  type IssuedPaneStreamLease,
  type PaneStreamLeaseBinding,
  type PaneStreamLeaseDescriptor,
} from "./lease-manager.ts";
import { layoutSnapshotFrame, maxLayoutWindows } from "./layout-snapshot-frame.ts";
import {
  DEFAULT_PANE_STREAM_FLOW_BUDGETS,
  PaneStreamWireLedger,
  type PaneStreamFlowBudgets,
} from "./wire-ledger.ts";

/**
 * The pane-stream WebSocket endpoint (m43 card 2): redeems a one-time `ps2_`
 * ticket and bridges MirrorService subscriptions to wire frames. Admission is
 * the direct-websocket discipline verbatim — Origin-gated upgrade reservation,
 * digest-only pending tickets, one text redemption frame, delivery-bound TTL —
 * applied to a session-scoped lease whose pane set was enumerated at issue.
 *
 * Flow control at the wire is a LEDGER per (client x pane x owner): a stalled
 * client freezes ONLY its own MirrorService subscription for the exhausted
 * pane (siblings and other clients keep flowing; the upstream control-mode
 * pause engages only when every subscriber of a pane is parked, which the
 * session channel already models), tickets force-return on WS close within
 * one tick, and thaw rides the service's atomic reseed.
 */
export { PANE_STREAM_REDEEM_PATH, PANE_STREAM_WEBSOCKET_SUBPROTOCOL };
export const PANE_STREAM_MAX_REDEMPTION_BYTES = 4 * 1024;
export const PANE_STREAM_MAX_CONTROL_BYTES = 4 * 1024;

export interface PaneStreamShutdownClose {
  readonly code: number;
  readonly reason: "daemon-shutdown" | "tmux-server-retired" | "daemon-restarting";
}
/** The daemon process (or its whole generation) is going away. */
export const PANE_STREAM_DAEMON_SHUTDOWN_CLOSE: PaneStreamShutdownClose = Object.freeze({
  code: 1001,
  reason: "daemon-shutdown",
});
/**
 * Only this tmux server owner was retired; the daemon is still up. 1012
 * (service restart) asks the client to list the servers again and reconnect
 * now, without the backoff a vanished daemon deserves (#840).
 */
export const PANE_STREAM_OWNER_RETIRED_CLOSE: PaneStreamShutdownClose = Object.freeze({
  code: 1012,
  reason: "tmux-server-retired",
});
/**
 * The process restarts its daemon generation in place (tmux server replaced,
 * settings restart). A new generation follows at once, possibly on another
 * port: read daemon.json again and reconnect now.
 */
export const PANE_STREAM_DAEMON_RESTARTING_CLOSE: PaneStreamShutdownClose = Object.freeze({
  code: 1012,
  reason: "daemon-restarting",
});
/** What an owner's streams are told when it is disposed for this reason. */
export function paneStreamCloseForRetirement(
  retirement: TmuxServerOwnerRetirement | undefined,
): PaneStreamShutdownClose {
  if (retirement === undefined || retirement === "shutdown")
    return PANE_STREAM_DAEMON_SHUTDOWN_CLOSE;
  return retirement === "generation-restart"
    ? PANE_STREAM_DAEMON_RESTARTING_CLOSE
    : PANE_STREAM_OWNER_RETIRED_CLOSE;
}
export const PANE_STREAM_MAX_REDEMPTION_MS = 1_000;

const WS_OPEN = 1;
const SESSION_DROPPED_GRACE_MS = 100;
const CANONICAL_KEY_INPUT_FRAME_PREFIX = Buffer.from('{"kind":"key",', "utf8");
const CANONICAL_TEXT_INPUT_FRAME_PREFIX = Buffer.from('{"kind":"text",', "utf8");
const SEMANTIC_BACKEND_REFUSALS = new Set([
  "pane_inventory_not_ready",
  "pane_identity_changed_before_select",
  "pane_not_active",
]);

type SemanticIntentRefusalCode = Extract<
  Extract<PaneStreamServerFrame, { type: "semantic-intent-ack" }>["outcome"],
  { status: "rejected" }
>["code"];

/** An app closes the whole connection on a code that isn't in the contract. */
const SEMANTIC_INTENT_REFUSAL_CODES: ReadonlySet<string> = new Set([
  "controller-conflict",
  "controller-target-unavailable",
  "stale-controller-lease",
  "invalid-client-capability",
  "invalid-source-pane-binding",
  "intent-session-mismatch",
  "intent-rejected",
  "intent-timed-out",
  "pane_inventory_not_ready",
  "pane_identity_changed_before_select",
  "pane_not_active",
  "stream-unavailable",
] satisfies SemanticIntentRefusalCode[]);

function semanticIntentRefusalCode(reason: string): SemanticIntentRefusalCode {
  // Apps don't know this reason. After a time-out they don't know the outcome
  // either, and that is what they must take from it.
  if (reason === "mutation_unverified") return "intent-timed-out";
  return SEMANTIC_INTENT_REFUSAL_CODES.has(reason)
    ? (reason as SemanticIntentRefusalCode)
    : "stream-unavailable";
}

/**
 * Released apps refuse a code that they don't know, so "busy" and "unknown"
 * share one with the outcome that asks the same of the caller. The message
 * tells them apart.
 */
function intentCode(outcome: string): string {
  if (outcome === "busy") return "intent-rejected";
  if (outcome === "unknown") return "intent-timed-out";
  return `intent-${outcome}`;
}

function semanticBackendRefusal(error: unknown): string | null {
  let candidate = error;
  for (let depth = 0; depth < 3; depth += 1) {
    if (!candidate || typeof candidate !== "object") return null;
    const context = "context" in candidate ? candidate.context : null;
    const reason =
      context && typeof context === "object" && "reason" in context ? context.reason : null;
    if (typeof reason === "string" && SEMANTIC_BACKEND_REFUSALS.has(reason)) return reason;
    if ("code" in candidate && candidate.code === "mutation_unverified")
      return "mutation_unverified";
    candidate = "cause" in candidate ? candidate.cause : null;
  }
  return null;
}
const TYPE_FIRST_INPUT_FRAME_PREFIX = Buffer.from('{"type":"input",', "utf8");

/**
 * #882: the panes a stream can attach to and the layout covers. A floating
 * pane is listed by the description but has no tiled cell, so it is left out.
 */
function tiledPanes(described: MirrorSessionDescription): MirrorSessionDescription["panes"] {
  return described.panes.filter((pane) => pane.floating !== true);
}

function startsWithBuffer(raw: Buffer, prefix: Buffer): boolean {
  return (
    raw.length >= prefix.length && raw.compare(prefix, 0, prefix.length, 0, prefix.length) === 0
  );
}

function hasCanonicalInputFramePrefix(raw: Buffer): boolean {
  return (
    startsWithBuffer(raw, CANONICAL_KEY_INPUT_FRAME_PREFIX) ||
    startsWithBuffer(raw, CANONICAL_TEXT_INPUT_FRAME_PREFIX) ||
    startsWithBuffer(raw, TYPE_FIRST_INPUT_FRAME_PREFIX)
  );
}
const TicketPattern = /^ps2_[A-Za-z0-9_-]{43}$/u;
const BindingIdSchemaZ = z
  .string()
  .min(1)
  .max(4096)
  .refine((value) => !value.includes("\0"));

/** The mirror surface the endpoint consumes (MirrorService satisfies it). */
export interface PaneStreamMirror {
  describeSession(session: string): Promise<MirrorSessionDescription>;
  /** Registered-window ownership is being read again (a session came or went). */
  windowOwnershipPending?(): boolean;
  verifyWindowOwnership?(): Promise<void>;
  describeSessionAuthority?(
    session: string,
    expectedSemanticPaneIds?: readonly string[],
  ): Promise<{ readonly description: MirrorSessionDescription; readonly runtimeSessionId: string }>;
  subscribe(request: MirrorSubscribeRequest): Promise<MirrorSubscription>;
  /** #872: a person's retry; the panes' next recoveries ask tmux even inside a hold. */
  liftRecoveryHolds?(session: string, semanticPaneIds: readonly string[]): void;
  subscribeLayout?(
    session: string,
    onLayout: (event: MirrorLayoutEvent) => void,
    authority?: {
      readonly expectedSemanticPaneIds: readonly string[];
      readonly expectedRuntimeSessionId: string;
      readonly onAuthority?: (snapshot: MirrorLayoutAuthoritySnapshot) => void;
    },
  ): Promise<MirrorLayoutSubscription>;
}

export interface PaneStreamLeaseAuthority {
  issue(
    request: PaneStreamLeaseRequest,
    context: { requestId: string; projectIdentity: string; sessionName: string },
  ): Promise<IssuedPaneStreamLease>;
  redeem(
    ticket: string,
    binding: PaneStreamLeaseBinding,
    receivedAt?: number,
  ): Promise<{ descriptor: PaneStreamLeaseDescriptor }>;
  release(leaseId: string, binding: PaneStreamLeaseBinding): Promise<{ released: boolean }>;
}

export type PaneStreamAdmissionErrorCode =
  | "daemon-shutting-down"
  | "invalid-origin"
  | "origin-rejected"
  | "invalid-path"
  | "invalid-subprotocol"
  | "pending-capacity-exhausted"
  | "preauth-capacity-exhausted"
  | "live-capacity-exhausted"
  | "pane-not-found"
  | "redemption-rejected"
  | "stream-unavailable";

export class PaneStreamAdmissionError extends Error {
  readonly code: PaneStreamAdmissionErrorCode;

  constructor(code: PaneStreamAdmissionErrorCode, message: string) {
    super(message);
    this.name = "PaneStreamAdmissionError";
    this.code = code;
  }
}

export interface PaneStreamIssueContext {
  readonly requestId: string;
  readonly projectIdentity: string;
  readonly sessionName: string;
  /** Canonical trusted renderer Origin supplied by the host, never the renderer body. */
  readonly rendererOrigin: string;
  /** Stable identity injected by the trusted host boundary, never renderer JSON. */
  readonly hostClientId?: string;
  /** The device this stream is for. The issue route has checked its rights. */
  readonly device?: DeviceGrant;
}

export interface PaneStreamDescriptor {
  readonly protocolVersion: typeof PANE_STREAM_PROTOCOL_VERSION;
  readonly webSocketUrl: string;
  readonly redemptionTicket: string;
  readonly daemonInstanceId: string;
  readonly requestId: string;
  readonly expiresAt: number;
  readonly panes: readonly string[];
  readonly effectiveViewerMode: PaneStreamViewerMode;
}

export type PaneStreamUpgradeDecision =
  | { readonly accepted: true; readonly admission: PaneStreamPreAuthAdmission }
  | {
      readonly accepted: false;
      readonly code: PaneStreamAdmissionErrorCode;
      readonly httpStatus: 403 | 404 | 426 | 503;
    };

export interface PaneStreamPreAuthAdmission {
  bind(socket: DirectTerminalSocket): void;
  cancelBeforeBind(): void;
  /**
   * Redeem with the frame the upgrade request carried (attach-rtt), exactly
   * as if it were the socket's first message. A frame sent afterwards is a
   * second redemption and closes the socket.
   */
  redeemFromUpgrade(frame: Buffer): void;
}

export interface PaneStreamAdmissionSnapshot {
  readonly pendingTickets: number;
  readonly preAuthSockets: number;
  readonly liveConnections: number;
  readonly shuttingDown: boolean;
}

export interface PaneStreamAdmissionCoordinatorOptions {
  readonly nativeSurfaces?: NativeSurfaceProviderRegistry;
  readonly localImages?: LocalImageOwner;
  readonly daemonInstanceId: string;
  readonly webSocketUrl: string;
  readonly leaseManager: PaneStreamLeaseAuthority;
  readonly mirror: PaneStreamMirror;
  /** Trusted redemption boundary into the generation's SessionRuntime owner. */
  readonly bindSessionRuntime?: (
    descriptor: PaneStreamLeaseDescriptor,
  ) => SessionRuntimePaneStreamTransportBinding;
  readonly maxPendingTickets?: number;
  readonly maxPreAuthSockets?: number;
  readonly maxLiveConnections?: number;
  readonly redemptionTimeoutMs?: number;
  readonly flowBudgets?: PaneStreamFlowBudgets;
  /** Cadence of the send-buffer drain check while frames are in flight. */
  readonly drainTickMs?: number;
  /** Waits between tries of a step of a stream's opening that failed (#585). */
  readonly openRetryDelaysMs?: readonly number[];
  /**
   * Waits between later tries of a pane whose delivery still failed after the
   * opening's tries, while the stream runs without it (#585). Empty: that
   * pane's failure closes the stream at once.
   */
  readonly deferredPaneRetryDelaysMs?: readonly number[];
  /** Capability 126: waits before a faulted pane is opened again; the last repeats. */
  readonly paneReopenDelaysMs?: readonly number[];
  /** Capability 126: how long one pane may wait on its own credit before it is reseeded. */
  readonly paneBacklogDeadlineMs?: number;
  /** How long input waits for registered-window ownership to be read again. */
  readonly ownershipWaitMs?: number;
  /** Hard whole-socket ceiling; the ledger should stall panes far earlier. */
  readonly maxSocketBufferedBytes?: number;
  /** Input flood budget for one rolling admission window, never a lifetime quota. */
  readonly maxInputFramesPerWindow?: number;
  readonly maxInputBytesPerWindow?: number;
  readonly inputRateWindowMs?: number;
  readonly now?: () => number;
  readonly schedule?: (callback: () => void, delayMs: number) => () => void;
  /** Opt-in daemon-local timing observer; disabled in normal production. */
  readonly observability?: SessionRuntimeObservability;
  /** Test seam consulted only for a negotiated clock-bounds capability. */
  readonly diagnosticSharedNowMicros?: () => number;
  /** Test-only parse-delay seam; consulted only with clock diagnostics. */
  readonly diagnosticAfterFrameParse?: () => void;
}

export interface SessionRuntimePaneStreamTransportBinding {
  readonly generation: string;
  readonly session: string;
  readonly clientId: string;
  readonly surface?: string;
  readonly explicitAuthority?: boolean;
  readonly deliveryLaneId?: string;
  readonly deliveryRequestId?: string;
  /**
   * Amend the transport's exact pane grant when the session's pane set changes
   * under a live stream (#723). Called by the daemon with panes from its own
   * inventory; a binding without it cannot take a new pane in place.
   */
  amendPaneGrant?(change: {
    readonly added: readonly string[];
    readonly removed: readonly string[];
  }): void;
  /** Optional only for the bounded v1 transport adapter. New clients require these methods. */
  authoritySnapshot?(): SessionRuntimeAuthoritySnapshot;
  activateLegacyAuthority?(geometry: boolean): SessionRuntimeAuthoritySnapshot;
  onAuthoritySnapshot?(listener: (snapshot: SessionRuntimeAuthoritySnapshot) => void): () => void;
  onSessionDropped?(listener: (cause: SessionDropCause) => void): () => void;
  updatePresence?(state: SessionRuntimePresenceState): SessionRuntimeAuthoritySnapshot;
  noteActivity?(activity: SessionRuntimeActivityKind): SessionRuntimeAuthoritySnapshot;
  requestAuthority?(authority: SessionRuntimeAuthorityKind): SessionRuntimeAuthorityLease | null;
  releaseAuthority?(authority: SessionRuntimeAuthorityKind): SessionRuntimeAuthoritySnapshot;
  assertController(semanticPaneId?: string): void;
  openTerminalDelivery(
    semanticPaneId: string,
    offer: TerminalDeliveryOffer,
    onMessage: (message: TerminalDeliveryServerMessage) => void | Promise<void>,
    deliveryWorkspaceName?: string,
    options?: {
      readonly manyPane?: boolean;
      readonly initialVisibility?: TerminalDeliveryVisibility;
      /** #978: the client's base from its previous stream; see the hub's open. */
      readonly resume?: TerminalDeliveryResumeCursor;
    },
  ): Promise<SessionRuntimeTerminalDeliveryConnection>;
  submitIntent(
    operationId: string,
    intent: SessionRuntimeSemanticIntent,
  ): Promise<WorkspaceMultiplexerMutationResult | void>;
  sendInput(
    semanticPaneId: string,
    input: SessionRuntimeTerminalInput,
    performanceTraceId?: string,
    causalProbe?: CausalCellProbeV1,
    onCausalResult?: (result: CausalCellLedgerResult) => void,
    expectedLifetime?: PaneStreamInputLifetime,
  ): void;
  fitViewport(
    lease: SessionRuntimeAuthorityLease,
    cols: number,
    rows: number,
    semanticWindowId?: string,
  ): void;
  setCellPixels?(width: number, height: number, precise?: { width: number; height: number }): void;
  close(): Promise<void>;
}

export interface SessionRuntimeTerminalDeliveryConnection {
  /** Optional for legacy adapters; current delivery hubs report local sink retirement. */
  readonly closed?: Promise<"closed" | "sink-failed">;
  readonly negotiation: TerminalDeliveryNegotiationResult;
  ack(ack: TerminalDeliveryAck): void;
  projectionReceipt?(receipt: TerminalProjectionReceipt): void;
  materialize?(request: TerminalProjectionMaterialize): void;
  /** Capability 122: older history rows for a client holding a partial history. */
  historyRequest?(request: TerminalDeliveryHistoryRequest): void;
  nack(nack: TerminalDeliveryNack): void;
  setVisibility(visibility: TerminalDeliveryVisibility): void;
  /** The client typed into this pane: send its deliveries first. */
  prioritize?(): void;
  /** Capability 126 (#975): the socket's buffer pressure for warm panes. */
  pressure?(level: TerminalDeliveryPressure): void;
  /** Capability 126: false while the pane is warm or a status pane. */
  onScreen?(): boolean;
  close(): Promise<void>;
  /** #978: present only when the hub accepted the open's resume cursor. */
  readonly resumed?: { readonly revision: number; readonly hash: string };
  readonly graphics?: TerminalDeliveryGraphics;
}

interface PendingTicket {
  readonly leaseId: string;
  readonly requestId: string;
  readonly projectIdentity: string;
  readonly origin: string;
  readonly ticketDigest: Buffer;
  readonly descriptor: PaneStreamLeaseDescriptor;
  /** The device that asked, or null for the owner. Only the same grant may redeem. */
  readonly device: DeviceGrant | null;
  releaseDevice: (() => void) | null;
  cancelExpiry: (() => void) | null;
}

function defaultSchedule(callback: () => void, delayMs: number): () => void {
  const timer = setTimeout(callback, delayMs);
  timer.unref?.();
  return () => clearTimeout(timer);
}

function boundedInteger(value: number | undefined, fallback: number, maximum: number): number {
  const selected = value ?? fallback;
  if (!Number.isSafeInteger(selected) || selected <= 0 || selected > maximum) {
    throw new TypeError("Pane-stream admission limit is invalid.");
  }
  return selected;
}

function sendControl(socket: DirectTerminalSocket, frame: Readonly<Record<string, unknown>>): void {
  if (socket.readyState !== WS_OPEN) return;
  const encoded = JSON.stringify(frame);
  if (Buffer.byteLength(encoded, "utf8") > PANE_STREAM_MAX_CONTROL_BYTES) {
    throw new TypeError("Pane-stream control frame exceeded its bound.");
  }
  socket.send(encoded, { binary: false });
}

/**
 * The hold to close with when every pane that failed to open was held (#872):
 * the longest wait, and too large if any held pane was. Null when any failure
 * was something else.
 */
function heldOnly(
  settled: readonly PromiseSettledResult<{
    readonly delivery: { readonly negotiation: { readonly accepted: boolean } };
  }>[],
): PaneStreamPaneHold | null {
  let retryInMs = 0;
  let tooLarge = false;
  for (const result of settled) {
    if (result.status === "fulfilled") {
      if (!result.value.delivery.negotiation.accepted) return null;
      continue;
    }
    const reason: unknown = result.reason;
    if (!(reason instanceof MirrorPaneHeldError)) return null;
    retryInMs = Math.max(retryInMs, reason.hold.retryInMs);
    tooLarge ||= reason.hold.why === "too-large";
  }
  // Called only when a pane did not open, so at least one was held here.
  return { retryInMs, why: tooLarge ? "too-large" : "failed" };
}

function errorText(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, 300);
}

function errorFrameCode(error: unknown): PaneStreamErrorFrameCode {
  if (error instanceof PaneStreamLeaseError && error.code === "ticket-expired") {
    return "ticket-expired";
  }
  if (error instanceof PaneStreamAdmissionError) {
    switch (error.code) {
      case "live-capacity-exhausted":
        return "live-capacity-exhausted";
      case "pane-not-found":
      case "stream-unavailable":
        return "stream-unavailable";
      default:
        return "redemption-rejected";
    }
  }
  return "stream-unavailable";
}

/**
 * In-memory admission authority for one daemon instance. It retains only
 * ticket digests; a daemon restart makes every prior descriptor inert.
 */
export class PaneStreamAdmissionCoordinator {
  readonly #nativeSurfaces: NativeSurfaceProviderRegistry | undefined;
  readonly #localImages: LocalImageOwner | undefined;
  readonly #instanceId: string;
  readonly #webSocketUrl: string;
  readonly #leaseManager: PaneStreamLeaseAuthority;
  readonly #mirror: PaneStreamMirror;
  readonly #bindSessionRuntime:
    | PaneStreamAdmissionCoordinatorOptions["bindSessionRuntime"]
    | undefined;
  readonly #maxPending: number;
  readonly #maxPreAuth: number;
  readonly #maxLive: number;
  readonly #redemptionTimeoutMs: number;
  readonly #flowBudgets: PaneStreamFlowBudgets;
  readonly #drainTickMs: number;
  readonly #openRetryDelaysMs: readonly number[];
  readonly #deferredPaneRetryDelaysMs: readonly number[];
  readonly #paneReopenDelaysMs: readonly number[];
  readonly #paneBacklogDeadlineMs: number;
  readonly #ownershipWaitMs: number;
  readonly #maxSocketBufferedBytes: number;
  readonly #maxInputFrames: number;
  readonly #maxInputBytes: number;
  readonly #inputRateWindowMs: number;
  readonly #now: () => number;
  readonly #schedule: (callback: () => void, delayMs: number) => () => void;
  readonly #observability: SessionRuntimeObservability | undefined;
  readonly #diagnosticSharedNowMicros: (() => number) | undefined;
  readonly #diagnosticAfterFrameParse: (() => void) | undefined;
  readonly #ledger: PaneStreamWireLedger;
  readonly #pending = new Map<string, PendingTicket>();
  readonly #preAuth = new Set<PreAuthAdmission>();
  readonly #live = new Set<PaneStreamLiveConnection>();
  readonly #retiringReleases = new Set<Promise<void>>();
  readonly #deviceHolds = new WeakMap<PaneStreamLiveConnection, () => void>();
  #clientCounter = 0;
  #operationTail: Promise<void> = Promise.resolve();
  #shuttingDown = false;
  #shutdownPromise: Promise<void> | null = null;

  constructor(options: PaneStreamAdmissionCoordinatorOptions) {
    this.#nativeSurfaces = options.nativeSurfaces;
    if (this.#nativeSurfaces && this.#nativeSurfaces.generation !== options.daemonInstanceId)
      throw new Error("Native surface provider generation mismatch");
    this.#localImages = options.localImages;
    this.#instanceId = BindingIdSchemaZ.parse(options.daemonInstanceId);
    this.#webSocketUrl = PaneStreamLoopbackWebSocketUrlSchemaZ.parse(options.webSocketUrl);
    this.#leaseManager = options.leaseManager;
    this.#mirror = options.mirror;
    this.#bindSessionRuntime = options.bindSessionRuntime;
    this.#maxPending = boundedInteger(options.maxPendingTickets, 32, 1_024);
    this.#maxPreAuth = boundedInteger(options.maxPreAuthSockets, 16, 1_024);
    this.#maxLive = boundedInteger(options.maxLiveConnections, 16, 1_024);
    this.#redemptionTimeoutMs = boundedInteger(
      options.redemptionTimeoutMs,
      PANE_STREAM_MAX_REDEMPTION_MS,
      PANE_STREAM_MAX_REDEMPTION_MS,
    );
    this.#flowBudgets = options.flowBudgets ?? DEFAULT_PANE_STREAM_FLOW_BUDGETS;
    this.#ledger = new PaneStreamWireLedger(this.#flowBudgets);
    this.#drainTickMs = boundedInteger(options.drainTickMs, 15, 1_000);
    this.#openRetryDelaysMs = options.openRetryDelaysMs ?? PANE_STREAM_OPEN_RETRY_DELAYS_MS;
    this.#deferredPaneRetryDelaysMs =
      options.deferredPaneRetryDelaysMs ?? PANE_STREAM_DEFERRED_PANE_RETRY_DELAYS_MS;
    this.#paneReopenDelaysMs =
      options.paneReopenDelaysMs && options.paneReopenDelaysMs.length > 0
        ? options.paneReopenDelaysMs
        : PANE_STREAM_PANE_REOPEN_DELAYS_MS;
    this.#paneBacklogDeadlineMs =
      options.paneBacklogDeadlineMs ?? PANE_STREAM_PANE_BACKLOG_DEADLINE_MS;
    this.#ownershipWaitMs = options.ownershipWaitMs ?? PANE_STREAM_OWNERSHIP_WAIT_MS;
    this.#maxSocketBufferedBytes = boundedInteger(
      options.maxSocketBufferedBytes,
      32 << 20,
      256 << 20,
    );
    this.#maxInputFrames = boundedInteger(options.maxInputFramesPerWindow, 16_384, 1 << 20);
    this.#maxInputBytes = boundedInteger(options.maxInputBytesPerWindow, 4 << 20, 64 << 20);
    this.#inputRateWindowMs = boundedInteger(options.inputRateWindowMs, 1_000, 60_000);
    this.#now = options.now ?? Date.now;
    this.#schedule = options.schedule ?? defaultSchedule;
    this.#observability = options.observability;
    this.#diagnosticSharedNowMicros = options.diagnosticSharedNowMicros;
    this.#diagnosticAfterFrameParse = options.diagnosticAfterFrameParse;
  }

  issue(
    request: PaneStreamLeaseRequest,
    context: PaneStreamIssueContext,
  ): Promise<PaneStreamDescriptor> {
    const trace = this.#observability?.beginTrace(
      "pane-stream-connect",
      { generation: this.#instanceId, incarnation: null },
      context.requestId,
    );
    const queuedAtMicros = trace ? this.#observability!.nowMicros() : 0;
    return this.#exclusive(async () => {
      const admittedAtMicros = trace ? this.#observability!.nowMicros() : 0;
      if (trace)
        this.#observability!.recordSpan(
          "transport",
          "pane-stream-issue-queue",
          queuedAtMicros,
          admittedAtMicros,
          trace,
        );
      if (this.#shuttingDown) {
        throw new PaneStreamAdmissionError(
          "daemon-shutting-down",
          "Pane-stream admission is shutting down.",
        );
      }
      const origin = canonicalOriginOrNull(context.rendererOrigin);
      if (origin === null) {
        throw new PaneStreamAdmissionError("invalid-origin", "Renderer Origin is invalid.");
      }
      const device = context.device ?? null;
      const requestId = z.uuid().parse(context.requestId);
      const projectIdentity = BindingIdSchemaZ.parse(context.projectIdentity);
      if (this.#pending.size >= this.#maxPending) {
        throw new PaneStreamAdmissionError(
          "pending-capacity-exhausted",
          "Pane-stream ticket capacity is exhausted.",
        );
      }

      // The pane set is enumerated at issue: every requested pane must exist
      // under verified semantic identity NOW. A describe failure is a probe
      // failure and never reads as absence.
      let described: MirrorSessionDescription;
      let runtimeSessionId: string | null = null;
      try {
        const describeStartedAtMicros = trace ? this.#observability!.nowMicros() : 0;
        if (this.#mirror.describeSessionAuthority) {
          const authority = await this.#mirror.describeSessionAuthority(
            context.sessionName,
            request.panes,
          );
          described = authority.description;
          runtimeSessionId = authority.runtimeSessionId;
        } else {
          described = await this.#mirror.describeSession(context.sessionName);
        }
        if (trace)
          this.#observability!.recordSpan(
            "transport",
            "pane-stream-describe-session",
            describeStartedAtMicros,
            this.#observability!.nowMicros(),
            trace,
          );
      } catch (error) {
        // #585: the client is told only "stream-unavailable"; the log keeps why.
        logger.info("pane-stream", "stream refused", {
          step: "issue",
          cause: "describe-session-failed",
          session: context.sessionName,
          error: errorText(error),
        });
        throw new PaneStreamAdmissionError(
          "stream-unavailable",
          "The workspace session could not be described.",
        );
      }
      const known = new Set(tiledPanes(described).map((pane) => pane.semanticPaneId));
      for (const pane of request.panes) {
        if (!known.has(pane)) {
          throw new PaneStreamAdmissionError(
            "pane-not-found",
            `The pane ${pane} is not present in the workspace session.`,
          );
        }
      }
      // #806: a stream for one window is issued for exactly that window's
      // panes, as the trusted inventory places them now.
      if (request.semanticWindowId !== undefined) {
        const windowPanes = new Set(
          tiledPanes(described)
            .filter((pane) => pane.semanticWindowId === request.semanticWindowId)
            .map((pane) => pane.semanticPaneId),
        );
        if (
          windowPanes.size !== request.panes.length ||
          request.panes.some((pane) => !windowPanes.has(pane))
        )
          throw new PaneStreamAdmissionError(
            "pane-not-found",
            "The panes are not exactly the panes of that window of the workspace session.",
          );
      } else if (
        // Its layout would list more windows than such a stream may, so it would
        // open only to close, each time. Refused, a client lists the session
        // again and asks for one window (#1041).
        request.terminalDelivery !== undefined &&
        new Set(tiledPanes(described).map((pane) => pane.semanticWindowId)).size >
          maxLayoutWindows(null)
      )
        throw new PaneStreamAdmissionError(
          "pane-not-found",
          "The workspace session has too many windows for a stream without a window.",
        );

      const issued = await this.#leaseManager.issue(request, {
        requestId,
        projectIdentity,
        sessionName: context.sessionName,
        ...(runtimeSessionId ? { runtimeSessionId } : {}),
        ...(context.hostClientId ? { hostClientId: context.hostClientId } : {}),
      });
      const descriptor = issued.descriptor;
      const ticket = issued.redemptionTicket;
      const valid =
        TicketPattern.test(ticket) &&
        z.uuid().safeParse(descriptor.leaseId).success &&
        descriptor.requestId === requestId &&
        device?.ended !== true &&
        (this.#mirror.describeSessionAuthority === undefined ||
          descriptor.runtimeSessionId === runtimeSessionId) &&
        descriptor.status === "awaiting-redemption" &&
        descriptor.viewerMode === request.viewerMode &&
        descriptor.workspaceName === request.workspaceName &&
        descriptor.panes.length === request.panes.length &&
        descriptor.panes.every((pane, index) => pane === request.panes[index]) &&
        descriptor.expiresAt > this.#now();
      const ticketDigest = digestSecret(ticket);
      const duplicate = [...this.#pending.values()].some((pending) =>
        digestsEqual(pending.ticketDigest, ticketDigest),
      );
      if (!valid || duplicate) {
        ticketDigest.fill(0);
        await this.#releaseLease(descriptor.leaseId, {
          daemonInstanceId: this.#instanceId,
          requestId,
          projectIdentity,
        });
        throw new PaneStreamAdmissionError(
          "stream-unavailable",
          "Pane-stream ticket generation failed.",
        );
      }
      const pending: PendingTicket = {
        leaseId: descriptor.leaseId,
        requestId,
        projectIdentity,
        origin,
        ticketDigest,
        descriptor: structuredClone(descriptor),
        device,
        releaseDevice: null,
        cancelExpiry: null,
      };
      pending.cancelExpiry = this.#schedule(
        () => {
          void this.#exclusive(() => this.#retirePending(pending));
        },
        Math.max(1, descriptor.expiresAt - this.#now()),
      );
      this.#pending.set(pending.leaseId, pending);
      if (device)
        pending.releaseDevice = device.hold(() => {
          void this.#exclusive(() => this.#retirePending(pending));
        });
      if (trace)
        this.#observability!.recordSpan(
          "transport",
          "pane-stream-issue-total",
          admittedAtMicros,
          this.#observability!.nowMicros(),
          trace,
        );
      return Object.freeze({
        protocolVersion: PANE_STREAM_PROTOCOL_VERSION,
        webSocketUrl: this.#webSocketUrl,
        redemptionTicket: ticket,
        daemonInstanceId: this.#instanceId,
        requestId,
        expiresAt: descriptor.expiresAt,
        panes: [...descriptor.panes],
        effectiveViewerMode: descriptor.viewerMode,
      });
    });
  }

  reserveUpgrade(input: {
    readonly path: string;
    readonly protocols: readonly string[];
    readonly origin: string | null | undefined;
    readonly hostClientId?: string | undefined;
    readonly device?: DeviceGrant | null;
    readonly requestId?: string | undefined;
  }): PaneStreamUpgradeDecision {
    if (this.#shuttingDown) {
      return { accepted: false, code: "daemon-shutting-down", httpStatus: 503 };
    }
    if (input.path !== new URL(this.#webSocketUrl).pathname) {
      return { accepted: false, code: "invalid-path", httpStatus: 404 };
    }
    if (input.protocols.length !== 1 || input.protocols[0] !== PANE_STREAM_WEBSOCKET_SUBPROTOCOL) {
      return { accepted: false, code: "invalid-subprotocol", httpStatus: 426 };
    }
    const origin = canonicalOriginOrNull(input.origin ?? "");
    if (origin === null) {
      return { accepted: false, code: "invalid-origin", httpStatus: 403 };
    }
    const device = input.device ?? null;
    const hostClientId = input.hostClientId
      ? BindingIdSchemaZ.safeParse(input.hostClientId).data
      : undefined;
    if (input.hostClientId && !hostClientId) {
      return { accepted: false, code: "origin-rejected", httpStatus: 403 };
    }
    const requestId = input.requestId ? z.uuid().safeParse(input.requestId).data : undefined;
    if (input.requestId && !requestId) {
      return { accepted: false, code: "origin-rejected", httpStatus: 403 };
    }
    if (
      ![...this.#pending.values()].some(
        (pending) =>
          pending.origin === origin &&
          pending.device === device &&
          (!requestId || pending.requestId === requestId) &&
          (!hostClientId || pending.descriptor.hostClientId === hostClientId),
      )
    ) {
      return { accepted: false, code: "origin-rejected", httpStatus: 403 };
    }
    if (requestId && this.#observability?.enabled) {
      const trace = this.#observability.beginTrace(
        "pane-stream-connect",
        { generation: this.#instanceId, incarnation: null },
        requestId,
      );
      const atMicros = this.#observability.nowMicros();
      this.#observability.recordSpan(
        "transport",
        "pane-stream-upgrade-arrival",
        atMicros,
        atMicros,
        trace,
      );
    }
    if (this.#preAuth.size >= this.#maxPreAuth) {
      return { accepted: false, code: "preauth-capacity-exhausted", httpStatus: 503 };
    }
    const admission = new PreAuthAdmission({
      origin,
      hostClientId: hostClientId ?? null,
      device,
      timeoutMs: this.#redemptionTimeoutMs,
      schedule: this.#schedule,
      onRelease: (released) => this.#preAuth.delete(released),
      onRedeem: (active, frame, socket) => this.#redeem(active, frame, socket),
    });
    this.#preAuth.add(admission);
    return { accepted: true, admission };
  }

  snapshot(): PaneStreamAdmissionSnapshot {
    return Object.freeze({
      pendingTickets: this.#pending.size,
      preAuthSockets: this.#preAuth.size,
      liveConnections: this.#live.size,
      shuttingDown: this.#shuttingDown,
    });
  }

  /** Detached (client x pane x owner) outstanding-ticket snapshot. */
  flowSnapshot(): ReturnType<PaneStreamWireLedger["snapshot"]> {
    return this.#ledger.snapshot();
  }

  /**
   * Close every stream and refuse new ones. The first caller decides what the
   * clients are told: the daemon going away, or only this tmux server owner
   * being retired while the daemon stays up (reconnect now).
   */
  shutdown(close: PaneStreamShutdownClose = PANE_STREAM_DAEMON_SHUTDOWN_CLOSE): Promise<void> {
    if (this.#shutdownPromise) return this.#shutdownPromise;
    this.#shuttingDown = true;
    // An idle daemon stopping is routine and stays out of the default log:
    // `--headless --json` promises one status line on stdout. Streams that
    // are actually closed, or an owner retired under a live daemon, are not.
    const routine =
      close.reason === "daemon-shutdown" && this.#live.size === 0 && this.#preAuth.size === 0;
    logger[routine ? "debug" : "info"]("pane-stream", "coordinator shutdown", {
      code: close.code,
      reason: close.reason,
      liveStreams: this.#live.size,
      unredeemed: this.#preAuth.size,
    });
    this.#shutdownPromise = this.#finishShutdown(close);
    return this.#shutdownPromise;
  }

  async #finishShutdown(close: PaneStreamShutdownClose): Promise<void> {
    for (const admission of [...this.#preAuth]) admission.close(close.code, close.reason);
    await this.#exclusive(async () => {
      for (const connection of [...this.#live]) connection.close(close.code, close.reason);
      for (const pending of [...this.#pending.values()]) await this.#retirePending(pending);
    });
    await Promise.all([...this.#retiringReleases]);
  }

  #redeem(
    admission: PreAuthAdmission,
    frame: PaneStreamRedeemFrame,
    socket: DirectTerminalSocket,
  ): Promise<PaneStreamLiveConnection> {
    // Stamp authenticated frame arrival BEFORE queueing: a queue wait must not
    // consume the ticket's delivery TTL (execution has its own budget).
    const receivedAt = this.#now();
    return this.#exclusive(async () => {
      if (this.#shuttingDown || frame.daemonInstanceId !== this.#instanceId) {
        throw new PaneStreamAdmissionError(
          "redemption-rejected",
          "Pane-stream redemption was rejected.",
        );
      }
      const candidateDigest = digestSecret(frame.ticket);
      let pending: PendingTicket | undefined;
      for (const entry of this.#pending.values()) {
        if (digestsEqual(entry.ticketDigest, candidateDigest)) pending = entry;
      }
      candidateDigest.fill(0);
      if (
        !pending ||
        pending.origin !== admission.origin ||
        pending.device !== admission.device ||
        pending.device?.ended === true ||
        (admission.hostClientId !== null &&
          pending.descriptor.hostClientId !== admission.hostClientId) ||
        pending.requestId !== frame.requestId
      ) {
        throw new PaneStreamAdmissionError(
          "redemption-rejected",
          "Pane-stream redemption was rejected.",
        );
      }
      const binding: PaneStreamLeaseBinding = {
        daemonInstanceId: this.#instanceId,
        requestId: pending.requestId,
        projectIdentity: pending.projectIdentity,
      };
      if (!admission.isOpen()) {
        this.#removePending(pending);
        await this.#releaseLease(pending.leaseId, binding);
        throw new PaneStreamAdmissionError(
          "redemption-rejected",
          "Pane-stream redemption was rejected.",
        );
      }
      this.#removePending(pending);
      if (this.#live.size >= this.#maxLive) {
        await this.#releaseLease(pending.leaseId, binding);
        throw new PaneStreamAdmissionError(
          "live-capacity-exhausted",
          "Pane-stream live capacity is exhausted.",
        );
      }
      try {
        const redeemed = await this.#leaseManager.redeem(frame.ticket, binding, receivedAt);
        const descriptor = redeemed.descriptor;
        if (descriptor.terminalDelivery && frame.deliveryAcks === true) {
          throw new PaneStreamAdmissionError(
            "stream-unavailable",
            "Semantic terminal delivery owns its ACK lifecycle; legacy renderer ACKs are invalid.",
          );
        }
        if (
          descriptor.leaseId !== pending.leaseId ||
          descriptor.requestId !== pending.requestId ||
          descriptor.status !== "active" ||
          descriptor.viewerMode !== pending.descriptor.viewerMode ||
          descriptor.panes.length !== pending.descriptor.panes.length
        ) {
          throw new PaneStreamAdmissionError(
            "stream-unavailable",
            "Pane-stream lease identity was unavailable.",
          );
        }
        if (!admission.isOpen()) {
          throw new PaneStreamAdmissionError(
            "redemption-rejected",
            "Pane-stream redemption was rejected.",
          );
        }
        this.#clientCounter += 1;
        const sessionRuntimeBinding = this.#bindSessionRuntime?.(descriptor) ?? null;
        let live: PaneStreamLiveConnection;
        try {
          live = new PaneStreamLiveConnection({
            // Shared memory and image files of this Mac: nothing a device can use.
            nativeSurfaces: pending.device ? undefined : this.#nativeSurfaces,
            localImages: pending.device ? undefined : this.#localImages,
            clientId: `psc-${this.#clientCounter}`,
            socket,
            descriptor: structuredClone(descriptor),
            sessionRuntimeBinding,
            binding,
            deliveryAcks: frame.deliveryAcks === true,
            diagnosticCapabilities: frame.diagnosticCapabilities ?? [],
            causalCellCapability:
              descriptor.terminalDelivery !== null &&
              descriptor.viewerMode === "interactive" &&
              frame.diagnosticCapabilities?.includes("causal-cell-v1") === true,
            mirror: this.#mirror,
            leaseManager: this.#leaseManager,
            ledger: this.#ledger,
            drainTickMs: this.#drainTickMs,
            openRetryDelaysMs: this.#openRetryDelaysMs,
            deferredPaneRetryDelaysMs: this.#deferredPaneRetryDelaysMs,
            paneReopenDelaysMs: this.#paneReopenDelaysMs,
            paneBacklogDeadlineMs: this.#paneBacklogDeadlineMs,
            ownershipWaitMs: this.#ownershipWaitMs,
            maxSocketBufferedBytes: this.#maxSocketBufferedBytes,
            maxInputFrames: this.#maxInputFrames,
            maxInputBytes: this.#maxInputBytes,
            inputRateWindowMs: this.#inputRateWindowMs,
            now: this.#now,
            schedule: this.#schedule,
            observability: this.#observability,
            diagnosticSharedNowMicros: this.#diagnosticSharedNowMicros,
            diagnosticAfterFrameParse: this.#diagnosticAfterFrameParse,
            onRetire: (connection) => this.#trackRetiringRelease(connection),
          });
        } catch (error) {
          await sessionRuntimeBinding?.close();
          throw error;
        }
        this.#live.add(live);
        admission.promote();
        // Closes when the device's rights end. Kept until the connection retires.
        if (pending.device)
          this.#deviceHolds.set(
            live,
            pending.device.hold(() => live.close(1008, "device-access-ended")),
          );
        live.start();
        return live;
      } catch (error) {
        await this.#releaseLease(pending.leaseId, binding);
        throw error;
      }
    });
  }

  #removePending(pending: PendingTicket): void {
    if (this.#pending.get(pending.leaseId) !== pending) return;
    this.#pending.delete(pending.leaseId);
    pending.cancelExpiry?.();
    pending.cancelExpiry = null;
    pending.releaseDevice?.();
    pending.releaseDevice = null;
    pending.ticketDigest.fill(0);
  }

  async #retirePending(pending: PendingTicket): Promise<void> {
    if (this.#pending.get(pending.leaseId) !== pending) return;
    const binding: PaneStreamLeaseBinding = {
      daemonInstanceId: this.#instanceId,
      requestId: pending.requestId,
      projectIdentity: pending.projectIdentity,
    };
    this.#removePending(pending);
    await this.#releaseLease(pending.leaseId, binding);
  }

  async #releaseLease(leaseId: string, binding: PaneStreamLeaseBinding): Promise<void> {
    try {
      await this.#leaseManager.release(leaseId, binding);
    } catch {
      // The lease manager may already have retired the one-use lease.
    }
  }

  #trackRetiringRelease(connection: PaneStreamLiveConnection): void {
    this.#live.delete(connection);
    this.#deviceHolds.get(connection)?.();
    const release = connection.waitForRelease();
    this.#retiringReleases.add(release);
    void release.then(
      () => this.#retiringReleases.delete(release),
      () => this.#retiringReleases.delete(release),
    );
  }

  #exclusive<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.#operationTail.then(operation, operation);
    this.#operationTail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }
}

interface PreAuthAdmissionOptions {
  readonly origin: string;
  readonly hostClientId: string | null;
  readonly device: DeviceGrant | null;
  readonly timeoutMs: number;
  readonly schedule: (callback: () => void, delayMs: number) => () => void;
  readonly onRelease: (admission: PreAuthAdmission) => void;
  readonly onRedeem: (
    admission: PreAuthAdmission,
    frame: PaneStreamRedeemFrame,
    socket: DirectTerminalSocket,
  ) => Promise<PaneStreamLiveConnection>;
}

class PreAuthAdmission implements PaneStreamPreAuthAdmission {
  readonly origin: string;
  readonly hostClientId: string | null;
  readonly device: DeviceGrant | null;
  readonly #onRelease: PreAuthAdmissionOptions["onRelease"];
  readonly #onRedeem: PreAuthAdmissionOptions["onRedeem"];
  readonly #cancelDeadline: () => void;
  #socket: DirectTerminalSocket | null = null;
  #frameReceived = false;
  #open = true;
  #promoted = false;

  constructor(options: PreAuthAdmissionOptions) {
    this.origin = options.origin;
    this.hostClientId = options.hostClientId;
    this.device = options.device;
    this.#onRelease = options.onRelease;
    this.#onRedeem = options.onRedeem;
    this.#cancelDeadline = options.schedule(
      () => this.close(1008, "redemption-timeout"),
      options.timeoutMs,
    );
  }

  isOpen(): boolean {
    return this.#open && !this.#promoted && this.device?.ended !== true;
  }

  bind(socket: DirectTerminalSocket): void {
    if (!this.#open || this.#socket) {
      safeCloseSocket(socket, 1008, "redemption-rejected");
      return;
    }
    this.#socket = socket;
    socket.on("message", this.#onMessage);
    socket.on("close", this.#onClose);
    socket.on("error", this.#onClose);
  }

  cancelBeforeBind(): void {
    this.close(1008, "upgrade-rejected");
  }

  redeemFromUpgrade(frame: Buffer): void {
    this.#onMessage(frame, false);
  }

  promote(): void {
    if (!this.#open) return;
    this.#promoted = true;
    this.#open = false;
    this.#cancelDeadline();
    this.#detach();
    this.#onRelease(this);
  }

  close(code = 1008, reason = "redemption-rejected"): void {
    if (!this.#open) return;
    this.#open = false;
    this.#cancelDeadline();
    const socket = this.#socket;
    logger.info("pane-stream", "admission closed", {
      code,
      reason,
      hostClientId: this.hostClientId,
    });
    this.#detach();
    this.#onRelease(this);
    if (socket) safeCloseSocket(socket, code, reason);
  }

  readonly #onMessage = (
    data: string | Buffer | ArrayBuffer | readonly Buffer[],
    isBinary: boolean,
  ): void => {
    if (!this.#open || this.#frameReceived) {
      this.close(1008, "redemption-frame-rejected");
      return;
    }
    this.#frameReceived = true;
    const byteLength = rawDataByteLength(data, PANE_STREAM_MAX_REDEMPTION_BYTES);
    if (isBinary || byteLength === 0 || byteLength > PANE_STREAM_MAX_REDEMPTION_BYTES) {
      this.close(1009, "redemption-frame-rejected");
      return;
    }
    let frame: PaneStreamRedeemFrame;
    try {
      frame = PaneStreamRedeemFrameSchemaZ.parse(strictJsonParse(rawDataToBuffer(data)));
    } catch {
      this.close(1008, "redemption-frame-rejected");
      return;
    }
    const socket = this.#socket;
    if (!socket) {
      this.close(1008, "redemption-rejected");
      return;
    }
    this.#cancelDeadline();
    void this.#onRedeem(this, frame, socket).catch((error: unknown) => {
      if (!this.#open) return;
      const code = errorFrameCode(error);
      logger.info("pane-stream", "stream refused", {
        step: "redeem",
        code,
        error: errorText(error),
      });
      try {
        sendControl(socket, {
          type: "error",
          protocolVersion: PANE_STREAM_PROTOCOL_VERSION,
          code,
          retryable: code === "live-capacity-exhausted" || code === "ticket-expired",
        });
      } catch {
        // Closing below is the fail-closed response.
      }
      this.close(code === "live-capacity-exhausted" ? 1013 : 1008, "redemption-rejected");
    });
  };

  readonly #onClose = (): void => this.close(1008, "redemption-rejected");

  #detach(): void {
    const socket = this.#socket;
    this.#socket = null;
    if (!socket) return;
    socket.off("message", this.#onMessage);
    socket.off("close", this.#onClose);
    socket.off("error", this.#onClose);
  }
}

interface LiveConnectionOptions {
  readonly nativeSurfaces?: NativeSurfaceProviderRegistry;
  readonly localImages?: LocalImageOwner;
  readonly clientId: string;
  readonly socket: DirectTerminalSocket;
  readonly descriptor: PaneStreamLeaseDescriptor;
  readonly sessionRuntimeBinding: SessionRuntimePaneStreamTransportBinding | null;
  readonly binding: PaneStreamLeaseBinding;
  readonly deliveryAcks: boolean;
  readonly causalCellCapability: boolean;
  readonly diagnosticCapabilities: readonly PaneStreamDiagnosticCapability[];
  readonly mirror: PaneStreamMirror;
  readonly leaseManager: PaneStreamLeaseAuthority;
  readonly ledger: PaneStreamWireLedger;
  readonly drainTickMs: number;
  readonly openRetryDelaysMs: readonly number[];
  readonly deferredPaneRetryDelaysMs: readonly number[];
  readonly paneReopenDelaysMs: readonly number[];
  readonly paneBacklogDeadlineMs: number;
  readonly ownershipWaitMs: number;
  readonly maxSocketBufferedBytes: number;
  readonly maxInputFrames: number;
  readonly maxInputBytes: number;
  readonly inputRateWindowMs: number;
  readonly now: () => number;
  readonly schedule: (callback: () => void, delayMs: number) => () => void;
  readonly observability?: SessionRuntimeObservability;
  readonly diagnosticSharedNowMicros?: () => number;
  readonly diagnosticAfterFrameParse?: () => void;
  readonly onRetire: (connection: PaneStreamLiveConnection) => void;
}

interface SeedBatch {
  reset: { cols: number; rows: number } | null;
  seed: Uint8Array | null;
  held: Uint8Array[];
  guardArmed: boolean;
}

/**
 * How long an in-place topology change waits for the layout that matches the
 * session's inventory, when the inventory read was newer than the layout in
 * hand (a split and a close in quick succession). After it the stream closes
 * as it would without capability 119.
 */
export const PANE_STREAM_TOPOLOGY_SETTLE_MS = 500;

/** One pane's delivery, opened and negotiated but not yet announced to the client. */
interface OpenedPaneDelivery {
  readonly channel: PaneChannel;
  readonly delivery: SessionRuntimeTerminalDeliveryConnection;
  readonly pending: TerminalDeliveryServerMessage[];
  readonly markNegotiated: () => void;
  readonly markReady: () => void;
}

/** About half a second in all: long enough for one slow tmux answer, short for a user. */
export const PANE_STREAM_OPEN_RETRY_DELAYS_MS: readonly number[] = [150, 400];
/**
 * A pane whose delivery still fails after those is tried again this long
 * after the stream opened without it (about 7 s in all, inside the terminal
 * app's 15 s wait for a hidden pane's state). Then the stream closes (#585).
 */
export const PANE_STREAM_DEFERRED_PANE_RETRY_DELAYS_MS: readonly number[] = [1_000, 2_000, 4_000];
/**
 * Capability 126: a pane that did not open, or whose delivery was dropped
 * again soon after it last opened, waits this long before the next try. The
 * last wait repeats, so the backoff stops at 30 s and the tries go on while
 * the stream lives.
 */
export const PANE_STREAM_PANE_REOPEN_DELAYS_MS: readonly number[] = [
  1_000, 2_000, 4_000, 8_000, 16_000, 30_000,
];
/**
 * Capability 126: a pane that waits this long on its own credit is dropped
 * and opened again from a fresh seed. Under the hub's 5 s sink deadline, so
 * the stream decides before the hub fails the sink.
 */
export const PANE_STREAM_PANE_BACKLOG_DEADLINE_MS = 3_000;
/** A dropped pane whose delivery had lived this long starts its backoff afresh. */
const PANE_REOPEN_STREAK_RESET_MS = 30_000;
/** Input waits this long for ownership to be read again before the stream closes. */
export const PANE_STREAM_OWNERSHIP_WAIT_MS = 2_000;
/** At most this many input and geometry frames wait for it. */
export const PANE_STREAM_OWNERSHIP_HELD_FRAMES = 256;

interface PaneChannel {
  readonly semanticPaneId: string;
  /**
   * The pane left the session under a capability-119 stream. A client frame
   * that was already on its way for this pane (an ack, input) is dropped, not
   * a protocol error: the client could not know yet.
   */
  retiredInPlace?: boolean;
  /**
   * Capability 126: the pane has no delivery while the stream goes on; a
   * `pane-fault` told the client why and when it is tried again.
   */
  faulted?: boolean;
  /** Nonces of deliveries a fault ended: their late client frames are dropped. */
  retiredNonces?: string[];
  /** Drops in a row since the pane's delivery last lived 30 s. */
  reopenStreak?: number;
  deliveryOpenedAt?: number;
  reopening?: boolean;
  /** The wait of a reopen asked for while one was running; it starts after that one. */
  reopenAgainInMs?: number;
  /** Capability 126: the visibility the app last asked for; a reopen opens in it. */
  wantedVisibility?: TerminalDeliveryVisibility;
  sub: MirrorSubscription | null;
  delivery: SessionRuntimeTerminalDeliveryConnection | null;
  deliveryAddress: {
    workspaceName: string;
    generation: string;
    incarnation: string | null;
    deliveryNonce: string;
  } | null;
  serverSeq: number;
  sentPaneFrames: number;
  consumedSeq: number;
  nextInputSeq: number;
  frozenByWire: boolean;
  closed: boolean;
  batch: SeedBatch | null;
  /** Kitty graphics: state announced to this client, and blob digests queued. */
  graphicsAnnounced: boolean;
  graphicsQueue: string[];
  graphicsSending: boolean;
  /** Image id → digest last served; a replacement for the same id is pushed. */
  graphicsServed: Map<number, string>;
  graphicsState: TerminalGraphicsState | null;
  graphicsZlib?: boolean;
  graphicsBinary?: boolean;
  graphicsCompressed?: boolean;
  binaryCells?: boolean;
  graphicsLocal?: boolean;
  graphicsInline?: Set<string>;
}

interface QueuedSend {
  /** Null once the pane's tickets were forgotten (capability 126 drop). */
  pane: string | null;
  remaining: number;
}

const GRAPHICS_MAX_QUEUED_DIGESTS = 256;

/** Graphics state as renderers without zlib support must see it. */
export function rawGraphicsState(state: TerminalGraphicsState): TerminalGraphicsState {
  const legacy = state.images.map((image): TerminalGraphicsState["images"][number] =>
    image.format === "rgba-zlib" || image.format === "rgb-zlib"
      ? {
          ...image,
          format: image.format === "rgba-zlib" ? "rgba" : "rgb",
          bytes: image.width * image.height * (image.format === "rgba-zlib" ? 4 : 3),
        }
      : image,
  );
  const images = legacy.filter((image) => image.bytes <= TERMINAL_GRAPHICS_LEGACY_MAX_IMAGE_BYTES);
  const kept = new Set(images.map((image) => image.digest));
  return {
    ...state,
    images,
    placements: state.placements.filter((placement) => kept.has(placement.digest)),
  };
}
const GRAPHICS_SEND_WINDOW_BYTES = 2 * 1024 * 1024;

export class PaneStreamLiveConnection {
  // One bounded native negotiation per redeemed socket; never reuse on reconnect.
  readonly #nativeSurfaces: NativeSurfaceProviderRegistry | undefined;
  #surfaceViewer: NativeSurfaceViewer | null = null;
  #surfaceDemands = new Map<string, SurfaceViewerDemand>();
  #surfaceNative = false;
  #surfaceSession: NativeSurfaceSession | null = null;
  #surfaceReceiver: TerminalSurfaceReceiver | null = null;
  readonly #localImages: LocalImageOwner | undefined;
  readonly #localLeases = new Map<string, { pane: string; expiresAt: number }>();
  readonly #clientId: string;
  readonly #socket: DirectTerminalSocket;
  readonly #descriptor: PaneStreamLeaseDescriptor;
  readonly #binding: PaneStreamLeaseBinding;
  readonly #sessionRuntimeBinding: SessionRuntimePaneStreamTransportBinding | null;
  readonly #deliveryAcks: boolean;
  readonly #causalCellCapability: boolean;
  readonly #diagnosticCapabilities: readonly PaneStreamDiagnosticCapability[];
  readonly #mirror: PaneStreamMirror;
  readonly #leaseManager: PaneStreamLeaseAuthority;
  readonly #ledger: PaneStreamWireLedger;
  readonly #drainTickMs: number;
  readonly #openRetryDelaysMs: readonly number[];
  /** Waits of `#deferPane`; a close ends them at once (#585). */
  readonly #deferralWaits = new Set<{ timer: ReturnType<typeof setTimeout>; wake: () => void }>();
  /** The client offered capability 126: one pane's trouble stays in that pane. */
  readonly #manyPane: boolean;
  readonly #deferredPaneRetryDelaysMs: readonly number[];
  readonly #paneReopenDelaysMs: readonly number[];
  readonly #paneBacklogDeadlineMs: number;
  readonly #ownershipWaitMs: number;
  readonly #maxSocketBufferedBytes: number;
  readonly #maxInputFrames: number;
  readonly #maxInputBytes: number;
  readonly #inputRateWindowMs: number;
  readonly #now: () => number;
  readonly #schedule: (callback: () => void, delayMs: number) => () => void;
  readonly #observability: SessionRuntimeObservability | undefined;
  readonly #diagnosticSharedRawMicros: (() => number) | undefined;
  readonly #diagnosticAfterFrameParse: (() => void) | undefined;
  readonly #onRetire: (connection: PaneStreamLiveConnection) => void;
  readonly #panes = new Map<string, PaneChannel>();
  readonly #semanticLayouts = new Map<string, MirrorLayoutEvent>();
  #semanticExpectedPaneIds: readonly string[] | null = null;
  /** Capability 119 (#723): a changed pane set is announced, not a reason to close. */
  readonly #topologyInPlace: boolean;
  /** The stream was issued for every pane of its session: new panes join it. */
  #leasesWholeSession = false;
  #topologyReconciling = false;
  #topologyPending: MirrorLayoutAuthoritySnapshot | null = null;
  #topologyWaiter: (() => void) | null = null;
  #semanticRuntimeSessionId: string | null = null;
  #semanticWindowLinks: WindowLinkTopology | null = null;
  #semanticTopologyEpoch = -1;
  readonly #sendQueue: QueuedSend[] = [];
  /** Capability 126 (#975): how each pane opens; null on today's path. */
  #manyPaneAtOpen: ReadonlyMap<string, TerminalDeliveryVisibility> | null = null;
  /** Capability 126: the pressure last told to the connection's deliveries. */
  #pressure: TerminalDeliveryPressure = "clear";
  readonly #semanticDrainWaiters = new Map<string, Array<() => void>>();
  #layoutSubscription: MirrorLayoutSubscription | null = null;
  #sentBytesTotal = 0;
  #drainedBytesTotal = 0;
  #cancelDrainTick: (() => void) | null = null;
  #inputWindowStartedAt: number;
  #inputWindowFrames = 0;
  #inputWindowBytes = 0;
  #nextViewportSeq = 1;
  #nextClockProbe = 1;
  readonly #requestedAuthorities = new Set<SessionRuntimeAuthorityKind>();
  #usesExplicitAuthority = false;
  #legacyInputActivated = false;
  #legacyGeometryActivated = false;
  #closed = false;
  #closeCause: { readonly cause: string; readonly error?: string } | null = null;
  #heldInput: boolean | null = null;
  #releasePromise: Promise<unknown> | null = null;
  #stopAuthoritySnapshots: (() => void) | null = null;
  #stopSessionDropped: (() => void) | null = null;
  #sessionRenamed = false;
  #unansweredIntents = 0;
  #sharedClockOriginMicros: number | null = null;
  #diagnosticFirstSeedObserved = false;
  readonly #diagnosticLifecycleStages: Set<string> | null;

  #recordDiagnosticLifecycle(
    operation:
      | "pane-stream-server-ready"
      | "pane-stream-layout-staged"
      | "pane-stream-layout-validated"
      | "pane-stream-delivery-open"
      | "pane-stream-first-seed"
      | "pane-stream-terminal",
    closeCode?: number,
    closeReason?: string,
  ): void {
    if (!this.#observability?.enabled || !this.#diagnosticLifecycleStages) return;
    if (this.#diagnosticLifecycleStages.has(operation)) return;
    this.#diagnosticLifecycleStages.add(operation);
    const trace = this.#observability.beginTrace(
      "pane-stream-connect",
      { generation: this.#binding.daemonInstanceId, incarnation: null },
      this.#binding.requestId,
    );
    const atMicros = this.#observability.nowMicros();
    const legalReason = (
      new Set([
        "stream-retired",
        "stream-unavailable",
        "stream-closed",
        "topology-changed",
        "output-backpressure",
        "panes-closed",
        "peer-closed",
        "daemon-shutdown",
        "tmux-server-retired",
        "daemon-restarting",
        "redemption-rejected",
        "unknown",
      ]).has(closeReason ?? "")
        ? closeReason!
        : closeReason
          ? "unknown"
          : "none"
    ) as
      | "none"
      | "stream-retired"
      | "stream-unavailable"
      | "stream-closed"
      | "topology-changed"
      | "output-backpressure"
      | "panes-closed"
      | "peer-closed"
      | "daemon-shutdown"
      | "tmux-server-retired"
      | "daemon-restarting"
      | "redemption-rejected"
      | "unknown";
    this.#observability.recordSpan(
      "transport",
      operation,
      atMicros,
      atMicros,
      trace,
      undefined,
      Object.freeze({
        paneStreamCloseCode:
          Number.isInteger(closeCode) && closeCode! >= 1000 && closeCode! <= 4999 ? closeCode! : 0,
        paneStreamCloseReason: legalReason,
      }),
    );
  }

  #sharedMicros(): number {
    const raw = this.#diagnosticSharedRawMicros!();
    this.#sharedClockOriginMicros ??= raw;
    const elapsed = raw - this.#sharedClockOriginMicros;
    if (!Number.isSafeInteger(elapsed) || elapsed < 0)
      throw new Error("Daemon shared monotonic clock regressed");
    return elapsed;
  }

  constructor(options: LiveConnectionOptions) {
    this.#nativeSurfaces = options.nativeSurfaces;
    this.#localImages = options.localImages;
    this.#clientId = options.clientId;
    this.#socket = options.socket;
    this.#descriptor = options.descriptor;
    this.#binding = options.binding;
    this.#sessionRuntimeBinding = options.sessionRuntimeBinding;
    this.#usesExplicitAuthority = options.sessionRuntimeBinding?.explicitAuthority === true;
    if (this.#descriptor.viewerMode === "interactive" && !this.#sessionRuntimeBinding) {
      throw new Error("Interactive pane stream requires SessionRuntime authority");
    }
    this.#deliveryAcks = options.deliveryAcks;
    this.#causalCellCapability = options.causalCellCapability;
    this.#diagnosticCapabilities = options.diagnosticCapabilities;
    this.#mirror = options.mirror;
    this.#leaseManager = options.leaseManager;
    this.#ledger = options.ledger;
    this.#drainTickMs = options.drainTickMs;
    this.#openRetryDelaysMs = options.openRetryDelaysMs;
    this.#deferredPaneRetryDelaysMs = options.deferredPaneRetryDelaysMs;
    this.#paneReopenDelaysMs = options.paneReopenDelaysMs;
    this.#paneBacklogDeadlineMs = options.paneBacklogDeadlineMs;
    this.#ownershipWaitMs = options.ownershipWaitMs ?? PANE_STREAM_OWNERSHIP_WAIT_MS;
    this.#maxSocketBufferedBytes = options.maxSocketBufferedBytes;
    this.#maxInputFrames = options.maxInputFrames;
    this.#maxInputBytes = options.maxInputBytes;
    this.#inputRateWindowMs = options.inputRateWindowMs;
    this.#now = options.now;
    this.#inputWindowStartedAt = this.#now();
    this.#schedule = options.schedule;
    this.#observability = options.observability;
    this.#diagnosticLifecycleStages = options.observability?.enabled ? new Set() : null;
    this.#diagnosticSharedRawMicros = this.#diagnosticCapabilities.includes("clock-bounds-v1")
      ? (options.diagnosticSharedNowMicros ?? sharedMonotonicMicros)
      : undefined;
    this.#diagnosticAfterFrameParse = options.diagnosticAfterFrameParse;
    this.#onRetire = options.onRetire;
    this.#topologyInPlace =
      options.descriptor.terminalDelivery?.protocolVersions.some(
        (version) =>
          version === PANE_STREAM_TOPOLOGY_IN_PLACE_CAPABILITY_VERSION ||
          version === PANE_STREAM_READER_TOPOLOGY_BUNDLE_CAPABILITY_VERSION,
      ) === true;
    this.#manyPane =
      options.descriptor.terminalDelivery?.protocolVersions.includes(
        PANE_STREAM_MANY_PANE_CAPABILITY_VERSION,
      ) === true;
    for (const pane of options.descriptor.panes) this.#panes.set(pane, newPaneChannel(pane));
  }

  get clientId(): string {
    return this.#clientId;
  }

  start(): void {
    if (this.#closed || this.#socket.readyState !== WS_OPEN) {
      this.close(1008, "stream-retired");
      return;
    }
    this.#socket.on("message", this.#onMessage);
    this.#socket.on("close", this.#onSocketClose);
    this.#socket.on("error", this.#onSocketClose);
    try {
      sendControl(this.#socket, {
        type: "ready",
        ...(this.#sessionRuntimeBinding &&
        this.#descriptor.terminalDelivery?.protocolVersions.includes(
          PANE_STREAM_INPUT_LIFETIME_CAPABILITY_VERSION,
        )
          ? { inputLifetime: true as const }
          : {}),
        ...(this.#sessionRuntimeBinding &&
        this.#descriptor.terminalDelivery?.protocolVersions.includes(
          PANE_STREAM_INPUT_BYTES_CAPABILITY_VERSION,
        )
          ? { inputBytes: true as const }
          : {}),
        ...(this.#topologyInPlace ? { topologyInPlace: true as const } : {}),
        protocolVersion: PANE_STREAM_PROTOCOL_VERSION,
        daemonInstanceId: this.#binding.daemonInstanceId,
        requestId: this.#binding.requestId,
        ...(this.#sessionRuntimeBinding
          ? { connectionClientId: this.#sessionRuntimeBinding.clientId }
          : {}),
        panes: [...this.#descriptor.panes],
        effectiveViewerMode: this.#descriptor.viewerMode,
        ...(this.#diagnosticCapabilities.length > 0
          ? { diagnosticCapabilities: [...this.#diagnosticCapabilities] }
          : {}),
      });
      this.#recordDiagnosticLifecycle("pane-stream-server-ready");
    } catch (error) {
      // The one 1011 that still closed without a cause in the log.
      this.#closeCause = {
        cause: "ready-frame-failed",
        error: (error instanceof Error ? error.message : String(error)).slice(0, 300),
      };
      this.close(1011, "stream-unavailable-describe");
      return;
    }
    this.#stopAuthoritySnapshots =
      this.#sessionRuntimeBinding?.onAuthoritySnapshot?.((snapshot) =>
        this.#usesExplicitAuthority ? this.#sendAuthoritySnapshot(snapshot) : undefined,
      ) ?? null;
    // Also a quiet stream must let go of a dropped session (#1170). On a plain
    // stream the panes of a closed session end it first, and say why.
    this.#stopSessionDropped =
      this.#sessionRuntimeBinding?.onSessionDropped?.((cause) => {
        if (cause === "renamed") {
          this.#sessionRenamed = true;
          return this.#endRenamedSession();
        }
        this.#stopSessionDropped = this.#schedule(
          () => this.#fail("session-dropped"),
          SESSION_DROPPED_GRACE_MS,
        );
      }) ?? null;
    if (!this.#descriptor.terminalDelivery) this.#observeSurfaceDemand(this.#descriptor.panes);
    this.#inBackground(this.#subscribeAll());
  }

  /** The rename itself may have come over this stream: answer first, then close. */
  #endRenamedSession(): void {
    if (this.#sessionRenamed && this.#unansweredIntents === 0) this.#fail("session-renamed");
  }

  /**
   * 1011 "stream-unavailable" has ten different origins and the client is told
   * none of them. The log says which one, with the error text, so a stream
   * that "just closed" can be traced without a reproduction.
   */
  #fail(cause: string, error?: unknown, pane?: string): void {
    if (this.#closed) return;
    this.#closeCause = {
      cause,
      ...(pane === undefined ? {} : { pane }),
      ...(error === undefined
        ? {}
        : { error: (error instanceof Error ? error.message : String(error)).slice(0, 300) }),
    };
    this.close(1011, "stream-unavailable");
  }

  /**
   * #872: every pane that did not open is held back after failed recoveries.
   * "Try again later", with the time left and why, so a client can say so
   * instead of counting attempts. The client reconnects as for any close.
   */
  #closeHeld(hold: PaneStreamPaneHold, pane?: string): void {
    if (this.#closed) return;
    this.#closeCause = { cause: "pane-held", ...(pane === undefined ? {} : { pane }) };
    this.close(PANE_STREAM_PANE_HELD_CLOSE_CODE, paneHeldCloseReason(hold));
  }

  close(code = 1000, reason = "stream-closed"): void {
    if (this.#closed) return;
    this.#recordDiagnosticLifecycle("pane-stream-terminal", code, reason);
    logger.info("pane-stream", "stream closed", {
      code,
      reason,
      ...(this.#closeCause ?? {}),
      session: this.#descriptor.sessionName,
      clientId: this.#clientId,
      // Whether this connection held input when it went: the next stream of
      // the same client can only be granted input once that is released.
      ...(this.#heldInput === null ? {} : { heldInput: this.#heldInput }),
      // Keys not delivered because their pane lifetime had ended (#397).
      ...(this.#inputLifetimeEndedDropped > 0
        ? { droppedEndedLifetimeInputs: this.#inputLifetimeEndedDropped }
        : {}),
    });
    this.#closed = true;
    for (const { timer, wake } of this.#deferralWaits) {
      clearTimeout(timer);
      wake();
    }
    this.#deferralWaits.clear();
    this.#ownershipHeld.length = 0;
    this.#ownershipWake?.();
    for (const demand of this.#surfaceDemands.values()) demand.close();
    this.#surfaceDemands.clear();
    this.#surfaceViewer?.close();
    this.#surfaceViewer = null;
    this.#surfaceSession?.close();
    this.#surfaceSession = null;
    this.#cancelDrainTick?.();
    this.#cancelDrainTick = null;
    // Departure force-returns every ticket within this same tick.
    this.#ledger.forceReturnClient(this.#clientId);
    this.#sendQueue.length = 0;
    for (const waiters of this.#semanticDrainWaiters.values())
      for (const resolve of waiters) resolve();
    this.#semanticDrainWaiters.clear();
    this.#socket.off("message", this.#onMessage);
    this.#socket.off("close", this.#onSocketClose);
    this.#socket.off("error", this.#onSocketClose);
    this.#stopAuthoritySnapshots?.();
    this.#stopAuthoritySnapshots = null;
    this.#stopSessionDropped?.();
    this.#stopSessionDropped = null;
    const closures: Promise<unknown>[] = [];
    this.#localLeases.clear();
    if (this.#localImages)
      closures.push(
        this.#localImages.releaseClient({
          generation: this.#localImages.identity.generation,
          client: this.#descriptor.leaseId,
        }),
      );
    const layoutSubscription = this.#layoutSubscription;
    this.#layoutSubscription = null;
    if (layoutSubscription) closures.push(layoutSubscription.close().catch(() => undefined));
    for (const channel of this.#panes.values()) {
      const sub = channel.sub;
      channel.sub = null;
      const delivery = channel.delivery;
      channel.delivery = null;
      channel.closed = true;
      this.#surfaceDemands.get(channel.semanticPaneId)?.close();
      this.#surfaceDemands.delete(channel.semanticPaneId);
      if (sub) closures.push(sub.close().catch(() => undefined));
      if (delivery) closures.push(delivery.close().catch(() => undefined));
    }
    this.#releasePromise = Promise.allSettled([
      ...closures,
      this.#leaseManager.release(this.#descriptor.leaseId, this.#binding).catch(() => undefined),
      this.#sessionRuntimeBinding?.close() ?? Promise.resolve(),
    ]);
    this.#onRetire(this);
    safeCloseSocket(this.#socket, code, reason);
  }

  async waitForRelease(): Promise<void> {
    await this.#releasePromise;
  }

  /** TESTS ONLY — run one drain evaluation without waiting for the tick. */
  drainNowForTest(): void {
    this.#drainNow();
  }

  async #subscribeAll(): Promise<void> {
    // Fresh truth once for the whole set: a pane listed at issue but gone by
    // redeem gets an honest `closed` frame (a successful describe omitting it
    // is absence; a describe FAILURE is not and fails the connection).
    let described: MirrorSessionDescription;
    try {
      described = await this.#retryOpenStep("describe-session", () =>
        this.#mirror.describeSession(this.#descriptor.sessionName),
      );
    } catch (error) {
      this.#fail("describe-session-failed", error);
      return;
    }
    if (this.#closed) return;
    const known = new Set(tiledPanes(described).map((pane) => pane.semanticPaneId));
    if (this.#descriptor.terminalDelivery) {
      await this.#subscribeSemantic(known);
      return;
    }
    if (this.#mirror.subscribeLayout) {
      try {
        const layoutSubscription = await this.#mirror.subscribeLayout(
          this.#descriptor.sessionName,
          (event) => this.#onLayout(event),
        );
        if (this.#closed) {
          await layoutSubscription.close().catch(() => undefined);
          return;
        }
        this.#layoutSubscription = layoutSubscription;
      } catch (error) {
        this.#fail("layout-subscribe-failed", error);
        return;
      }
    }
    let layoutAttached = this.#layoutSubscription !== null;
    for (const channel of this.#panes.values()) {
      if (this.#closed) return;
      if (!known.has(channel.semanticPaneId)) {
        this.#emitClosed(channel);
        continue;
      }
      try {
        const sub = await this.#mirror.subscribe({
          session: this.#descriptor.sessionName,
          semanticPaneId: channel.semanticPaneId,
          onEvent: (event) => this.#onPaneEvent(channel, event),
          ...(layoutAttached ? {} : { onLayout: (event) => this.#onLayout(event) }),
        });
        layoutAttached = true;
        if (this.#closed || channel.closed) {
          void sub.close().catch(() => undefined);
          continue;
        }
        channel.sub = sub;
      } catch (error) {
        this.#fail("pane-subscribe-failed", error);
        return;
      }
    }
    this.#closeIfAllPanesGone();
  }

  /**
   * One step of a stream's opening, tried again after a failure (#585): on a
   * loaded host one slow tmux answer failed the step, the step closed the whole
   * stream with 1011, and nothing was tried twice. A refusal of authority is a
   * decision, not a failure, and is never repeated. Each repeat is logged.
   */
  async #retryOpenStep<T>(
    step: string,
    run: () => Promise<T>,
    final: (error: unknown) => boolean = () => false,
  ): Promise<T> {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await run();
      } catch (error) {
        const delayMs = this.#openRetryDelaysMs[attempt];
        if (
          delayMs === undefined ||
          this.#closed ||
          error instanceof SessionRuntimeControllerLeaseError ||
          final(error)
        )
          throw error;
        logger.info("pane-stream", "stream open step failed; trying again", {
          session: this.#descriptor.sessionName,
          clientId: this.#clientId,
          step,
          attempt: attempt + 1,
          error: (error instanceof Error ? error.message : String(error)).slice(0, 300),
        });
        await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
        if (this.#closed) throw error;
      }
    }
  }

  async #subscribeSemantic(known: ReadonlySet<string>): Promise<void> {
    const binding = this.#sessionRuntimeBinding;
    const offer = this.#descriptor.terminalDelivery;
    if (!binding || !offer) {
      this.#fail("no-session-runtime-binding");
      return;
    }
    // Layout authority covers the whole session, while content leases may select
    // only one pane (for example a native browser observing its own canvas).
    // Keep the full inventory fence without subscribing to unleased content.
    const expectedPaneIds = [...known].sort();
    if (this.#descriptor.panes.some((pane) => !known.has(pane))) {
      this.#failTopologyChanged();
      return;
    }
    const channels = [...this.#panes.values()];
    if (this.#closed || channels.length === 0) return;
    let stagedAuthority: MirrorLayoutAuthoritySnapshot | null = null;
    let authorityMalformed = false;
    let layoutActivated = false;
    let layoutAttempt = 0;
    // Establish the single session layout observer first. MirrorService owns
    // this lifecycle and may share native control state with delivery setup;
    // only the independent pane delivery opens below are parallelized.
    try {
      const subscribeLayout = this.#mirror.subscribeLayout?.bind(this.#mirror);
      if (!subscribeLayout) throw new Error("authoritative layout is unavailable");
      // The session's trusted inventory can be unsettled for a moment after a
      // pane change ("lacks verified identity"): a stream re-issued at once
      // closed 1011 while the next, 100 ms later, opened. Try again, as the
      // other opening steps do (#585). A changed pane set is a decision, not
      // a failure, and still closes 1012 at once. A try that failed is
      // disowned: its authority callback is ignored.
      const subscription = await this.#retryOpenStep(
        "semantic-layout-subscribe",
        () => {
          const attempt = ++layoutAttempt;
          stagedAuthority = null;
          authorityMalformed = false;
          return subscribeLayout(this.#descriptor.sessionName, () => undefined, {
            expectedSemanticPaneIds: expectedPaneIds,
            expectedRuntimeSessionId: this.#descriptor.runtimeSessionId!,
            onAuthority: (snapshot) => {
              if (attempt !== layoutAttempt) return;
              this.#recordDiagnosticLifecycle("pane-stream-layout-staged");
              // A live stream refuses a layout over the limit itself, and says so.
              if (layoutActivated) this.#onLayoutAuthority(snapshot);
              else if (
                snapshot.layouts.length > maxLayoutWindows(this.#descriptor.semanticWindowId)
              )
                authorityMalformed = true;
              else stagedAuthority = snapshot;
            },
          });
        },
        (error) => error instanceof Error && error.name === "MirrorTopologyChangedError",
      );
      if (this.#closed) {
        await subscription.close().catch(() => undefined);
        return;
      }
      const authority = stagedAuthority as MirrorLayoutAuthoritySnapshot | null;
      const stagedInitialFrames =
        authorityMalformed ||
        authority === null ||
        authority.session !== this.#descriptor.sessionName ||
        this.#descriptor.runtimeSessionId === null ||
        authority.runtimeSessionId !== this.#descriptor.runtimeSessionId ||
        authority.topologyEpoch < 0
          ? null
          : this.#validateInitialLayout(authority.layouts, expectedPaneIds);
      if (
        !stagedInitialFrames ||
        !layoutSnapshotFrame({
          topologyEpoch: authority?.topologyEpoch,
          layouts: stagedInitialFrames,
          windowLinks: authority?.windowLinks,
        })
      ) {
        await subscription.close().catch(() => undefined);
        this.#failTopologyChanged();
        return;
      }
      this.#layoutSubscription = subscription;
    } catch (cause) {
      if (cause instanceof Error && cause.name === "MirrorTopologyChangedError") {
        this.#failTopologyChanged();
        return;
      }
      this.#fail("semantic-layout-subscribe-failed", cause);
      return;
    }

    // Start visible sources first, preserving descriptor order within each
    // group. All opens remain concurrent and ownership limits are unchanged.
    const visibleAtOpen = new Set(
      (stagedAuthority as MirrorLayoutAuthoritySnapshot | null)!.layouts.flatMap((layout) =>
        layout.currentWindow ? layout.panes.map((pane) => pane.semanticPaneId) : [],
      ),
    );
    channels.sort(
      (left, right) =>
        Number(visibleAtOpen.has(right.semanticPaneId)) -
        Number(visibleAtOpen.has(left.semanticPaneId)),
    );
    this.#manyPaneAtOpen = manyPaneAtOpen(
      this.#descriptor,
      channels.map((channel) => channel.semanticPaneId),
      visibleAtOpen,
    );
    // Delivery owners are pane-scoped and independent. Open them concurrently,
    // then publish only after every pane has a verified delivery owner. This
    // removes N x attachment latency without allowing a fast pane to make the
    // session look ready while a sibling is still missing. allSettled is
    // deliberate: partial success is always closed before the socket retires.
    if (this.#descriptor.retryAskedByPerson)
      this.#mirror.liftRecoveryHolds?.(
        this.#descriptor.sessionName,
        channels.map((channel) => channel.semanticPaneId),
      );
    const openings = channels.map((channel) => this.#openPaneDelivery(binding, offer, channel));
    const settled = await Promise.allSettled(openings);
    const opened = settled.flatMap((result) =>
      result.status === "fulfilled" ? [result.value] : [],
    );
    // #585: one pane that still fails no longer takes the others down. The
    // stream opens without it and the pane is tried again (`#deferPane`). A
    // refusal (authority, or a delivery offer not accepted) still closes it.
    const deferred = channels.flatMap((channel, index) => {
      const result = settled[index]!;
      return result.status === "rejected" ? [{ channel, error: result.reason as unknown }] : [];
    });
    // Capability 126: any pane that did not open is faulted and tried again,
    // even every pane, and a held one too. A refusal still closes.
    const faultable =
      this.#manyPane &&
      opened.every(({ delivery }) => delivery.negotiation.accepted) &&
      deferred.every(({ error }) => !(error instanceof SessionRuntimeControllerLeaseError));
    const deferrable =
      faultable ||
      (deferred.length > 0 &&
        deferred.length < channels.length &&
        this.#deferredPaneRetryDelaysMs.length > 0 &&
        opened.every(({ delivery }) => delivery.negotiation.accepted) &&
        // A held pane is refused until its hold ends: deferred tries only
        // repeat the refusal, so it closes at once with its hold (#872).
        deferred.every(
          ({ error }) =>
            !(error instanceof SessionRuntimeControllerLeaseError) &&
            !(error instanceof MirrorPaneHeldError),
        ));
    if (
      this.#closed ||
      (!deferrable &&
        settled.some(
          (result) => result.status === "rejected" || !result.value.delivery.negotiation.accepted,
        ))
    ) {
      await Promise.all(opened.map(({ delivery }) => delivery.close().catch(() => undefined)));
      if (!this.#closed) {
        const rejected = settled.find((result) => result.status === "rejected");
        const hold = heldOnly(settled);
        if (hold) {
          this.#closeHeld(hold);
          return;
        }
        this.#fail(
          "delivery-negotiation-failed",
          rejected?.status === "rejected" ? rejected.reason : "a pane's delivery offer was refused",
        );
      }
      return;
    }

    if (opened.some((entry) => this.#deliveryIdentityChanged(entry))) {
      await Promise.all(opened.map(({ delivery }) => delivery.close().catch(() => undefined)));
      this.#failTopologyChanged();
      return;
    }

    const authority = stagedAuthority as MirrorLayoutAuthoritySnapshot | null;
    const initialFrames =
      authorityMalformed ||
      authority === null ||
      authority.session !== this.#descriptor.sessionName ||
      this.#descriptor.runtimeSessionId === null ||
      authority.runtimeSessionId !== this.#descriptor.runtimeSessionId ||
      authority.topologyEpoch < 0
        ? null
        : this.#validateInitialLayout(authority.layouts, expectedPaneIds);
    const initialSnapshot =
      initialFrames &&
      layoutSnapshotFrame({
        topologyEpoch: authority?.topologyEpoch,
        layouts: initialFrames,
        windowLinks: authority?.windowLinks,
      });
    if (!initialSnapshot) {
      await Promise.all(opened.map(({ delivery }) => delivery.close().catch(() => undefined)));
      this.#failTopologyChanged();
      return;
    }
    this.#recordDiagnosticLifecycle("pane-stream-layout-validated");
    this.#semanticExpectedPaneIds = expectedPaneIds;
    this.#leasesWholeSession = expectedPaneIds.every((pane) => this.#panes.has(pane));
    this.#semanticRuntimeSessionId = authority!.runtimeSessionId;
    this.#semanticWindowLinks = authority!.windowLinks;
    this.#semanticTopologyEpoch = authority!.topologyEpoch;
    this.#semanticLayouts.clear();
    for (const event of authority!.layouts)
      this.#semanticLayouts.set(event.semanticWindowId as string, event);
    this.#sendFrame(null, initialSnapshot);
    layoutActivated = true;
    this.#recordDiagnosticLifecycle("pane-stream-delivery-open");

    // Use the final validated topology: selection may change during source
    // opening. Drain visible seeds before hidden scrollback on the same bounded
    // socket, without relaxing atomic topology/negotiation validation.
    const visibleAtDelivery = new Set(
      authority!.layouts.flatMap((layout) =>
        layout.currentWindow ? layout.panes.map((pane) => pane.semanticPaneId) : [],
      ),
    );
    opened.sort(
      (left, right) =>
        Number(visibleAtDelivery.has(right.channel.semanticPaneId)) -
        Number(visibleAtDelivery.has(left.channel.semanticPaneId)),
    );
    await this.#publishOpenedDeliveries(opened);
    if (faultable)
      for (const { channel, error } of deferred) {
        const fault = this.#openFault(error, 0);
        if (!fault) continue;
        this.#sendPaneFault(channel, fault);
        this.#inBackground(this.#reopenPane(binding, offer, channel, fault.retryInMs));
      }
    else if (deferrable)
      for (const { channel, error } of deferred)
        this.#inBackground(this.#deferPane(binding, offer, channel, error));
    this.#closeIfAllPanesGone();
  }

  /**
   * A pane left out of the opening (#585): try its delivery again after each
   * deferred delay and announce it like a pane added in place. Only when
   * every try failed does the stream close, naming the pane.
   */
  async #deferPane(
    binding: SessionRuntimePaneStreamTransportBinding,
    offer: NonNullable<PaneStreamLeaseDescriptor["terminalDelivery"]>,
    channel: PaneChannel,
    firstError: unknown,
  ): Promise<void> {
    const gone = () =>
      this.#closed || channel.closed || this.#panes.get(channel.semanticPaneId) !== channel;
    let error = firstError;
    for (const [index, delayMs] of this.#deferredPaneRetryDelaysMs.entries()) {
      if (gone()) return;
      logger.info("pane-stream", "pane delivery deferred", {
        session: this.#descriptor.sessionName,
        clientId: this.#clientId,
        pane: channel.semanticPaneId,
        attempt: index + 1,
        error: errorText(error),
      });
      await new Promise<void>((resolve) => {
        const wait = {
          timer: setTimeout(() => {
            this.#deferralWaits.delete(wait);
            resolve();
          }, delayMs),
          wake: resolve,
        };
        wait.timer.unref?.();
        this.#deferralWaits.add(wait);
      });
      if (gone()) return;
      let entry: OpenedPaneDelivery;
      try {
        entry = await this.#openPaneDelivery(binding, offer, channel, false);
      } catch (cause) {
        if (cause instanceof SessionRuntimeControllerLeaseError) {
          this.#fail("pane-delivery-open-failed", cause, channel.semanticPaneId);
          return;
        }
        // The pane became held during its deferred tries (#872).
        if (cause instanceof MirrorPaneHeldError) {
          if (!gone()) this.#closeHeld(cause.hold, channel.semanticPaneId);
          return;
        }
        error = cause;
        continue;
      }
      if (gone()) {
        await entry.delivery.close().catch(() => undefined);
        return;
      }
      if (!entry.delivery.negotiation.accepted || this.#deliveryIdentityChanged(entry)) {
        await entry.delivery.close().catch(() => undefined);
        this.#failTopologyChanged();
        return;
      }
      await this.#publishOpenedDeliveries([entry]);
      return;
    }
    if (!gone()) this.#fail("pane-delivery-open-failed", error, channel.semanticPaneId);
  }

  /** The fault for a pane whose open failed; null for a refusal, which closes. */
  #openFault(
    error: unknown,
    attempt: number,
  ): Omit<PaneStreamPaneFaultFrame, "type" | "pane"> | null {
    if (error instanceof SessionRuntimeControllerLeaseError) return null;
    if (error instanceof MirrorPaneHeldError)
      return {
        reason: "held",
        why: error.hold.why,
        retryInMs: Math.min(
          PANE_STREAM_PANE_FAULT_MAX_RETRY_MS,
          Math.max(1, Math.ceil(error.hold.retryInMs)),
        ),
      };
    return { reason: "open-failed", retryInMs: this.#reopenDelay(attempt) };
  }

  #reopenDelay(attempt: number): number {
    const delays = this.#paneReopenDelaysMs;
    return Math.min(
      PANE_STREAM_PANE_FAULT_MAX_RETRY_MS,
      delays[Math.min(attempt, delays.length - 1)] ?? 0,
    );
  }

  #sendPaneFault(
    channel: PaneChannel,
    fault: Omit<PaneStreamPaneFaultFrame, "type" | "pane">,
  ): void {
    channel.faulted = true;
    logger.info("pane-stream", "pane faulted", {
      session: this.#descriptor.sessionName,
      clientId: this.#clientId,
      pane: channel.semanticPaneId,
      ...fault,
    });
    this.#sendFrame(null, { type: "pane-fault", pane: channel.semanticPaneId, ...fault });
  }

  /** A wait that a close ends at once. */
  #pause(delayMs: number): Promise<void> {
    if (delayMs <= 0) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const wait = {
        timer: setTimeout(() => {
          this.#deferralWaits.delete(wait);
          resolve();
        }, delayMs),
        wake: resolve,
      };
      wait.timer.unref?.();
      this.#deferralWaits.add(wait);
    });
  }

  /**
   * Capability 126: a pane without a delivery is opened again after `delayMs`
   * and announced like a pane added in place. Each failed try is a new
   * `pane-fault` with the next wait; the tries go on while the stream lives.
   */
  async #reopenPane(
    binding: SessionRuntimePaneStreamTransportBinding,
    offer: NonNullable<PaneStreamLeaseDescriptor["terminalDelivery"]>,
    channel: PaneChannel,
    delayMs: number,
  ): Promise<void> {
    if (channel.reopening) {
      // A drop while this pane's reopen still replays: reopen again after it.
      channel.reopenAgainInMs = delayMs;
      return;
    }
    channel.reopening = true;
    const gone = () =>
      this.#closed || channel.closed || this.#panes.get(channel.semanticPaneId) !== channel;
    try {
      for (let attempt = 1; ; attempt += 1) {
        await this.#pause(delayMs);
        if (gone()) return;
        let entry: OpenedPaneDelivery;
        try {
          entry = await this.#openPaneDelivery(binding, offer, channel, false);
        } catch (cause) {
          if (gone()) return;
          const fault = this.#openFault(cause, attempt);
          if (!fault) {
            this.#fail("pane-delivery-open-failed", cause, channel.semanticPaneId);
            return;
          }
          this.#sendPaneFault(channel, fault);
          delayMs = fault.retryInMs;
          continue;
        }
        if (gone()) {
          await entry.delivery.close().catch(() => undefined);
          return;
        }
        if (!entry.delivery.negotiation.accepted || this.#deliveryIdentityChanged(entry)) {
          await entry.delivery.close().catch(() => undefined);
          this.#failTopologyChanged();
          return;
        }
        channel.faulted = false;
        await this.#publishOpenedDeliveries([entry]);
        return;
      }
    } finally {
      channel.reopening = false;
      const again = channel.reopenAgainInMs;
      channel.reopenAgainInMs = undefined;
      if (again !== undefined && !gone())
        this.#inBackground(this.#reopenPane(binding, offer, channel, again));
    }
  }

  /**
   * Capability 126: drop one pane's delivery that fell behind or whose sink
   * failed, tell the client, and open it again from a fresh seed. At once the
   * first time; again soon after, with the reopen backoff.
   */
  #dropPane(channel: PaneChannel, reason: "backlog" | "sink-failed"): void {
    const delivery = channel.delivery;
    if (this.#closed || channel.closed || !delivery) return;
    if (
      channel.deliveryOpenedAt !== undefined &&
      this.#now() - channel.deliveryOpenedAt >= PANE_REOPEN_STREAK_RESET_MS
    )
      channel.reopenStreak = 0;
    const streak = channel.reopenStreak ?? 0;
    channel.reopenStreak = streak + 1;
    const retryInMs = streak === 0 ? 0 : this.#reopenDelay(streak - 1);
    const pane = channel.semanticPaneId;
    const nonce = channel.deliveryAddress?.deliveryNonce;
    if (nonce) channel.retiredNonces = [...(channel.retiredNonces ?? []), nonce].slice(-8);
    channel.delivery = null;
    channel.deliveryAddress = null;
    channel.graphicsAnnounced = false;
    channel.graphicsQueue = [];
    channel.graphicsServed = new Map();
    // The pane's tickets go with its delivery; bytes still in the socket no
    // longer count against the reopened pane.
    this.#ledger.forgetPane(this.#clientId, pane);
    for (const queued of this.#sendQueue) if (queued.pane === pane) queued.pane = null;
    const waiters = this.#semanticDrainWaiters.get(pane);
    this.#semanticDrainWaiters.delete(pane);
    for (const resolve of waiters ?? []) resolve();
    void delivery.close().catch(() => undefined);
    this.#sendPaneFault(channel, { reason, retryInMs });
    const binding = this.#sessionRuntimeBinding;
    const offer = this.#descriptor.terminalDelivery;
    if (binding && offer) this.#inBackground(this.#reopenPane(binding, offer, channel, retryInMs));
  }

  /** Open one pane's delivery; its messages wait until the pane is announced. */
  async #openPaneDelivery(
    binding: SessionRuntimePaneStreamTransportBinding,
    offer: NonNullable<PaneStreamLeaseDescriptor["terminalDelivery"]>,
    channel: PaneChannel,
    retry = true,
  ): Promise<OpenedPaneDelivery> {
    const pending: TerminalDeliveryServerMessage[] = [];
    let ready = false;
    let negotiated = false;
    let mine: SessionRuntimeTerminalDeliveryConnection | null = null;
    // #585: a failed open is tried again (150 ms, 400 ms) before the stream
    // closes; this applies to a pane added in place too.
    const open = () => {
      // A try that failed may have delivered something; start clean.
      pending.length = 0;
      return binding.openTerminalDelivery(
        channel.semanticPaneId,
        offer,
        (message) => {
          if (!ready && !(negotiated && message.type === "terminal.delivery.fault"))
            pending.push(message);
          // Capability 126: a delivery a fault ended sends nothing more.
          else if (this.#manyPane && channel.delivery !== mine) return;
          // Capability 126: the hub ended this delivery for falling too far
          // behind and asks for a fresh snapshot; reopen the pane alone.
          else if (
            this.#manyPane &&
            message.type === "terminal.delivery.fault" &&
            message.reason === "state-too-large"
          )
            this.#dropPane(channel, "backlog");
          else return this.#sendTerminalDelivery(channel.semanticPaneId, message);
        },
        this.#descriptor.workspaceName,
        // Capability 126 (#975): the hub applies 126 exactly when this stream does.
        ...(this.#manyPaneAtOpen
          ? [
              {
                manyPane: true,
                ...(channel.wantedVisibility
                  ? { initialVisibility: channel.wantedVisibility }
                  : this.#manyPaneAtOpen.has(channel.semanticPaneId)
                    ? { initialVisibility: this.#manyPaneAtOpen.get(channel.semanticPaneId)! }
                    : {}),
                ...resumeCursor(this.#descriptor, channel.semanticPaneId),
              },
            ]
          : []),
      );
    };
    // A held pane is refused without asking tmux until its hold ends: trying
    // again inside the same stream only repeats the refusal (#872).
    const delivery = retry
      ? await this.#retryOpenStep(
          "pane-delivery-open",
          open,
          (error) => error instanceof MirrorPaneHeldError,
        )
      : await open();
    mine = delivery;
    return {
      channel,
      delivery,
      pending,
      markNegotiated: () => {
        negotiated = true;
      },
      markReady: () => {
        ready = true;
      },
    };
  }

  #deliveryIdentityChanged({ channel, delivery, pending }: OpenedPaneDelivery): boolean {
    if (!delivery.negotiation.accepted) return true;
    const negotiated = delivery.negotiation.negotiated;
    if (negotiated.generation !== this.#binding.daemonInstanceId) return true;
    let incarnation: string | null = null;
    for (const message of pending) {
      if (message.type !== "terminal.delivery" && message.type !== "terminal.projection") continue;
      if (
        message.workspaceName !== this.#descriptor.workspaceName ||
        message.semanticPaneId !== channel.semanticPaneId ||
        message.generation !== negotiated.generation ||
        message.deliveryNonce !== negotiated.deliveryNonce ||
        (incarnation !== null && message.incarnation !== incarnation)
      )
        return true;
      incarnation = message.incarnation;
    }
    return false;
  }

  /** Announce validated deliveries, then replay what each collected meanwhile. */
  async #publishOpenedDeliveries(opened: readonly OpenedPaneDelivery[]): Promise<void> {
    for (const { channel, delivery, markNegotiated } of opened) {
      if (this.#closed || channel.closed) {
        await delivery.close();
        continue;
      }
      // The rejected case was eliminated above; retain this narrowing at the
      // publication boundary so an invalid negotiation cannot leak a nonce.
      if (!delivery.negotiation.accepted) continue;
      channel.delivery = delivery;
      channel.deliveryOpenedAt = this.#now();
      void delivery.closed?.then((reason) => {
        if (
          reason === "sink-failed" &&
          !this.#closed &&
          !channel.closed &&
          channel.delivery === delivery
        ) {
          if (this.#manyPane) this.#dropPane(channel, "sink-failed");
          else this.close(1013, "output-backpressure");
        }
      });
      channel.deliveryAddress = {
        workspaceName: this.#descriptor.workspaceName,
        generation: delivery.negotiation.negotiated.generation,
        incarnation: null,
        deliveryNonce: delivery.negotiation.negotiated.deliveryNonce,
      };
      this.#sendFrame(null, {
        type: "terminal-delivery-ready",
        pane: channel.semanticPaneId,
        negotiation: delivery.negotiation,
        ...(delivery.resumed ? { resumed: delivery.resumed } : {}),
      });
      // Lifecycle faults may bypass bulk replay only after validated negotiation.
      markNegotiated();
    }
    // Every observer can now subscribe without waiting behind another pane's
    // seed/backpressure. Readiness is negotiation only; canonical seeds still
    // gate pane input and visible activation at the consumer.
    for (const { channel, delivery, pending, markReady } of opened) {
      if (this.#closed || channel.closed) continue;
      // Keep live arrivals in the same FIFO while replay yields for credit.
      // Array iteration includes messages appended during those awaits; only
      // switch to direct delivery once the entire staged queue is drained.
      for (const message of pending) {
        // Capability 126: a fault during the replay ends it.
        if (this.#manyPane && channel.delivery !== delivery) break;
        await this.#sendTerminalDelivery(channel.semanticPaneId, message);
      }
      pending.length = 0;
      markReady();
      this.#startGraphics(channel);
    }
  }

  /**
   * A tombstone ends a pane's delivery for good: the hub drops the pane and
   * sends nothing more. Without capability 119 the pane's removal closes the
   * stream anyway. With it, the removal arrives as a `topology` frame within
   * moments; if none comes, the pane is still in the session and would stay
   * blank for ever, so the stream closes as it would without the capability
   * and the client takes a new one.
   */
  #watchTombstone(pane: string): void {
    const channel = this.#panes.get(pane);
    if (!this.#topologyInPlace || !channel || channel.closed) return;
    const timer = setTimeout(() => {
      if (this.#closed || channel.retiredInPlace || this.#panes.get(pane) !== channel) return;
      // A change being applied may be the one that removes this pane (kill-pane
      // plus split: the new pane's delivery can take longer to open than the
      // settle time). Decide again once it is done, with a fresh settle time.
      if (this.#topologyReconciling) {
        this.#tombstonesAfterChange.add(channel);
        return;
      }
      this.#failTopologyChanged("a pane that stays lost its source");
    }, PANE_STREAM_TOPOLOGY_SETTLE_MS);
    timer.unref?.();
  }

  /**
   * Tombstoned channels whose guard came due while a change was being applied.
   * The channel, not the pane id: a pane that left and came back within the
   * change has a fresh channel, which this tombstone is not about.
   */
  readonly #tombstonesAfterChange = new Set<PaneChannel>();

  async #sendTerminalDelivery(pane: string, message: TerminalDeliveryServerMessage): Promise<void> {
    if (
      (message.type === "terminal.delivery" || message.type === "terminal.projection") &&
      message.frame === "tombstone"
    )
      this.#watchTombstone(pane);
    if (message.type === "terminal.projection") {
      const channel = this.#panes.get(pane);
      if (channel?.deliveryAddress) channel.deliveryAddress.incarnation = message.incarnation;
      if (channel) channel.binaryCells = true;
      this.#sendFrame(pane, { type: "terminal-projection-envelope", pane, envelope: message });
    } else if (message.type === "terminal.delivery") {
      if (!this.#diagnosticFirstSeedObserved) {
        this.#diagnosticFirstSeedObserved = true;
        this.#recordDiagnosticLifecycle("pane-stream-first-seed");
      }
      const channel = this.#panes.get(pane);
      if (channel?.deliveryAddress) channel.deliveryAddress.incarnation = message.incarnation;
      if (channel) channel.binaryCells = message.encoding === "semantic-binary-v1";
      // The trusted lease address was fixed at delivery admission; preserve the
      // exact envelope and its observation identity through transmission.
      const detailedDeliveryObservation = this.#observability?.enabled === true;
      const trace =
        message.performanceTraceId && detailedDeliveryObservation
          ? this.#observability!.beginTrace(
              "terminal-input-to-paint",
              { generation: message.generation, incarnation: message.incarnation },
              message.performanceTraceId,
            )
          : null;
      let startedAtMicros: number | null = null;
      if (detailedDeliveryObservation)
        try {
          startedAtMicros = this.#observability!.nowMicros();
        } catch {
          // Detailed delivery timing cannot alter socket delivery.
        }
      let startedAtSharedMicros: number | null = null;
      if (startedAtMicros !== null && this.#diagnosticSharedRawMicros) {
        try {
          startedAtSharedMicros = this.#sharedMicros();
        } catch {
          // Shared-clock diagnostics cannot alter terminal delivery.
        }
      }
      this.#sendFrame(pane, {
        type: "terminal-delivery-envelope",
        pane,
        envelope: message,
      });
      if (startedAtMicros !== null) {
        let endedAtMicros: number;
        try {
          endedAtMicros = this.#observability!.nowMicros();
        } catch {
          return;
        }
        let endedAtSharedMicros: number | null = null;
        if (startedAtSharedMicros !== null) {
          try {
            endedAtSharedMicros = this.#sharedMicros();
          } catch {
            // Preserve the process-local span when shared sampling fails.
          }
        }
        try {
          this.#observability!.recordSpan(
            "transport",
            "pane-stream-socket-send",
            startedAtMicros,
            endedAtMicros,
            trace,
            startedAtSharedMicros === null || endedAtSharedMicros === null
              ? undefined
              : {
                  startedAtMicros: startedAtSharedMicros,
                  endedAtMicros: endedAtSharedMicros,
                },
            Object.freeze({
              workspaceName: message.workspaceName,
              semanticPaneId: message.semanticPaneId,
              canonicalGeneration: message.generation,
              canonicalIncarnation: message.incarnation,
              canonicalRevision: message.canonicalRevision,
              canonicalStateHash: message.canonicalStateHash,
              transactionId: message.transactionId,
              ...(terminalDeliveryObservationOrdinal(message) === null
                ? {}
                : { deliveryOrdinal: terminalDeliveryObservationOrdinal(message)! }),
              deliveryClientId: this.#sessionRuntimeBinding?.clientId ?? this.#clientId,
              deliverySurface: this.#sessionRuntimeBinding?.surface ?? "unknown",
              deliveryLaneId: this.#sessionRuntimeBinding?.deliveryLaneId ?? this.#clientId,
              deliveryRequestId: this.#sessionRuntimeBinding?.deliveryRequestId ?? this.#clientId,
              deliveryNonce: message.deliveryNonce,
            }),
          );
        } catch {
          // Diagnostics cannot alter terminal delivery.
        }
      }
    } else if (message.type === "terminal.delivery.chunk") {
      if (this.#panes.get(pane)?.binaryCells) {
        this.#sendEncoded(
          pane,
          Buffer.from(
            encodeTerminalDeliveryBinaryChunk(
              { pane, transactionId: message.transactionId, index: message.index },
              message.bytes,
            ),
          ),
          true,
        );
      } else {
        this.#sendFrame(pane, {
          type: "terminal-delivery-chunk",
          pane,
          transactionId: message.transactionId,
          index: message.index,
          data: Buffer.from(message.bytes).toString("base64"),
        });
      }
    } else {
      this.#sendFrame(pane, { type: "terminal-delivery-fault", pane, fault: message });
      // Lifecycle/control truth must never queue behind bulk terminal bytes.
      // The hard socket-wide ceiling still closes a genuinely wedged client in
      // #drainNow; a source-close frame itself is small and immediately useful.
      return;
    }
    await this.#awaitSemanticCredit(pane);
  }

  #observeSurfaceDemand(panes: readonly string[]): void {
    for (const pane of panes) {
      if (this.#surfaceDemands.has(pane)) continue;
      const demand = this.#nativeSurfaces?.demand.viewer(this.#descriptor.sessionName, [pane]);
      if (!demand) return;
      demand.native(this.#surfaceNative);
      this.#surfaceDemands.set(pane, demand);
    }
  }

  #surfaceControl(type: string): void {
    if (type === "terminal-surface-offer") return;
    this.#surfaceNative = type === "terminal-surface-peer";
    for (const demand of this.#surfaceDemands.values()) demand.native(this.#surfaceNative);
  }

  /** Announce the pane's kitty graphics state; the client pulls bytes it lacks. */
  #startGraphics(channel: PaneChannel): void {
    const graphics = channel.delivery?.graphics;
    if (!graphics) return;
    this.#observeSurfaceDemand([channel.semanticPaneId]);
    // Renderers that cannot inflate see raw formats; their bytes are inflated
    // when served.
    const zlib =
      this.#descriptor.terminalDelivery?.protocolVersions.some(
        (version) =>
          version === TERMINAL_GRAPHICS_ZLIB_CAPABILITY_VERSION ||
          version === PANE_STREAM_BROWSER_ICON_CAPABILITY_VERSION ||
          version === PANE_STREAM_READER_CAPABILITY_VERSION ||
          version === PANE_STREAM_READER_TOPOLOGY_BUNDLE_CAPABILITY_VERSION,
      ) === true;
    channel.graphicsZlib = zlib;
    channel.graphicsLocal =
      !!this.#localImages &&
      this.#descriptor.terminalDelivery?.protocolVersions.some(
        (version) =>
          version === TERMINAL_GRAPHICS_LOCAL_CAPABILITY_VERSION ||
          version === TERMINAL_DELIVERY_BINARY_LOCAL_CAPABILITY_VERSION ||
          version === TERMINAL_PROJECTION_LOCAL_CAPABILITY_VERSION ||
          version === TERMINAL_GRAPHICS_COMPRESSED_LOCAL_CAPABILITY_VERSION,
      ) === true;
    channel.graphicsCompressed =
      this.#descriptor.terminalDelivery?.protocolVersions.some(
        (version) =>
          version === TERMINAL_GRAPHICS_COMPRESSED_CAPABILITY_VERSION ||
          version === TERMINAL_GRAPHICS_COMPRESSED_LOCAL_CAPABILITY_VERSION,
      ) === true;
    channel.graphicsInline = new Set();
    channel.graphicsBinary =
      this.#descriptor.terminalDelivery?.protocolVersions.some(
        (version) =>
          version === TERMINAL_GRAPHICS_BINARY_CAPABILITY_VERSION ||
          version === TERMINAL_GRAPHICS_LOCAL_CAPABILITY_VERSION ||
          version === TERMINAL_DELIVERY_BINARY_CAPABILITY_VERSION ||
          version === TERMINAL_PROJECTION_CAPABILITY_VERSION ||
          version === TERMINAL_DELIVERY_BINARY_LOCAL_CAPABILITY_VERSION ||
          version === TERMINAL_PROJECTION_LOCAL_CAPABILITY_VERSION ||
          version === TERMINAL_GRAPHICS_COMPRESSED_CAPABILITY_VERSION ||
          version === TERMINAL_GRAPHICS_COMPRESSED_LOCAL_CAPABILITY_VERSION,
      ) === true;
    // Renderers that report cell pixels learn up front that this daemon
    // accepts them, before any image exists.
    const cellPixels =
      this.#descriptor.terminalDelivery?.protocolVersions.includes(
        TERMINAL_GRAPHICS_CELL_PIXELS_CAPABILITY_VERSION,
      ) === true;
    const preciseCellPixels =
      this.#descriptor.terminalDelivery?.protocolVersions.includes(
        TERMINAL_GRAPHICS_PRECISE_PIXELS_CAPABILITY_VERSION,
      ) === true;
    let announced = false;
    graphics.subscribe((state) => {
      announced = true;
      if (this.#closed || channel.closed) return;
      channel.graphicsAnnounced = true;
      channel.graphicsState = state;
      // A program redrawing one image id (every frame of an animation or a
      // page) needs the new bytes at once: push them instead of waiting for
      // the renderer's round trip.
      const pushed: string[] = [];
      for (const image of state.images) {
        const served = channel.graphicsServed.get(image.imageId);
        if (served !== undefined && served !== image.digest) pushed.push(image.digest);
      }
      this.#sendFrame(null, {
        type: "terminal-graphics",
        pane: channel.semanticPaneId,
        state: {
          ...(zlib ? state : rawGraphicsState(state)),
          ...(cellPixels ? { cellPixels: true as const } : {}),
          ...(preciseCellPixels ? { preciseCellPixels: true as const } : {}),
          ...(channel.graphicsBinary ? { binaryBlobs: true as const } : {}),
          ...(channel.graphicsCompressed ? { compressedBlobs: true as const } : {}),
          ...(channel.graphicsLocal ? { localFiles: true as const } : {}),
        },
      });
      if (pushed.length > 0) this.#queueGraphics(channel, pushed);
    });
    if (cellPixels && !announced && !this.#closed && !channel.closed) {
      channel.graphicsAnnounced = true;
      this.#sendFrame(null, {
        type: "terminal-graphics",
        pane: channel.semanticPaneId,
        state: {
          revision: 0,
          images: [],
          placements: [],
          cellPixels: true,
          ...(preciseCellPixels ? { preciseCellPixels: true as const } : {}),
          ...(channel.graphicsBinary ? { binaryBlobs: true as const } : {}),
          ...(channel.graphicsCompressed ? { compressedBlobs: true as const } : {}),
          ...(channel.graphicsLocal ? { localFiles: true as const } : {}),
        },
      });
    }
  }

  #requestGraphics(pane: string, digests: readonly string[], preferInline = false): void {
    const channel = this.#panes.get(pane);
    // Requests are only meaningful after an announcement; ignore stray ones.
    if (!channel || channel.closed || !channel.graphicsAnnounced) return;
    if (preferInline && channel.graphicsLocal) {
      for (const digest of digests) {
        if ((channel.graphicsInline?.size ?? 0) < GRAPHICS_MAX_QUEUED_DIGESTS)
          channel.graphicsInline?.add(digest);
      }
    }
    this.#queueGraphics(channel, digests);
  }

  #queueGraphics(channel: PaneChannel, digests: readonly string[]): void {
    for (const digest of digests)
      if (
        !channel.graphicsQueue.includes(digest) &&
        channel.graphicsQueue.length < GRAPHICS_MAX_QUEUED_DIGESTS
      )
        channel.graphicsQueue.push(digest);
    if (!channel.graphicsSending) this.#inBackground(this.#drainGraphics(channel));
  }

  /**
   * Blob bytes yield to terminal frames: each chunk waits until the socket's
   * buffered bytes fall below a small window, so images never trip the
   * socket-wide backpressure ceiling or delay a pane's next seed for long.
   */
  async #drainGraphics(channel: PaneChannel): Promise<void> {
    channel.graphicsSending = true;
    try {
      while (!this.#closed && !channel.closed && channel.graphicsQueue.length > 0) {
        const digest = channel.graphicsQueue.shift()!;
        const inline = channel.graphicsInline?.delete(digest) ?? false;
        const graphics = channel.delivery?.graphics;
        const image = graphics?.image(digest);
        if (!graphics || !image) continue;
        for (const entry of channel.graphicsState?.images ?? [])
          if (entry.digest === digest) channel.graphicsServed.set(entry.imageId, digest);
        const raw = !channel.graphicsZlib && image.format.endsWith("-zlib");
        let data: Uint8Array = image.data;
        if (raw) {
          const expected = image.width * image.height * (image.format === "rgba-zlib" ? 4 : 3);
          if (expected < 1 || expected > TERMINAL_GRAPHICS_LEGACY_MAX_IMAGE_BYTES) continue;
          try {
            data = inflateSync(image.data, { maxOutputLength: expected });
          } catch {
            continue;
          }
          if (data.byteLength !== expected) continue;
        }
        if (!channel.graphicsZlib && data.byteLength > TERMINAL_GRAPHICS_LEGACY_MAX_IMAGE_BYTES)
          continue;
        const format = raw ? (image.format === "rgba-zlib" ? "rgba" : "rgb") : image.format;
        const total = data.byteLength;
        if (!inline && channel.graphicsLocal && !raw && this.#localImages) {
          for (const [id, lease] of this.#localLeases)
            if (lease.expiresAt <= Date.now()) this.#localLeases.delete(id);
          if (this.#localLeases.size < 64) {
            try {
              const lease = await this.#localImages.acquire({
                generation: this.#localImages.identity.generation,
                client: this.#descriptor.leaseId,
                digest,
                bytes: data,
              });
              if (this.#closed || channel.closed || graphics.image(digest) !== image) {
                await this.#localImages.release(lease);
                continue;
              }
              this.#localLeases.set(lease.id, {
                pane: channel.semanticPaneId,
                expiresAt: lease.expiresAt,
              });
              this.#sendFrame(null, {
                type: "terminal-graphics-local",
                pane: channel.semanticPaneId,
                generation: lease.generation,
                leaseId: lease.id,
                path: lease.path,
                expiresAt: lease.expiresAt,
                blob: {
                  digest,
                  format,
                  width: image.width,
                  height: image.height,
                  total,
                  offset: 0,
                },
              });
              continue;
            } catch {
              /* Optional transport: retain the negotiated inline fallback. */
            }
          }
        }
        for (let offset = 0; offset < total; offset += TERMINAL_GRAPHICS_BLOB_CHUNK_BYTES) {
          while ((this.#socket.bufferedAmount ?? 0) > GRAPHICS_SEND_WINDOW_BYTES) {
            if (this.#closed || channel.closed) return;
            await new Promise((resolve) => setTimeout(resolve, 5));
          }
          if (this.#closed || channel.closed) return;
          // A superseded frame (the id was redrawn) is abandoned mid-transfer;
          // the renderer drops the partial image and shows the newer one.
          if (offset > 0 && graphics.image(digest) !== image) break;
          const end = Math.min(total, offset + TERMINAL_GRAPHICS_BLOB_CHUNK_BYTES);
          if (channel.graphicsBinary) {
            const header = {
              pane: channel.semanticPaneId,
              blob: {
                digest,
                format,
                width: image.width,
                height: image.height,
                total,
                offset,
              },
            };
            const compressed = channel.graphicsCompressed
              ? await compressGraphicsChunk(header, data.subarray(offset, end))
              : null;
            // Compression yields: a pane may close or replace this image meanwhile.
            if (this.#closed || channel.closed) return;
            if (graphics.image(digest) !== image) break;
            if (compressed) {
              this.#sendEncoded(null, Buffer.from(compressed), true);
              continue;
            }
            this.#sendEncoded(
              null,
              Buffer.from(
                encodeTerminalGraphicsBinary(
                  {
                    pane: channel.semanticPaneId,
                    blob: {
                      digest,
                      format,
                      width: image.width,
                      height: image.height,
                      total,
                      offset,
                    },
                  },
                  data.subarray(offset, end),
                ),
              ),
              true,
            );
            continue;
          }
          this.#sendFrame(null, {
            type: "terminal-graphics-blob",
            pane: channel.semanticPaneId,
            blob: {
              digest,
              format,
              width: image.width,
              height: image.height,
              total,
              offset,
            },
            data: Buffer.from(data.subarray(offset, end)).toString("base64"),
          });
        }
      }
    } finally {
      channel.graphicsSending = false;
    }
  }

  #awaitSemanticCredit(pane: string): Promise<void> {
    // Backpressure is pane-local. Aggregate pressure is guarded by the hard
    // socket ceiling in #drainNow, but must not let a noisy sibling prevent a
    // pane-close (or any other pane's next semantic delivery) from surfacing.
    if (!this.#ledger.isStalled(this.#clientId, pane)) return Promise.resolve();
    return new Promise((resolve) => {
      let deadline: ReturnType<typeof setTimeout> | null = null;
      const waiters = this.#semanticDrainWaiters.get(pane) ?? [];
      waiters.push(() => {
        if (deadline) clearTimeout(deadline);
        resolve();
      });
      this.#semanticDrainWaiters.set(pane, waiters);
      this.#ensureDrainTick();
      // Capability 126: a pane still waiting on its own credit at the deadline
      // is dropped and reseeded; its siblings keep their credit. Credit that
      // comes back resolves the wait and clears the deadline.
      const channel = this.#panes.get(pane);
      if (!this.#manyPane || !channel?.delivery) return;
      const delivery = channel.delivery;
      deadline = setTimeout(() => {
        if (channel.delivery === delivery) this.#dropPane(channel, "backlog");
      }, this.#paneBacklogDeadlineMs);
      deadline.unref?.();
    });
  }

  // ── Mirror events → frames ────────────────────────────────────────────────

  #onPaneEvent(channel: PaneChannel, event: MirrorPaneEvent): void {
    if (this.#closed || channel.closed) return;
    switch (event.type) {
      case "reset": {
        channel.batch = {
          reset: { cols: event.cols, rows: event.rows },
          seed: null,
          held: [],
          guardArmed: false,
        };
        this.#armBatchGuard(channel);
        return;
      }
      case "seed": {
        if (channel.batch) channel.batch.seed = event.data;
        else {
          channel.batch = { reset: null, seed: event.data, held: [], guardArmed: false };
          this.#armBatchGuard(channel);
        }
        return;
      }
      case "delta": {
        const batch = channel.batch;
        if (batch && batch.seed !== null) {
          batch.held.push(event.data);
          return;
        }
        if (batch) {
          // A delta cannot precede the capture of an armed reseed (the feed
          // discards those); treat an impossible ordering as live output.
          this.#flushBatch(channel, null);
        }
        this.#emitOutput(channel, event.data);
        return;
      }
      case "cursor": {
        if (channel.batch) {
          this.#flushBatch(channel, { x: event.x, y: event.y });
          return;
        }
        this.#sendPaneFrame(channel, {
          type: "cursor",
          pane: channel.semanticPaneId,
          seq: this.#nextSeq(channel),
          x: event.x,
          y: event.y,
        });
        return;
      }
      case "flow": {
        if (channel.batch) this.#flushBatch(channel, null);
        this.#sendPaneFrame(channel, {
          type: "flow",
          pane: channel.semanticPaneId,
          seq: this.#nextSeq(channel),
          state: event.state,
          reason: event.reason,
        });
        return;
      }
      case "closed": {
        if (channel.batch) this.#flushBatch(channel, null);
        this.#emitClosed(channel);
        this.#closeIfAllPanesGone();
        return;
      }
    }
  }

  /** The atomic batch arrives in ONE synchronous callback burst; a microtask
   *  guard flushes the degraded no-cursor path without reordering anything. */
  #armBatchGuard(channel: PaneChannel): void {
    const batch = channel.batch;
    if (!batch || batch.guardArmed) return;
    batch.guardArmed = true;
    queueMicrotask(() => {
      if (channel.batch === batch) this.#flushBatch(channel, null);
    });
  }

  #flushBatch(channel: PaneChannel, cursor: { x: number; y: number } | null): void {
    const batch = channel.batch;
    channel.batch = null;
    if (!batch || this.#closed || channel.closed) return;
    let seed = batch.seed ?? new Uint8Array(0);
    if (seed.byteLength > PANE_STREAM_MAX_SEED_BYTES) {
      // Pathological guard: keep the tail, resynchronizing at a line seam.
      let start = seed.byteLength - PANE_STREAM_MAX_SEED_BYTES;
      while (start < seed.byteLength && seed[start] !== 0x0a) start += 1;
      seed = seed.subarray(Math.min(start + 1, seed.byteLength));
    }
    const held = chunkBytes(concatBytes(batch.held), PANE_STREAM_MAX_OUTPUT_BYTES).slice(
      0,
      PANE_STREAM_MAX_HELD_DELTAS,
    );
    this.#sendPaneFrame(channel, {
      type: "seed-batch",
      pane: channel.semanticPaneId,
      seq: this.#nextSeq(channel),
      reset: batch.reset,
      seed: Buffer.from(seed).toString("base64"),
      held: held.map((chunk) => Buffer.from(chunk).toString("base64")),
      cursor,
    });
  }

  #emitOutput(channel: PaneChannel, data: Uint8Array): void {
    for (const chunk of chunkBytes(data, PANE_STREAM_MAX_OUTPUT_BYTES)) {
      this.#sendPaneFrame(channel, {
        type: "output",
        pane: channel.semanticPaneId,
        seq: this.#nextSeq(channel),
        data: Buffer.from(chunk).toString("base64"),
      });
    }
  }

  #emitClosed(channel: PaneChannel): void {
    if (channel.closed) return;
    channel.closed = true;
    this.#surfaceDemands.get(channel.semanticPaneId)?.close();
    this.#surfaceDemands.delete(channel.semanticPaneId);
    const sub = channel.sub;
    channel.sub = null;
    if (sub) void sub.close().catch(() => undefined);
    this.#sendPaneFrame(channel, {
      type: "closed",
      pane: channel.semanticPaneId,
      seq: this.#nextSeq(channel),
    });
    this.#ledger.forgetPane(this.#clientId, channel.semanticPaneId);
  }

  #onLayoutAuthority(snapshot: MirrorLayoutAuthoritySnapshot): void {
    if (this.#closed || !this.#semanticExpectedPaneIds || !this.#semanticRuntimeSessionId) return;
    if (this.#topologyReconciling) {
      // One change at a time, and only the newest state is worth announcing.
      this.#topologyPending = snapshot;
      this.#topologyWaiter?.();
      return;
    }
    if (!this.#layoutAuthorityAdmissible(snapshot)) {
      this.#failTopologyChanged();
      return;
    }
    const frames = this.#validateInitialLayout(snapshot.layouts, this.#semanticExpectedPaneIds);
    // #806: a pane can also move between windows while the session keeps its
    // panes; for a stream of one window that changes its pane set.
    const windowChanged = frames !== null && this.#windowPaneSetChanged(snapshot);
    if ((!frames || windowChanged) && this.#topologyInPlace) {
      // The layout does not fit the pane set this stream knows. With
      // capability 119 that is a change to follow, not a reason to close.
      this.#inBackground(this.#reconcileTopology(snapshot));
      return;
    }
    const frame =
      frames && !windowChanged ? layoutSnapshotFrame({ ...snapshot, layouts: frames }) : null;
    if (!frame) {
      this.#failTopologyChanged();
      return;
    }
    if (!this.#windowLinksAdmissible(snapshot)) {
      this.#failTopologyChanged();
      return;
    }
    this.#semanticWindowLinks = snapshot.windowLinks;
    this.#semanticTopologyEpoch = snapshot.topologyEpoch;
    this.#semanticLayouts.clear();
    for (const event of snapshot.layouts)
      this.#semanticLayouts.set(event.semanticWindowId as string, event);
    this.#sendFrame(null, frame);
  }

  /** #806: the layout no longer shows this stream's window with exactly its panes. */
  #windowPaneSetChanged(snapshot: MirrorLayoutAuthoritySnapshot): boolean {
    const window = this.#descriptor.semanticWindowId;
    if (window === null) return false;
    const live = [...this.#panes.values()]
      .filter((channel) => !channel.closed)
      .map((channel) => channel.semanticPaneId);
    const shown = snapshot.layouts.find((event) => event.semanticWindowId === window);
    if (!shown) return true;
    const panes = shown.panes.map((pane) => pane.semanticPaneId ?? "");
    if (shown.zoomed) return panes.length !== 1 || !live.includes(panes[0]!);
    return panes.length !== live.length || panes.some((pane) => !live.includes(pane));
  }

  /** The same session and runtime, a newer epoch, a layout a stream can carry. */
  #layoutAuthorityAdmissible(snapshot: MirrorLayoutAuthoritySnapshot): boolean {
    return (
      snapshot.session === this.#descriptor.sessionName &&
      snapshot.runtimeSessionId === this.#semanticRuntimeSessionId &&
      snapshot.topologyEpoch > this.#semanticTopologyEpoch &&
      snapshot.layouts.length <= maxLayoutWindows(this.#descriptor.semanticWindowId)
    );
  }

  #windowLinksAdmissible(snapshot: MirrorLayoutAuthoritySnapshot): boolean {
    const previousLinks = this.#semanticWindowLinks;
    return !(
      !previousLinks ||
      snapshot.windowLinks.liveSessionId !== previousLinks.liveSessionId ||
      snapshot.windowLinks.linkRevision < previousLinks.linkRevision ||
      (snapshot.windowLinks.linkRevision === previousLinks.linkRevision &&
        JSON.stringify(
          [...snapshot.windowLinks.links].sort((a, b) => a.linkId.localeCompare(b.linkId)),
        ) !==
          JSON.stringify([...previousLinks.links].sort((a, b) => a.linkId.localeCompare(b.linkId))))
    );
  }

  /**
   * Capability 119 (#723). Follow a changed pane set without closing: one
   * change at a time, newest state only. Every doubt ends where a stream
   * without the capability ends, in `#failTopologyChanged()`.
   */
  async #reconcileTopology(first: MirrorLayoutAuthoritySnapshot): Promise<void> {
    this.#topologyReconciling = true;
    let snapshot = first;
    try {
      for (;;) {
        this.#topologyPending = null;
        const outcome = await this.#applyTopology(snapshot);
        if (this.#closed) return;
        if (outcome === "failed") return this.#failTopologyChanged(this.#topologyFailure);
        let next: MirrorLayoutAuthoritySnapshot | null = this.#topologyPending;
        if (outcome === "stale" && !next) {
          // The inventory was read after a further change: its layout follows.
          next = await this.#nextTopologySnapshot();
          if (this.#closed) return;
          if (!next) return this.#failTopologyChanged();
        }
        if (!next) return;
        if (!this.#layoutAuthorityAdmissible(next)) return this.#failTopologyChanged();
        snapshot = next;
      }
    } finally {
      this.#topologyReconciling = false;
      this.#topologyPending = null;
      const tombstoned = [...this.#tombstonesAfterChange];
      this.#tombstonesAfterChange.clear();
      for (const channel of tombstoned)
        if (this.#panes.get(channel.semanticPaneId) === channel)
          this.#watchTombstone(channel.semanticPaneId);
    }
  }

  #nextTopologySnapshot(): Promise<MirrorLayoutAuthoritySnapshot | null> {
    if (this.#topologyPending) return Promise.resolve(this.#topologyPending);
    return new Promise((resolve) => {
      const finish = (): void => {
        clearTimeout(timer);
        this.#topologyWaiter = null;
        resolve(this.#topologyPending);
      };
      const timer = setTimeout(finish, PANE_STREAM_TOPOLOGY_SETTLE_MS);
      timer.unref?.();
      this.#topologyWaiter = finish;
    });
  }

  /**
   * "applied": the client was told and the stream goes on. "stale": this
   * layout does not fit the session's inventory as read now; a newer layout
   * decides. "failed": close.
   */
  async #applyTopology(
    snapshot: MirrorLayoutAuthoritySnapshot,
  ): Promise<"applied" | "stale" | "failed"> {
    const binding = this.#sessionRuntimeBinding;
    const offer = this.#descriptor.terminalDelivery;
    if (
      !binding ||
      !offer ||
      !this.#semanticExpectedPaneIds ||
      !this.#windowLinksAdmissible(snapshot)
    )
      return this.#topologyFailed("not a semantic stream, or its window links changed");
    // A zoomed window lists one pane, so the layout alone cannot tell which
    // panes exist: the trusted inventory does.
    // The inventory is read by session NAME. Only an inventory that states
    // the runtime session this stream was issued for may extend the grant: a
    // session replaced under the same name is another session.
    let described: MirrorSessionDescription;
    let inventoryIsThisSession = false;
    try {
      if (this.#mirror.describeSessionAuthority) {
        const authority = await this.#mirror.describeSessionAuthority(this.#descriptor.sessionName);
        if (authority.runtimeSessionId !== this.#semanticRuntimeSessionId)
          return this.#topologyFailed("inventory is of another runtime session");
        described = authority.description;
        inventoryIsThisSession = true;
      } else {
        described = await this.#mirror.describeSession(this.#descriptor.sessionName);
      }
    } catch (error) {
      return this.#topologyFailed("session inventory unavailable", error);
    }
    if (this.#closed) return this.#topologyFailed("closed");
    const next = [...new Set(tiledPanes(described).map((pane) => pane.semanticPaneId))].sort();
    if (next.length === 0) return this.#topologyFailed("session has no panes");
    const frames = this.#validateInitialLayout(snapshot.layouts, next);
    if (!frames) return "stale";
    const frame = layoutSnapshotFrame({ ...snapshot, layouts: frames });
    if (!frame) return this.#topologyFailed("layout snapshot invalid");
    // #806: a stream issued for one window follows that window's panes, as the
    // trusted inventory places them, and the same layout must show that window
    // with exactly those panes (a zoomed window shows one of them).
    const window = this.#descriptor.semanticWindowId;
    let windowPanes: string[] | null = null;
    if (window !== null) {
      windowPanes = [
        ...new Set(
          tiledPanes(described)
            .filter((pane) => pane.semanticWindowId === window)
            .map((pane) => pane.semanticPaneId),
        ),
      ].sort();
      if (windowPanes.length === 0) return this.#topologyFailed("the stream's window is gone");
      const shown = snapshot.layouts.find((event) => event.semanticWindowId === window);
      const shownPanes = (shown?.panes ?? []).map((pane) => pane.semanticPaneId ?? "");
      if (
        !shown ||
        (shown.zoomed
          ? shownPanes.length !== 1 || !windowPanes.includes(shownPanes[0]!)
          : shownPanes.length !== windowPanes.length ||
            shownPanes.some((pane) => !windowPanes!.includes(pane)))
      )
        return "stale";
    }
    const followed = windowPanes ?? next;
    const live = [...this.#panes.values()].filter((channel) => !channel.closed);
    const removed = live.filter((channel) => !followed.includes(channel.semanticPaneId));
    // A stream issued for the whole session follows it, and one issued for a
    // window follows that window; one issued for some panes keeps exactly those.
    const liveIds = new Set(live.map((channel) => channel.semanticPaneId));
    const added =
      windowPanes !== null || this.#leasesWholeSession
        ? followed.filter((pane) => !liveIds.has(pane))
        : [];
    if (added.length > 0 && !inventoryIsThisSession)
      return this.#topologyFailed("inventory cannot prove the runtime session");
    const remaining = live.length - removed.length + added.length;
    if (remaining === 0 || remaining > PANE_STREAM_MAX_PANES)
      return this.#topologyFailed("pane count outside the stream limit");

    // The transport's pane grant is exact. The daemon amends it from its own
    // inventory of this session before a new pane's delivery can open.
    if (added.length > 0) {
      try {
        if (!binding.amendPaneGrant)
          return this.#topologyFailed("transport cannot amend its grant");
        binding.amendPaneGrant({ added, removed: [] });
      } catch (error) {
        return this.#topologyFailed("pane grant refused", error);
      }
    }
    const channels = added.map(newPaneChannel);
    const settled = await Promise.allSettled(
      channels.map((channel) => this.#openPaneDelivery(binding, offer, channel)),
    );
    const opened = settled.flatMap((result) =>
      result.status === "fulfilled" ? [result.value] : [],
    );
    // Capability 126: an added pane whose delivery does not open joins the
    // set faulted and is tried again; a refusal of authority still fails.
    const unopened = channels.flatMap((channel, index) => {
      const result = settled[index]!;
      return result.status === "rejected" ? [{ channel, error: result.reason as unknown }] : [];
    });
    const faultUnopened =
      this.#manyPane &&
      unopened.every(({ error }) => !(error instanceof SessionRuntimeControllerLeaseError));
    if (
      this.#closed ||
      (!faultUnopened && opened.length !== channels.length) ||
      opened.some((entry) => this.#deliveryIdentityChanged(entry))
    ) {
      await Promise.all(opened.map(({ delivery }) => delivery.close().catch(() => undefined)));
      if (added.length > 0) {
        try {
          binding.amendPaneGrant?.({ added: [], removed: added });
        } catch {
          // The stream closes; its binding and grant go with it.
        }
      }
      const rejected = settled.find((result) => result.status === "rejected");
      return this.#topologyFailed(
        this.#closed
          ? "closed while opening"
          : rejected
            ? "delivery open rejected"
            : opened.some((entry) => !entry.delivery.negotiation.accepted)
              ? "delivery negotiation refused"
              : "delivery identity changed",
        rejected?.status === "rejected" ? rejected.reason : undefined,
      );
    }

    // Commit. From here on nothing can fail the change.
    if (removed.length > 0) {
      try {
        binding.amendPaneGrant?.({
          added: [],
          removed: removed.map((channel) => channel.semanticPaneId),
        });
      } catch {
        // A pane that is gone cannot be used through a grant that lingers.
      }
    }
    for (const channel of removed) this.#retirePaneInPlace(channel);
    for (const channel of channels) this.#panes.set(channel.semanticPaneId, channel);
    this.#semanticExpectedPaneIds = next;
    this.#semanticWindowLinks = snapshot.windowLinks;
    this.#semanticTopologyEpoch = snapshot.topologyEpoch;
    this.#semanticLayouts.clear();
    for (const event of snapshot.layouts)
      this.#semanticLayouts.set(event.semanticWindowId as string, event);
    this.#sendFrame(null, {
      type: "topology",
      topologyEpoch: snapshot.topologyEpoch,
      panes: [...this.#panes.values()]
        .filter((channel) => !channel.closed)
        .map((channel) => channel.semanticPaneId),
      removed: removed.map((channel) => channel.semanticPaneId),
      added,
    });
    this.#sendFrame(null, frame);
    await this.#publishOpenedDeliveries(opened);
    if (faultUnopened)
      for (const { channel, error } of unopened) {
        const fault = this.#openFault(error, 0);
        if (!fault) continue;
        this.#sendPaneFault(channel, fault);
        this.#inBackground(this.#reopenPane(binding, offer, channel, fault.retryInMs));
      }
    return "applied";
  }

  #topologyFailure = "";
  #topologyFailed(why: string, error?: unknown): "failed" {
    this.#topologyFailure = error === undefined ? why : `${why}: ${String(error).slice(0, 200)}`;
    return "failed";
  }

  /** A pane that left the session: its delivery ends, the stream does not. */
  #retirePaneInPlace(channel: PaneChannel): void {
    const sub = channel.sub;
    const delivery = channel.delivery;
    channel.sub = null;
    channel.delivery = null;
    channel.closed = true;
    channel.retiredInPlace = true;
    // The channel stays only so late client frames for it are dropped; a long
    // stream under an agent that splits often must not keep each pane's buffers.
    channel.deliveryAddress = null;
    channel.batch = null;
    channel.graphicsQueue = [];
    channel.graphicsServed = new Map();
    channel.graphicsState = null;
    this.#surfaceDemands.get(channel.semanticPaneId)?.close();
    this.#surfaceDemands.delete(channel.semanticPaneId);
    if (sub) void sub.close().catch(() => undefined);
    if (delivery) void delivery.close().catch(() => undefined);
    this.#ledger.forgetPane(this.#clientId, channel.semanticPaneId);
  }

  #onLayout(event: MirrorLayoutEvent): void {
    if (this.#closed) return;
    /*
     * Every window of the session, not only the leased panes' own.
     *
     * The lease is SESSION-scoped by design — one socket for one workspace —
     * and layout is that session's geometry rather than a per-pane stream. A
     * client that saw only its leased window could not render a window LIST at
     * all, which is what the layout-faithful view is built from (m50), and it
     * would have to lease every pane in the session to get one.
     *
     * Nothing new crosses the boundary: the frame carries semantic pane ids and
     * cell rectangles, and the same renderer is already told every pane's
     * semantic identity by the application-shell inventory. No runtime tmux id,
     * command, cwd or credential appears here.
     */
    const frame = this.#layoutFrame(event);
    if (!frame) {
      this.#failTopologyChanged();
      return;
    }
    this.#sendFrame(null, frame);
  }

  #offers(version: number): boolean {
    const offered = this.#descriptor.terminalDelivery?.protocolVersions;
    if (!offered) return false;
    // 120 stands for 118 and 119 together.
    return (
      offered.includes(version) ||
      ((version === PANE_STREAM_READER_CAPABILITY_VERSION ||
        version === PANE_STREAM_TOPOLOGY_IN_PLACE_CAPABILITY_VERSION) &&
        offered.includes(PANE_STREAM_READER_TOPOLOGY_BUNDLE_CAPABILITY_VERSION))
    );
  }

  #layoutFrame(event: MirrorLayoutEvent): PaneStreamServerFrame | null {
    const frame = {
      type: "layout",
      semanticWindowId: event.semanticWindowId,
      windowName: event.windowName === null ? null : event.windowName.slice(0, 256),
      currentWindow: event.currentWindow,
      cols: event.cols,
      rows: event.rows,
      zoomed: event.zoomed,
      paneBorderStatus: event.paneBorderStatus,
      modeKeys: event.modeKeys,
      panes: event.panes.map((pane) => ({
        pane: pane.semanticPaneId,
        displayName: pane.displayName,
        displayNameSource: pane.displayNameSource,
        ...(this.#offers(PANE_STREAM_BROWSER_ICON_CAPABILITY_VERSION) ||
        this.#offers(PANE_STREAM_READER_CAPABILITY_VERSION)
          ? { browserIcon: pane.browserIcon ?? null }
          : {}),
        ...(this.#offers(PANE_STREAM_READER_CAPABILITY_VERSION)
          ? { reader: pane.reader ? { name: pane.reader.name } : null }
          : {}),
        ...(this.#offers(PANE_STREAM_BROWSER_KIND_CAPABILITY_VERSION)
          ? { browserKind: pane.browserKind ?? null }
          : {}),
        ...(this.#offers(PANE_STREAM_CHAT_BADGE_CAPABILITY_VERSION)
          ? { chat: pane.chat ?? null }
          : {}),
        left: pane.left,
        top: pane.top,
        width: pane.width,
        height: pane.height,
        active: pane.active,
      })),
    };
    // Layout carries user-authored names and unbounded tmux geometry; gate it
    // through the schema and skip rather than ever sending an invalid frame.
    const parsed = PaneStreamServerFrameSchemaZ.safeParse(frame);
    return parsed.success ? parsed.data : null;
  }

  #validateInitialLayout(
    events: readonly MirrorLayoutEvent[],
    expectedPaneIds: readonly string[],
  ): PaneStreamServerFrame[] | null {
    if (events.length === 0) return null;
    const windows = new Set<string>();
    const panes: string[] = [];
    const frames: PaneStreamServerFrame[] = [];
    let currentWindows = 0;
    for (const event of events) {
      if (
        event.session !== this.#descriptor.sessionName ||
        typeof event.semanticWindowId !== "string" ||
        windows.has(event.semanticWindowId)
      )
        return null;
      windows.add(event.semanticWindowId);
      if (event.currentWindow) currentWindows += 1;
      const frame = this.#layoutFrame(event);
      if (!frame || frame.type !== "layout") return null;
      frames.push(frame);
      for (const pane of event.panes) {
        if (typeof pane.semanticPaneId !== "string") return null;
        panes.push(pane.semanticPaneId);
      }
    }
    panes.sort();
    if (
      currentWindows !== 1 ||
      new Set(panes).size !== panes.length ||
      events.some((event) => event.zoomed && event.panes.length !== 1) ||
      (panes.length !== expectedPaneIds.length && !events.some((event) => event.zoomed)) ||
      panes.some((pane) => !expectedPaneIds.includes(pane))
    )
      return null;
    return frames;
  }

  /** `inPlaceFailure`: why a capability-119 stream could not follow the change. */
  #failTopologyChanged(inPlaceFailure?: string): void {
    if (this.#closed) return;
    if (inPlaceFailure) this.#closeCause = { cause: `topology-in-place: ${inPlaceFailure}` };
    this.#sendFrame(null, {
      type: "error",
      protocolVersion: PANE_STREAM_PROTOCOL_VERSION,
      code: "topology-changed",
      retryable: true,
    });
    this.close(1012, "topology-changed");
  }

  // ── Send path + flow ledger ───────────────────────────────────────────────

  #nextSeq(channel: PaneChannel): number {
    channel.serverSeq += 1;
    return channel.serverSeq;
  }

  #sendPaneFrame(channel: PaneChannel, frame: Record<string, unknown>): void {
    channel.sentPaneFrames += 1;
    this.#sendFrame(channel.semanticPaneId, frame);
  }

  #sendFrame(pane: string | null, frame: Record<string, unknown>): void {
    if (this.#closed || this.#socket.readyState !== WS_OPEN) return;
    const encoded = JSON.stringify(frame);
    this.#sendEncoded(pane, encoded, false);
  }

  #sendEncoded(pane: string | null, encoded: string | Buffer, binary: boolean): void {
    if (this.#closed || this.#socket.readyState !== WS_OPEN) return;
    const bytes = Buffer.byteLength(encoded);
    if (pane !== null) {
      this.#ledger.take(this.#clientId, pane, "ws-send-buffer", bytes);
      if (this.#deliveryAcks) this.#ledger.take(this.#clientId, pane, "renderer-backlog", 1);
    }
    this.#sendQueue.push({ pane, remaining: bytes });
    this.#sentBytesTotal += bytes;
    try {
      this.#socket.send(encoded, { binary });
    } catch (error) {
      this.#fail("socket-send-failed", error);
      return;
    }
    // Stall is judged on the drain tick, never synchronously at send: the
    // socket must get its chance to drain first, or a single seed batch
    // larger than the budget would park even a healthy client.
    this.#ensureDrainTick();
  }

  #evaluateStall(pane: string): void {
    const channel = this.#panes.get(pane);
    if (!channel || channel.closed || channel.frozenByWire || !channel.sub) return;
    if (this.#ledger.isStalled(this.#clientId, pane)) {
      // Park exactly this subscriber: siblings and other clients keep flowing;
      // upstream %pause only engages when every subscriber of the pane parks.
      channel.frozenByWire = true;
      channel.sub.freeze();
    }
  }

  #evaluateResume(pane: string): void {
    const channel = this.#panes.get(pane);
    if (!channel || channel.closed || !channel.frozenByWire || !channel.sub) return;
    if (this.#ledger.shouldResume(this.#clientId, pane)) {
      channel.frozenByWire = false;
      channel.sub.thaw();
    }
  }

  #ensureDrainTick(): void {
    if (this.#cancelDrainTick || this.#closed || this.#sendQueue.length === 0) return;
    this.#cancelDrainTick = this.#schedule(() => {
      this.#cancelDrainTick = null;
      this.#drainNow();
      this.#ensureDrainTick();
    }, this.#drainTickMs);
  }

  /** Capability 126: bytes still buffered for visible panes and control frames. */
  #visibleBufferedBytes(): number {
    let bytes = 0;
    for (const entry of this.#sendQueue)
      if (entry.pane === null || this.#panes.get(entry.pane)?.delivery?.onScreen?.() !== false)
        bytes += entry.remaining;
    return bytes;
  }

  #drainNow(): void {
    if (this.#closed) return;
    const buffered = this.#socket.bufferedAmount ?? 0;
    if (!Number.isSafeInteger(buffered) || buffered < 0) {
      this.#fail("socket-buffer-invalid");
      return;
    }
    if (this.#manyPaneAtOpen) {
      // Capability 126 (#975): at the default 32 MiB ceiling, warm panes
      // pause past 8 MiB and become status panes past 16 MiB.
      const max = this.#maxSocketBufferedBytes;
      const level: TerminalDeliveryPressure =
        buffered > max / 2 ? "demote-warm" : buffered > max / 4 ? "pause-warm" : "clear";
      if (level !== this.#pressure) {
        this.#pressure = level;
        for (const channel of this.#panes.values()) channel.delivery?.pressure?.(level);
      }
    }
    // Capability 126: close only when visible panes alone exceed the ceiling.
    if (
      buffered > this.#maxSocketBufferedBytes &&
      (!this.#manyPaneAtOpen || this.#visibleBufferedBytes() > this.#maxSocketBufferedBytes)
    ) {
      this.close(1013, "output-backpressure");
      return;
    }
    let newlyDrained = this.#sentBytesTotal - buffered - this.#drainedBytesTotal;
    while (newlyDrained > 0 && this.#sendQueue.length > 0) {
      const head = this.#sendQueue[0]!;
      const applied = Math.min(newlyDrained, head.remaining);
      head.remaining -= applied;
      newlyDrained -= applied;
      this.#drainedBytesTotal += applied;
      if (head.pane !== null) {
        this.#ledger.give(this.#clientId, head.pane, "ws-send-buffer", applied);
      }
      if (head.remaining === 0) this.#sendQueue.shift();
    }
    for (const [pane, channel] of this.#panes) {
      if (channel.frozenByWire) this.#evaluateResume(pane);
      else this.#evaluateStall(pane);
      const waiters = this.#semanticDrainWaiters.get(pane);
      if (waiters && this.#ledger.shouldResume(this.#clientId, pane)) {
        this.#semanticDrainWaiters.delete(pane);
        for (const resolve of waiters) resolve();
      }
    }
  }

  // ── Client frames ─────────────────────────────────────────────────────────

  /** Thrown further, an error here would end the daemon with everyone's streams (#1170). */
  readonly #onMessage = (
    data: string | Buffer | ArrayBuffer | readonly Buffer[],
    isBinary: boolean,
  ): void => {
    try {
      this.#acceptMessage(data, isBinary);
    } catch (error) {
      this.#fail("message-failed", error);
    }
  };

  /** Work nobody waits for: its failure ends this stream and nothing else. */
  #inBackground(work: Promise<void>): void {
    work.catch((error: unknown) => this.#fail("background-work-failed", error));
  }

  #acceptMessage(data: string | Buffer | ArrayBuffer | readonly Buffer[], isBinary: boolean): void {
    if (this.#closed) return;
    let callbackAtSharedMicros: number | null = null;
    let ingressAtSharedMicros: number | null = null;
    let ingressAtMicros: number | null = null;
    if (this.#observability?.enabled) {
      try {
        ingressAtMicros = this.#observability.nowMicros();
      } catch {
        // Diagnostics cannot alter protocol truth.
      }
    }
    const byteLength = rawDataByteLength(data, PANE_STREAM_MAX_CONTROL_BYTES);
    if (isBinary || byteLength === 0 || byteLength > PANE_STREAM_MAX_CONTROL_BYTES) {
      this.#failProtocol("protocol-error");
      return;
    }
    const raw = rawDataToBuffer(data);
    if (this.#diagnosticSharedRawMicros && hasCanonicalInputFramePrefix(raw)) {
      try {
        callbackAtSharedMicros = this.#sharedMicros();
      } catch {
        // Preserve the process-local callback timestamp and product traffic.
      }
    }
    let frame: z.infer<typeof PaneStreamClientFrameSchemaZ>;
    try {
      frame = PaneStreamClientFrameSchemaZ.parse(strictJsonParse(raw));
    } catch {
      this.#failProtocol("protocol-error");
      return;
    }
    if (this.#diagnosticSharedRawMicros) {
      try {
        this.#diagnosticAfterFrameParse?.();
      } catch {
        // Test-only diagnostics cannot alter protocol truth.
      }
      if (frame.type === "input") {
        try {
          ingressAtSharedMicros = this.#sharedMicros();
        } catch {
          // Preserve callback timing and product traffic without a parse-complete sample.
        }
      }
    }
    if (frame.type === "clock-probe") {
      if (
        !this.#diagnosticCapabilities.includes("clock-bounds-v1") ||
        frame.requestId !== this.#binding.requestId ||
        frame.probe !== this.#nextClockProbe
      )
        return this.#failProtocol("protocol-error");
      this.#nextClockProbe += 1;
      try {
        ingressAtSharedMicros = this.#sharedMicros();
      } catch {
        return;
      }
      try {
        const daemonSendMicros = this.#sharedMicros();
        this.#sendFrame(null, {
          type: "clock-probe-ack",
          requestId: this.#binding.requestId,
          daemonInstanceId: this.#binding.daemonInstanceId,
          probe: frame.probe,
          clientSendMicros: frame.clientSendMicros,
          daemonReceiveMicros: ingressAtSharedMicros,
          daemonSendMicros,
        });
      } catch {
        // Client timeout reports calibration unavailable; product traffic continues.
      }
      return;
    }
    if (frame.type === "consumed") {
      this.#acceptConsumed(frame.pane, frame.seq);
      return;
    }
    if (frame.type === "presence") {
      if (!this.#acceptAuthorityGeneration(frame.generation)) return;
      this.#usesExplicitAuthority = true;
      const binding = this.#sessionRuntimeBinding;
      if (!binding?.updatePresence) return this.#failProtocol("protocol-error");
      this.#afterHeldFrames(() => {
        const snapshot = binding.updatePresence!(frame.state);
        if (!binding.onAuthoritySnapshot) this.#sendAuthoritySnapshot(snapshot);
      });
      return;
    }
    if (frame.type === "activity") {
      if (!this.#acceptAuthorityGeneration(frame.generation)) return;
      this.#usesExplicitAuthority = true;
      const binding = this.#sessionRuntimeBinding;
      if (!binding?.noteActivity) return this.#failProtocol("protocol-error");
      this.#afterHeldFrames(() => {
        const snapshot = binding.noteActivity!(frame.activity);
        if (!binding.onAuthoritySnapshot) this.#sendAuthoritySnapshot(snapshot);
      });
      return;
    }
    if (frame.type === "authority-request") {
      if (!this.#acceptAuthorityGeneration(frame.generation)) return;
      this.#usesExplicitAuthority = true;
      if (
        !this.#sessionRuntimeBinding?.requestAuthority ||
        !this.#sessionRuntimeBinding.authoritySnapshot
      )
        return this.#failProtocol("protocol-error");
      const binding = this.#sessionRuntimeBinding;
      // While ownership is read again the request waits for it, in order with
      // input, instead of being rejected: a rejected request left a new stream
      // without input until the client gave up on it.
      const request = (): void => {
        let lease: SessionRuntimeAuthorityLease | null = null;
        try {
          lease = binding.requestAuthority!(frame.authority);
        } catch (error) {
          if (this.#holdForWindowOwnership(error, request)) return;
          // Topology changes can temporarily prevent ownership. Reject this
          // request without letting an expected conflict terminate the daemon.
          if (
            !(error instanceof SessionRuntimeControllerLeaseError) ||
            error.code !== "controller-conflict"
          )
            return this.#failProtocol("input-rejected");
        }
        if (lease) this.#requestedAuthorities.add(frame.authority);
        this.#sendFrame(null, {
          type: "authority-receipt",
          requestId: frame.requestId,
          authority: frame.authority,
          status: lease ? "granted" : "rejected",
          lease,
          snapshot: binding.authoritySnapshot!(),
        });
      };
      this.#afterWindowOwnership(request);
      return;
    }
    if (frame.type === "authority-release") {
      if (!this.#acceptAuthorityGeneration(frame.generation)) return;
      this.#usesExplicitAuthority = true;
      const binding = this.#sessionRuntimeBinding;
      if (!binding?.releaseAuthority) return this.#failProtocol("protocol-error");
      // After any held request or input: a release must not overtake them.
      this.#afterHeldFrames(() => {
        this.#requestedAuthorities.delete(frame.authority);
        const snapshot = binding.releaseAuthority!(frame.authority);
        this.#sendFrame(null, {
          type: "authority-receipt",
          requestId: frame.requestId,
          authority: frame.authority,
          status: "released",
          lease: null,
          snapshot,
        });
      });
      return;
    }
    if (frame.type === "terminal-projection-receipt") {
      const channel = this.#deliveryChannel(frame.receipt);
      if (!channel) return;
      if (!channel.delivery?.projectionReceipt) return this.#failProtocol("protocol-error");
      channel.delivery.projectionReceipt(frame.receipt);
      return;
    }
    if (frame.type === "terminal-delivery-history-request") {
      const channel = this.#deliveryChannel(frame.request);
      if (!channel) return;
      if (
        !channel.delivery?.historyRequest ||
        !channel.delivery.negotiation.accepted ||
        channel.delivery.negotiation.negotiated.partialHistory !== "tail-v1"
      )
        return this.#failProtocol("protocol-error");
      channel.delivery.historyRequest(frame.request);
      return;
    }
    if (frame.type === "terminal-projection-materialize") {
      const channel = this.#deliveryChannel(frame.request);
      if (!channel) return;
      if (!channel.delivery?.materialize) return this.#failProtocol("protocol-error");
      channel.delivery.materialize(frame.request);
      return;
    }
    if (frame.type === "terminal-delivery-ack") {
      const channel = this.#deliveryChannel(frame.ack);
      if (!channel) return;
      channel.delivery!.ack(frame.ack);
      return;
    }
    if (frame.type === "terminal-delivery-nack") {
      const channel = this.#deliveryChannel(frame.nack);
      if (!channel) return;
      channel.delivery!.nack(frame.nack);
      return;
    }
    if (frame.type === "terminal-delivery-visibility") {
      const named = this.#panes.get(frame.pane);
      if (this.#manyPane && named?.retiredNonces?.includes(frame.deliveryNonce)) {
        // The app asked before it saw the pane's new delivery: the pane
        // reopens in that state, or takes it now if it reopened already.
        named.wantedVisibility = frame.visibility;
        named.delivery?.setVisibility(frame.visibility);
        return;
      }
      const channel = this.#deliveryChannel(
        {
          workspaceName: frame.workspaceName,
          semanticPaneId: frame.pane,
          generation: frame.generation,
          incarnation: frame.incarnation,
          deliveryNonce: frame.deliveryNonce,
        },
        // Capability 126 (#975): a status pane has had no seed, so it has no
        // incarnation yet; the app makes it visible to get its first one.
        this.#manyPaneAtOpen !== null,
      );
      if (!channel) return;
      channel.wantedVisibility = frame.visibility;
      channel.delivery!.setVisibility(frame.visibility);
      return;
    }
    if (frame.type === "semantic-intent") {
      this.#afterHeldFrames(() => this.#acceptSemanticIntent(frame.operationId, frame.intent));
      return;
    }
    if (frame.type === "terminal-surface-watch") {
      if (
        byteLength > TERMINAL_SURFACE_MAX_CONTROL_BYTES ||
        frame.generation !== this.#sessionRuntimeBinding?.generation ||
        !this.#descriptor.terminalDelivery?.protocolVersions.includes(
          TERMINAL_SURFACE_CAPABILITY_VERSION,
        ) ||
        !this.#nativeSurfaces ||
        this.#surfaceReceiver
      )
        return this.#failProtocol("protocol-error");
      if (this.#surfaceViewer) return;
      this.#surfaceViewer = new NativeSurfaceViewer(
        this.#nativeSurfaces,
        this.#descriptor.panes,
        (control) => {
          if (this.#closed) return false;
          this.#surfaceControl(control.type);
          this.#sendFrame(null, control);
          return !this.#closed;
        },
        (pane, generation) => {
          const channel = this.#panes.get(pane);
          const address = channel?.deliveryAddress;
          return !this.#closed &&
            channel &&
            !channel.closed &&
            channel.delivery &&
            address?.generation === generation
            ? address.deliveryNonce
            : null;
        },
      );
      this.#surfaceViewer.start();
      return;
    }
    if (frame.type === "terminal-surface-receiver") {
      if (this.#surfaceViewer) {
        if (byteLength > TERMINAL_SURFACE_MAX_CONTROL_BYTES || !this.#surfaceViewer.receive(frame))
          this.#failProtocol("protocol-error");
        return;
      }
      if (
        byteLength > TERMINAL_SURFACE_MAX_CONTROL_BYTES ||
        !this.#descriptor.terminalDelivery ||
        frame.generation !== this.#sessionRuntimeBinding?.generation
      ) {
        return this.#failProtocol("protocol-error");
      }
      if (this.#surfaceReceiver) {
        // Parsed schema order is deterministic. A duplicate cannot change the
        // challenge, kernel identity or endpoint, nor amplify fallback replies.
        if (JSON.stringify(frame) !== JSON.stringify(this.#surfaceReceiver)) {
          return this.#failProtocol("protocol-error");
        }
        return;
      }
      this.#surfaceReceiver = frame;
      if (
        this.#descriptor.terminalDelivery.protocolVersions.includes(
          TERMINAL_SURFACE_CAPABILITY_VERSION,
        )
      ) {
        const native =
          this.#nativeSurfaces?.open(
            frame,
            this.#descriptor.panes,
            (control) => {
              if (this.#closed) return false;
              this.#surfaceControl(control.type);
              this.#sendFrame(null, control);
              return !this.#closed;
            },
            (pane, generation) => {
              const channel = this.#panes.get(pane);
              const address = channel?.deliveryAddress;
              if (
                this.#closed ||
                !channel ||
                channel.closed ||
                !channel.delivery ||
                !address ||
                address.generation !== generation
              )
                return null;
              return address.deliveryNonce;
            },
          ) ?? null;
        if (this.#closed) {
          native?.close();
          return;
        }
        this.#surfaceSession = native;
        if (native) return;
      }
      // No provider/capability means no PID/slot lookup and no inferred locality.
      this.#sendFrame(null, {
        type: "terminal-surface-fallback",
        version: 1,
        generation: frame.generation,
        connectionNonce: frame.connectionNonce,
        reason: "unsupported",
      });
      return;
    }
    if (frame.type === "terminal-surface-fallback") {
      if (this.#surfaceViewer) {
        if (byteLength > TERMINAL_SURFACE_MAX_CONTROL_BYTES || !this.#surfaceViewer.fallback(frame))
          this.#failProtocol("protocol-error");
        return;
      }
      if (
        byteLength > TERMINAL_SURFACE_MAX_CONTROL_BYTES ||
        frame.generation !== this.#surfaceReceiver?.generation ||
        frame.connectionNonce !== this.#surfaceReceiver.connectionNonce
      ) {
        return this.#failProtocol("protocol-error");
      }
      this.#surfaceSession?.fallback(frame.reason);
      return;
    }
    if (frame.type === "terminal-surface-retired") {
      if (this.#surfaceViewer) {
        if (byteLength > TERMINAL_SURFACE_MAX_CONTROL_BYTES || !this.#surfaceViewer.retire(frame))
          this.#failProtocol("protocol-error");
        return;
      }
      if (
        byteLength <= TERMINAL_SURFACE_MAX_CONTROL_BYTES &&
        frame.generation === this.#surfaceReceiver?.generation &&
        frame.connectionNonce === this.#surfaceReceiver.connectionNonce &&
        this.#surfaceSession?.retire(frame.sequence)
      )
        return;
      // Unissued/replayed ACKs must not retire another socket's native storage.
      return this.#failProtocol("protocol-error");
    }
    if (frame.type === "terminal-graphics-request") {
      this.#requestGraphics(frame.pane, frame.digests, frame.preferInline === true);
      return;
    }
    if (frame.type === "terminal-graphics-local-release") {
      const lease = this.#localLeases.get(frame.leaseId);
      if (
        lease &&
        lease.pane === frame.pane &&
        frame.generation === this.#localImages?.identity.generation
      ) {
        this.#localLeases.delete(frame.leaseId);
        void this.#localImages
          ?.release({
            generation: frame.generation,
            client: this.#descriptor.leaseId,
            id: frame.leaseId,
          })
          .catch(() => {});
      }
      return;
    }
    if (frame.type === "terminal-cell-pixels") {
      try {
        this.#sessionRuntimeBinding?.setCellPixels?.(frame.width, frame.height, frame.precise);
      } catch {
        // A retired runtime simply keeps tmux's default cell size.
      }
      return;
    }
    if (frame.type === "viewport") {
      if (
        !this.#descriptor.terminalDelivery ||
        this.#descriptor.viewerMode !== "interactive" ||
        frame.seq !== this.#nextViewportSeq ||
        (this.#usesExplicitAuthority && !this.#requestedAuthorities.has("geometry"))
      ) {
        this.#failProtocol("input-rejected");
        return;
      }
      if (!this.#prepareInputAuthority(true)) return;
      this.#nextViewportSeq += 1;
      const fit = (): void => {
        try {
          if (frame.semanticWindowId === undefined)
            this.#sessionRuntimeBinding!.fitViewport(frame.authorityLease, frame.cols, frame.rows);
          else
            this.#sessionRuntimeBinding!.fitViewport(
              frame.authorityLease,
              frame.cols,
              frame.rows,
              frame.semanticWindowId,
            );
          this.#sendFrame(null, {
            type: "viewport-ack",
            seq: frame.seq,
            cols: frame.cols,
            rows: frame.rows,
            outcome: "ok",
            authorityLease: frame.authorityLease,
          });
        } catch (error) {
          if (
            error instanceof SessionRuntimeControllerLeaseError &&
            (error.code === "invalid-client-capability" || error.code === "stale-controller-lease")
          ) {
            this.#sendFrame(null, {
              type: "viewport-ack",
              seq: frame.seq,
              cols: frame.cols,
              rows: frame.rows,
              outcome: "geometry-authority-conflict",
              authorityLease: frame.authorityLease,
            });
            return;
          }
          if (this.#holdForWindowOwnership(error, fit)) return;
          this.#failProtocol("input-rejected");
        }
      };
      this.#afterWindowOwnership(fit);
      return;
    }
    this.#acceptInput(
      frame.pane,
      frame.seq,
      frame.kind,
      frame.data,
      byteLength,
      frame.performanceTraceId,
      frame.causalProbe,
      ingressAtMicros,
      callbackAtSharedMicros,
      ingressAtSharedMicros,
      frame.expectedLifetime,
    );
  }

  #acceptAuthorityGeneration(generation: string): boolean {
    if (!this.#sessionRuntimeBinding || generation !== this.#sessionRuntimeBinding.generation) {
      this.#failProtocol("protocol-error");
      return false;
    }
    return true;
  }

  #sendAuthoritySnapshot(snapshot: SessionRuntimeAuthoritySnapshot): void {
    // One line when this connection gains or loses input, and one for its
    // first snapshot: a stream that paints but never accepts keys shows up
    // here as "holdsInput false" with the client that holds it instead.
    const self = this.#sessionRuntimeBinding?.clientId ?? null;
    const holdsInput = self !== null && snapshot.owners.input === self;
    if (this.#heldInput !== holdsInput) {
      logger.info("pane-stream", "stream input authority", {
        session: this.#descriptor.sessionName,
        clientId: this.#clientId,
        connectionClientId: self,
        holdsInput,
        inputOwner: snapshot.owners.input,
        clients: snapshot.clients.length,
        revision: snapshot.revision,
      });
      this.#heldInput = holdsInput;
    }
    this.#sendFrame(null, { type: "authority-snapshot", snapshot });
  }

  #prepareInputAuthority(geometry: boolean): boolean {
    if (this.#usesExplicitAuthority) {
      const required = geometry ? "geometry" : "input";
      if (!this.#requestedAuthorities.has(required)) {
        this.#failProtocol("input-rejected");
        return false;
      }
      return true;
    }
    if (this.#legacyInputActivated && (!geometry || this.#legacyGeometryActivated)) return true;
    try {
      // A genuine old binding acquired at admission and has no adapter method.
      // New deferred bindings activate only here, before explicit mode exists.
      this.#sessionRuntimeBinding?.activateLegacyAuthority?.(geometry);
      this.#legacyInputActivated = true;
      if (geometry) this.#legacyGeometryActivated = true;
      return true;
    } catch {
      this.#failProtocol("input-rejected");
      return false;
    }
  }

  #deliveryChannel(
    address: {
      workspaceName: string;
      semanticPaneId: string;
      generation: string;
      incarnation: string;
      deliveryNonce: string;
    },
    unseeded = false,
  ): PaneChannel | null {
    const channel = this.#panes.get(address.semanticPaneId);
    if (channel?.retiredInPlace) return null;
    const expected = channel?.deliveryAddress;
    if (
      !channel?.delivery ||
      !expected ||
      expected.workspaceName !== address.workspaceName ||
      expected.generation !== address.generation ||
      expected.deliveryNonce !== address.deliveryNonce ||
      (expected.incarnation === null && !unseeded)
    ) {
      // Capability 126: a frame for a delivery a fault ended was on its way.
      if (this.#manyPane && channel?.retiredNonces?.includes(address.deliveryNonce)) return null;
      this.#failProtocol("protocol-error");
      return null;
    }
    // More than one canonical delivery can legitimately be in flight. The
    // cached address records only the newest incarnation, so comparing an ACK
    // against that single value rejects an earlier valid delivery during a
    // reseed/reconnect burst. Generation + one-use delivery nonce identify the
    // channel here; the retained delivery owner validates incarnation,
    // transaction and revision ordering authoritatively below.
    return channel;
  }

  #acceptSemanticIntent(operationId: string, intent: SessionRuntimeSemanticIntent): void {
    if (!this.#descriptor.terminalDelivery || this.#descriptor.viewerMode !== "interactive") {
      this.#failProtocol("input-rejected");
      return;
    }
    if (!this.#prepareInputAuthority(false)) return;
    // Normalize synchronous admission refusals into the same rejected ACK path.
    this.#unansweredIntents += 1;
    void (async () => this.#sessionRuntimeBinding!.submitIntent(operationId, intent))()
      .then((result) => {
        this.#sendFrame(null, {
          type: "semantic-intent-ack",
          operationId,
          outcome: { status: "applied", result: result ?? null },
        });
      })
      .catch((error: unknown) => {
        const backendRefusal = semanticBackendRefusal(error);
        const rawCode =
          backendRefusal ??
          (error && typeof error === "object" && "code" in error
            ? String(error.code)
            : error && typeof error === "object" && "outcome" in error
              ? intentCode(String(error.outcome))
              : "stream-unavailable");
        const code = semanticIntentRefusalCode(rawCode);
        // A refused intent is answered to the client only; without this line a
        // click that did nothing leaves no trace in either log (#764).
        logger.info("pane-stream", "intent rejected", {
          session: this.#descriptor.sessionName,
          clientId: this.#clientId,
          verb: intent.verb,
          code,
          ...(rawCode === "mutation_unverified" ? { reason: rawCode } : {}),
        });
        this.#sendFrame(null, {
          type: "semantic-intent-ack",
          operationId,
          outcome: {
            status: "rejected",
            code,
            message:
              rawCode === "mutation_unverified"
                ? "Mutation outcome is uncertain; do not retry with a new operation ID."
                : (error instanceof Error && error.message.slice(0, 512)) ||
                  "Semantic intent failed",
          },
        });
      })
      .finally(() => {
        this.#unansweredIntents -= 1;
        this.#endRenamedSession();
      });
  }

  #acceptConsumed(pane: string, seq: number): void {
    const channel = this.#panes.get(pane);
    if (channel?.retiredInPlace) return;
    if (
      !this.#deliveryAcks ||
      !channel ||
      seq <= channel.consumedSeq ||
      seq > channel.sentPaneFrames
    ) {
      this.#failProtocol("protocol-error");
      return;
    }
    const returned = seq - channel.consumedSeq;
    channel.consumedSeq = seq;
    this.#ledger.give(this.#clientId, pane, "renderer-backlog", returned);
    this.#evaluateResume(pane);
  }

  #acceptInput(
    pane: string,
    seq: number,
    kind: "text" | "key" | "bytes",
    data: string,
    frameBytes: number,
    performanceTraceId?: string,
    causalProbe?: CausalCellProbeV1,
    ingressAtMicros: number | null = null,
    callbackAtSharedMicros: number | null = null,
    ingressAtSharedMicros: number | null = null,
    expectedLifetime?: PaneStreamInputLifetime,
  ): void {
    if (
      kind === "bytes" &&
      (!this.#sessionRuntimeBinding ||
        !this.#descriptor.terminalDelivery?.protocolVersions.includes(
          PANE_STREAM_INPUT_BYTES_CAPABILITY_VERSION,
        ))
    ) {
      this.#failProtocol("input-rejected");
      return;
    }
    if (
      expectedLifetime &&
      (!this.#sessionRuntimeBinding ||
        !this.#descriptor.terminalDelivery?.protocolVersions.includes(
          PANE_STREAM_INPUT_LIFETIME_CAPABILITY_VERSION,
        ))
    ) {
      this.#failProtocol("input-rejected");
      return;
    }
    if (this.#descriptor.viewerMode !== "interactive") {
      this.#failProtocol("input-rejected");
      return;
    }
    const channel = this.#panes.get(pane);
    if (channel?.retiredInPlace) return;
    // Capability 126: a key for a faulted pane is dropped, and its sequence
    // number is spent, so the pane's next key after it reopens is in order.
    if (this.#manyPane && channel?.faulted) {
      channel.nextInputSeq = Math.max(channel.nextInputSeq, seq + 1);
      return;
    }
    const semanticDelivery = this.#descriptor.terminalDelivery !== null;
    if (
      !channel ||
      channel.closed ||
      (semanticDelivery ? !channel.delivery : !channel.sub) ||
      seq !== channel.nextInputSeq
    ) {
      this.#failProtocol("input-rejected");
      return;
    }
    if (causalProbe) {
      const address = channel.deliveryAddress;
      if (
        !this.#causalCellCapability ||
        !address ||
        causalProbe.clientId !== this.#sessionRuntimeBinding?.clientId ||
        causalProbe.transportNonce !== this.#binding.requestId ||
        causalProbe.deliveryNonce !== address.deliveryNonce ||
        causalProbe.inputSequence !== seq ||
        causalProbe.semanticPaneId !== pane ||
        causalProbe.generation !== address.generation ||
        causalProbe.incarnation !== address.incarnation
      ) {
        this.#failProtocol("input-rejected");
        return;
      }
    }
    const now = this.#now();
    if (
      now < this.#inputWindowStartedAt ||
      now - this.#inputWindowStartedAt >= this.#inputRateWindowMs
    ) {
      this.#inputWindowStartedAt = now;
      this.#inputWindowFrames = 0;
      this.#inputWindowBytes = 0;
    }
    if (
      this.#inputWindowFrames + 1 > this.#maxInputFrames ||
      this.#inputWindowBytes + frameBytes > this.#maxInputBytes
    ) {
      this.#failProtocol("input-rejected");
      return;
    }
    if (!this.#prepareInputAuthority(false)) return;
    let trace: ReturnType<SessionRuntimeObservability["beginTrace"]> = null;
    if (performanceTraceId && this.#observability?.enabled) {
      try {
        trace = this.#observability.beginTrace(
          "terminal-input-to-paint",
          {
            generation: this.#sessionRuntimeBinding!.generation,
            incarnation: causalProbe?.incarnation ?? channel.deliveryAddress?.incarnation ?? null,
          },
          performanceTraceId,
        );
        if (trace && ingressAtMicros !== null) {
          this.#observability.recordSpan(
            "transport",
            "pane-stream-socket-message-callback-entry",
            ingressAtMicros,
            ingressAtMicros,
            trace,
            callbackAtSharedMicros === null
              ? undefined
              : {
                  startedAtMicros: callbackAtSharedMicros,
                  endedAtMicros: callbackAtSharedMicros,
                },
          );
          this.#observability.recordSpan(
            "transport",
            "pane-stream-input-frame-ingress",
            ingressAtMicros,
            ingressAtMicros,
            trace,
            ingressAtSharedMicros === null
              ? undefined
              : { startedAtMicros: ingressAtSharedMicros, endedAtMicros: ingressAtSharedMicros },
          );
        }
      } catch {
        trace = null;
      }
    }
    this.#inputWindowFrames += 1;
    this.#inputWindowBytes += frameBytes;
    channel.nextInputSeq += 1;
    const deliver = (): void => {
      // Held for an ownership read (#394) while the pane left the stream in
      // place: dropped like any other late frame for it, not delivered.
      if (channel.retiredInPlace) return;
      try {
        this.#sessionRuntimeBinding!.assertController(pane);
        if (semanticDelivery)
          this.#sessionRuntimeBinding!.sendInput(
            pane,
            { kind, data },
            performanceTraceId,
            causalProbe,
            causalProbe
              ? (result) => {
                  if (this.#closed) return;
                  if (result.status === "proved") {
                    this.#sendFrame(null, { type: "causal-cell-proof", proof: result.proof });
                  } else {
                    this.#sendFrame(null, {
                      type: "causal-cell-failure",
                      failure: {
                        version: 1,
                        capability: "causal-cell-v1",
                        traceId: result.traceId,
                        reason: result.reason,
                        ...(result.diagnostic ? { diagnostic: result.diagnostic } : {}),
                      },
                    });
                  }
                }
              : undefined,
            expectedLifetime,
          );
        else if (kind === "text") channel.sub!.sendText(data);
        else if (kind === "key") channel.sub!.sendKey(data);
        else throw new Error("Byte input requires semantic runtime");
        // Its echo goes ahead of the connection's other panes (remote links).
        channel.delivery?.prioritize?.();
        let ackStartedAtMicros: number | null = null;
        let ackStartedAtSharedMicros: number | null = null;
        if (trace) {
          try {
            ackStartedAtMicros = this.#observability!.nowMicros();
          } catch {
            // Diagnostics cannot alter protocol truth.
          }
          if (this.#diagnosticSharedRawMicros) {
            try {
              ackStartedAtSharedMicros = this.#sharedMicros();
            } catch {
              // Preserve process-local ACK diagnostics.
            }
          }
        }
        sendControl(this.#socket, { type: "input-ack", pane, seq });
        if (trace && ackStartedAtMicros !== null) {
          let ackEndedAtMicros: number | null = null;
          try {
            ackEndedAtMicros = this.#observability!.nowMicros();
          } catch {
            // Diagnostics cannot alter protocol truth.
          }
          let ackEndedAtSharedMicros: number | null = null;
          if (ackStartedAtSharedMicros !== null) {
            try {
              ackEndedAtSharedMicros = this.#sharedMicros();
            } catch {
              // Preserve process-local ACK diagnostics.
            }
          }
          if (ackEndedAtMicros !== null) {
            try {
              this.#observability!.recordSpan(
                "transport",
                "pane-stream-input-ack-socket-send",
                ackStartedAtMicros,
                ackEndedAtMicros,
                trace,
                ackStartedAtSharedMicros === null || ackEndedAtSharedMicros === null
                  ? undefined
                  : {
                      startedAtMicros: ackStartedAtSharedMicros,
                      endedAtMicros: ackEndedAtSharedMicros,
                    },
              );
            } catch {
              // Diagnostics cannot alter protocol truth.
            }
          }
        }
      } catch (error) {
        if (this.#holdForWindowOwnership(error, deliver)) return;
        if (error instanceof SessionRuntimeInputLifetimeEndedError) {
          // Fenced to a lifetime that ended: not delivered, not acknowledged.
          // The pane's delivery tells the client its lifetime ended.
          this.#noteInputLifetimeEnded(pane, error);
          return;
        }
        this.#fail("control-frame-handler-failed", error);
      }
    };
    this.#afterWindowOwnership(deliver);
  }

  /**
   * Input and geometry frames that arrive while registered-window ownership is
   * being read again (another session was created or killed) wait for that
   * read, in arrival order, instead of closing the stream. The mirror refuses
   * them meanwhile; before, the stream closed with 1011 and the client had to
   * reconnect. Bounded: a read that does not settle in time closes as before.
   */
  #ownershipHeld: (() => void)[] = [];
  #ownershipDraining = false;
  /** Ends the drain's wait when the stream closes. */
  #ownershipWake: (() => void) | null = null;

  #afterWindowOwnership(run: () => void): void {
    if (this.#ownershipHeld.length === 0 && !this.#mirror.windowOwnershipPending?.()) {
      run();
      return;
    }
    this.#holdUntilWindowOwnership(run);
  }

  /**
   * Frames whose effect depends on authority order (release, presence,
   * activity, intents) are not held for the read themselves, but must not
   * overtake frames that are.
   */
  #afterHeldFrames(run: () => void): void {
    if (this.#ownershipHeld.length === 0) {
      run();
      return;
    }
    this.#holdUntilWindowOwnership(run);
  }

  /** A refusal while ownership is pending holds the frame; anything else is the caller's. */
  #holdForWindowOwnership(error: unknown, run: () => void): boolean {
    if (
      !(error instanceof SessionRuntimeControllerLeaseError) ||
      error.code !== "controller-conflict" ||
      !this.#mirror.windowOwnershipPending?.()
    )
      return false;
    this.#ownershipHeld.unshift(run);
    if (!this.#ownershipDraining) this.#inBackground(this.#drainWindowOwnership());
    return true;
  }

  #holdUntilWindowOwnership(run: () => void): void {
    if (this.#ownershipHeld.length >= PANE_STREAM_OWNERSHIP_HELD_FRAMES) {
      this.#ownershipHeld.length = 0;
      this.#fail("window-ownership-held-overflow");
      return;
    }
    this.#ownershipHeld.push(run);
    if (!this.#ownershipDraining) this.#inBackground(this.#drainWindowOwnership());
  }

  async #drainWindowOwnership(): Promise<void> {
    this.#ownershipDraining = true;
    try {
      await this.#drainWindowOwnershipOnce();
    } finally {
      this.#ownershipDraining = false;
    }
  }

  async #drainWindowOwnershipOnce(): Promise<void> {
    const deadline = Date.now() + this.#ownershipWaitMs;
    while (!this.#closed && this.#ownershipHeld.length > 0) {
      if (this.#mirror.windowOwnershipPending?.()) {
        const left = deadline - Date.now();
        if (left <= 0) {
          this.#ownershipHeld.length = 0;
          this.#fail("window-ownership-unverified");
          return;
        }
        const timers: ReturnType<typeof setTimeout>[] = [];
        const wait = (ms: number) =>
          new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, ms);
            timer.unref?.();
            timers.push(timer);
          });
        const read = this.#mirror.verifyWindowOwnership?.();
        await Promise.race([
          // Without a read to wait on, poll instead of spinning.
          read ? read.catch(() => wait(25)) : wait(25),
          wait(left),
          new Promise<void>((resolve) => {
            this.#ownershipWake = resolve;
          }),
        ]);
        this.#ownershipWake = null;
        for (const timer of timers) clearTimeout(timer);
        continue;
      }
      const run = this.#ownershipHeld.shift()!;
      const before = this.#ownershipHeld.length;
      run();
      // A refusal inside run() put it back at the front: wait again.
      if (this.#ownershipHeld.length > before) continue;
    }
  }

  #inputLifetimeEndedLogged = new Set<string>();
  #inputLifetimeEndedDropped = 0;
  #noteInputLifetimeEnded(pane: string, error: Error): void {
    this.#inputLifetimeEndedDropped += 1;
    if (this.#inputLifetimeEndedLogged.has(pane)) return;
    this.#inputLifetimeEndedLogged.add(pane);
    logger.info("pane-stream", "input for an ended pane lifetime not delivered", {
      session: this.#descriptor.sessionName,
      clientId: this.#clientId,
      pane,
      error: error.message.slice(0, 200),
    });
  }

  #failProtocol(code: PaneStreamErrorFrameCode): void {
    try {
      sendControl(this.#socket, {
        type: "error",
        protocolVersion: PANE_STREAM_PROTOCOL_VERSION,
        code,
        retryable: false,
      });
    } catch (error) {
      this.#fail("error-frame-send-failed", error);
      return;
    }
    this.close(1008, code);
  }

  #closeIfAllPanesGone(): void {
    if (this.#closed) return;
    for (const channel of this.#panes.values()) {
      if (!channel.closed) return;
    }
    this.close(1000, "panes-closed");
  }

  readonly #onSocketClose = (): void => this.close(1000, "peer-closed");
}

function newPaneChannel(pane: string): PaneChannel {
  return {
    semanticPaneId: pane,
    sub: null,
    delivery: null,
    deliveryAddress: null,
    serverSeq: 0,
    sentPaneFrames: 0,
    consumedSeq: 0,
    nextInputSeq: 1,
    frozenByWire: false,
    closed: false,
    batch: null,
    graphicsAnnounced: false,
    graphicsQueue: [],
    graphicsSending: false,
    graphicsServed: new Map(),
    graphicsState: null,
  };
}

function concatBytes(chunks: readonly Uint8Array[]): Uint8Array {
  if (chunks.length === 0) return new Uint8Array(0);
  if (chunks.length === 1) return chunks[0]!;
  let total = 0;
  for (const chunk of chunks) total += chunk.byteLength;
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

function chunkBytes(data: Uint8Array, maxChunk: number): Uint8Array[] {
  if (data.byteLength === 0) return [];
  if (data.byteLength <= maxChunk) return [data];
  const chunks: Uint8Array[] = [];
  for (let offset = 0; offset < data.byteLength; offset += maxChunk) {
    chunks.push(data.subarray(offset, Math.min(offset + maxChunk, data.byteLength)));
  }
  return chunks;
}

/**
 * #978: the resume cursor the stream's issue body names for one pane, as the
 * hub's open options take it. Empty when there is none.
 */
export function resumeCursor(
  descriptor: Pick<PaneStreamLeaseDescriptor, "manyPane">,
  pane: string,
): { readonly resume?: TerminalDeliveryResumeCursor } {
  const cursor = descriptor.manyPane?.resume?.find((candidate) => candidate.pane === pane);
  if (!cursor) return {};
  const { deliveryNonce, incarnation, revision, hash } = cursor;
  return { resume: { deliveryNonce, incarnation, revision, hash } };
}

/**
 * Capability 126 (#975): how each pane of a stream opens. The client's
 * visible panes, else those in tmux's current window, else all of them, open
 * visible; its warm panes (at most four) open warm; every other pane opens as
 * a status pane and is not seeded. Null on today's path.
 */
export function manyPaneAtOpen(
  descriptor: Pick<PaneStreamLeaseDescriptor, "manyPane" | "terminalDelivery">,
  panes: readonly string[],
  currentWindow: ReadonlySet<string | null>,
): ReadonlyMap<string, TerminalDeliveryVisibility> | null {
  const selection = descriptor.manyPane;
  if (
    !selection ||
    !descriptor.terminalDelivery?.protocolVersions.includes(
      PANE_STREAM_MANY_PANE_CAPABILITY_VERSION,
    )
  )
    return null;
  const named = new Set(selection.visible ?? []);
  const visible = [named, currentWindow]
    .map((set) => panes.filter((pane) => set.has(pane)))
    .find((list) => list.length > 0);
  const shown = new Set(visible ?? panes);
  const warm = new Set(selection.warm);
  return new Map(
    panes.map((pane) => [
      pane,
      shown.has(pane) ? "visible" : warm.has(pane) ? "background" : "hidden",
    ]),
  );
}
