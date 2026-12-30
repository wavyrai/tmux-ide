import { ChatPaneBadgeSchemaZ } from "./chat.ts";
import { hasControlCharacter } from "./pane-reader.ts";
import {
  TerminalSurfaceWatchSchemaZ,
  TerminalSurfaceReceiverSchemaZ,
  TerminalSurfaceAvailableSchemaZ,
  TerminalSurfacePeerSchemaZ,
  TerminalSurfaceOfferSchemaZ,
  TerminalSurfaceRetiredSchemaZ,
  TerminalSurfaceFallbackSchemaZ,
} from "./terminal-surfaces.ts";
import {
  TerminalProjectionEnvelopeSchemaZ,
  TerminalProjectionReceiptSchemaZ,
  TerminalProjectionMaterializeSchemaZ,
} from "./terminal-projection.ts";
import { z } from "zod";
import { isTmuxServerPaneStreamPath } from "./tmux-server-scope.ts";
import {
  CausalCellCapabilitySchemaZ,
  CausalCellFailureV1SchemaZ,
  CausalCellProbeV1SchemaZ,
  CausalCellProofV1SchemaZ,
} from "./causal-cell.ts";
import { DaemonInstanceIdentitySchemaZ } from "./daemon-wire.ts";
import {
  TerminalIssueErrorCodeCompatSchemaZ,
  TerminalIssueErrorCompatSchemaZ,
  type TerminalIssueError,
  type TerminalIssueErrorCode,
} from "./issue-error.ts";
import {
  TerminalAttachmentSemanticPaneIdSchemaZ,
  TerminalAttachmentSemanticWindowIdSchemaZ,
} from "./semantic-identity.ts";
import { TerminalAttachmentViewerModeSchemaZ } from "./terminal-attachments.ts";
import {
  TERMINAL_GRAPHICS_BLOB_CHUNK_BYTES,
  TERMINAL_GRAPHICS_MAX_REQUEST_DIGESTS,
  TerminalGraphicsBlobSchemaZ,
  TerminalGraphicsDigestSchemaZ,
  TerminalGraphicsStateSchemaZ,
} from "./terminal-graphics.ts";
import { WorkspaceIdSchemaZ } from "./workspace-state.ts";
import {
  TerminalDeliveryAckSchemaZ,
  TerminalDeliveryEnvelopeSchemaZ,
  TerminalDeliveryFaultSchemaZ,
  TerminalDeliveryNackSchemaZ,
  TerminalDeliveryHistoryRequestSchemaZ,
  TerminalDeliveryNegotiationResultSchemaZ,
  TerminalDeliveryOfferSchemaZ,
  TerminalDeliveryVisibilitySchemaZ,
  TERMINAL_DELIVERY_CHUNK_BYTES,
  TERMINAL_DELIVERY_MAX_WARM_PANES,
} from "./terminal-delivery.ts";
import {
  SESSION_RUNTIME_MAX_TERMINAL_INPUT_TEXT_CHARS,
  SessionRuntimeActivityKindSchemaZ,
  SessionRuntimeAuthorityKindSchemaZ,
  SessionRuntimeAuthorityLeaseSchemaZ,
  SessionRuntimeAuthoritySnapshotSchemaZ,
  SessionRuntimePresenceStateSchemaZ,
  SessionRuntimeSemanticIntentSchemaZ,
  SessionRuntimeTerminalKeyInputSchemaZ,
  SessionRuntimeTerminalBytesInputSchemaZ,
  SessionRuntimeTerminalKeyNameSchemaZ,
  SessionRuntimeTerminalTextInputSchemaZ,
} from "./session-runtime.ts";
import { WorkspaceMultiplexerMutationResultSchemaZ } from "./workspace-multiplexer.ts";
import { WINDOW_LINK_MAX_LINKS, WindowLinkTopologySchemaZ } from "./window-links.ts";

export const PANE_STREAM_CLOCK_BOUNDS_CAPABILITY_V1 = "clock-bounds-v1" as const;
export const PaneStreamDiagnosticCapabilitySchemaZ = z.union([
  CausalCellCapabilitySchemaZ,
  z.literal(PANE_STREAM_CLOCK_BOUNDS_CAPABILITY_V1),
]);
export type PaneStreamDiagnosticCapability = z.infer<typeof PaneStreamDiagnosticCapabilitySchemaZ>;

/**
 * Pane-stream wire contract (m43 card 2): the lease family and frame grammar
 * that carry MirrorService pane streams from the daemon to renderers.
 *
 * The discipline is the terminal-attachment one, applied to mirror streams:
 * semantic identity only (runtime `%N`/`@N`/`$N` addresses never cross this
 * boundary), a one-time `ps2_` redemption ticket bound to one daemon
 * generation, and bounded shapes everywhere. Two deliberate differences,
 * both recorded product decisions:
 *
 *  - the lease is SESSION-scoped with its pane set ENUMERATED at issue —
 *    one WebSocket carries N pane streams of one workspace;
 *  - the request is viewport-free — mirror streams never size the source
 *    (the control client casts no size vote), so a renderer has no geometry
 *    to declare.
 */
export const PANE_STREAM_PROTOCOL_VERSION = 2 as const;

export const PANE_STREAM_ISSUE_PATH = "/api/v2/terminal/pane-streams/issue" as const;
export const PANE_STREAM_REDEEM_PATH = "/v2/terminal/pane-streams/redeem" as const;
export const PANE_STREAM_WEBSOCKET_SUBPROTOCOL = "tmux-ide-pane-stream.v2" as const;

/** Perf-plan ceiling (~16-24 live nodes) with headroom; enforced at issue. */
export const PANE_STREAM_MAX_PANES = 24;
/**
 * The most windows one layout snapshot lists: as many as window links. Not the
 * pane limit: a stream of one window (#806) lists every window of its session.
 */
export const PANE_STREAM_MAX_WINDOWS = WINDOW_LINK_MAX_LINKS;
/** One live `output` frame's raw payload bound, pre-base64. */
export const PANE_STREAM_MAX_OUTPUT_BYTES = 256 * 1024;
export const PANE_STREAM_MAX_OUTPUT_BASE64_CHARS = Math.ceil(PANE_STREAM_MAX_OUTPUT_BYTES / 3) * 4;
/** A seed carries screen + history from one capture; large but still bounded. */
export const PANE_STREAM_MAX_SEED_BYTES = 6 * 1024 * 1024;
export const PANE_STREAM_MAX_SEED_BASE64_CHARS = Math.ceil(PANE_STREAM_MAX_SEED_BYTES / 3) * 4;
/** Deltas held between the capture and cursor probes of one atomic reseed. */
export const PANE_STREAM_MAX_HELD_DELTAS = 256;
export const PANE_STREAM_MAX_LAYOUT_PANES = 64;
export const PANE_STREAM_MAX_GRID_CELLS = 4096;
/** Every client-authored text frame (redeem, input, consumed) fits this. */
export const PANE_STREAM_MAX_CLIENT_FRAME_BYTES = 4096;
export const PANE_STREAM_MAX_INPUT_TEXT_CHARS = SESSION_RUNTIME_MAX_TERMINAL_INPUT_TEXT_CHARS;
export const PANE_STREAM_MAX_INPUT_SEQUENCE = 0xffff_ffff;

export const PaneStreamSemanticPaneIdSchemaZ = TerminalAttachmentSemanticPaneIdSchemaZ;
export const PaneStreamViewerModeSchemaZ = TerminalAttachmentViewerModeSchemaZ;
export type PaneStreamViewerMode = z.infer<typeof PaneStreamViewerModeSchemaZ>;

const PaneSetSchemaZ = z
  .array(PaneStreamSemanticPaneIdSchemaZ)
  .min(1)
  .max(PANE_STREAM_MAX_PANES)
  .refine((panes) => new Set(panes).size === panes.length, "pane set must not repeat a pane");

/**
 * #978: the acknowledged base a client still holds for one pane of an earlier
 * stream to the same daemon instance. The daemon resumes from it only when
 * pane, delivery nonce, incarnation, revision and hash all match a base it
 * kept; otherwise it seeds the pane as before.
 */
export const PaneStreamResumeCursorSchemaZ = z
  .object({
    pane: PaneStreamSemanticPaneIdSchemaZ,
    deliveryNonce: TerminalDeliveryAckSchemaZ.shape.deliveryNonce,
    incarnation: TerminalDeliveryAckSchemaZ.shape.incarnation,
    revision: TerminalDeliveryAckSchemaZ.shape.canonicalRevision,
    hash: TerminalDeliveryAckSchemaZ.shape.canonicalStateHash,
  })
  .strict();
export type PaneStreamResumeCursor = z.infer<typeof PaneStreamResumeCursorSchemaZ>;

/**
 * Many-pane v1 (capability 126, #975): which of the stream's panes start
 * visible and which warm. Every other pane starts as a status pane and is
 * not seeded until the client makes it visible. Without `visible` the daemon
 * takes the stream's panes in tmux's current window (all of them when none is).
 * A named pane the stream does not carry is ignored: an attach names its warm
 * panes before the daemon picks the stream's window.
 */
export const PaneStreamManyPaneSelectionSchemaZ = z
  .object({
    visible: z.array(PaneStreamSemanticPaneIdSchemaZ).max(PANE_STREAM_MAX_PANES).optional(),
    warm: z.array(PaneStreamSemanticPaneIdSchemaZ).max(TERMINAL_DELIVERY_MAX_WARM_PANES),
    /** #978: per-pane cursors from the client's previous stream to this daemon. */
    resume: z.array(PaneStreamResumeCursorSchemaZ).max(PANE_STREAM_MAX_PANES).optional(),
  })
  .strict()
  .superRefine((value, context) => {
    const visible = value.visible ?? [];
    if (
      new Set(visible).size !== visible.length ||
      new Set(value.warm).size !== value.warm.length ||
      value.warm.some((pane) => visible.includes(pane))
    )
      context.addIssue({
        code: "custom",
        message: "visible and warm panes must not repeat or overlap",
      });
    const resumed = (value.resume ?? []).map((cursor) => cursor.pane);
    if (new Set(resumed).size !== resumed.length)
      context.addIssue({ code: "custom", message: "resume cursors must not repeat a pane" });
  });
export type PaneStreamManyPaneSelection = z.infer<typeof PaneStreamManyPaneSelectionSchemaZ>;

/**
 * The complete renderer-authored request: semantic intent only. There is
 * deliberately no viewport (mirror streams do not size the source), and no
 * command, cwd, tmux target, runtime id, or credential can cross here.
 */
export const PaneStreamLeaseRequestSchemaZ = z
  .object({
    protocolVersion: z.literal(PANE_STREAM_PROTOCOL_VERSION),
    workspaceName: WorkspaceIdSchemaZ,
    panes: PaneSetSchemaZ,
    viewerMode: PaneStreamViewerModeSchemaZ,
    /** Explicit semantic-v2 content/authority mode. Omission retains raw v1. */
    terminalDelivery: TerminalDeliveryOfferSchemaZ.optional(),
    /**
     * #806: a stream for one window. `panes` must be exactly that window's
     * panes (at most PANE_STREAM_MAX_PANES), so a session with more panes in
     * all can be viewed window by window. Under capability 119/120 the stream
     * follows that window's pane set in place; other windows never enter.
     * Released daemons refuse the field: send it only to a daemon that has it.
     */
    semanticWindowId: TerminalAttachmentSemanticWindowIdSchemaZ.optional(),
    /**
     * #872: a person asked to retry now. The daemon asks tmux for the
     * stream's panes even inside a hold after failed recoveries. Released
     * daemons refuse the field: send it only to 2.9.28 or newer.
     */
    retryAskedByPerson: z.literal(true).optional(),
    /** Capability 126 only (#975): the panes that start visible and warm. */
    manyPane: PaneStreamManyPaneSelectionSchemaZ.optional(),
  })
  .strict()
  .superRefine((value, context) => {
    if (!value.manyPane) return;
    if (
      !value.terminalDelivery?.protocolVersions.includes(PANE_STREAM_MANY_PANE_CAPABILITY_VERSION)
    )
      context.addIssue({ code: "custom", message: "manyPane requires capability 126" });
  });
export type PaneStreamLeaseRequest = z.infer<typeof PaneStreamLeaseRequestSchemaZ>;

/**
 * #872: the close of a stream whose pane the daemon holds back after its
 * recoveries failed in a row: "try again later", with the reason
 * `pane-held:<ms>:<why>`. `<ms>` is the whole milliseconds until the daemon
 * asks tmux again; `<why>` is `too-large` when the last try's capture was over
 * its size cap, else `failed`. A client that does not know the reason treats
 * it as any other close and reconnects.
 */
export const PANE_STREAM_PANE_HELD_CLOSE_CODE = 1013;
export type PaneStreamPaneHoldWhy = "too-large" | "failed";
export interface PaneStreamPaneHold {
  readonly retryInMs: number;
  readonly why: PaneStreamPaneHoldWhy;
}
const PANE_HELD_CLOSE_REASON = /^pane-held:([1-9][0-9]{0,5}):([a-z-]+)$/u;
/** The longest wait a reader takes; the daemon's hold is at most 30 s. */
const PANE_HELD_MAX_READ_MS = 600_000;

export function paneHeldCloseReason(hold: PaneStreamPaneHold): string {
  return `pane-held:${Math.max(1, Math.ceil(hold.retryInMs))}:${hold.why}`;
}

export function readPaneHeldCloseReason(reason: string): PaneStreamPaneHold | null {
  const match = PANE_HELD_CLOSE_REASON.exec(reason);
  if (!match) return null;
  const retryInMs = Number(match[1]);
  if (retryInMs > PANE_HELD_MAX_READ_MS) return null;
  return { retryInMs, why: match[2] === "too-large" ? "too-large" : "failed" };
}

export const PaneStreamRedemptionTicketSchemaZ = z.string().regex(/^ps2_[A-Za-z0-9_-]{43}$/u);

/** Same canonical loopback discipline as the terminal-attachment endpoint. */
export const PaneStreamLoopbackWebSocketUrlSchemaZ = z
  .url()
  .max(2_048)
  .refine((value) => {
    const url = new URL(value);
    return (
      url.protocol === "ws:" &&
      ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) &&
      url.port.length > 0 &&
      url.username.length === 0 &&
      url.password.length === 0 &&
      (url.pathname === PANE_STREAM_REDEEM_PATH || isTmuxServerPaneStreamPath(url.pathname)) &&
      url.search.length === 0 &&
      url.hash.length === 0 &&
      url.toString() === value
    );
  }, "pane-stream URL must be the canonical uncredentialed loopback redemption endpoint");

/**
 * Renderer-visible one-use stream capability. The pane set is echoed exactly
 * as enumerated at issue; no tmux id, command, cwd, owner token, or reusable
 * daemon secret appears.
 */
export const PaneStreamIssueDescriptorSchemaZ = z
  .object({
    protocolVersion: z.literal(PANE_STREAM_PROTOCOL_VERSION),
    webSocketUrl: PaneStreamLoopbackWebSocketUrlSchemaZ,
    subprotocol: z.literal(PANE_STREAM_WEBSOCKET_SUBPROTOCOL),
    redemptionTicket: PaneStreamRedemptionTicketSchemaZ,
    daemonInstanceId: DaemonInstanceIdentitySchemaZ.shape.instanceId,
    requestId: z.uuid(),
    expiresAt: z.number().int().positive(),
    panes: PaneSetSchemaZ,
    effectiveViewerMode: PaneStreamViewerModeSchemaZ,
  })
  .strict();
export type PaneStreamIssueDescriptor = z.infer<typeof PaneStreamIssueDescriptorSchemaZ>;

/**
 * The shared issue-error vocabulary (`issue-error.ts`) under its pane-stream
 * name. Pane streams used to carry a ten-member subset with one renamed member;
 * the merge means a broker fault on this path now surfaces with the same code it
 * would have on the attachment path instead of being flattened.
 *
 * `PaneStreamIssueErrorSchemaZ` parses the pre-merge `stream-unavailable`
 * literal from an older daemon and normalizes it to `attachment-unavailable`.
 */
export const PaneStreamIssueErrorCodeSchemaZ = TerminalIssueErrorCodeCompatSchemaZ;
export type PaneStreamIssueErrorCode = TerminalIssueErrorCode;

export const PaneStreamIssueErrorSchemaZ = TerminalIssueErrorCompatSchemaZ;
export type PaneStreamIssueError = TerminalIssueError;

export const PaneStreamIssueResultSchemaZ = z.discriminatedUnion("status", [
  z.object({ status: z.literal("issued"), descriptor: PaneStreamIssueDescriptorSchemaZ }).strict(),
  z.object({ status: z.literal("error"), error: PaneStreamIssueErrorSchemaZ }).strict(),
]);
export type PaneStreamIssueResult = z.infer<typeof PaneStreamIssueResultSchemaZ>;

/**
 * A refusal with a code this version does not know (#1245): a general reason
 * for the person, and the code for the logs. The daemon's own text is not
 * passed on, because nothing here says what it is about.
 */
const LaterPaneStreamRefusalSchemaZ = z
  .object({
    status: z.literal("error"),
    error: z.object({
      code: z.string().refine((code) => !PaneStreamIssueErrorCodeSchemaZ.safeParse(code).success, {
        abort: true,
      }),
      reason: z.string().min(1).max(240),
      retryable: z.boolean(),
    }),
  })
  .transform(({ error: { code, retryable } }) => ({
    status: "error" as const,
    error: {
      code: "request-failed" as const,
      reason: "The daemon did not open the terminal, for a reason this version does not know.",
      retryable,
      laterCode: /^[a-z0-9_-]{1,64}$/u.test(code) ? code : "unreadable",
    },
  }));
/**
 * What a client reads. The daemon sends `PaneStreamIssueResultSchemaZ`. A field
 * that a later daemon adds is left out, except in the descriptor: it says which
 * panes, with which rights, and stays exact.
 */
export const PaneStreamIssueReadSchemaZ = z.union([
  z.object({ status: z.literal("issued"), descriptor: PaneStreamIssueDescriptorSchemaZ }),
  z.object({ status: z.literal("error"), error: PaneStreamIssueErrorSchemaZ.strip() }),
  LaterPaneStreamRefusalSchemaZ,
]);
export type ReadPaneStreamIssueResult = z.infer<typeof PaneStreamIssueReadSchemaZ>;
/** The code of a refusal for the logs, also one this version does not know. */
export function paneStreamRefusalCode(result: ReadPaneStreamIssueResult): string | undefined {
  if (result.status !== "error") return undefined;
  return "laterCode" in result.error ? result.error.laterCode : result.error.code;
}

/** Private Electron-main-to-daemon envelope; the renderer authors none of it. */
export const PaneStreamIssueMutationRequestSchemaZ = z
  .object({
    requestId: z.uuid(),
    expectedDaemonInstanceId: DaemonInstanceIdentitySchemaZ.shape.instanceId,
    stream: PaneStreamLeaseRequestSchemaZ,
  })
  .strict();
export type PaneStreamIssueMutationRequest = z.infer<typeof PaneStreamIssueMutationRequestSchemaZ>;

// ── Client → daemon frames ─────────────────────────────────────────────────

const BoundedIdentitySchemaZ = z
  .string()
  .min(1)
  .max(4096)
  .refine((value) => !value.includes("\0"));

export const PaneStreamRedeemFrameSchemaZ = z
  .object({
    type: z.literal("redeem"),
    protocolVersion: z.literal(PANE_STREAM_PROTOCOL_VERSION),
    ticket: PaneStreamRedemptionTicketSchemaZ,
    requestId: z.uuid(),
    daemonInstanceId: BoundedIdentitySchemaZ,
    /**
     * The client commits to sending `consumed` frames, activating the
     * renderer-backlog flow owner from the first delivered frame. Card 3's
     * renderer sets this; simple transcript clients omit it.
     */
    deliveryAcks: z.boolean().optional(),
    diagnosticCapabilities: z.array(PaneStreamDiagnosticCapabilitySchemaZ).max(2).optional(),
  })
  .strict();
export type PaneStreamRedeemFrame = z.infer<typeof PaneStreamRedeemFrameSchemaZ>;

/**
 * Named-key grammar for the send-keys fast path. Deliberately closed: only
 * tmux key names built from this list can reach the daemon, so no quoting,
 * separator, or expansion character survives to a tmux command line.
 */
/** @deprecated Import SessionRuntimeTerminalKeyNameSchemaZ for new code. */
export const PaneStreamKeyNameSchemaZ = SessionRuntimeTerminalKeyNameSchemaZ;

/** Negotiated only with callers offering this additive delivery capability. */
export const PANE_STREAM_INPUT_LIFETIME_CAPABILITY_VERSION = 105;
/** Exact hex bytes require explicit offer + ready acknowledgement; older daemons may omit it. */
export const PANE_STREAM_INPUT_BYTES_CAPABILITY_VERSION = 106;
/** Bundles zlib capability 102 and optional browser icon metadata; fixed 16×16 RGBA hex, empty means browser fallback. */
export const PANE_STREAM_BROWSER_ICON_CAPABILITY_VERSION = 117;
/**
 * Bundles 117 (browser icons with zlib 102) and adds `reader` pane metadata.
 * Offered in place of 117 because the offer array has nine slots.
 */
export const PANE_STREAM_READER_CAPABILITY_VERSION = 118;
/**
 * #718: layout panes carry `browserKind` ("native" | "plain" | null), so a
 * client can say why a plain terminal browser has no tmux-ide controls.
 * Sent only to a client offering 123; older clients refuse the field.
 */
export const PANE_STREAM_BROWSER_KIND_CAPABILITY_VERSION = 123;
/**
 * #892: layout panes carry `chat` ({chatId, harness} or null), so a client
 * can show a chat pane as a chat and open its lane. Sent only to a client
 * offering 125; older clients refuse the field.
 */
export const PANE_STREAM_CHAT_BADGE_CAPABILITY_VERSION = 125;
/**
 * Many-pane v1 (#975-#978): the one capability for the smarter many-pane
 * protocol. A client offering 126 names its visible and warm panes, takes
 * status-only panes, scroll operations and per-pane faults, and resumes by
 * cursor. A daemon acts on it only when offered; any other client keeps
 * today's path, which stays for one release after the release that ships
 * 126. The app offers it to every daemon that advertises it (#1004).
 */
export const PANE_STREAM_MANY_PANE_CAPABILITY_VERSION = 126;
/**
 * The client keeps its stream when the session gains or loses a pane (#723):
 * the daemon sends a `topology` frame where it would otherwise close the
 * stream with 1012 "topology-changed". Offered beside the other versions, not
 * in place of one. The daemon confirms it with `topologyInPlace: true` in the
 * ready frame; without both, nothing changes for either side.
 */
export const PANE_STREAM_TOPOLOGY_IN_PLACE_CAPABILITY_VERSION = 119;
/**
 * 118 and 119 in one number, for a client whose offer array is full (it holds
 * nine, on every daemon, and the Mac app's interactive offer already has
 * nine). Offered in place of 118. A daemon that predates it ignores it and
 * then gives neither, so a client offers it only to a daemon that has it.
 */
export const PANE_STREAM_READER_TOPOLOGY_BUNDLE_CAPABILITY_VERSION = 120;
export const PaneStreamInputLifetimeSchemaZ = z
  .object({
    generation: z.string().min(1).max(256),
    incarnation: z.string().min(1).max(256),
  })
  .strict();
export type PaneStreamInputLifetime = z.infer<typeof PaneStreamInputLifetimeSchemaZ>;

const PaneStreamInputFrameMetadataShape = {
  type: z.literal("input"),
  pane: PaneStreamSemanticPaneIdSchemaZ,
  seq: z.number().int().positive().max(PANE_STREAM_MAX_INPUT_SEQUENCE),
  /** Opt-in controlled next-output probe; not a general causal assertion. */
  performanceTraceId: z.uuid().optional(),
  causalProbe: CausalCellProbeV1SchemaZ.optional(),
  expectedLifetime: PaneStreamInputLifetimeSchemaZ.optional(),
} as const;

export const PaneStreamInputFrameSchemaZ = z
  .discriminatedUnion("kind", [
    SessionRuntimeTerminalTextInputSchemaZ.extend(PaneStreamInputFrameMetadataShape),
    SessionRuntimeTerminalKeyInputSchemaZ.extend(PaneStreamInputFrameMetadataShape),
    SessionRuntimeTerminalBytesInputSchemaZ.extend(PaneStreamInputFrameMetadataShape),
  ])
  .superRefine((value, context) => {
    if (!value.causalProbe) return;
    if (value.performanceTraceId !== value.causalProbe.traceId)
      context.addIssue({ code: "custom", message: "causal probe id must equal trace id" });
    if (value.seq !== value.causalProbe.inputSequence)
      context.addIssue({ code: "custom", message: "causal probe input sequence mismatch" });
    if (value.pane !== value.causalProbe.semanticPaneId)
      context.addIssue({ code: "custom", message: "causal probe pane mismatch" });
  });
export type PaneStreamInputFrame = z.infer<typeof PaneStreamInputFrameSchemaZ>;

/** Cumulative renderer consumption ack: the highest applied server seq. */
export const PaneStreamConsumedFrameSchemaZ = z
  .object({
    type: z.literal("consumed"),
    pane: PaneStreamSemanticPaneIdSchemaZ,
    seq: z.number().int().positive(),
  })
  .strict();
export type PaneStreamConsumedFrame = z.infer<typeof PaneStreamConsumedFrameSchemaZ>;

export const PaneStreamTerminalDeliveryAckFrameSchemaZ = z
  .object({ type: z.literal("terminal-delivery-ack"), ack: TerminalDeliveryAckSchemaZ })
  .strict();
export const PaneStreamTerminalProjectionReceiptFrameSchemaZ = z
  .object({
    type: z.literal("terminal-projection-receipt"),
    receipt: TerminalProjectionReceiptSchemaZ,
  })
  .strict();
export const PaneStreamTerminalProjectionMaterializeFrameSchemaZ = z
  .object({
    type: z.literal("terminal-projection-materialize"),
    request: TerminalProjectionMaterializeSchemaZ,
  })
  .strict();
/** Capability 122: ask for older history rows of one pane. */
export const PaneStreamTerminalDeliveryHistoryRequestFrameSchemaZ = z
  .object({
    type: z.literal("terminal-delivery-history-request"),
    request: TerminalDeliveryHistoryRequestSchemaZ,
  })
  .strict();
export const PaneStreamTerminalDeliveryNackFrameSchemaZ = z
  .object({ type: z.literal("terminal-delivery-nack"), nack: TerminalDeliveryNackSchemaZ })
  .strict();
export const PaneStreamTerminalDeliveryVisibilityFrameSchemaZ = z
  .object({
    type: z.literal("terminal-delivery-visibility"),
    workspaceName: TerminalDeliveryAckSchemaZ.shape.workspaceName,
    pane: PaneStreamSemanticPaneIdSchemaZ,
    generation: TerminalDeliveryAckSchemaZ.shape.generation,
    incarnation: TerminalDeliveryAckSchemaZ.shape.incarnation,
    deliveryNonce: TerminalDeliveryAckSchemaZ.shape.deliveryNonce,
    visibility: TerminalDeliveryVisibilitySchemaZ,
  })
  .strict();
export const PaneStreamSemanticIntentFrameSchemaZ = z
  .object({
    type: z.literal("semantic-intent"),
    operationId: z.uuid(),
    intent: SessionRuntimeSemanticIntentSchemaZ,
  })
  .strict();
export const PaneStreamViewportFrameSchemaZ = z
  .object({
    type: z.literal("viewport"),
    semanticWindowId: TerminalAttachmentSemanticWindowIdSchemaZ.optional(),
    seq: z.number().int().positive().max(PANE_STREAM_MAX_INPUT_SEQUENCE),
    cols: z.number().int().min(2).max(PANE_STREAM_MAX_GRID_CELLS),
    rows: z.number().int().min(2).max(PANE_STREAM_MAX_GRID_CELLS),
    authorityLease: SessionRuntimeAuthorityLeaseSchemaZ,
  })
  .strict()
  .refine((frame) => frame.authorityLease.authority === "geometry", {
    message: "Viewport authority must be a geometry lease.",
    path: ["authorityLease", "authority"],
  });

const PaneStreamAuthorityRequestIdSchemaZ = z.uuid();
const PaneStreamAuthorityGenerationSchemaZ = DaemonInstanceIdentitySchemaZ.shape.instanceId;

export const PaneStreamPresenceFrameSchemaZ = z
  .object({
    type: z.literal("presence"),
    generation: PaneStreamAuthorityGenerationSchemaZ,
    state: SessionRuntimePresenceStateSchemaZ,
  })
  .strict();
export const PaneStreamActivityFrameSchemaZ = z
  .object({
    type: z.literal("activity"),
    generation: PaneStreamAuthorityGenerationSchemaZ,
    activity: SessionRuntimeActivityKindSchemaZ,
  })
  .strict();
export const PaneStreamAuthorityRequestFrameSchemaZ = z
  .object({
    type: z.literal("authority-request"),
    generation: PaneStreamAuthorityGenerationSchemaZ,
    requestId: PaneStreamAuthorityRequestIdSchemaZ,
    authority: SessionRuntimeAuthorityKindSchemaZ,
  })
  .strict();
export const PaneStreamAuthorityReleaseFrameSchemaZ = z
  .object({
    type: z.literal("authority-release"),
    generation: PaneStreamAuthorityGenerationSchemaZ,
    requestId: PaneStreamAuthorityRequestIdSchemaZ,
    authority: SessionRuntimeAuthorityKindSchemaZ,
  })
  .strict();

const SharedMonotonicMicrosSchemaZ = z.number().int().nonnegative().safe();
export const PaneStreamClockProbeFrameSchemaZ = z
  .object({
    type: z.literal("clock-probe"),
    requestId: z.uuid(),
    probe: z.number().int().min(1).max(5),
    clientSendMicros: SharedMonotonicMicrosSchemaZ,
  })
  .strict();

/** Ask for image bytes by digest; only after the daemon sent graphics state. */
export const PaneStreamTerminalGraphicsRequestFrameSchemaZ = z
  .object({
    type: z.literal("terminal-graphics-request"),
    preferInline: z.literal(true).optional(),
    pane: PaneStreamSemanticPaneIdSchemaZ,
    digests: z
      .array(TerminalGraphicsDigestSchemaZ)
      .min(1)
      .max(TERMINAL_GRAPHICS_MAX_REQUEST_DIGESTS),
  })
  .strict();

export const PaneStreamTerminalGraphicsLocalReleaseFrameSchemaZ = z
  .object({
    type: z.literal("terminal-graphics-local-release"),
    pane: PaneStreamSemanticPaneIdSchemaZ,
    generation: z.uuid(),
    leaseId: z.uuid(),
  })
  .strict();

/** The renderer's terminal cell size in device pixels (see capability 103). */
export const PaneStreamTerminalCellPixelsFrameSchemaZ = z
  .object({
    type: z.literal("terminal-cell-pixels"),
    width: z.number().int().min(1).max(1024),
    height: z.number().int().min(1).max(1024),
    precise: z
      .object({
        width: z.number().int().min(1000).max(1024000),
        height: z.number().int().min(1000).max(1024000),
      })
      .strict()
      .optional(),
  })
  .strict();

export const PaneStreamClientFrameSchemaZ = z.union([
  PaneStreamInputFrameSchemaZ,
  PaneStreamConsumedFrameSchemaZ,
  PaneStreamTerminalDeliveryAckFrameSchemaZ,
  PaneStreamTerminalProjectionReceiptFrameSchemaZ,
  PaneStreamTerminalProjectionMaterializeFrameSchemaZ,
  PaneStreamTerminalDeliveryNackFrameSchemaZ,
  PaneStreamTerminalDeliveryHistoryRequestFrameSchemaZ,
  PaneStreamTerminalDeliveryVisibilityFrameSchemaZ,
  PaneStreamSemanticIntentFrameSchemaZ,
  PaneStreamViewportFrameSchemaZ,
  PaneStreamPresenceFrameSchemaZ,
  PaneStreamActivityFrameSchemaZ,
  PaneStreamAuthorityRequestFrameSchemaZ,
  PaneStreamAuthorityReleaseFrameSchemaZ,
  PaneStreamClockProbeFrameSchemaZ,
  PaneStreamTerminalGraphicsRequestFrameSchemaZ,
  PaneStreamTerminalGraphicsLocalReleaseFrameSchemaZ,
  PaneStreamTerminalCellPixelsFrameSchemaZ,
  TerminalSurfaceWatchSchemaZ,
  TerminalSurfaceReceiverSchemaZ,
  TerminalSurfaceRetiredSchemaZ,
  TerminalSurfaceFallbackSchemaZ,
]);
export type PaneStreamClientFrame = z.infer<typeof PaneStreamClientFrameSchemaZ>;

// ── Daemon → client frames ─────────────────────────────────────────────────

const Base64SchemaZ = (maxChars: number) =>
  z
    .string()
    .max(maxChars)
    .regex(/^[A-Za-z0-9+/]*={0,2}$/u, "payload must be standard base64");

const ServerSeqSchemaZ = z.number().int().positive();
const GridCellSchemaZ = z.number().int().min(1).max(PANE_STREAM_MAX_GRID_CELLS);
const CellCoordinateSchemaZ = z.number().int().min(0).max(PANE_STREAM_MAX_GRID_CELLS);

export const PaneStreamReadyFrameSchemaZ = z
  .object({
    type: z.literal("ready"),
    inputLifetime: z.literal(true).optional(),
    inputBytes: z.literal(true).optional(),
    /** Only to a client that offered capability 119: `topology` frames may follow. */
    topologyInPlace: z.literal(true).optional(),
    protocolVersion: z.literal(PANE_STREAM_PROTOCOL_VERSION),
    daemonInstanceId: BoundedIdentitySchemaZ,
    requestId: z.uuid(),
    /** Daemon-authenticated identity of this exact redeemed physical connection. */
    connectionClientId: BoundedIdentitySchemaZ.optional(),
    panes: PaneSetSchemaZ,
    effectiveViewerMode: PaneStreamViewerModeSchemaZ,
    authority: SessionRuntimeAuthoritySnapshotSchemaZ.optional(),
    diagnosticCapabilities: z.array(PaneStreamDiagnosticCapabilitySchemaZ).max(2).optional(),
  })
  .strict();

/**
 * One ATOMIC reseed: reset + seed + held deltas + cursor as a single frame,
 * applied by the renderer as one paint (tmux is a painter, not a stream —
 * never composite two captures). `reset` is null only on the degraded path
 * where the size probe failed and no fallback size was known; `cursor` is
 * null on the same degraded path.
 */
export const PaneStreamSeedBatchFrameSchemaZ = z
  .object({
    type: z.literal("seed-batch"),
    pane: PaneStreamSemanticPaneIdSchemaZ,
    seq: ServerSeqSchemaZ,
    reset: z.object({ cols: GridCellSchemaZ, rows: GridCellSchemaZ }).strict().nullable(),
    seed: Base64SchemaZ(PANE_STREAM_MAX_SEED_BASE64_CHARS),
    held: z
      .array(Base64SchemaZ(PANE_STREAM_MAX_OUTPUT_BASE64_CHARS))
      .max(PANE_STREAM_MAX_HELD_DELTAS),
    cursor: z.object({ x: CellCoordinateSchemaZ, y: CellCoordinateSchemaZ }).strict().nullable(),
  })
  .strict();

export const PaneStreamOutputFrameSchemaZ = z
  .object({
    type: z.literal("output"),
    pane: PaneStreamSemanticPaneIdSchemaZ,
    seq: ServerSeqSchemaZ,
    data: Base64SchemaZ(PANE_STREAM_MAX_OUTPUT_BASE64_CHARS),
  })
  .strict();

export const PaneStreamCursorFrameSchemaZ = z
  .object({
    type: z.literal("cursor"),
    pane: PaneStreamSemanticPaneIdSchemaZ,
    seq: ServerSeqSchemaZ,
    x: CellCoordinateSchemaZ,
    y: CellCoordinateSchemaZ,
  })
  .strict();

const BoundedDisplayNameSchemaZ = z
  .string()
  .max(256)
  .refine((value) => !/[\0\r\n]/u.test(value));

export const PaneDisplayNameSourceSchemaZ = z.enum([
  "manual",
  "agent",
  "process",
  "title",
  "generated",
]);
export type PaneDisplayNameSource = z.infer<typeof PaneDisplayNameSourceSchemaZ>;

export const PaneStreamLayoutFrameSchemaZ = z
  .object({
    type: z.literal("layout"),
    /** Durable `@tmux_ide_window_id` stamp; null while the join is unverified. */
    semanticWindowId: WorkspaceIdSchemaZ.nullable(),
    windowName: BoundedDisplayNameSchemaZ.nullable(),
    currentWindow: z.boolean(),
    cols: GridCellSchemaZ,
    rows: GridCellSchemaZ,
    zoomed: z.boolean(),
    /** Backward-compatible while older daemons are still in the reconnect window. */
    paneBorderStatus: z.enum(["top", "bottom", "off"]).default("off"),
    /** Effective native window copy key mode; older daemons may omit it. */
    modeKeys: z.enum(["emacs", "vi"]).optional(),
    panes: z
      .array(
        z
          .object({
            /** Null while the pane's semantic identity join is unverified. */
            pane: PaneStreamSemanticPaneIdSchemaZ.nullable(),
            /** Optional for compatibility with an older daemon during reconnect. */
            displayName: BoundedDisplayNameSchemaZ.nullable().optional(),
            displayNameSource: PaneDisplayNameSourceSchemaZ.nullable().optional(),
            browserIcon: z
              .string()
              .regex(/^(?:[0-9a-f]{2048})?$/u)
              .nullable()
              .optional(),
            /**
             * Only with capability 123: a terminal browser with tmux-ide's
             * native controls, a plain one without them, or null.
             */
            browserKind: z.enum(["native", "plain"]).nullable().optional(),
            /** Only with capability 125: a live chat pane's chat id and harness, or null. */
            chat: ChatPaneBadgeSchemaZ.nullable().optional(),
            /** Only with capability 118: the Markdown reader's file name, never its path. */
            reader: z
              .object({
                name: z
                  .string()
                  .min(1)
                  .max(255)
                  .refine((value) => !hasControlCharacter(value) && !value.includes("/")),
              })
              .strict()
              .nullable()
              .optional(),
            left: CellCoordinateSchemaZ,
            top: CellCoordinateSchemaZ,
            width: GridCellSchemaZ,
            height: GridCellSchemaZ,
            active: z.boolean(),
          })
          .strict(),
      )
      .max(PANE_STREAM_MAX_LAYOUT_PANES),
  })
  .strict();

export const PaneStreamLayoutSnapshotV1FrameSchemaZ = z
  .object({
    type: z.literal("layout-snapshot"),
    topologyEpoch: z.number().int().nonnegative(),
    layouts: z.array(PaneStreamLayoutFrameSchemaZ).min(1).max(PANE_STREAM_MAX_WINDOWS),
  })
  .strict()
  .superRefine((snapshot, context) => {
    const windows = new Set<string>();
    const panes = new Set<string>();
    let currentWindows = 0;
    for (const [layoutIndex, layout] of snapshot.layouts.entries()) {
      if (layout.semanticWindowId === null) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          message: "Layout authority snapshots require semantic window identities",
          path: ["layouts", layoutIndex, "semanticWindowId"],
        });
      } else if (windows.has(layout.semanticWindowId)) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          message: "Layout authority snapshots require unique windows",
          path: ["layouts", layoutIndex, "semanticWindowId"],
        });
      } else {
        windows.add(layout.semanticWindowId);
      }
      if (layout.currentWindow) currentWindows += 1;
      for (const [paneIndex, pane] of layout.panes.entries()) {
        if (pane.pane === null) {
          context.addIssue({
            code: z.ZodIssueCode.custom,
            message: "Layout authority snapshots require semantic pane identities",
            path: ["layouts", layoutIndex, "panes", paneIndex, "pane"],
          });
        } else if (panes.has(pane.pane)) {
          context.addIssue({
            code: z.ZodIssueCode.custom,
            message: "Layout authority snapshots require unique panes",
            path: ["layouts", layoutIndex, "panes", paneIndex, "pane"],
          });
        } else {
          panes.add(pane.pane);
        }
      }
    }
    if (currentWindows !== 1) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Layout authority snapshots require exactly one current window",
        path: ["layouts"],
      });
    }
  });

/**
 * Atomic v2 grammar: backing layouts and session links share one snapshot.
 */
export const PaneStreamLayoutSnapshotV2FrameSchemaZ =
  PaneStreamLayoutSnapshotV1FrameSchemaZ.safeExtend({
    windowLinks: WindowLinkTopologySchemaZ,
  }).superRefine((snapshot, context) => {
    const backings = new Map(snapshot.layouts.map((layout) => [layout.semanticWindowId, layout]));
    const linkedBackings = new Set<string>();
    for (const [index, link] of snapshot.windowLinks.links.entries()) {
      linkedBackings.add(link.semanticWindowId);
      const backing = backings.get(link.semanticWindowId);
      if (!backing) {
        context.addIssue({
          code: "custom",
          message: "Window links require a known backing layout",
          path: ["windowLinks", "links", index, "semanticWindowId"],
        });
      } else if (link.linkId === snapshot.windowLinks.activeLinkId && !backing.currentWindow) {
        context.addIssue({
          code: "custom",
          message: "The current backing must own the active window link",
          path: ["windowLinks", "activeLinkId"],
        });
      }
    }
    for (const [index, layout] of snapshot.layouts.entries()) {
      if (layout.semanticWindowId !== null && !linkedBackings.has(layout.semanticWindowId)) {
        context.addIssue({
          code: "custom",
          message: "Every backing layout requires a window link",
          path: ["layouts", index, "semanticWindowId"],
        });
      }
    }
  });
export const PaneStreamLayoutSnapshotFrameSchemaZ = PaneStreamLayoutSnapshotV2FrameSchemaZ;
export type PaneStreamLayoutSnapshotV2Frame = z.infer<
  typeof PaneStreamLayoutSnapshotV2FrameSchemaZ
>;

export const PaneStreamFlowFrameSchemaZ = z
  .object({
    type: z.literal("flow"),
    pane: PaneStreamSemanticPaneIdSchemaZ,
    seq: ServerSeqSchemaZ,
    state: z.enum(["paused", "resumed"]),
    reason: z.enum(["backpressure", "requested"]),
  })
  .strict();

/**
 * Capability 119. The session's pane set changed and the stream stays open.
 * `panes` is the stream's whole pane set from now on, with the meaning it has
 * in the ready frame; `removed` and `added` are its difference from the set
 * before. Sent before the `layout-snapshot` of the same epoch, so a layout
 * never names a pane the client has not been told about. A removed pane's
 * delivery has ended; an added pane's `terminal-delivery-ready` and seed
 * follow the snapshot.
 */
export const PaneStreamTopologyFrameSchemaZ = z
  .object({
    type: z.literal("topology"),
    topologyEpoch: z.number().int().nonnegative(),
    panes: PaneSetSchemaZ,
    removed: z.array(PaneStreamSemanticPaneIdSchemaZ).max(PANE_STREAM_MAX_PANES),
    added: z.array(PaneStreamSemanticPaneIdSchemaZ).max(PANE_STREAM_MAX_PANES),
  })
  .strict()
  .superRefine((frame, context) => {
    const panes = new Set(frame.panes);
    const removed = new Set(frame.removed);
    const added = new Set(frame.added);
    if (
      removed.size !== frame.removed.length ||
      added.size !== frame.added.length ||
      frame.added.some((pane) => !panes.has(pane) || removed.has(pane)) ||
      frame.removed.some((pane) => panes.has(pane))
    )
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: "added panes must be in the set, removed panes must not, and neither may repeat",
      });
  });
export type PaneStreamTopologyFrame = z.infer<typeof PaneStreamTopologyFrameSchemaZ>;

export const PaneStreamClosedFrameSchemaZ = z
  .object({
    type: z.literal("closed"),
    pane: PaneStreamSemanticPaneIdSchemaZ,
    seq: ServerSeqSchemaZ,
  })
  .strict();

/** Echoes the client's own input seq — the renderer's latency tap. */
export const PaneStreamInputAckFrameSchemaZ = z
  .object({
    type: z.literal("input-ack"),
    pane: PaneStreamSemanticPaneIdSchemaZ,
    seq: z.number().int().positive().max(PANE_STREAM_MAX_INPUT_SEQUENCE),
  })
  .strict();

export const PaneStreamClockProbeAckFrameSchemaZ = z
  .object({
    type: z.literal("clock-probe-ack"),
    requestId: z.uuid(),
    daemonInstanceId: DaemonInstanceIdentitySchemaZ.shape.instanceId,
    probe: z.number().int().min(1).max(5),
    clientSendMicros: SharedMonotonicMicrosSchemaZ,
    daemonReceiveMicros: SharedMonotonicMicrosSchemaZ,
    daemonSendMicros: SharedMonotonicMicrosSchemaZ,
  })
  .strict();

export const PaneStreamCausalCellProofFrameSchemaZ = z
  .object({ type: z.literal("causal-cell-proof"), proof: CausalCellProofV1SchemaZ })
  .strict();
export const PaneStreamCausalCellFailureFrameSchemaZ = z
  .object({ type: z.literal("causal-cell-failure"), failure: CausalCellFailureV1SchemaZ })
  .strict();

export const PaneStreamTerminalDeliveryReadyFrameSchemaZ = z
  .object({
    type: z.literal("terminal-delivery-ready"),
    pane: PaneStreamSemanticPaneIdSchemaZ,
    negotiation: TerminalDeliveryNegotiationResultSchemaZ,
    /** #978: present only when the daemon accepted the pane's resume cursor. */
    resumed: z
      .object({
        revision: TerminalDeliveryAckSchemaZ.shape.canonicalRevision,
        hash: TerminalDeliveryAckSchemaZ.shape.canonicalStateHash,
      })
      .strict()
      .optional(),
  })
  .strict();
export const PaneStreamTerminalDeliveryEnvelopeFrameSchemaZ = z
  .object({
    type: z.literal("terminal-delivery-envelope"),
    pane: PaneStreamSemanticPaneIdSchemaZ,
    envelope: TerminalDeliveryEnvelopeSchemaZ,
  })
  .strict();
export const PaneStreamTerminalProjectionEnvelopeFrameSchemaZ = z
  .object({
    type: z.literal("terminal-projection-envelope"),
    pane: PaneStreamSemanticPaneIdSchemaZ,
    envelope: TerminalProjectionEnvelopeSchemaZ,
  })
  .strict();
export const PaneStreamTerminalDeliveryChunkFrameSchemaZ = z
  .object({
    type: z.literal("terminal-delivery-chunk"),
    pane: PaneStreamSemanticPaneIdSchemaZ,
    transactionId: z.uuid(),
    index: z.number().int().nonnegative().max(255),
    data: Base64SchemaZ(Math.ceil(TERMINAL_DELIVERY_CHUNK_BYTES / 3) * 4),
  })
  .strict();
export const PaneStreamTerminalDeliveryFaultFrameSchemaZ = z
  .object({
    type: z.literal("terminal-delivery-fault"),
    pane: PaneStreamSemanticPaneIdSchemaZ,
    fault: TerminalDeliveryFaultSchemaZ,
  })
  .strict();
/**
 * Capability 126: one pane's delivery stopped, and the stream stays open. The
 * pane failed to open, is held back after failed recoveries (`why` as in the
 * #872 close), fell too far behind (`backlog`), or its delivery sink failed.
 * The daemon opens the pane again after `retryInMs` (0: at once); a new
 * `terminal-delivery-ready` for the pane ends the fault and its seed follows.
 * Sent only to a client that offered 126; any other client gets today's close.
 */
export const PANE_STREAM_PANE_FAULT_REASONS = [
  "open-failed",
  "held",
  "backlog",
  "sink-failed",
] as const;
export type PaneStreamPaneFaultReason = (typeof PANE_STREAM_PANE_FAULT_REASONS)[number];
/** The longest retry time a fault may name; the daemon's own cap is 30 s. */
export const PANE_STREAM_PANE_FAULT_MAX_RETRY_MS = 600_000;
export const PaneStreamPaneFaultFrameSchemaZ = z
  .object({
    type: z.literal("pane-fault"),
    pane: PaneStreamSemanticPaneIdSchemaZ,
    reason: z.enum(PANE_STREAM_PANE_FAULT_REASONS),
    why: z.enum(["too-large", "failed"]).optional(),
    retryInMs: z.number().int().min(0).max(PANE_STREAM_PANE_FAULT_MAX_RETRY_MS),
  })
  .strict()
  .refine((frame) => (frame.why !== undefined) === (frame.reason === "held"), {
    message: "a hold's why comes with reason held, and only with it",
  });
export type PaneStreamPaneFaultFrame = z.infer<typeof PaneStreamPaneFaultFrameSchemaZ>;
export const PaneStreamTerminalGraphicsFrameSchemaZ = z
  .object({
    type: z.literal("terminal-graphics"),
    pane: PaneStreamSemanticPaneIdSchemaZ,
    state: TerminalGraphicsStateSchemaZ,
  })
  .strict();
export const PaneStreamTerminalGraphicsBlobFrameSchemaZ = z
  .object({
    type: z.literal("terminal-graphics-blob"),
    pane: PaneStreamSemanticPaneIdSchemaZ,
    blob: TerminalGraphicsBlobSchemaZ,
    data: Base64SchemaZ(Math.ceil(TERMINAL_GRAPHICS_BLOB_CHUNK_BYTES / 3) * 4).min(4),
  })
  .strict();
export const PaneStreamTerminalGraphicsLocalFrameSchemaZ = z
  .object({
    type: z.literal("terminal-graphics-local"),
    pane: PaneStreamSemanticPaneIdSchemaZ,
    generation: z.uuid(),
    leaseId: z.uuid(),
    path: z
      .string()
      .min(1)
      .max(4096)
      .refine((path) => path.startsWith("/") && !path.includes("\0")),
    expiresAt: z.number().int().positive().safe(),
    blob: TerminalGraphicsBlobSchemaZ.extend({ offset: z.literal(0) }),
  })
  .strict();

export const PaneStreamSemanticIntentAckFrameSchemaZ = z
  .object({
    type: z.literal("semantic-intent-ack"),
    operationId: z.uuid(),
    outcome: z.discriminatedUnion("status", [
      z
        .object({
          status: z.literal("applied"),
          result: WorkspaceMultiplexerMutationResultSchemaZ.nullable(),
        })
        .strict(),
      z
        .object({
          status: z.literal("rejected"),
          code: z.enum([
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
          ]),
          message: z.string().min(1).max(512),
        })
        .strict(),
    ]),
  })
  .strict();

export const PaneStreamViewportAckFrameSchemaZ = z
  .object({
    type: z.literal("viewport-ack"),
    seq: z.number().int().positive().max(PANE_STREAM_MAX_INPUT_SEQUENCE),
    cols: z.number().int().min(2).max(PANE_STREAM_MAX_GRID_CELLS),
    rows: z.number().int().min(2).max(PANE_STREAM_MAX_GRID_CELLS),
    outcome: z.enum(["ok", "geometry-authority-conflict"]),
    authorityLease: SessionRuntimeAuthorityLeaseSchemaZ,
  })
  .strict()
  .refine((frame) => frame.authorityLease.authority === "geometry", {
    message: "Viewport authority must be a geometry lease.",
    path: ["authorityLease", "authority"],
  });

export const PaneStreamAuthoritySnapshotFrameSchemaZ = z
  .object({
    type: z.literal("authority-snapshot"),
    snapshot: SessionRuntimeAuthoritySnapshotSchemaZ,
  })
  .strict();
export const PaneStreamAuthorityReceiptFrameSchemaZ = z
  .object({
    type: z.literal("authority-receipt"),
    requestId: PaneStreamAuthorityRequestIdSchemaZ,
    authority: SessionRuntimeAuthorityKindSchemaZ,
    status: z.enum(["granted", "released", "rejected"]),
    lease: SessionRuntimeAuthorityLeaseSchemaZ.nullable(),
    snapshot: SessionRuntimeAuthoritySnapshotSchemaZ,
  })
  .strict();

export const PaneStreamErrorFrameCodeSchemaZ = z.enum([
  "redemption-rejected",
  "ticket-expired",
  "live-capacity-exhausted",
  "stream-unavailable",
  "topology-changed",
  "input-rejected",
  "protocol-error",
]);
export type PaneStreamErrorFrameCode = z.infer<typeof PaneStreamErrorFrameCodeSchemaZ>;

export const PaneStreamErrorFrameSchemaZ = z
  .object({
    type: z.literal("error"),
    protocolVersion: z.literal(PANE_STREAM_PROTOCOL_VERSION),
    code: PaneStreamErrorFrameCodeSchemaZ,
    retryable: z.boolean(),
  })
  .strict();

export const PaneStreamServerFrameSchemaZ = z.discriminatedUnion("type", [
  TerminalSurfaceAvailableSchemaZ,
  TerminalSurfacePeerSchemaZ,
  TerminalSurfaceOfferSchemaZ,
  TerminalSurfaceFallbackSchemaZ,
  PaneStreamReadyFrameSchemaZ,
  PaneStreamSeedBatchFrameSchemaZ,
  PaneStreamOutputFrameSchemaZ,
  PaneStreamCursorFrameSchemaZ,
  PaneStreamLayoutFrameSchemaZ,
  PaneStreamLayoutSnapshotFrameSchemaZ,
  PaneStreamTopologyFrameSchemaZ,
  PaneStreamFlowFrameSchemaZ,
  PaneStreamClosedFrameSchemaZ,
  PaneStreamInputAckFrameSchemaZ,
  PaneStreamClockProbeAckFrameSchemaZ,
  PaneStreamCausalCellProofFrameSchemaZ,
  PaneStreamCausalCellFailureFrameSchemaZ,
  PaneStreamTerminalDeliveryReadyFrameSchemaZ,
  PaneStreamTerminalDeliveryEnvelopeFrameSchemaZ,
  PaneStreamTerminalProjectionEnvelopeFrameSchemaZ,
  PaneStreamTerminalDeliveryChunkFrameSchemaZ,
  PaneStreamTerminalDeliveryFaultFrameSchemaZ,
  PaneStreamPaneFaultFrameSchemaZ,
  PaneStreamTerminalGraphicsFrameSchemaZ,
  PaneStreamTerminalGraphicsBlobFrameSchemaZ,
  PaneStreamTerminalGraphicsLocalFrameSchemaZ,
  PaneStreamSemanticIntentAckFrameSchemaZ,
  PaneStreamViewportAckFrameSchemaZ,
  PaneStreamAuthoritySnapshotFrameSchemaZ,
  PaneStreamAuthorityReceiptFrameSchemaZ,
  PaneStreamErrorFrameSchemaZ,
]);
export type PaneStreamServerFrame = z.infer<typeof PaneStreamServerFrameSchemaZ>;
