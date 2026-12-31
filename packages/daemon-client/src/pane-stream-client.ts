import {
  PANE_STREAM_ISSUE_PATH,
  decodeTerminalDeliveryBinaryChunk,
  decodeTerminalGraphicsBinary,
  TERMINAL_DELIVERY_BINARY_CAPABILITY_VERSION,
  TERMINAL_DELIVERY_BINARY_LOCAL_CAPABILITY_VERSION,
  PANE_STREAM_INPUT_BYTES_CAPABILITY_VERSION,
  PANE_STREAM_READER_TOPOLOGY_BUNDLE_CAPABILITY_VERSION,
  PANE_STREAM_TOPOLOGY_IN_PLACE_CAPABILITY_VERSION,
  PaneStreamInputLifetimeSchemaZ,
  type PaneStreamInputLifetime,
  PANE_STREAM_PROTOCOL_VERSION,
  PaneStreamClientFrameSchemaZ,
  PaneStreamIssueMutationRequestSchemaZ,
  PaneStreamIssueReadSchemaZ,
  paneStreamRefusalCode,
  PaneStreamRedeemFrameSchemaZ,
  PaneStreamServerFrameSchemaZ,
  SessionRuntimeTerminalInputSchemaZ,
  sharedMonotonicMicros,
  type PaneStreamIssueDescriptor,
  type PaneStreamLeaseRequest,
  type PaneStreamPaneFaultFrame,
  type PaneStreamServerFrame,
  type SessionRuntimeActivityKind,
  type SessionRuntimeAuthorityKind,
  type SessionRuntimeAuthorityLease,
  type SessionRuntimeAuthoritySnapshot,
  type SessionRuntimePresenceState,
  type SessionRuntimeSemanticIntent,
  type SessionRuntimeTerminalInput,
  type PaneStreamDiagnosticCapability,
  type CausalCellProbeV1,
  type CausalCellProbeRequestV1,
  type CausalCellProofV1,
  type CausalCellFailureV1,
  type SessionRuntimeTerminalInputResult,
  type TerminalReplicaAddress,
  type TerminalDeliveryAck,
  type TerminalDeliveryNack,
  type TerminalDeliveryNegotiationResult,
  type TerminalDeliveryOffer,
  type TerminalDeliveryServerMessage,
  type TerminalDeliveryVisibility,
  type WorkspaceMultiplexerMutationResult,
  type WindowLinkTopology,
  TERMINAL_GRAPHICS_MAX_REQUEST_DIGESTS,
  type TerminalGraphicsBlob,
  type TerminalGraphicsState,
  readIgnoringLaterFields,
} from "@tmux-ide/contracts";
import {
  calibratePaneStreamClocks,
  type PaneStreamClockCalibration,
  type PaneStreamClockCalibrationOutcome,
  type PaneStreamClockCalibrationReason,
  type PaneStreamClockProbeSample,
} from "./pane-stream-clock-calibration.ts";
import { acquireRuntimeResource } from "./runtime-resource-ledger.ts";

type SocketEventType = "open" | "message" | "close" | "error";
type SocketListener = (event: {
  readonly data?: unknown;
  readonly code?: number;
  readonly reason?: string | Uint8Array;
}) => void;
const MAX_PENDING_TERMINAL_INPUTS = 256;

/**
 * Frames that say what there is. The others carry terminal contents, images,
 * input rights or the answer to a command: a field left out there could show a
 * wrong screen or send input to the wrong place, so they stay exact (#1190).
 */
const MAY_HOLD_LATER_FIELDS: ReadonlySet<unknown> = new Set([
  "ready",
  "layout",
  "layout-snapshot",
  "topology",
  "pane-fault",
]);
function mayHoldLaterFields(raw: unknown): boolean {
  return (
    typeof raw === "object" && raw !== null && "type" in raw && MAY_HOLD_LATER_FIELDS.has(raw.type)
  );
}

function sameAuthorityLease(
  left: SessionRuntimeAuthorityLease,
  right: SessionRuntimeAuthorityLease,
): boolean {
  return (
    left.generation === right.generation &&
    left.session === right.session &&
    left.clientId === right.clientId &&
    left.authority === right.authority &&
    left.token === right.token &&
    left.revision === right.revision
  );
}

function performanceNowMicros(): number {
  return Math.floor(performance.now() * 1_000);
}

function scheduleNextEventLoopTurn(callback: () => void): () => void {
  const releaseResource = acquireRuntimeResource("runtime-timer");
  let active = true;
  const handle = setImmediate(() => {
    if (!active) return;
    active = false;
    releaseResource();
    callback();
  });
  handle.unref?.();
  return () => {
    if (!active) return;
    active = false;
    clearImmediate(handle);
    releaseResource();
  };
}

interface RuntimeTimer {
  readonly handle: NodeJS.Timeout;
  release(): void;
}

function createRuntimeTimer(callback: () => void, delayMs: number): RuntimeTimer {
  const releaseResource = acquireRuntimeResource("runtime-timer");
  let active = true;
  const release = (): void => {
    if (!active) return;
    active = false;
    clearTimeout(handle);
    releaseResource();
  };
  const handle = setTimeout(() => {
    if (!active) return;
    active = false;
    releaseResource();
    callback();
  }, delayMs);
  handle.unref?.();
  return { handle, release };
}

export interface PaneStreamClientSocket {
  readonly readyState: number;
  binaryType?: string;
  /** Optional native/socket queue watermark in bytes. */
  readonly bufferedAmount?: number;
  addEventListener(type: SocketEventType, listener: SocketListener): void;
  removeEventListener?(type: SocketEventType, listener: SocketListener): void;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

function readSocketBufferedAmount(socket: PaneStreamClientSocket): number | null {
  try {
    const value = socket.bufferedAmount;
    return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
  } catch {
    return null;
  }
}

function utf8ByteLength(value: string): number {
  let bytes = 0;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (
      code >= 0xd800 &&
      code <= 0xdbff &&
      value.charCodeAt(index + 1) >= 0xdc00 &&
      value.charCodeAt(index + 1) <= 0xdfff
    ) {
      bytes += 4;
      index += 1;
    } else bytes += 3;
  }
  return bytes;
}

export interface PaneStreamInputTransportStageEvent {
  readonly traceId: string;
  readonly operation:
    | "pane-stream-frame-enqueued"
    | "pane-stream-socket-send-return"
    | "pane-stream-next-event-loop-turn"
    | "pane-stream-buffer-before-send"
    | "pane-stream-buffer-after-send"
    | "pane-stream-buffer-next-turn"
    | "pane-stream-buffer-drain-watermark"
    | "pane-stream-observer-returned";
  readonly atMicros: number;
  readonly sharedMicros?: number;
  readonly pane: string;
  readonly sequence: number;
  readonly bufferedAmount?: number;
  readonly frameBytes?: number;
  readonly drained?: boolean;
}

export function classifyPaneStreamInputTransportDelay(
  stages: readonly PaneStreamInputTransportStageEvent[],
  stallThresholdMicros: number,
):
  | "incomplete"
  | "socket-send-return-stall"
  | "client-event-loop-stall"
  | "observer-callback-stall"
  | "no-client-transport-stall" {
  if (!Number.isFinite(stallThresholdMicros) || stallThresholdMicros <= 0)
    throw new TypeError("Input transport stall threshold must be positive");
  const causalStages = stages.filter(
    ({ operation }) =>
      operation === "pane-stream-frame-enqueued" ||
      operation === "pane-stream-socket-send-return" ||
      operation === "pane-stream-next-event-loop-turn" ||
      operation === "pane-stream-observer-returned",
  );
  if (
    (causalStages.length !== 3 && causalStages.length !== 4) ||
    causalStages[0]?.operation !== "pane-stream-frame-enqueued" ||
    causalStages[1]?.operation !== "pane-stream-socket-send-return" ||
    causalStages[2]?.operation !== "pane-stream-next-event-loop-turn"
  )
    return "incomplete";
  const [enqueued, sent, nextTurn] = causalStages;
  const observerReturned = causalStages[3];
  if (
    !enqueued ||
    !sent ||
    !nextTurn ||
    enqueued.traceId !== sent.traceId ||
    sent.traceId !== nextTurn.traceId ||
    enqueued.pane !== sent.pane ||
    sent.pane !== nextTurn.pane ||
    enqueued.sequence !== sent.sequence ||
    sent.sequence !== nextTurn.sequence ||
    (observerReturned !== undefined &&
      (observerReturned.operation !== "pane-stream-observer-returned" ||
        observerReturned.traceId !== nextTurn.traceId ||
        observerReturned.pane !== nextTurn.pane ||
        observerReturned.sequence !== nextTurn.sequence ||
        observerReturned.atMicros < nextTurn.atMicros)) ||
    sent.atMicros < enqueued.atMicros ||
    nextTurn.atMicros < sent.atMicros
  )
    return "incomplete";
  if (sent.atMicros - enqueued.atMicros >= stallThresholdMicros) return "socket-send-return-stall";
  if (nextTurn.atMicros - sent.atMicros >= stallThresholdMicros) return "client-event-loop-stall";
  if (observerReturned && observerReturned.atMicros - nextTurn.atMicros >= stallThresholdMicros)
    return "observer-callback-stall";
  return "no-client-transport-stall";
}

export type PaneStreamClientSocketFactory = (
  descriptor: PaneStreamIssueDescriptor,
  headers: Readonly<Record<string, string>>,
) => PaneStreamClientSocket;

export interface OpenPaneStreamClientOptions {
  readonly baseUrl: string;
  readonly ownerToken: string;
  readonly daemonInstanceId: string;
  readonly origin: string;
  readonly hostClientId: string;
  readonly requestId: string;
  readonly stream: PaneStreamLeaseRequest & { readonly terminalDelivery: TerminalDeliveryOffer };
  readonly createSocket: PaneStreamClientSocketFactory;
  /**
   * Acquire input authority before reporting the stream ready. Defaults to
   * true for direct/legacy consumers. Read-only shells may opt out and acquire
   * authority lazily on their first mutation.
   */
  readonly requestInitialInputAuthority?: boolean;
  readonly diagnosticCapabilities?: readonly PaneStreamDiagnosticCapability[];
  /** Cancels capability issuance before a physical socket exists. */
  readonly signal?: AbortSignal;
  readonly fetch?: typeof fetch;
  readonly onNegotiated: (pane: string, negotiation: TerminalDeliveryNegotiationResult) => void;
  readonly onTerminalDelivery: (
    pane: string,
    message: TerminalDeliveryServerMessage,
  ) => void | { readonly consumedOwnedChunk: true };
  /** Diagnostic-only arrival edge, sampled before JSON decode/validation work. */
  readonly onTerminalFrameArrival?: (event: {
    readonly pane: string;
    readonly traceId: string;
    readonly atMicros: number;
    readonly sharedMicros?: number;
  }) => void;
  /** Diagnostic-only outbound edges for one trace-correlated input frame. */
  readonly onInputTransportStage?: (event: PaneStreamInputTransportStageEvent) => void;
  /** Test seams are consulted only when `onInputTransportStage` is installed. */
  readonly diagnosticNowMicros?: () => number;
  /** Read only while clock-bounds-v1 is negotiated. */
  readonly diagnosticSharedNowMicros?: () => number;
  readonly diagnosticClockProbeCount?: number;
  readonly onClockCalibration?: (calibration: PaneStreamClockCalibration | null) => void;
  readonly onClockCalibrationOutcome?: (outcome: PaneStreamClockCalibrationOutcome) => void;
  readonly diagnosticNextTurn?: (callback: () => void) => () => void;
  readonly onLayout?: (frame: Extract<PaneStreamServerFrame, { type: "layout" }>) => void;
  /** Kitty graphics state; only sent when the offer carried the graphics capability. */
  readonly onTerminalGraphics?: (pane: string, state: TerminalGraphicsState) => void;
  /** One chunk of requested image bytes (`blob.offset` into `blob.total`). */
  readonly onTerminalGraphicsBlob?: (
    pane: string,
    blob: TerminalGraphicsBlob,
    bytes: Uint8Array,
  ) => void;
  readonly onLayoutSnapshot?: (
    frame: Extract<PaneStreamServerFrame, { type: "layout-snapshot" }>,
  ) => void;
  /**
   * Capability 119 (#723): the stream's pane set changed in place. Offer 119
   * in `stream.terminalDelivery.protocolVersions` only together with this
   * handler; without it a `topology` frame fails the stream. The frame was
   * checked against the live pane set. A removed pane gets no further frames;
   * an added pane's `onNegotiated` and deliveries follow the next layout.
   */
  readonly onTopology?: (frame: Extract<PaneStreamServerFrame, { type: "topology" }>) => void;
  /**
   * Capability 126 (#976): one pane's delivery stopped and the stream stays
   * open. Offer 126 only together with this handler; without it the frame
   * fails the stream. The pane's next `onNegotiated` starts its new delivery.
   */
  readonly onPaneFault?: (frame: PaneStreamPaneFaultFrame) => void;
  readonly onInputAck?: (event: {
    readonly pane: string;
    readonly sequence: number;
    readonly traceId?: string;
    readonly sharedMicros?: number;
  }) => void;
  readonly onCausalCellProof?: (proof: CausalCellProofV1) => void;
  readonly onCausalCellFailure?: (failure: CausalCellFailureV1) => void;
  readonly onAuthoritySnapshot?: (snapshot: SessionRuntimeAuthoritySnapshot) => void;
  readonly onFault?: (error: Error) => void;
  readonly onConnectionDiagnostic?: (
    phase:
      | "issue-start"
      | "issue-response"
      | "socket-created"
      | "socket-open"
      | "ready-frame"
      | "clock-calibration",
    details: Readonly<Record<string, unknown>>,
  ) => void;
}

export type ConnectIssuedPaneStreamRuntimeClientOptions = Pick<
  OpenPaneStreamClientOptions,
  | "signal"
  | "createSocket"
  | "requestInitialInputAuthority"
  | "origin"
  | "hostClientId"
  | "onNegotiated"
  | "onTerminalDelivery"
  | "onTerminalFrameArrival"
  | "onInputTransportStage"
  | "diagnosticNowMicros"
  | "diagnosticSharedNowMicros"
  | "diagnosticClockProbeCount"
  | "onClockCalibration"
  | "onClockCalibrationOutcome"
  | "diagnosticNextTurn"
  | "onLayout"
  | "onTerminalGraphics"
  | "onTerminalGraphicsBlob"
  | "onLayoutSnapshot"
  | "onTopology"
  | "onPaneFault"
  | "onInputAck"
  | "onCausalCellProof"
  | "onCausalCellFailure"
  | "diagnosticCapabilities"
  | "onAuthoritySnapshot"
  | "onFault"
  | "onConnectionDiagnostic"
  | "stream"
>;

export interface PaneStreamRuntimeClient {
  readonly daemonInstanceId: string;
  readonly requestId: string;
  readonly effectiveViewerMode: PaneStreamIssueDescriptor["effectiveViewerMode"];
  readonly authoritySnapshot: SessionRuntimeAuthoritySnapshot | null;
  readonly connectionClientId: string | null;
  readonly supportsInputLifetime?: boolean;
  readonly supportsInputBytes?: boolean;
  ownsConnectionAuthority(authority: SessionRuntimeAuthorityKind): boolean;
  connectionAuthorityClientId(authority: SessionRuntimeAuthorityKind): string | null;
  setPresence(state: SessionRuntimePresenceState): void;
  noteActivity(activity: SessionRuntimeActivityKind): void;
  requestAuthority(
    authority: SessionRuntimeAuthorityKind,
  ): Promise<SessionRuntimeAuthorityLease | null>;
  releaseAuthority(
    authority: SessionRuntimeAuthorityKind,
  ): Promise<SessionRuntimeAuthoritySnapshot>;
  sendTerminalInput(
    target: TerminalReplicaAddress,
    input: SessionRuntimeTerminalInput,
    performanceTraceId?: string,
    causalProbe?: CausalCellProbeRequestV1,
    expectedLifetime?: PaneStreamInputLifetime,
  ): Promise<SessionRuntimeTerminalInputResult>;
  sendText(pane: string, text: string, performanceTraceId?: string): void;
  sendKey(pane: string, key: string, performanceTraceId?: string): void;
  fitViewport(
    cols: number,
    rows: number,
    semanticWindowId?: string,
  ): Promise<"ok" | "geometry-authority-conflict">;
  ack(ack: TerminalDeliveryAck): void;
  nack(nack: TerminalDeliveryNack): void;
  setVisibility(
    address: {
      workspaceName: string;
      pane: string;
      generation: string;
      incarnation: string;
      deliveryNonce: string;
    },
    visibility: TerminalDeliveryVisibility,
  ): void;
  submitIntent(
    operationId: string,
    intent: SessionRuntimeSemanticIntent,
  ): Promise<WorkspaceMultiplexerMutationResult | null>;
  /** Pull image bytes announced in graphics state; the daemon sends each once per request. */
  requestTerminalGraphics(pane: string, digests: readonly string[]): void;
  /** Renderer cell size in device pixels; only after state carried `cellPixels`. */
  setTerminalCellPixels(
    width: number,
    height: number,
    precise?: { width: number; height: number },
  ): void;
  close(): void;
}

export class PaneStreamOperationError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "PaneStreamOperationError";
  }
}

export async function openPaneStreamRuntimeClient(
  options: OpenPaneStreamClientOptions,
): Promise<PaneStreamRuntimeClient> {
  options.onConnectionDiagnostic?.("issue-start", { requestId: options.requestId });
  const request = options.fetch ?? fetch;
  const mutation = PaneStreamIssueMutationRequestSchemaZ.parse({
    requestId: options.requestId,
    expectedDaemonInstanceId: options.daemonInstanceId,
    stream: options.stream,
  });
  const response = await request(new URL(PANE_STREAM_ISSUE_PATH, options.baseUrl), {
    method: "POST",
    headers: {
      Authorization: `Bearer ${options.ownerToken}`,
      "Content-Type": "application/json",
      Origin: options.origin,
      "X-Tmux-Ide-Request-Id": options.requestId,
      "X-Tmux-Ide-Expected-Daemon-Instance-Id": options.daemonInstanceId,
      "X-Tmux-Ide-Host-Client-Id": options.hostClientId,
    },
    body: JSON.stringify(mutation),
    redirect: "error",
    cache: "no-store",
    signal: options.signal,
  });
  const issued = PaneStreamIssueReadSchemaZ.parse(await response.json());
  options.onConnectionDiagnostic?.("issue-response", {
    requestId: options.requestId,
    status: issued.status,
    code: paneStreamRefusalCode(issued),
  });
  if (issued.status === "error") throw new Error(issued.error.reason);
  if (
    issued.descriptor.daemonInstanceId !== options.daemonInstanceId ||
    issued.descriptor.requestId !== options.requestId
  ) {
    throw new Error("Pane-stream issue returned another daemon generation");
  }
  return await connectIssuedPaneStreamRuntimeClient(options, issued.descriptor);
}

export async function connectIssuedPaneStreamRuntimeClient(
  options: ConnectIssuedPaneStreamRuntimeClientOptions,
  descriptor: PaneStreamIssueDescriptor,
): Promise<PaneStreamRuntimeClient> {
  const socket = options.createSocket(descriptor, {
    Origin: options.origin,
    "X-Tmux-Ide-Host-Client-Id": options.hostClientId,
    "X-Tmux-Ide-Request-Id": descriptor.requestId,
  });
  socket.binaryType = "arraybuffer";
  options.onConnectionDiagnostic?.("socket-created", { requestId: descriptor.requestId });
  const releaseSocketResource = acquireRuntimeResource("pane-stream-socket");
  const releaseSocketListenerResources = acquireRuntimeResource("socket-listener", 3);
  const releaseErrorListenerResource = acquireRuntimeResource("socket-listener");
  let releaseCloseWatchResource: (() => void) | null = null;
  let pendingDiagnosticTurns: Set<() => void> | null = null;
  const cancelDiagnosticTurns = (): void => {
    if (!pendingDiagnosticTurns) return;
    for (const cancel of pendingDiagnosticTurns) {
      try {
        cancel();
      } catch {
        // Diagnostics cannot alter connection teardown.
      }
    }
    pendingDiagnosticTurns.clear();
    pendingDiagnosticTurns = null;
  };
  let closed = false;
  let verified = false;
  const binaryPanes = new Set<string>();
  // The stream's pane set. It starts as the issued one and changes only by a
  // `topology` frame from a daemon that confirmed capability 119 (#723).
  let livePanes: readonly string[] = [...descriptor.panes];
  let topologyInPlace = false;
  const binaryGraphicsPanes = new Set<string>();
  const offeredBinary = options.stream.terminalDelivery.protocolVersions.some(
    (version) =>
      version === TERMINAL_DELIVERY_BINARY_CAPABILITY_VERSION ||
      version === TERMINAL_DELIVERY_BINARY_LOCAL_CAPABILITY_VERSION,
  );
  let layoutTopologyEpoch = -1;
  let windowLinks: WindowLinkTopology | null = null;
  let resolveReady!: (client: PaneStreamRuntimeClient) => void;
  let rejectReady!: (error: Error) => void;
  const ready = new Promise<PaneStreamRuntimeClient>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });
  // The transport can fail synchronously before its caller has received and
  // started awaiting this promise. Keep the rejection observed during that
  // ownership hand-off; returning `ready` still preserves the exact failure.
  void ready.catch(() => undefined);
  const readyTimer = createRuntimeTimer(
    () => fail("Pane-stream runtime handshake timed out"),
    2_000,
  );
  const clearReadyTimer = (): void => readyTimer.release();

  let listenersAttached = false;
  let abortListenerAttached = false;
  let socketCloseRequested = false;
  const detachAbortListener = (): void => {
    if (!abortListenerAttached) return;
    abortListenerAttached = false;
    options.signal?.removeEventListener("abort", onAbort);
  };
  const dropErrorListener = (): void => {
    socket.removeEventListener?.("error", onError);
    socket.removeEventListener?.("close", dropErrorListener);
    releaseErrorListenerResource();
    releaseCloseWatchResource?.();
  };
  // The 'error' listener (inert once `closed`) stays until the socket reports
  // 'close'. A `ws` socket closed while still connecting emits 'error' after
  // close(), and an 'error' with no listener is an uncaught exception (#868).
  const detachSocketListeners = (socketClosed = false): void => {
    if (!listenersAttached) return;
    listenersAttached = false;
    socket.removeEventListener?.("open", onOpen);
    socket.removeEventListener?.("message", onMessage);
    socket.removeEventListener?.("close", onClose);
    releaseSocketListenerResources();
    if (socketClosed) {
      dropErrorListener();
      return;
    }
    releaseCloseWatchResource = acquireRuntimeResource("socket-listener");
    socket.addEventListener("close", dropErrorListener);
  };
  const closeSocketOnce = (code: number, reason: string): void => {
    if (socketCloseRequested) return;
    socketCloseRequested = true;
    releaseSocketResource();
    socket.close(code, reason);
  };

  const fail = (failure: string | Error): void => {
    if (closed) return;
    closed = true;
    const error = failure instanceof Error ? failure : new Error(failure);
    clearReadyTimer();
    cancelDiagnosticTurns();
    detachAbortListener();
    detachSocketListeners();
    rejectPending(error);
    rejectReady(error);
    options.onFault?.(error);
    closeSocketOnce(1008, "protocol-error");
  };
  const send = (
    frame: unknown,
    measureBuffer = false,
  ): {
    readonly before: number | null;
    readonly after: number | null;
    readonly frameBytes: number;
  } | null => {
    if (closed || socket.readyState !== 1) throw new Error("Pane-stream runtime client is closed");
    const serialized = JSON.stringify(PaneStreamClientFrameSchemaZ.parse(frame));
    const before = measureBuffer ? readSocketBufferedAmount(socket) : null;
    socket.send(serialized);
    if (!measureBuffer) return null;
    return {
      before,
      after: readSocketBufferedAmount(socket),
      frameBytes: utf8ByteLength(serialized),
    };
  };
  const clockCalibrationEnabled =
    options.diagnosticCapabilities?.includes("clock-bounds-v1") === true &&
    options.onClockCalibration !== undefined;
  const diagnosticSharedRawMicros = clockCalibrationEnabled
    ? (options.diagnosticSharedNowMicros ?? sharedMonotonicMicros)
    : undefined;
  let diagnosticSharedOriginMicros: number | undefined;
  const diagnosticSharedNowMicros = diagnosticSharedRawMicros
    ? () => {
        const raw = diagnosticSharedRawMicros();
        diagnosticSharedOriginMicros ??= raw;
        const elapsed = raw - diagnosticSharedOriginMicros;
        if (!Number.isSafeInteger(elapsed) || elapsed < 0)
          throw new Error("Client shared monotonic clock regressed");
        return elapsed;
      }
    : undefined;
  const clockProbeCount = clockCalibrationEnabled ? (options.diagnosticClockProbeCount ?? 5) : 0;
  if (
    clockCalibrationEnabled &&
    (!Number.isInteger(clockProbeCount) || clockProbeCount < 1 || clockProbeCount > 5)
  )
    throw new TypeError("Pane-stream clock probe count must be in [1, 5]");
  const clockSamples: PaneStreamClockProbeSample[] = [];
  let pendingClockProbe:
    | {
        readonly probe: number;
        readonly clientSendMicros: number;
        readonly timer: RuntimeTimer;
      }
    | undefined;
  let finishClockCalibration: (() => void) | undefined;
  let clockCalibrationSettled = false;
  let attemptedClockProbes = 0;
  let receivedClockProbes = 0;
  let validClockProbes = 0;
  const publishClockCalibration = (calibration: PaneStreamClockCalibration | null): void => {
    try {
      options.onClockCalibration?.(calibration);
    } catch {
      // Diagnostics cannot alter authenticated stream readiness.
    }
  };
  const completeClockCalibration = (
    calibration: PaneStreamClockCalibration | null,
    reason: PaneStreamClockCalibrationReason,
    settleReadiness = true,
  ): void => {
    if (clockCalibrationSettled) return;
    clockCalibrationSettled = true;
    pendingClockProbe?.timer.release();
    pendingClockProbe = undefined;
    const outcome: PaneStreamClockCalibrationOutcome = Object.freeze({
      version: 1,
      requestId: descriptor.requestId,
      daemonInstanceId: descriptor.daemonInstanceId,
      reason,
      attemptedProbes: attemptedClockProbes,
      receivedProbes: receivedClockProbes,
      validProbes: validClockProbes,
      selectedProbes: calibration ? 1 : 0,
      selectedProbe: calibration?.probe ?? null,
    });
    publishClockCalibration(calibration);
    try {
      options.onClockCalibrationOutcome?.(outcome);
    } catch {
      // Diagnostics cannot alter authenticated stream readiness.
    }
    try {
      options.onConnectionDiagnostic?.("clock-calibration", {
        version: outcome.version,
        requestId: outcome.requestId,
        daemonInstanceId: outcome.daemonInstanceId,
        reason: outcome.reason,
        attemptedProbes: outcome.attemptedProbes,
        receivedProbes: outcome.receivedProbes,
        validProbes: outcome.validProbes,
        selectedProbes: outcome.selectedProbes,
        selectedProbe: outcome.selectedProbe,
      });
    } catch {
      // Diagnostics cannot alter authenticated stream readiness.
    }
    const finish = finishClockCalibration;
    finishClockCalibration = undefined;
    if (settleReadiness) finish?.();
  };
  const sendClockProbe = (probe: number): void => {
    attemptedClockProbes += 1;
    if (!diagnosticSharedNowMicros) return completeClockCalibration(null, "clock-unavailable");
    let clientSendMicros: number;
    try {
      clientSendMicros = diagnosticSharedNowMicros();
    } catch {
      completeClockCalibration(null, "clock-unavailable");
      return;
    }
    const timer = createRuntimeTimer(() => {
      const retained = calibratePaneStreamClocks(
        descriptor.requestId,
        descriptor.daemonInstanceId,
        clockSamples,
      );
      completeClockCalibration(
        retained,
        retained ? "timeout-retained-sample" : "timeout-no-sample",
      );
    }, 1_000);
    pendingClockProbe = { probe, clientSendMicros, timer };
    try {
      send({
        type: "clock-probe",
        requestId: descriptor.requestId,
        probe,
        clientSendMicros,
      });
    } catch {
      completeClockCalibration(null, "send-failed");
    }
  };
  const calibrateBeforeReady = (done: () => void): void => {
    if (!clockCalibrationEnabled) return done();
    finishClockCalibration = done;
    sendClockProbe(1);
  };
  const inputSequences = new Map<string, number>();
  const negotiatedDeliveries = new Map<
    string,
    { readonly generation: string; readonly deliveryNonce: string }
  >();
  const pendingInputs = new Map<
    string,
    {
      readonly pane: string;
      readonly sequence: number;
      readonly traceId?: string;
      resolve(result: SessionRuntimeTerminalInputResult): void;
      reject(error: Error): void;
      timer: RuntimeTimer;
    }
  >();
  let authoritySnapshot: SessionRuntimeAuthoritySnapshot | null = null;
  let connectionClientId: string | null = null;
  let authorityRuntimeSession: string | null = null;
  // Authority ownership is global to the authenticated client, but explicit
  // authority admission is scoped to this pane-stream connection. A fresh
  // socket must not infer that it has completed the request handshake merely
  // because its ready snapshot names the same host client as owner.
  const connectionAuthorityGrants = new Map<
    SessionRuntimeAuthorityKind,
    SessionRuntimeAuthorityLease
  >();
  const connectionAuthorityRequests = new Map<
    SessionRuntimeAuthorityKind,
    Promise<SessionRuntimeAuthorityLease | null>
  >();
  const connectionAuthorityReleases = new Map<
    SessionRuntimeAuthorityKind,
    Promise<SessionRuntimeAuthoritySnapshot>
  >();
  const pendingAuthorities = new Map<
    string,
    {
      authority: SessionRuntimeAuthorityKind;
      action: "request" | "release";
      resolve(
        lease: SessionRuntimeAuthorityLease | null,
        snapshot: SessionRuntimeAuthoritySnapshot,
      ): void;
      reject(error: Error): void;
      timer: RuntimeTimer;
    }
  >();
  const retiredAuthorities = new Map<
    string,
    { readonly authority: SessionRuntimeAuthorityKind; readonly action: "request" | "release" }
  >();
  const retireAuthorityRequest = (
    requestId: string,
    authority: SessionRuntimeAuthorityKind,
    action: "request" | "release",
  ): void => {
    retiredAuthorities.set(requestId, { authority, action });
    if (retiredAuthorities.size > 16)
      retiredAuthorities.delete(retiredAuthorities.keys().next().value!);
  };
  let viewportSequence = 0;
  const pendingViewports = new Map<
    number,
    {
      cols: number;
      rows: number;
      lease: SessionRuntimeAuthorityLease;
      resolve(result: "ok" | "geometry-authority-conflict"): void;
      reject(error: Error): void;
      timer: RuntimeTimer;
    }
  >();
  const pendingIntents = new Map<
    string,
    {
      resolve(result: WorkspaceMultiplexerMutationResult | null): void;
      reject(error: Error): void;
      timer: RuntimeTimer;
    }
  >();
  const rejectPending = (error: Error): void => {
    connectionAuthorityGrants.clear();
    connectionAuthorityRequests.clear();
    connectionAuthorityReleases.clear();
    retiredAuthorities.clear();
    if (!clockCalibrationSettled && (pendingClockProbe || finishClockCalibration))
      completeClockCalibration(null, "connection-closed", false);
    for (const pending of pendingInputs.values()) {
      pending.timer.release();
      pending.reject(error);
    }
    pendingInputs.clear();
    for (const pending of pendingViewports.values()) {
      pending.timer.release();
      pending.reject(error);
    }
    pendingViewports.clear();
    for (const pending of pendingIntents.values()) {
      pending.timer.release();
      pending.reject(error);
    }
    pendingIntents.clear();
    for (const pending of pendingAuthorities.values()) {
      pending.timer.release();
      pending.reject(error);
    }
    pendingAuthorities.clear();
  };
  const retirePendingInputsForAuthorityLoss = (): void => {
    for (const pending of pendingInputs.values()) {
      pending.timer.release();
      pending.resolve("authority-lost");
    }
    pendingInputs.clear();
  };
  const acceptAuthoritySnapshotIdentity = (snapshot: SessionRuntimeAuthoritySnapshot): boolean => {
    if (snapshot.generation !== descriptor.daemonInstanceId) return false;
    if (authorityRuntimeSession === null) authorityRuntimeSession = snapshot.session;
    return snapshot.session === authorityRuntimeSession;
  };
  const sameAuthoritySnapshot = (
    left: SessionRuntimeAuthoritySnapshot,
    right: SessionRuntimeAuthoritySnapshot,
  ): boolean =>
    left.generation === right.generation &&
    left.session === right.session &&
    left.revision === right.revision &&
    left.nativeGeometryYieldUntilMs === right.nativeGeometryYieldUntilMs &&
    left.owners.input === right.owners.input &&
    left.owners.focus === right.owners.focus &&
    left.owners.geometry === right.owners.geometry &&
    left.clients.length === right.clients.length &&
    left.clients.every((client, index) => {
      const peer = right.clients[index];
      return (
        peer !== undefined &&
        client.clientId === peer.clientId &&
        client.surface === peer.surface &&
        client.state === peer.state &&
        client.connectedRevision === peer.connectedRevision &&
        client.activityRevision === peer.activityRevision
      );
    });
  const applyAuthoritySnapshot = (snapshot: SessionRuntimeAuthoritySnapshot): boolean => {
    if (!acceptAuthoritySnapshotIdentity(snapshot)) {
      fail("Pane-stream authority snapshot belonged to another runtime session");
      return false;
    }
    if (authoritySnapshot && snapshot.revision < authoritySnapshot.revision) {
      fail("Pane-stream authority snapshot revision regressed");
      return false;
    }
    if (
      authoritySnapshot &&
      snapshot.revision === authoritySnapshot.revision &&
      !sameAuthoritySnapshot(snapshot, authoritySnapshot)
    ) {
      fail("Pane-stream authority snapshot changed without advancing its revision");
      return false;
    }
    if (authoritySnapshot && sameAuthoritySnapshot(snapshot, authoritySnapshot)) return true;
    const ownedInput = authoritySnapshot?.owners.input === options.hostClientId;
    authoritySnapshot = snapshot;
    if (snapshot.owners.input !== options.hostClientId) connectionAuthorityGrants.delete("input");
    if (snapshot.owners.focus !== options.hostClientId) connectionAuthorityGrants.delete("focus");
    if (snapshot.owners.geometry !== options.hostClientId)
      connectionAuthorityGrants.delete("geometry");
    if (ownedInput && snapshot.owners.input !== options.hostClientId) {
      retirePendingInputsForAuthorityLoss();
    }
    options.onAuthoritySnapshot?.(snapshot);
    return true;
  };
  const authorityReceiptMatchesAction = (
    action: "request" | "release",
    frame: Extract<PaneStreamServerFrame, { type: "authority-receipt" }>,
  ): boolean => {
    if (!acceptAuthoritySnapshotIdentity(frame.snapshot)) return false;
    if (action === "release") return frame.status === "released" && frame.lease === null;
    if (frame.status === "rejected") return frame.lease === null;
    if (frame.status !== "granted" || frame.lease === null) return false;
    return (
      frame.lease.generation === descriptor.daemonInstanceId &&
      frame.lease.session === authorityRuntimeSession &&
      frame.lease.clientId === options.hostClientId &&
      frame.lease.authority === frame.authority &&
      frame.lease.revision <= frame.snapshot.revision &&
      frame.snapshot.owners[frame.authority] === options.hostClientId
    );
  };
  const requestAuthorityOnce = (
    authority: SessionRuntimeAuthorityKind,
  ): Promise<SessionRuntimeAuthorityLease | null> => {
    const requestId = crypto.randomUUID();
    return new Promise((resolve, reject) => {
      const timer = createRuntimeTimer(() => {
        pendingAuthorities.delete(requestId);
        retireAuthorityRequest(requestId, authority, "request");
        reject(
          new PaneStreamOperationError("operation-timeout", `${authority} authority timed out`),
        );
      }, 2_000);
      pendingAuthorities.set(requestId, {
        authority,
        action: "request",
        resolve: (lease) => resolve(lease),
        reject,
        timer,
      });
      try {
        send({
          type: "authority-request",
          generation: descriptor.daemonInstanceId,
          requestId,
          authority,
        });
      } catch (error) {
        timer.release();
        pendingAuthorities.delete(requestId);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  };
  const requestAuthority = (
    authority: SessionRuntimeAuthorityKind,
  ): Promise<SessionRuntimeAuthorityLease | null> => {
    const releasing = connectionAuthorityReleases.get(authority);
    if (releasing)
      return releasing.then(
        () => requestAuthority(authority),
        (error: unknown) => {
          // A timed-out/rejected release has still invalidated the local
          // lease. A live socket can recover only through a fresh request;
          // transport closure remains terminal and must not emit again.
          if (closed) throw error;
          return requestAuthority(authority);
        },
      );
    const granted = connectionAuthorityGrants.get(authority);
    if (granted) return Promise.resolve(granted);
    const existing = connectionAuthorityRequests.get(authority);
    if (existing) return existing;
    const request = requestAuthorityOnce(authority).finally(() => {
      if (connectionAuthorityRequests.get(authority) === request)
        connectionAuthorityRequests.delete(authority);
    });
    connectionAuthorityRequests.set(authority, request);
    return request;
  };
  const releaseAuthorityOnce = (
    authority: SessionRuntimeAuthorityKind,
  ): Promise<SessionRuntimeAuthoritySnapshot> => {
    const requestId = crypto.randomUUID();
    return new Promise((resolve, reject) => {
      const timer = createRuntimeTimer(() => {
        pendingAuthorities.delete(requestId);
        retireAuthorityRequest(requestId, authority, "release");
        reject(new PaneStreamOperationError("operation-timeout", `${authority} release timed out`));
      }, 2_000);
      pendingAuthorities.set(requestId, {
        authority,
        action: "release",
        resolve: (_lease, snapshot) => resolve(snapshot),
        reject,
        timer,
      });
      try {
        send({
          type: "authority-release",
          generation: descriptor.daemonInstanceId,
          requestId,
          authority,
        });
      } catch (error) {
        timer.release();
        pendingAuthorities.delete(requestId);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  };
  const releaseAuthority = (
    authority: SessionRuntimeAuthorityKind,
  ): Promise<SessionRuntimeAuthoritySnapshot> => {
    const existing = connectionAuthorityReleases.get(authority);
    if (existing) return existing;
    // A release is authoritative from initiation: no caller on this socket may
    // reuse the prior lease while its ACK is pending. A reclaim queues behind
    // this operation and must complete a fresh connection-local handshake.
    connectionAuthorityGrants.delete(authority);
    const requesting = connectionAuthorityRequests.get(authority);
    const settledRequest = requesting
      ? requesting.then(
          () => undefined,
          () => undefined,
        )
      : Promise.resolve();
    const release = settledRequest
      .then(() => {
        if (closed)
          throw new PaneStreamOperationError(
            "connection-closed",
            `${authority} release cannot use a closed pane stream`,
          );
        connectionAuthorityGrants.delete(authority);
        return releaseAuthorityOnce(authority);
      })
      .finally(() => {
        if (connectionAuthorityReleases.get(authority) === release)
          connectionAuthorityReleases.delete(authority);
      });
    connectionAuthorityReleases.set(authority, release);
    return release;
  };
  let supportsInputLifetime = false;
  let supportsInputBytes = false;
  const sendTerminalInput = (
    target: TerminalReplicaAddress,
    rawInput: SessionRuntimeTerminalInput,
    performanceTraceId?: string,
    causalProbeRequest?: CausalCellProbeRequestV1,
    expectedLifetime?: PaneStreamInputLifetime,
  ): Promise<SessionRuntimeTerminalInputResult> => {
    if (expectedLifetime && !supportsInputLifetime)
      return Promise.reject(new Error("Input lifetime capability unavailable"));
    const lifetime =
      expectedLifetime === undefined
        ? undefined
        : PaneStreamInputLifetimeSchemaZ.parse(expectedLifetime);
    const input = SessionRuntimeTerminalInputSchemaZ.parse(rawInput);
    if (input.kind === "bytes" && !supportsInputBytes)
      return Promise.reject(new Error("Byte input capability unavailable"));
    const pane = target.semanticPaneId;
    if (!livePanes.includes(pane)) {
      return Promise.reject(
        new PaneStreamOperationError("invalid-pane", "Terminal input target is outside the lease"),
      );
    }
    if (target.workspaceName !== options.stream.workspaceName) {
      return Promise.reject(
        new PaneStreamOperationError(
          "invalid-workspace",
          "Terminal input target belongs to another workspace",
        ),
      );
    }
    if (
      descriptor.effectiveViewerMode !== "interactive" ||
      authoritySnapshot?.owners.input !== options.hostClientId
    ) {
      return Promise.resolve("authority-lost");
    }
    if (pendingInputs.size >= MAX_PENDING_TERMINAL_INPUTS) {
      return Promise.reject(
        new PaneStreamOperationError(
          "input-queue-full",
          "Terminal input acknowledgement queue is full",
        ),
      );
    }
    const sequence = (inputSequences.get(pane) ?? 0) + 1;
    let causalProbe: CausalCellProbeV1 | undefined;
    if (causalProbeRequest) {
      if (causalProbeRequest.semanticPaneId !== pane) {
        return Promise.reject(
          new PaneStreamOperationError("invalid-pane", "Causal-cell probe target did not match"),
        );
      }
      if (!options.diagnosticCapabilities?.includes("causal-cell-v1")) {
        return Promise.reject(
          new PaneStreamOperationError(
            "capability-unavailable",
            "Causal-cell input requires a negotiated diagnostic capability",
          ),
        );
      }
      const delivery = negotiatedDeliveries.get(pane);
      if (!delivery || delivery.generation !== causalProbeRequest.generation) {
        return Promise.reject(
          new PaneStreamOperationError(
            "delivery-unavailable",
            "Causal-cell input requires the current negotiated terminal delivery",
          ),
        );
      }
      causalProbe = {
        ...causalProbeRequest,
        clientId: options.hostClientId,
        transportNonce: descriptor.requestId,
        deliveryNonce: delivery.deliveryNonce,
        inputSequence: sequence,
      };
    }
    const pendingKey = `${pane}\0${sequence}`;
    return new Promise((resolve, reject) => {
      const timer = createRuntimeTimer(() => {
        pendingInputs.delete(pendingKey);
        reject(new PaneStreamOperationError("operation-timeout", "Terminal input ack timed out"));
      }, 2_000);
      pendingInputs.set(pendingKey, {
        pane,
        sequence,
        ...(performanceTraceId ? { traceId: performanceTraceId } : {}),
        resolve,
        reject,
        timer,
      });
      try {
        const transportStage = performanceTraceId ? options.onInputTransportStage : undefined;
        const diagnosticNowMicros = transportStage
          ? (options.diagnosticNowMicros ?? performanceNowMicros)
          : undefined;
        let enqueuedAtMicros: number | null = null;
        if (diagnosticNowMicros) {
          try {
            enqueuedAtMicros = diagnosticNowMicros();
          } catch {
            // Diagnostics cannot alter input transport truth.
          }
        }
        const bufferMeasurement = send(
          {
            type: "input",
            ...input,
            pane,
            seq: sequence,
            ...(performanceTraceId ? { performanceTraceId } : {}),
            ...(causalProbe ? { causalProbe } : {}),
            ...(lifetime ? { expectedLifetime: lifetime } : {}),
          },
          Boolean(transportStage),
        );
        // Socket admission is authoritative. Commit FIFO identity before any
        // diagnostic callback can re-enter `sendTerminalInput`.
        inputSequences.set(pane, sequence);
        let sentAtMicros: number | null = null;
        let sentAtSharedMicros: number | undefined;
        if (diagnosticNowMicros) {
          try {
            sentAtMicros = diagnosticNowMicros();
          } catch {
            // Diagnostics cannot alter input transport truth.
          }
        }
        if (diagnosticSharedNowMicros) {
          try {
            sentAtSharedMicros = diagnosticSharedNowMicros();
          } catch {
            // Shared-clock diagnostics cannot alter input transport truth.
          }
        }
        if (
          transportStage &&
          bufferMeasurement &&
          diagnosticNowMicros &&
          enqueuedAtMicros !== null &&
          sentAtMicros !== null
        ) {
          const nextTurn = options.diagnosticNextTurn ?? scheduleNextEventLoopTurn;
          let completed = false;
          let cancel: () => void = () => undefined;
          try {
            cancel = nextTurn(() => {
              let atMicros: number | null = null;
              try {
                atMicros = diagnosticNowMicros();
              } catch {
                // Diagnostics cannot alter input transport truth.
              }
              completed = true;
              const turns = pendingDiagnosticTurns;
              turns?.delete(cancel);
              if (turns?.size === 0 && pendingDiagnosticTurns === turns)
                pendingDiagnosticTurns = null;
              if (closed || atMicros === null) return;
              for (const [operation, observedAtMicros] of [
                ["pane-stream-frame-enqueued", enqueuedAtMicros],
                ["pane-stream-socket-send-return", sentAtMicros],
                ["pane-stream-next-event-loop-turn", atMicros],
              ] as const) {
                try {
                  transportStage({
                    traceId: performanceTraceId!,
                    operation,
                    atMicros: observedAtMicros,
                    ...(operation === "pane-stream-socket-send-return" &&
                    sentAtSharedMicros !== undefined
                      ? { sharedMicros: sentAtSharedMicros }
                      : {}),
                    pane,
                    sequence,
                  });
                } catch {
                  // Diagnostics cannot alter input transport truth.
                }
              }
              const nextTurnBufferedAmount = readSocketBufferedAmount(socket);
              for (const [operation, bufferedAmount, sampledAtMicros] of [
                ["pane-stream-buffer-before-send", bufferMeasurement.before, enqueuedAtMicros],
                ["pane-stream-buffer-after-send", bufferMeasurement.after, sentAtMicros],
                ["pane-stream-buffer-next-turn", nextTurnBufferedAmount, atMicros],
              ] as const) {
                if (bufferedAmount === null) continue;
                try {
                  transportStage({
                    traceId: performanceTraceId!,
                    operation,
                    atMicros: sampledAtMicros,
                    pane,
                    sequence,
                    bufferedAmount,
                    frameBytes: bufferMeasurement.frameBytes,
                  });
                } catch {
                  // Diagnostics cannot alter input transport truth.
                }
              }
              if (bufferMeasurement.before !== null && nextTurnBufferedAmount !== null) {
                try {
                  transportStage({
                    traceId: performanceTraceId!,
                    operation: "pane-stream-buffer-drain-watermark",
                    atMicros,
                    pane,
                    sequence,
                    bufferedAmount: nextTurnBufferedAmount,
                    frameBytes: bufferMeasurement.frameBytes,
                    drained: nextTurnBufferedAmount <= bufferMeasurement.before,
                  });
                } catch {
                  // Diagnostics cannot alter input transport truth.
                }
              }
              try {
                transportStage({
                  traceId: performanceTraceId!,
                  operation: "pane-stream-observer-returned",
                  atMicros: diagnosticNowMicros(),
                  pane,
                  sequence,
                });
              } catch {
                // Diagnostics cannot alter input transport truth.
              }
            });
            if (!completed) (pendingDiagnosticTurns ??= new Set()).add(cancel);
          } catch {
            // Diagnostics cannot alter input transport truth.
          }
        }
      } catch (error) {
        timer.release();
        pendingInputs.delete(pendingKey);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  };
  const onOpen: SocketListener = () => {
    if (closed) return;
    options.onConnectionDiagnostic?.("socket-open", { requestId: descriptor.requestId });
    socket.send(
      JSON.stringify(
        PaneStreamRedeemFrameSchemaZ.parse({
          type: "redeem",
          protocolVersion: PANE_STREAM_PROTOCOL_VERSION,
          ticket: descriptor.redemptionTicket,
          requestId: descriptor.requestId,
          daemonInstanceId: descriptor.daemonInstanceId,
          ...(options.diagnosticCapabilities?.length
            ? { diagnosticCapabilities: [...options.diagnosticCapabilities] }
            : {}),
        }),
      ),
    );
  };
  const onMessage: SocketListener = (event) => {
    if (closed) return;
    if (typeof event.data !== "string") {
      if (!verified) return fail("Binary pane-stream frame before readiness");
      const data =
        event.data instanceof ArrayBuffer
          ? new Uint8Array(event.data)
          : event.data instanceof Uint8Array
            ? event.data
            : null;
      if (!data) return fail("Unsupported binary pane-stream data");
      try {
        if (data[0] === 84 && data[1] === 68 && data[2] === 67 && data[3] === 49) {
          const { header, bytes } = decodeTerminalDeliveryBinaryChunk(data);
          if (!livePanes.includes(header.pane) || !binaryPanes.has(header.pane))
            return fail("Unnegotiated binary terminal delivery");
          options.onTerminalDelivery(header.pane, {
            type: "terminal.delivery.chunk",
            transactionId: header.transactionId,
            index: header.index,
            bytes:
              bytes.buffer instanceof ArrayBuffer
                ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
                : bytes.slice(),
          });
        } else {
          const { header, bytes } = decodeTerminalGraphicsBinary(data);
          if (!livePanes.includes(header.pane) || !binaryGraphicsPanes.has(header.pane))
            return fail("Unnegotiated binary graphics delivery");
          options.onTerminalGraphicsBlob?.(header.pane, header.blob, bytes);
        }
      } catch {
        return fail("Invalid binary pane-stream frame");
      }
      return;
    }
    const arrivedAtMicros = options.onTerminalFrameArrival
      ? Math.floor(performance.now() * 1_000)
      : 0;
    let arrivedAtSharedMicros: number | undefined;
    if (diagnosticSharedNowMicros) {
      try {
        arrivedAtSharedMicros = diagnosticSharedNowMicros();
      } catch {
        // Shared-clock diagnostics are fail-open.
      }
    }
    let raw: unknown;
    try {
      raw = JSON.parse(event.data);
    } catch {
      return fail("Pane-stream frame was not JSON");
    }
    const parsed = mayHoldLaterFields(raw)
      ? readIgnoringLaterFields(PaneStreamServerFrameSchemaZ, raw)
      : PaneStreamServerFrameSchemaZ.safeParse(raw);
    if (!parsed.success) return fail("Pane-stream frame failed validation");
    const frame = parsed.data;
    if (
      frame.type === "terminal-delivery-envelope" &&
      frame.envelope.performanceTraceId &&
      options.onTerminalFrameArrival
    ) {
      options.onTerminalFrameArrival({
        pane: frame.pane,
        traceId: frame.envelope.performanceTraceId,
        atMicros: arrivedAtMicros,
        ...(arrivedAtSharedMicros === undefined ? {} : { sharedMicros: arrivedAtSharedMicros }),
      });
    }
    if (!verified) {
      if (
        frame.type !== "ready" ||
        frame.daemonInstanceId !== descriptor.daemonInstanceId ||
        frame.requestId !== descriptor.requestId ||
        JSON.stringify(frame.panes) !== JSON.stringify(descriptor.panes) ||
        frame.effectiveViewerMode !== descriptor.effectiveViewerMode ||
        JSON.stringify(frame.diagnosticCapabilities ?? []) !==
          JSON.stringify(options.diagnosticCapabilities ?? [])
      ) {
        return fail("Pane-stream peer identity did not match the issued capability");
      }
      if (
        frame.connectionClientId !== undefined &&
        frame.connectionClientId !== options.hostClientId
      )
        return fail("Pane-stream peer client identity did not match the redeemed connection");
      connectionClientId = frame.connectionClientId ?? null;
      supportsInputLifetime = frame.inputLifetime === true;
      topologyInPlace =
        frame.topologyInPlace === true &&
        options.stream.terminalDelivery.protocolVersions.some(
          (version) =>
            version === PANE_STREAM_TOPOLOGY_IN_PLACE_CAPABILITY_VERSION ||
            version === PANE_STREAM_READER_TOPOLOGY_BUNDLE_CAPABILITY_VERSION,
        );
      supportsInputBytes =
        frame.inputBytes === true &&
        options.stream.terminalDelivery.protocolVersions.includes(
          PANE_STREAM_INPUT_BYTES_CAPABILITY_VERSION,
        );
      verified = true;
      options.onConnectionDiagnostic?.("ready-frame", {
        requestId: descriptor.requestId,
        panes: frame.panes.length,
        effectiveViewerMode: frame.effectiveViewerMode,
      });
      if (frame.authority && !applyAuthoritySnapshot(frame.authority)) return;
      clearReadyTimer();
      send({
        type: "presence",
        generation: descriptor.daemonInstanceId,
        state: "foreground",
      });
      if (options.requestInitialInputAuthority === false) {
        // Verified stream readiness is a read/display boundary. Input authority
        // is intentionally lazy and requested by TerminalFastLane on first
        // mutation, so a contended controller can never delay coherent paint.
        calibrateBeforeReady(() => {
          detachAbortListener();
          resolveReady(client);
        });
      } else {
        void client
          .requestAuthority("input")
          .then((lease) => {
            if (lease === null || authoritySnapshot?.owners.input !== options.hostClientId) {
              fail("Pane-stream input authority was denied during readiness");
              return;
            }
            calibrateBeforeReady(() => {
              detachAbortListener();
              resolveReady(client);
            });
          })
          .catch((error: unknown) =>
            fail(error instanceof Error ? error : new Error(String(error))),
          );
      }
      return;
    }
    if (frame.type === "clock-probe-ack") {
      if (clockCalibrationSettled) return;
      receivedClockProbes += 1;
      const pending = pendingClockProbe;
      if (frame.requestId !== descriptor.requestId)
        return completeClockCalibration(null, "ack-request-mismatch");
      if (frame.daemonInstanceId !== descriptor.daemonInstanceId)
        return completeClockCalibration(null, "ack-generation-mismatch");
      if (!pending || frame.probe !== pending.probe)
        return completeClockCalibration(null, "ack-probe-mismatch");
      if (frame.clientSendMicros !== pending.clientSendMicros)
        return completeClockCalibration(null, "ack-client-send-mismatch");
      if (arrivedAtSharedMicros === undefined)
        return completeClockCalibration(null, "ack-clock-unavailable");
      pending.timer.release();
      pendingClockProbe = undefined;
      const sample = {
        probe: frame.probe,
        clientSendMicros: frame.clientSendMicros,
        daemonReceiveMicros: frame.daemonReceiveMicros,
        daemonSendMicros: frame.daemonSendMicros,
        clientReceiveMicros: arrivedAtSharedMicros,
      };
      clockSamples.push(sample);
      if (calibratePaneStreamClocks(descriptor.requestId, descriptor.daemonInstanceId, [sample]))
        validClockProbes += 1;
      if (frame.probe < clockProbeCount) sendClockProbe(frame.probe + 1);
      else {
        const calibration = calibratePaneStreamClocks(
          descriptor.requestId,
          descriptor.daemonInstanceId,
          clockSamples,
        );
        completeClockCalibration(calibration, calibration ? "calibrated" : "invalid-samples");
      }
      return;
    }
    if (frame.type === "causal-cell-proof") {
      options.onCausalCellProof?.(frame.proof);
      return;
    }
    if (frame.type === "causal-cell-failure") {
      options.onCausalCellFailure?.(frame.failure);
      return;
    }
    if (frame.type === "topology") {
      if (!topologyInPlace || !options.onTopology) return fail("Unsolicited pane-stream topology");
      const expected = new Set(livePanes.filter((pane) => !frame.removed.includes(pane)));
      for (const pane of frame.added) expected.add(pane);
      if (
        frame.removed.some((pane) => !livePanes.includes(pane)) ||
        frame.added.some((pane) => livePanes.includes(pane)) ||
        expected.size !== frame.panes.length ||
        frame.panes.some((pane) => !expected.has(pane))
      )
        return fail("Pane-stream topology did not match the live pane set");
      livePanes = [...frame.panes];
      for (const pane of frame.removed) {
        binaryPanes.delete(pane);
        binaryGraphicsPanes.delete(pane);
        negotiatedDeliveries.delete(pane);
      }
      options.onTopology(frame);
      return;
    }
    if (frame.type === "pane-fault" && !livePanes.includes(frame.pane))
      return fail("Unissued terminal pane");
    if (frame.type === "terminal-graphics") {
      if (!livePanes.includes(frame.pane)) return fail("Unissued graphics pane");
      if (frame.state.binaryBlobs === true) binaryGraphicsPanes.add(frame.pane);
      else binaryGraphicsPanes.delete(frame.pane);
    }
    if (frame.type === "terminal-delivery-ready") {
      if (!livePanes.includes(frame.pane)) return fail("Unissued terminal pane");
      binaryPanes.delete(frame.pane);
      if (
        frame.negotiation.accepted &&
        frame.negotiation.negotiated.encoding === "semantic-binary-v1"
      ) {
        if (!offeredBinary) return fail("Unsolicited binary terminal negotiation");
        binaryPanes.add(frame.pane);
      }
      if (frame.negotiation.accepted) {
        negotiatedDeliveries.set(frame.pane, {
          generation: frame.negotiation.negotiated.generation,
          deliveryNonce: frame.negotiation.negotiated.deliveryNonce,
        });
      } else {
        negotiatedDeliveries.delete(frame.pane);
      }
    }
    if (frame.type === "authority-snapshot") {
      applyAuthoritySnapshot(frame.snapshot);
      return;
    }
    if (frame.type === "authority-receipt") {
      const pending = pendingAuthorities.get(frame.requestId);
      if (!pending) {
        const retired = retiredAuthorities.get(frame.requestId);
        if (
          !retired ||
          retired.authority !== frame.authority ||
          !authorityReceiptMatchesAction(retired.action, frame)
        )
          return fail("Pane-stream authority receipt did not match a request");
        // The successor operation is authoritative. Consume one exact late
        // receipt without applying its stale snapshot or resurrecting a grant.
        retiredAuthorities.delete(frame.requestId);
        return;
      }
      if (
        pending.authority !== frame.authority ||
        !authorityReceiptMatchesAction(pending.action, frame)
      )
        return fail("Pane-stream authority receipt did not match a request");
      if (!applyAuthoritySnapshot(frame.snapshot)) return;
      pending.timer.release();
      pendingAuthorities.delete(frame.requestId);
      if (pending.action === "request" && frame.status === "granted" && frame.lease)
        connectionAuthorityGrants.set(frame.authority, frame.lease);
      else connectionAuthorityGrants.delete(frame.authority);
      pending.resolve(frame.status === "granted" ? frame.lease : null, frame.snapshot);
      return;
    }
    if (frame.type === "viewport-ack") {
      const pending = pendingViewports.get(frame.seq);
      const granted = connectionAuthorityGrants.get("geometry");
      if (
        !pending ||
        pending.cols !== frame.cols ||
        pending.rows !== frame.rows ||
        !sameAuthorityLease(pending.lease, frame.authorityLease) ||
        (granted !== undefined && !sameAuthorityLease(granted, pending.lease)) ||
        (frame.outcome === "ok" && granted === undefined)
      )
        return fail("Pane-stream viewport acknowledgement did not match a request");
      pending.timer.release();
      pendingViewports.delete(frame.seq);
      if (
        frame.outcome === "geometry-authority-conflict" &&
        granted !== undefined &&
        sameAuthorityLease(granted, pending.lease)
      ) {
        connectionAuthorityGrants.delete("geometry");
      }
      pending.resolve(frame.outcome);
      return;
    }
    if (frame.type === "semantic-intent-ack") {
      const pending = pendingIntents.get(frame.operationId);
      if (!pending) return fail("Pane-stream intent acknowledgement was not pending");
      pending.timer.release();
      pendingIntents.delete(frame.operationId);
      if (frame.outcome.status === "applied") pending.resolve(frame.outcome.result);
      else pending.reject(new PaneStreamOperationError(frame.outcome.code, frame.outcome.message));
      return;
    }
    if (frame.type === "input-ack") {
      const pendingKey = `${frame.pane}\0${frame.seq}`;
      const pending = pendingInputs.get(pendingKey);
      // ACKs can race a timeout/retirement or be duplicated by a replaying
      // transport. They carry no new authority and are safely idempotent.
      if (!pending) return;
      pending.timer.release();
      pendingInputs.delete(pendingKey);
      pending.resolve("ok");
      options.onInputAck?.({
        pane: frame.pane,
        sequence: frame.seq,
        ...(pending.traceId ? { traceId: pending.traceId } : {}),
        ...(arrivedAtSharedMicros === undefined ? {} : { sharedMicros: arrivedAtSharedMicros }),
      });
      return;
    }
    if (frame.type === "error" && frame.code === "input-rejected") {
      retirePendingInputsForAuthorityLoss();
    }
    if (frame.type === "layout-snapshot") {
      if (frame.topologyEpoch <= layoutTopologyEpoch)
        return fail("Pane-stream layout topology epoch did not advance");
      const incoming = frame.windowLinks;
      if (windowLinks) {
        if (
          incoming.liveSessionId !== windowLinks.liveSessionId ||
          incoming.linkRevision < windowLinks.linkRevision
        )
          return fail("Pane-stream window link authority regressed or changed session");
        if (incoming.linkRevision === windowLinks.linkRevision) {
          const previous = new Map(windowLinks.links.map((link) => [link.linkId, link]));
          if (
            incoming.links.length !== previous.size ||
            incoming.links.some((link) => {
              const observed = previous.get(link.linkId);
              return (
                !observed ||
                observed.semanticWindowId !== link.semanticWindowId ||
                observed.displayIndex !== link.displayIndex
              );
            })
          )
            return fail("Pane-stream link membership changed without a revision advance");
        }
      }
      windowLinks = incoming;
      layoutTopologyEpoch = frame.topologyEpoch;
    }
    routeFrame(options, frame, fail);
  };
  const settleClosed = (event: Parameters<SocketListener>[0], socketClosed: boolean): void => {
    if (closed) return;
    closed = true;
    clearReadyTimer();
    cancelDiagnosticTurns();
    detachAbortListener();
    detachSocketListeners(socketClosed);
    releaseSocketResource();
    const reason =
      typeof event.reason === "string"
        ? event.reason
        : event.reason instanceof Uint8Array
          ? new TextDecoder().decode(event.reason)
          : "";
    const detail = [Number.isSafeInteger(event.code) ? String(event.code) : "", reason]
      .filter(Boolean)
      .join(" ");
    const error = new Error(`Pane-stream runtime connection closed${detail ? ` (${detail})` : ""}`);
    rejectPending(error);
    rejectReady(error);
    options.onFault?.(error);
  };
  const onClose: SocketListener = (event) => settleClosed(event, true);
  const onError: SocketListener = (event) => settleClosed(event, false);
  const onAbort = (): void => {
    const reason = options.signal?.reason;
    fail(reason instanceof Error ? reason : new Error("Pane-stream runtime connection aborted"));
  };
  socket.addEventListener("open", onOpen);
  socket.addEventListener("message", onMessage);
  socket.addEventListener("close", onClose);
  socket.addEventListener("error", onError);
  listenersAttached = true;
  if (options.signal) {
    abortListenerAttached = true;
    options.signal.addEventListener("abort", onAbort, { once: true });
    if (options.signal.aborted) onAbort();
  }

  const client: PaneStreamRuntimeClient = {
    daemonInstanceId: descriptor.daemonInstanceId,
    requestId: descriptor.requestId,
    effectiveViewerMode: descriptor.effectiveViewerMode,
    get authoritySnapshot() {
      return authoritySnapshot;
    },
    get connectionClientId() {
      return closed ? null : connectionClientId;
    },
    ownsConnectionAuthority: (authority) => connectionAuthorityGrants.has(authority),
    connectionAuthorityClientId: (authority) =>
      connectionAuthorityGrants.get(authority)?.clientId ?? null,
    setPresence: (state) =>
      send({ type: "presence", generation: descriptor.daemonInstanceId, state }),
    noteActivity: (activity) =>
      send({ type: "activity", generation: descriptor.daemonInstanceId, activity }),
    requestAuthority,
    releaseAuthority,
    get supportsInputBytes() {
      return supportsInputBytes;
    },
    get supportsInputLifetime() {
      return supportsInputLifetime;
    },
    sendTerminalInput,
    sendText: (pane, text, performanceTraceId) => {
      void sendTerminalInput(
        { workspaceName: options.stream.workspaceName, semanticPaneId: pane },
        { kind: "text", data: text },
        performanceTraceId,
      ).catch((error: unknown) =>
        options.onFault?.(error instanceof Error ? error : new Error(String(error))),
      );
    },
    sendKey: (pane, key, performanceTraceId) => {
      void sendTerminalInput(
        { workspaceName: options.stream.workspaceName, semanticPaneId: pane },
        SessionRuntimeTerminalInputSchemaZ.parse({ kind: "key", data: key }),
        performanceTraceId,
      ).catch((error: unknown) =>
        options.onFault?.(error instanceof Error ? error : new Error(String(error))),
      );
    },
    fitViewport: async (cols, rows, semanticWindowId) => {
      let geometry = connectionAuthorityGrants.get("geometry") ?? null;
      if (!geometry) {
        geometry = await requestAuthority("geometry");
        if (!geometry) {
          throw new PaneStreamOperationError(
            "authority-rejected",
            "Viewport fit requires foreground geometry authority",
          );
        }
      }
      viewportSequence += 1;
      const seq = viewportSequence;
      return await new Promise<"ok" | "geometry-authority-conflict">((resolve, reject) => {
        const timer = createRuntimeTimer(() => {
          pendingViewports.delete(seq);
          reject(new PaneStreamOperationError("operation-timeout", "Viewport fit timed out"));
        }, 2_000);
        pendingViewports.set(seq, { cols, rows, lease: geometry, resolve, reject, timer });
        try {
          send({
            type: "viewport",
            seq,
            cols,
            rows,
            authorityLease: geometry,
            ...(semanticWindowId === undefined ? {} : { semanticWindowId }),
          });
        } catch (error) {
          timer.release();
          pendingViewports.delete(seq);
          reject(error instanceof Error ? error : new Error(String(error)));
        }
      });
    },
    ack: (ack) => send({ type: "terminal-delivery-ack", ack }),
    nack: (nack) => send({ type: "terminal-delivery-nack", nack }),
    setVisibility: (address, visibility) =>
      send({ type: "terminal-delivery-visibility", ...address, visibility }),
    setTerminalCellPixels: (width, height, precise) =>
      send({ type: "terminal-cell-pixels", width, height, ...(precise ? { precise } : {}) }),
    requestTerminalGraphics: (pane, digests) => {
      for (let start = 0; start < digests.length; start += TERMINAL_GRAPHICS_MAX_REQUEST_DIGESTS)
        send({
          type: "terminal-graphics-request",
          pane,
          digests: digests.slice(start, start + TERMINAL_GRAPHICS_MAX_REQUEST_DIGESTS),
        });
    },
    submitIntent: (operationId, intent) =>
      new Promise<WorkspaceMultiplexerMutationResult | null>((resolve, reject) => {
        const timer = createRuntimeTimer(() => {
          pendingIntents.delete(operationId);
          reject(new PaneStreamOperationError("operation-timeout", "Semantic intent timed out"));
        }, 12_000);
        pendingIntents.set(operationId, { resolve, reject, timer });
        try {
          send({ type: "semantic-intent", operationId, intent });
        } catch (error) {
          timer.release();
          pendingIntents.delete(operationId);
          reject(error instanceof Error ? error : new Error(String(error)));
        }
      }),
    close: () => {
      if (closed) return;
      closed = true;
      clearReadyTimer();
      cancelDiagnosticTurns();
      detachAbortListener();
      detachSocketListeners();
      rejectPending(new Error("Pane-stream runtime client closed"));
      closeSocketOnce(1000, "client-closed");
    },
  };
  return await ready;
}

function routeFrame(
  options: ConnectIssuedPaneStreamRuntimeClientOptions,
  frame: PaneStreamServerFrame,
  fail: (message: string | Error) => void,
): void {
  switch (frame.type) {
    case "terminal-delivery-ready":
      options.onNegotiated(frame.pane, frame.negotiation);
      return;
    case "terminal-delivery-envelope":
      if (frame.pane !== frame.envelope.semanticPaneId)
        return fail("Terminal delivery pane identity mismatch");
      options.onTerminalDelivery(frame.pane, frame.envelope);
      return;
    case "terminal-delivery-chunk":
      {
        const bytes = decodeBase64(frame.data);
        const consumed = options.onTerminalDelivery(frame.pane, {
          type: "terminal.delivery.chunk",
          transactionId: frame.transactionId,
          index: frame.index,
          bytes,
        });
        if (consumed?.consumedOwnedChunk === true) releaseOwnedArrayBuffer(bytes);
      }
      return;
    case "terminal-delivery-fault":
      options.onTerminalDelivery(frame.pane, frame.fault);
      return;
    case "layout":
      options.onLayout?.(frame);
      return;
    case "terminal-graphics":
      options.onTerminalGraphics?.(frame.pane, frame.state);
      return;
    case "terminal-graphics-blob":
      options.onTerminalGraphicsBlob?.(frame.pane, frame.blob, decodeBase64(frame.data));
      return;
    case "layout-snapshot":
      options.onLayoutSnapshot?.(frame);
      return;
    case "pane-fault":
      if (!options.onPaneFault) return fail("Pane-stream sent a pane-fault without a handler");
      options.onPaneFault(frame);
      return;
    case "semantic-intent-ack":
    case "viewport-ack":
    case "authority-snapshot":
    case "authority-receipt":
      fail(`Pane-stream received an unhandled ${frame.type}`);
      return;
    case "input-ack":
      fail("Pane-stream received an unhandled input acknowledgement");
      return;
    case "error":
      fail(
        new PaneStreamOperationError(
          frame.code,
          `Pane-stream daemon rejected the connection: ${frame.code}`,
        ),
      );
      return;
    case "ready":
      fail("Pane-stream sent a duplicate ready frame");
      return;
    default:
      // Explicit semantic-v2 clients reject raw-v1 body frames. Input ACKs are
      // also impossible because semantic intents own input in this mode.
      fail(`Pane-stream sent legacy ${frame.type} on the semantic delivery lane`);
  }
}

function decodeBase64(value: string): Uint8Array<ArrayBuffer> {
  const binary = globalThis.atob(value);
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

function releaseOwnedArrayBuffer(bytes: Uint8Array<ArrayBuffer>): void {
  const backing = bytes.buffer as ArrayBuffer & {
    transfer?: (newByteLength?: number) => ArrayBuffer;
  };
  try {
    if (typeof backing.transfer === "function") backing.transfer(0);
    else if (typeof globalThis.structuredClone === "function")
      globalThis.structuredClone(backing, { transfer: [backing] });
  } catch {
    // Releasing transport-owned storage is an allocation optimization only.
  }
}
