import type { HistoryAnchorRequest, HistoryAnchorResult } from "@tmux-ide/contracts";
import { StockCaptureTabUnavailableError } from "./stock-capture-fidelity.ts";
import { authorizeNow } from "../../lib/authorize-now.ts";
import type { OwnedNativePlanCompletion } from "../../lib/owned-native-interaction-bindings.ts";
import type {
  NativeBackingIdentity,
  TerminalNativeBackingResponse,
} from "./native-seed-backing.ts";
import {
  WorkspaceIdSchemaZ,
  SessionRuntimeClientIdSchemaZ,
  SessionRuntimeAuthorityLeaseSchemaZ,
  SessionRuntimeControllerLeaseSchemaZ,
  SessionRuntimeGenerationSchemaZ,
  SessionRuntimeSemanticIntentSchemaZ,
  SessionRuntimeTerminalInputSchemaZ,
  CausalCellProbeV1SchemaZ,
  type AuthoredInteractionOrigin,
  type InteractionReceipt,
  type SessionRuntimeControllerLease,
  type SessionRuntimeControllerRole,
  type SessionRuntimeControllerSnapshot,
  type SessionRuntimeActivityKind,
  type SessionRuntimeAuthorityKind,
  type SessionRuntimeAuthorityLease,
  type SessionRuntimeAuthoritySnapshot,
  type SessionRuntimePresenceState,
  type SessionRuntimeGeneration,
  type SessionRuntimeSemanticIntent,
  type SessionRuntimeTerminalInput,
  type CanonicalTerminalReplicaUpdate,
  type CausalCellFailureReasonV1,
  type CausalCellProbeV1,
  type PaneStreamInputLifetime,
  type TerminalDeliveryAck,
  type TerminalDeliveryNack,
  type TerminalDeliveryOffer,
  type TerminalDeliveryServerMessage,
  type TerminalDeliveryVisibility,
} from "@tmux-ide/contracts";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type {
  MirrorLayoutAuthoritySnapshot,
  MirrorLayoutEvent,
  MirrorPaneEvent,
  MirrorSessionDescription,
} from "../mirror/events.ts";
import {
  MirrorService,
  type MirrorAuthoritativeLayoutRequest,
  type MirrorLayoutSubscription,
  type MirrorServiceOptions,
  type MirrorSubscribeRequest,
  type MirrorSubscription,
} from "../mirror/mirror-service.ts";
import type { PaneStreamMirror } from "../pane-stream/pane-stream-websocket.ts";
import {
  SessionSemanticMutationExecutor,
  type SessionRuntimeIntentResult,
  type AuthorizeBeforeEffect,
  type SessionRuntimeAutomationAuthority,
  type SessionRuntimeInteractionContext,
  type SessionRuntimeTmuxObservation,
  type SessionSemanticMutationExecutorOptions,
  type SessionSemanticMutationMetrics,
} from "./semantic-mutation-executor.ts";
import {
  SessionRuntimeTerminalReplicaOwner,
  type TerminalReplicaQualificationSnapshot,
  type TerminalReplicaSubscription,
} from "./terminal-replica-owner.ts";
import { PaneOutputFaults } from "./pane-output-fault.ts";
import {
  SessionRuntimeTerminalDeliveryHub,
  type TerminalDeliveryConnection,
  type TerminalDeliveryOpenOptions,
  type TerminalDeliveryConvergenceSnapshot,
  type TerminalDeliveryMetrics,
} from "./terminal-delivery-hub.ts";
import {
  SYSTEM_SESSION_RUNTIME_SCHEDULER,
  type SessionRuntimeScheduler,
} from "./runtime-scheduler.ts";
import {
  DISABLED_SESSION_RUNTIME_OBSERVABILITY,
  type SessionRuntimeObservability,
  type SessionRuntimeObservabilitySnapshot,
  type SessionRuntimeTraceContext,
} from "./runtime-observability.ts";
import { RuntimeTraceCorrelator } from "./runtime-trace-correlator.ts";
import type { MirrorOutputTiming } from "../mirror/control-channel.ts";
import type { TrustedMirrorSessionInventory } from "../mirror/trusted-inventory.ts";
import { SessionRuntimeAuthorityArbiter } from "./authority-arbiter.ts";
import type { CausalCellLedgerResult } from "./causal-cell-ledger.ts";

async function abortable<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  signal.throwIfAborted();
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    void promise.then(resolve, reject).then(
      () => signal.removeEventListener("abort", onAbort),
      () => signal.removeEventListener("abort", onAbort),
    );
  });
}

export interface SessionRuntimeRegistryOptions {
  readonly generation: string;
  readonly mirror?: MirrorServiceOptions;
  readonly semanticMutations?: Omit<SessionSemanticMutationExecutorOptions, "knownSessionKey"> &
    Partial<Pick<SessionSemanticMutationExecutorOptions, "knownSessionKey">>;
  /** Deterministic seam for lease tests. Production uses cryptographic UUIDs. */
  readonly createControllerToken?: () => string;
  /** Native terminal activity quiet period before tmux-ide may size again. */
  readonly nativeGeometryHysteresisMs?: number;
  readonly scheduler?: SessionRuntimeScheduler;
  readonly observability?: SessionRuntimeObservability;
  /** Deterministic qualification seam; never invoked while observability is disabled. */
  readonly createTraceCorrelator?: (scheduler: SessionRuntimeScheduler) => RuntimeTraceCorrelator;
  /**
   * A session's terminal inventory may be readable again: a shared-window or
   * registered-window conflict cleared, or its trusted inventory became
   * qualified after it was not. The daemon publishes a
   * terminal-runtime-inventory change so an idle client that met the 503
   * re-reads at once; that read re-qualifies the session (perf plan F13, #764).
   */
  readonly onInventoryRecovered?: (session: string) => void;
}

/** Opaque daemon-internal proof that an inventory came from one exact runtime owner. */
export interface TrustedSessionInventoryCandidate {
  readonly inventory: TrustedMirrorSessionInventory;
  readonly token: object;
}

interface RuntimeListenerCounts {
  readonly authority: number;
  readonly mirrorSubscriptions: number;
  readonly replicaSubscriptions: number;
  readonly deliveryConnections: number;
}
// Final-disposal observations for owners still held by this runtime/registry.
// This is not a historical count of owners retired by earlier incarnation changes.
interface ListenerDisposalSummary {
  readonly sessions: number;
  readonly owners: number;
  readonly failures: number;
  readonly canonical: number;
  readonly raw: number;
  readonly upstream: number;
  readonly authority: number;
  readonly consumerHandles: number;
  readonly deliveryConnections: number;
  readonly deliverySources: number;
  readonly pendingDeliverySources: number;
  readonly pendingSourceCloses: number;
  readonly pendingDeliveryClients: number;
}
const emptyListenerDisposal = (): ListenerDisposalSummary => ({
  sessions: 0,
  owners: 0,
  failures: 0,
  canonical: 0,
  raw: 0,
  upstream: 0,
  authority: 0,
  consumerHandles: 0,
  deliveryConnections: 0,
  deliverySources: 0,
  pendingDeliverySources: 0,
  pendingSourceCloses: 0,
  pendingDeliveryClients: 0,
});

export interface SessionRuntimeQualificationSnapshot {
  readonly generation: SessionRuntimeGeneration;
  readonly controlChannels: number;
  readonly mirrorListeners: ReturnType<MirrorService["qualificationListeners"]>;
  readonly listenerDisposal: ListenerDisposalSummary | null;
  readonly controllerLeases: number;
  readonly sessions: readonly {
    readonly session: string;
    readonly consumers: number;
    readonly retained: boolean;
    readonly listeners: RuntimeListenerCounts;
    readonly delivery: TerminalDeliveryMetrics;
    readonly convergence: TerminalDeliveryConvergenceSnapshot;
    readonly replicas: Readonly<Record<string, TerminalReplicaQualificationSnapshot>>;
  }[];
  readonly mutations: SessionSemanticMutationMetrics | null;
  readonly observability: SessionRuntimeObservabilitySnapshot;
}

export type {
  SessionRuntimeControllerLease,
  SessionRuntimeControllerRole,
  SessionRuntimeControllerSnapshot,
} from "@tmux-ide/contracts";

function authoredOriginForSurface(surface: string): AuthoredInteractionOrigin {
  if (surface === "opentui") return "tui";
  if (surface === "command-center") return "sdk";
  if (surface === "cli") return "cli";
  return "gui";
}

export type SessionRuntimeControllerLeaseErrorCode =
  | "controller-conflict"
  | "controller-target-unavailable"
  | "stale-controller-lease"
  | "invalid-client-capability"
  | "invalid-source-pane-binding"
  | "intent-session-mismatch";

export class SessionRuntimeControllerLeaseError extends Error {
  constructor(
    readonly code: SessionRuntimeControllerLeaseErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "SessionRuntimeControllerLeaseError";
  }
}

/**
 * An input fenced to a pane lifetime (capability 105) whose lifetime has
 * ended: its owner is gone or was replaced. The input must not reach another
 * lifetime; the pane's delivery tells the client that its lifetime ended.
 */
export class SessionRuntimeInputLifetimeEndedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SessionRuntimeInputLifetimeEndedError";
  }
}

export interface SessionRuntimeConsumer {
  readonly generation: SessionRuntimeGeneration;
  readonly session: string;
  readonly surface: string;
  readonly clientId: string;
  controllerRole(): SessionRuntimeControllerRole;
  controllerSnapshot(): SessionRuntimeControllerSnapshot;
  authoritySnapshot(): SessionRuntimeAuthoritySnapshot;
  onAuthoritySnapshot(listener: (snapshot: SessionRuntimeAuthoritySnapshot) => void): () => void;
  updatePresence(state: SessionRuntimePresenceState): void;
  noteActivity(activity: SessionRuntimeActivityKind): void;
  acquireAuthority(authority: SessionRuntimeAuthorityKind): SessionRuntimeAuthorityLease | null;
  releaseAuthority(authority: SessionRuntimeAuthorityKind): void;
  /** Assert an existing exact geometry grant without acquiring authority or fitting. */
  assertGeometryAuthority(lease: SessionRuntimeAuthorityLease): void;
  acquireController(): SessionRuntimeControllerLease;
  handoffController(
    lease: SessionRuntimeControllerLease,
    targetClientId: string,
  ): SessionRuntimeControllerLease;
  releaseController(lease: SessionRuntimeControllerLease): void;
  submitIntent(
    lease: SessionRuntimeControllerLease,
    operationId: string,
    intent: SessionRuntimeSemanticIntent,
  ): Promise<SessionRuntimeIntentResult>;
  sendInput(
    lease: SessionRuntimeControllerLease,
    semanticPaneId: string,
    input: SessionRuntimeTerminalInput,
    performanceTraceId?: string,
    causalProbe?: CausalCellProbeV1,
    onCausalResult?: (result: CausalCellLedgerResult) => void,
    expectedLifetime?: PaneStreamInputLifetime,
  ): void;
  failCausalCellProbe(
    semanticPaneId: string,
    traceId: string,
    reason: CausalCellFailureReasonV1,
  ): void;
  fitViewport(
    lease: SessionRuntimeControllerLease,
    cols: number,
    rows: number,
    semanticWindowId?: string,
  ): void;
  /** Renderer cell size in device pixels, forwarded to tmux. */
  setCellPixels?(width: number, height: number, precise?: { width: number; height: number }): void;
  fitViewportWithAuthority(
    lease: SessionRuntimeAuthorityLease,
    cols: number,
    rows: number,
    semanticWindowId?: string,
  ): void;
  describe(): Promise<MirrorSessionDescription>;
  subscribe(
    semanticPaneId: string,
    onEvent: (event: MirrorPaneEvent) => void,
    onLayout?: (event: MirrorLayoutEvent) => void,
  ): Promise<MirrorSubscription>;
  subscribeReplica(
    semanticPaneId: string,
    onUpdate: (update: CanonicalTerminalReplicaUpdate) => void,
  ): Promise<TerminalReplicaSubscription>;
  openTerminalDelivery(
    deliverySubscriberId: string,
    deliveryRequestId: string,
    semanticPaneId: string,
    offer: TerminalDeliveryOffer,
    onMessage: (message: TerminalDeliveryServerMessage) => void | Promise<void>,
    deliveryWorkspaceName?: string,
    options?: TerminalDeliveryOpenOptions,
  ): Promise<TerminalDeliveryConnection>;
  /** Told once when this client ends, also when the daemon drops its session. */
  onClosed?(listener: (cause: SessionDropCause) => void): () => void;
  close(): Promise<void>;
}

/**
 * Trusted, in-process execution proof. Transport redemption or another daemon
 * host boundary retains it; HTTP request bodies can never construct authority
 * merely by matching this shape because every opaque token is checked against
 * the live registry generation and consumer.
 */
export type SessionRuntimeExecutionHandle = object;

/** A renamed session is still there, under another name. */
export type SessionDropCause = "renamed" | "gone";

interface ExecutionHandleState {
  readonly runtime: SessionRuntime;
  readonly consumer: SessionRuntimeConsumerImpl;
  readonly lease: SessionRuntimeControllerLease;
  readonly allowedSourcePaneIds: ReadonlySet<string>;
  readonly sourceSemanticPaneId: string | null;
  readonly authorizeLiveScope: ((semanticPaneId?: string) => void) | null;
  readonly authorizeGeometry: (() => void) | null;
}

/**
 * One daemon-generation lifecycle owner for every discovered tmux session.
 *
 * A session runtime retains the canonical MirrorService channel independently
 * of its GUI/TUI/SDK consumers. Consumer departure therefore cannot churn the
 * tmux control client. A channel exit invalidates only that retention; the next
 * operation rebuilds it through the same registry and generation without
 * starting, stopping, or otherwise owning the tmux server process.
 */
export class SessionRuntimeRegistry implements PaneStreamMirror {
  readonly generation: SessionRuntimeGeneration;
  readonly #mirror: MirrorService;
  readonly #semanticMutations: SessionSemanticMutationExecutor | null;
  readonly #resolveSession: ((workspaceName: string) => string | null) | null;
  readonly #createControllerToken: () => string;
  readonly #nativeGeometryHysteresisMs: number | undefined;
  readonly #scheduler: SessionRuntimeScheduler;
  readonly #observability: SessionRuntimeObservability;
  readonly #createTraceCorrelator: (scheduler: SessionRuntimeScheduler) => RuntimeTraceCorrelator;
  readonly #onInventoryRecovered: ((session: string) => void) | null;

  #announceInventory(session: string): void {
    try {
      this.#onInventoryRecovered?.(session);
    } catch {
      // A publication failure never changes qualification.
    }
  }
  readonly #sessions = new Map<string, SessionRuntime>();
  #listenerDisposal: ListenerDisposalSummary | null = null;
  readonly #proofPrewarmOwnership = new Map<SessionRuntime, { owned: boolean; claims: number }>();
  readonly #trustedInventoryTokens = new WeakMap<
    object,
    { runtime: SessionRuntime; epoch: number }
  >();
  readonly #executionHandles = new WeakMap<object, ExecutionHandleState>();
  readonly #stopExitObserver: () => void;
  readonly #stopRenameObserver: () => void;
  #disposed = false;
  #disposePromise: Promise<void> | null = null;

  constructor(options: SessionRuntimeRegistryOptions) {
    this.generation = SessionRuntimeGenerationSchemaZ.parse(options.generation);
    this.#scheduler = options.scheduler ?? SYSTEM_SESSION_RUNTIME_SCHEDULER;
    this.#observability = options.observability ?? DISABLED_SESSION_RUNTIME_OBSERVABILITY;
    this.#createTraceCorrelator =
      options.createTraceCorrelator ?? ((scheduler) => new RuntimeTraceCorrelator(scheduler));
    this.#onInventoryRecovered = options.onInventoryRecovered ?? null;
    const diagnosticMirrorOptions: Partial<MirrorServiceOptions> = {
      onInputAccepted: (session, action, acceptedAtMicros, ok) => {
        for (const traceId of action.traceIds ?? []) {
          this.#sessions.get(session)?.noteInputControlReply(traceId, ok);
          if (!this.#observability.enabled) continue;
          const trace = this.#observability.beginTrace(
            "terminal-input-to-paint",
            { generation: this.generation, incarnation: null },
            traceId,
          );
          this.#observability.recordSpan(
            "tmux",
            ok ? "control-command-accepted" : "control-command-rejected",
            acceptedAtMicros,
            acceptedAtMicros,
            trace,
          );
        }
      },
      ...(this.#observability.enabled
        ? {
            nowMicros: () => this.#observability.nowMicros(),
            captureInputWrite: (session, action, semanticPaneId) => {
              const runtime = this.#sessions.get(session);
              const binding = runtime?.captureInputDispatch(semanticPaneId);
              return (startedAtMicros, endedAtMicros, pendingBeforeSend, paneCurrent) => {
                const incarnation =
                  paneCurrent && this.#sessions.get(session) === runtime
                    ? (binding?.() ?? null)
                    : null;
                for (const traceId of action.traceIds ?? []) {
                  const trace = this.#observability.beginTrace(
                    "terminal-input-to-paint",
                    {
                      generation: this.generation,
                      incarnation,
                      controlDispatch: Object.freeze({
                        workspaceName: session,
                        nativePaneId: action.pane,
                        semanticPaneId: paneCurrent ? semanticPaneId : null,
                        scope: "dispatch-time" as const,
                      }),
                    },
                    traceId,
                  );
                  this.#observability.recordSpan(
                    "tmux",
                    "control-write",
                    startedAtMicros,
                    endedAtMicros,
                    trace,
                  );
                  this.#observability.recordSpan(
                    "tmux",
                    pendingBeforeSend === 0
                      ? "control-queue-empty-at-send"
                      : "control-queue-nonempty-at-send",
                    endedAtMicros,
                    endedAtMicros,
                    trace,
                  );
                }
              };
            },
          }
        : {}),
    };
    const observeOutput =
      this.#observability.enabled || options.mirror?.onOutputObserved
        ? (
            session: string,
            semanticPaneId: string,
            ageMs: number | null,
            timing?: MirrorOutputTiming,
          ) => {
            options.mirror?.onOutputObserved?.(session, semanticPaneId, ageMs, timing);
            if (this.#observability.enabled)
              this.#sessions.get(session)?.noteOutputObserved(semanticPaneId, ageMs, timing);
          }
        : undefined;
    const observeFlowRecovery =
      this.#observability.enabled || options.mirror?.onFlowRecoveryObserved
        ? (
            session: string,
            observation: Parameters<NonNullable<MirrorServiceOptions["onFlowRecoveryObserved"]>>[1],
          ) => {
            options.mirror?.onFlowRecoveryObserved?.(session, observation);
            if (!this.#observability.enabled) return;
            const atMicros = this.#observability.nowMicros();
            this.#observability.recordSpan(
              "tmux",
              `terminal-mirror-flow-${observation.phase}`,
              atMicros,
              atMicros,
              null,
              undefined,
              {
                workspaceName: session,
                semanticPaneId: observation.semanticPaneId,
                mirrorFlowPhase: observation.phase,
                mirrorReseedReason: observation.reseedReason,
                mirrorFlowRecoveryOrdinal: observation.recoveryOrdinal,
                mirrorPaneIncarnation: observation.paneIncarnation,
                mirrorOutputOrdinal: observation.outputOrdinal,
                mirrorRecoveryElapsedMicros: observation.elapsedMicros,
                mirrorRecoveryConfirmationOrdinal: observation.confirmationOrdinal,
                mirrorCollectorStarted: observation.collectorStarted,
                mirrorCollectorLastCompletedOrdinal: observation.collectorLastCompletedOrdinal,
                mirrorCollectorCaptureLineCount: observation.collectorCaptureLineCount,
                mirrorCollectorCaptureByteCount: observation.collectorCaptureByteCount,
                mirrorCollectorContinueObserved: observation.collectorContinueObserved,
                mirrorCollectorStatusObserved: observation.collectorStatusObserved,
                mirrorCollectorObserverEmissionObserved:
                  observation.collectorObserverEmissionObserved,
                ...(observation.collectorFailureReason
                  ? { mirrorCollectorFailureReason: observation.collectorFailureReason }
                  : {}),
                ...(observation.fingerprintExact === null
                  ? {}
                  : { mirrorRecoveryFingerprintExact: observation.fingerprintExact }),
                ...(observation.failureReason
                  ? { mirrorFlowFailureReason: observation.failureReason }
                  : {}),
              },
            );
          }
        : undefined;
    this.#mirror = new MirrorService({
      ...options.mirror,
      ...diagnosticMirrorOptions,
      onSharedWindowConflict: (session, conflict) => {
        options.mirror?.onSharedWindowConflict?.(session, conflict);
        if (conflict) this.#sessions.get(session)?.invalidateSharedWindowAuthority();
        // A cleared conflict is the trigger an idle client needs: nobody else
        // may read the inventory, and the client's re-read re-qualifies it.
        else if (!this.#mirror.hasSharedWindowConflict(session)) this.#announceInventory(session);
      },
      onNativeClientActivity: (session) => {
        options.mirror?.onNativeClientActivity?.(session);
        this.#sessions.get(session)?.noteNativeGeometryActivity();
      },
      ...(observeOutput ? { onOutputObserved: observeOutput } : {}),
      ...(observeFlowRecovery ? { onFlowRecoveryObserved: observeFlowRecovery } : {}),
    });
    this.#semanticMutations = options.semanticMutations
      ? new SessionSemanticMutationExecutor({
          knownSessionKey: (session) => this.#mirror.liveSessionId(session),
          ...options.semanticMutations,
          scheduler: options.semanticMutations.scheduler ?? this.#scheduler,
          observability: options.semanticMutations.observability ?? this.#observability,
        })
      : null;
    this.#resolveSession = options.semanticMutations?.resolveSession ?? null;
    this.#createControllerToken = options.createControllerToken ?? randomUUID;
    this.#nativeGeometryHysteresisMs = options.nativeGeometryHysteresisMs;
    this.#stopExitObserver = this.#mirror.onSessionExit((session) => {
      this.#sessions.get(session)?.noteControlExit();
    });
    // At once: another session may take the old name before anyone lists them (#1170).
    this.#stopRenameObserver = this.#mirror.onSessionRenamed((session) => {
      void this.retireSession(session, "renamed").catch(() => undefined);
    });
  }

  connect(session: string, surface: string, clientId: string): SessionRuntimeConsumer {
    return this.#runtime(session).connect(surface, SessionRuntimeClientIdSchemaZ.parse(clientId));
  }

  /**
   * Start the daemon-owned tmux control channel before a renderer asks for a
   * pane-stream ticket. This uses the exact same SessionRuntime subsequently
   * consumed by admission, so prewarming cannot weaken pane enumeration or
   * create a second control authority.
   */
  async prewarmSession(session: string, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    const runtime = this.#runtime(session);
    await abortable(runtime.whenReady(), signal);
    await abortable(this.#mirror.verifyRegisteredWindows(), signal);
    if (this.#sessions.get(session) !== runtime) {
      throw new Error(`SessionRuntime ${session} was retired while prewarming`);
    }
  }

  /**
   * Mark the exact retained runtime as eligible for daemon-private inventory.
   * This is intentionally separate from ordinary renderer prewarming: only
   * native discovery may call it after validating the selected session's cold
   * pane/window proof and its qualification admission guards. This grants fresh
   * session-scoped control-channel inventory, not a global uniqueness certificate;
   * consumers still validate each inventory and its exact-runtime token.
   */
  async prewarmProofQualifiedSession(
    session: string,
    runtimeSessionId: string,
    signal?: AbortSignal,
  ): Promise<void> {
    signal?.throwIfAborted();
    if (!/^\$(?:0|[1-9][0-9]*)$/u.test(runtimeSessionId)) {
      throw new Error(`SessionRuntime ${session} received an invalid runtime session identity`);
    }
    let runtime = this.#acquireProofPrewarmRuntime(session);
    try {
      await this.#observeTerminalAttempt(
        "terminal-prewarm-readiness",
        abortable(runtime.whenReady(), signal),
      );
      if (this.#sessions.get(session) !== runtime) {
        throw new Error(`SessionRuntime ${session} was retired while qualifying inventory`);
      }
      let attachedIdentity = await this.#observeTerminalAttempt(
        "terminal-attached-identity",
        abortable(runtime.attachedSessionIdentity(), signal),
      );
      if (attachedIdentity?.runtimeSessionId !== runtimeSessionId) {
        if (this.#sessions.get(session) === runtime) this.#sessions.delete(session);
        await abortable(runtime.dispose(), signal);
        this.#releaseProofPrewarmRuntime(runtime);
        signal?.throwIfAborted();
        runtime = this.#acquireProofPrewarmRuntime(session);
        await this.#observeTerminalAttempt(
          "terminal-prewarm-readiness",
          abortable(runtime.whenReady(), signal),
        );
        if (this.#sessions.get(session) !== runtime) {
          throw new Error(`SessionRuntime ${session} was retired while replacing inventory`);
        }
        attachedIdentity = await this.#observeTerminalAttempt(
          "terminal-attached-identity",
          abortable(runtime.attachedSessionIdentity(), signal),
        );
      }
      if (
        attachedIdentity?.sessionName !== session ||
        attachedIdentity.runtimeSessionId !== runtimeSessionId
      ) {
        throw new Error(`SessionRuntime ${session} is attached to a different tmux identity`);
      }
      signal?.throwIfAborted();
      await abortable(this.#mirror.verifyRegisteredWindows(), signal);
      const wasQualified = runtime.trustedInventoryQualified();
      runtime.qualifyTrustedInventory(runtimeSessionId);
      if (!wasQualified && runtime.trustedInventoryQualified()) this.#announceInventory(session);
    } finally {
      this.#releaseProofPrewarmRuntime(runtime);
    }
  }

  /** Daemon-internal only. Runtime tmux ids in the result must never cross wire. */
  async describeTrustedSessionInventory(
    session: string,
    signal?: AbortSignal,
  ): Promise<TrustedMirrorSessionInventory> {
    return (await this.describeTrustedSessionInventoryCandidate(session, signal)).inventory;
  }

  /**
   * Return an opaque token bound to the exact runtime that produced the
   * inventory. Consumers must revalidate it after their final await.
   */
  async describeTrustedSessionInventoryCandidate(
    session: string,
    signal?: AbortSignal,
  ): Promise<TrustedSessionInventoryCandidate> {
    signal?.throwIfAborted();
    if (this.#disposed) throw new Error("SessionRuntimeRegistry is disposed");
    const runtime = this.#sessions.get(session);
    if (!runtime?.trustedInventoryQualified()) {
      throw new Error(`SessionRuntime ${session} has no proof-qualified inventory authority`);
    }
    const epoch = runtime.trustedInventoryEpoch;
    const inventory = await this.#observeTerminalAttempt(
      "terminal-trusted-inventory-attempt",
      abortable(runtime.describeTrustedInventory(), signal),
    );
    if (
      this.#sessions.get(session) !== runtime ||
      !runtime.trustedInventoryQualified() ||
      runtime.trustedInventoryEpoch !== epoch
    ) {
      throw new Error(`SessionRuntime ${session} changed during trusted inventory discovery`);
    }
    if (!inventory) {
      throw new Error(`SessionRuntime ${session} lost its retained inventory authority`);
    }
    const token = Object.freeze({});
    this.#trustedInventoryTokens.set(token, { runtime, epoch });
    return Object.freeze({ inventory, token });
  }

  isTrustedSessionInventoryCandidateCurrent(session: string, token: object): boolean {
    if (this.#disposed) return false;
    const candidate = this.#trustedInventoryTokens.get(token);
    return (
      candidate !== undefined &&
      this.#sessions.get(session) === candidate.runtime &&
      candidate.runtime.trustedInventoryEpoch === candidate.epoch &&
      candidate.runtime.trustedInventoryQualified()
    );
  }

  hasProofQualifiedInventory(session: string): boolean {
    return (
      (this.#sessions.get(session)?.trustedInventoryQualified() ?? false) &&
      this.#mirror.hasRetainedSession(session)
    );
  }

  /** Called by the serialized semantic mutation executor, never by a transport directly. */
  paneResizeTransport(session: string) {
    if (this.#disposed) throw new Error("Session runtime disposed");
    return this.#mirror.paneResizeTransport(session);
  }

  readWindowSplitLayout(
    session: string,
    target: Parameters<MirrorService["readWindowSplitLayout"]>[1],
  ): ReturnType<MirrorService["readWindowSplitLayout"]> {
    if (this.#disposed) return Promise.reject(new Error("Session runtime disposed"));
    return this.#mirror.readWindowSplitLayout(session, target);
  }

  resizeWindowSplit(
    ...args: Parameters<MirrorService["resizeWindowSplit"]>
  ): ReturnType<MirrorService["resizeWindowSplit"]> {
    if (this.#disposed) return Promise.reject(new Error("Session runtime disposed"));
    return this.#mirror.resizeWindowSplit(...args);
  }

  executeWindowLinkAction(
    session: string,
    request: Parameters<MirrorService["executeWindowLinkAction"]>[1],
  ): ReturnType<MirrorService["executeWindowLinkAction"]> {
    if (this.#disposed) return Promise.reject(new Error("Session runtime disposed"));
    return this.#mirror.executeWindowLinkAction(session, request);
  }

  /** Resolve pending ownership before an asynchronous owner-authorized mutation. */
  async verifyWindowOwnership(): Promise<void> {
    await this.#mirror.verifyRegisteredWindows();
  }

  /** Ownership is being read again: input and geometry wait, they are not refused for good. */
  windowOwnershipPending(): boolean {
    return !this.#disposed && this.#mirror.windowOwnershipPending();
  }

  /** Install the bounded registered-session membership reader. */
  setRegisteredWindowReader(
    reader: import("../mirror/registered-window-guard.ts").RegisteredWindowReader,
  ): ReturnType<MirrorService["setRegisteredWindowReader"]> {
    return this.#mirror.setRegisteredWindowReader(reader);
  }

  /** Retire one no-longer-registered session without disturbing siblings. */
  async retireSession(session: string, cause: SessionDropCause = "gone"): Promise<void> {
    const runtime = this.#sessions.get(session);
    if (!runtime) return;
    runtime.dropCause = cause;
    this.#sessions.delete(session);
    await runtime.dispose();
  }

  createExecutionHandle(
    consumer: SessionRuntimeConsumer,
    lease: SessionRuntimeControllerLease,
    allowedSourcePaneIds: readonly string[],
    authorizeLiveScope?: (semanticPaneId?: string) => void,
    authorizeGeometry?: () => void,
  ): SessionRuntimeExecutionHandle {
    const runtime = this.#sessions.get(consumer.session);
    if (!runtime || !runtime.ownsConsumer(consumer)) {
      throw new SessionRuntimeControllerLeaseError(
        "invalid-client-capability",
        "The execution handle consumer is not owned by this daemon generation.",
      );
    }
    runtime.assertController(lease, consumer.clientId);
    const handle = Object.freeze(Object.create(null)) as object;
    this.#executionHandles.set(handle, {
      runtime,
      consumer: consumer as SessionRuntimeConsumerImpl,
      lease,
      allowedSourcePaneIds: new Set(allowedSourcePaneIds),
      sourceSemanticPaneId: null,
      authorizeLiveScope: authorizeLiveScope ?? null,
      authorizeGeometry: authorizeGeometry ?? null,
    });
    return handle;
  }

  bindExecutionSource(
    handle: SessionRuntimeExecutionHandle,
    semanticPaneId: string,
  ): SessionRuntimeExecutionHandle {
    const state = this.#assertExecutionHandle(handle, semanticPaneId);
    const bound = Object.freeze(Object.create(null)) as object;
    this.#executionHandles.set(bound, { ...state, sourceSemanticPaneId: semanticPaneId });
    return bound;
  }

  assertExecutionHandle(handle: SessionRuntimeExecutionHandle, semanticPaneId?: string): void {
    this.#assertExecutionHandle(handle, semanticPaneId);
  }

  /** Internal automation seam: caller boundary has validated owner/lifetime and source grant. */
  submitAutomationIntent(
    operationId: string,
    rawIntent: SessionRuntimeSemanticIntent,
    authority: SessionRuntimeAutomationAuthority,
  ): Promise<SessionRuntimeIntentResult> {
    const intent = SessionRuntimeSemanticIntentSchemaZ.parse(rawIntent);
    if (intent.verb !== "workspace.pane.send" && intent.verb !== "workspace.pane.read")
      return Promise.reject(new Error("Automation authorizes pane reads and sends only"));
    if (
      authority.destination.workspaceName !== intent.workspaceName ||
      authority.destination.semanticPaneId !== intent.semanticPaneId
    )
      return Promise.reject(new Error("Automation destination does not match intent"));
    if (!this.#semanticMutations)
      return Promise.reject(new Error("Session semantic mutations are unavailable"));
    // Native sender hints are owner-local. Cross-owner source remains scoped evidence only.
    const source = authority.source?.endpoint;
    const sameOwner =
      source &&
      source.environmentId === authority.destination.environmentId &&
      source.serverScope.serverId === authority.destination.serverScope.serverId &&
      source.serverScope.generation === authority.destination.serverScope.generation &&
      source.workspaceName === authority.destination.workspaceName;
    const sourceSemanticPaneId = sameOwner ? source.semanticPaneId : null;
    return this.#semanticMutations.submit(
      operationId,
      intent.verb === "workspace.pane.send"
        ? { ...intent, sourceSemanticPaneId: sourceSemanticPaneId ?? undefined }
        : intent,
      {
        origin: authority.origin,
        authenticatedSourceSemanticPaneId: sourceSemanticPaneId,
        interactionContext: { destination: authority.destination, source: authority.source },
        authorizeBeforeEffect: authority.authorizeBeforeEffect,
      },
    );
  }

  /**
   * Rename a session for its owner while another window controls it. A name is
   * nobody's input: that window is told to open the session again, and goes on.
   */
  submitOwnerSessionRename(
    session: string,
    operationId: string,
    rawIntent: SessionRuntimeSemanticIntent,
  ): Promise<SessionRuntimeIntentResult> {
    const intent = SessionRuntimeSemanticIntentSchemaZ.parse(rawIntent);
    if (intent.verb !== "workspace.rename" || intent.scope !== "session")
      return Promise.reject(new Error("Only a session rename goes past its controller"));
    if ((this.#resolveSession?.(intent.workspaceName) ?? null) !== session)
      return Promise.reject(
        new SessionRuntimeControllerLeaseError(
          "intent-session-mismatch",
          "The rename does not belong to its session.",
        ),
      );
    if (!this.#semanticMutations)
      return Promise.reject(new Error("Session semantic mutations are unavailable"));
    return this.#semanticMutations.submit(operationId, intent, {
      origin: authoredOriginForSurface("command-center"),
    });
  }

  /** Execute one send as a separately authenticated local tmux-pane principal. */
  submitPaneCredentialIntent(
    session: string,
    operationId: string,
    rawIntent: SessionRuntimeSemanticIntent,
    semanticPaneId: string,
    authorizeBeforeEffect?: AuthorizeBeforeEffect,
    sourceBinding?: SessionRuntimeInteractionContext["source"],
  ): Promise<SessionRuntimeIntentResult> {
    const intent = SessionRuntimeSemanticIntentSchemaZ.parse(rawIntent);
    if (intent.verb !== "workspace.pane.send") {
      return Promise.reject(new Error("Pane credentials authorize pane sends only"));
    }
    if ((this.#resolveSession?.(intent.workspaceName) ?? null) !== session) {
      return Promise.reject(
        new SessionRuntimeControllerLeaseError(
          "intent-session-mismatch",
          "The pane credential intent does not belong to its authenticated session.",
        ),
      );
    }
    if (!this.#semanticMutations) {
      return Promise.reject(new Error("Session semantic mutations are unavailable"));
    }
    return this.#semanticMutations.submit(
      operationId,
      { ...intent, sourceSemanticPaneId: semanticPaneId },
      {
        origin: "cli",
        authenticatedSourceSemanticPaneId: semanticPaneId,
        authenticatedSourceBinding: sourceBinding,
        authorizeBeforeEffect,
      },
    );
  }

  submitAuthenticatedIntent(
    handle: SessionRuntimeExecutionHandle,
    operationId: string,
    intent: SessionRuntimeSemanticIntent,
  ): Promise<SessionRuntimeIntentResult> {
    let state: ExecutionHandleState;
    try {
      state = this.#assertExecutionHandle(handle);
    } catch (error) {
      return Promise.reject(error);
    }
    let authenticatedSourceSemanticPaneId: string | null = null;
    let normalizedIntent = SessionRuntimeSemanticIntentSchemaZ.parse(intent);
    if (normalizedIntent.verb === "workspace.pane.send") {
      if (state.sourceSemanticPaneId !== null) {
        if (
          normalizedIntent.sourceSemanticPaneId !== undefined &&
          normalizedIntent.sourceSemanticPaneId !== state.sourceSemanticPaneId
        ) {
          return Promise.reject(
            new SessionRuntimeControllerLeaseError(
              "invalid-source-pane-binding",
              "The claimed source pane does not match the authenticated transport binding.",
            ),
          );
        }
        authenticatedSourceSemanticPaneId = state.sourceSemanticPaneId;
        normalizedIntent = {
          ...normalizedIntent,
          sourceSemanticPaneId: state.sourceSemanticPaneId,
        };
      } else {
        const sourceLess = { ...normalizedIntent };
        delete sourceLess.sourceSemanticPaneId;
        normalizedIntent = sourceLess;
      }
    }
    return this.#submitAuthorizedIntent(
      state.runtime,
      state.lease,
      operationId,
      normalizedIntent,
      authenticatedSourceSemanticPaneId,
      () => this.#assertExecutionHandle(handle, state.sourceSemanticPaneId ?? undefined),
      authoredOriginForSurface(state.consumer.surface),
      state.authorizeGeometry ?? undefined,
    );
  }

  #assertExecutionHandle(
    handle: SessionRuntimeExecutionHandle,
    semanticPaneId?: string,
  ): ExecutionHandleState {
    const state = this.#executionHandles.get(handle);
    if (!state) {
      throw new SessionRuntimeControllerLeaseError(
        "invalid-client-capability",
        "The opaque execution handle is invalid for this daemon generation.",
      );
    }
    state.runtime.assertController(state.lease, state.consumer.clientId);
    if (semanticPaneId !== undefined && !state.allowedSourcePaneIds.has(semanticPaneId)) {
      throw new SessionRuntimeControllerLeaseError(
        "invalid-source-pane-binding",
        "The source pane is outside this transport's exact daemon grant.",
      );
    }
    state.authorizeLiveScope?.(semanticPaneId);
    return state;
  }

  async describeSession(session: string): Promise<MirrorSessionDescription> {
    return await this.#runtime(session).describe();
  }

  historyAnchor(session: string, request: HistoryAnchorRequest): HistoryAnchorResult {
    const runtime = this.#sessions.get(session);
    if (this.#disposed || !runtime) return { status: "unavailable" };
    return runtime.historyAnchor(request);
  }

  async captureNativeBacking(
    session: string,
    semanticPaneId: string,
    expected?: NativeBackingIdentity,
  ): Promise<TerminalNativeBackingResponse> {
    const runtime = this.#sessions.get(session);
    if (this.#disposed || !runtime) return { status: "unavailable" };
    const result = await runtime.captureNativeBacking(semanticPaneId, expected);
    if (this.#disposed || this.#sessions.get(session) !== runtime) return { status: "retired" };
    return result;
  }

  async describeSessionAuthority(
    session: string,
    expectedSemanticPaneIds?: readonly string[],
  ): Promise<{
    readonly description: MirrorSessionDescription;
    readonly runtimeSessionId: string;
  }> {
    const runtime = this.#runtime(session);
    await runtime.whenReady();
    const authority = await this.#mirror.describeSessionAuthority(session, expectedSemanticPaneIds);
    if (this.#disposed || this.#sessions.get(session) !== runtime) {
      const error = new Error(`session runtime ${session} changed topology`);
      error.name = "MirrorTopologyChangedError";
      throw error;
    }
    return authority;
  }

  async subscribeLayout(
    session: string,
    onLayout: (event: MirrorLayoutEvent) => void,
    authority?: MirrorAuthoritativeLayoutRequest,
  ): Promise<MirrorLayoutSubscription> {
    const runtime = this.#runtime(session);
    await runtime.whenReady();
    let retired = false;
    const isCurrent = (): boolean =>
      !retired && !this.#disposed && this.#sessions.get(session) === runtime;
    const assertCurrent = (): void => {
      if (!isCurrent()) {
        const error = new Error(`session runtime ${session} changed topology`);
        error.name = "MirrorTopologyChangedError";
        throw error;
      }
    };
    assertCurrent();
    const expectedRuntimeSessionId = authority?.expectedRuntimeSessionId;
    const stagedAuthority: { value: MirrorLayoutAuthoritySnapshot | null } = { value: null };
    const stagedLayouts: MirrorLayoutEvent[] = [];
    let layoutOverflow = false;
    let activated = false;
    const subscription = await this.#mirror.subscribeLayout(
      session,
      (event) => {
        if (!isCurrent()) return;
        if (activated) onLayout(event);
        else if (stagedLayouts.length < 256) stagedLayouts.push(event);
        else layoutOverflow = true;
      },
      authority
        ? {
            ...authority,
            onAuthority: (snapshot) => {
              if (!isCurrent()) return;
              if (activated) authority.onAuthority?.(snapshot);
              else stagedAuthority.value = snapshot;
            },
          }
        : undefined,
    );
    try {
      assertCurrent();
      if (
        layoutOverflow ||
        (authority &&
          (stagedAuthority.value === null ||
            stagedAuthority.value.runtimeSessionId !== expectedRuntimeSessionId))
      ) {
        const error = new Error(`session runtime ${session} lacks layout authority`);
        error.name = "MirrorTopologyChangedError";
        throw error;
      }
      activated = true;
      if (authority?.onAuthority && stagedAuthority.value)
        authority.onAuthority(stagedAuthority.value);
      for (const event of stagedLayouts) onLayout(event);
    } catch (error) {
      await subscription.close().catch(() => undefined);
      throw error;
    }
    return {
      session,
      close: async () => {
        if (retired) return;
        retired = true;
        await subscription.close();
      },
    };
  }

  async subscribe(request: MirrorSubscribeRequest): Promise<MirrorSubscription> {
    const runtime = this.#runtime(request.session);
    await runtime.whenReady();
    return await this.#mirror.subscribe(request);
  }

  #submitAuthorizedIntent(
    runtime: SessionRuntime,
    lease: SessionRuntimeControllerLease,
    operationId: string,
    rawIntent: SessionRuntimeSemanticIntent,
    authenticatedSourceSemanticPaneId: string | null = null,
    authorizeBeforeEffect?: () => void,
    authenticatedOrigin?: AuthoredInteractionOrigin,
    authorizeGeometry?: () => void,
  ): Promise<SessionRuntimeIntentResult> {
    if (this.#disposed) return Promise.reject(new Error("SessionRuntimeRegistry is disposed"));
    runtime.assertController(lease);
    let intent = SessionRuntimeSemanticIntentSchemaZ.parse(rawIntent);
    const requiresGeometry = intent.verb === "workspace.window.split.resize";
    if (requiresGeometry && !authorizeGeometry) {
      return Promise.reject(
        new SessionRuntimeControllerLeaseError(
          "invalid-client-capability",
          "Split resize requires explicit geometry authority.",
        ),
      );
    }
    const resolvedSession =
      intent.verb === "workspace.session.kill" && intent.fleetTarget
        ? intent.fleetTarget.daemonInstanceId === this.generation
          ? intent.fleetTarget.sessionName
          : null
        : (this.#resolveSession?.(intent.workspaceName) ?? null);
    if (resolvedSession !== runtime.session) {
      return Promise.reject(
        new SessionRuntimeControllerLeaseError(
          "intent-session-mismatch",
          "The semantic intent does not belong to the controller lease session.",
        ),
      );
    }
    if (intent.verb === "workspace.pane.send") {
      if (authenticatedSourceSemanticPaneId === null) {
        // The owner bearer and a request-body pane id are not source proof.
        const sourceLess = { ...intent };
        delete sourceLess.sourceSemanticPaneId;
        intent = sourceLess;
      }
    }
    if (!this.#semanticMutations) {
      return Promise.reject(new Error("Session semantic mutations are unavailable"));
    }
    return this.#semanticMutations.submit(operationId, intent, {
      origin: authenticatedOrigin ?? "sdk",
      authenticatedSourceSemanticPaneId,
      authorizeBeforeEffect: requiresGeometry
        ? () => {
            if (authorizeBeforeEffect) authorizeNow(authorizeBeforeEffect);
            authorizeNow(authorizeGeometry!);
          }
        : authorizeBeforeEffect,
    });
  }

  observeOwnedNativePlan(proof: OwnedNativePlanCompletion): boolean {
    return this.#semanticMutations?.observeOwnedNativePlan(proof) ?? false;
  }

  observeTmuxInteraction(observation: SessionRuntimeTmuxObservation): boolean {
    return this.#semanticMutations?.observe(observation) ?? false;
  }

  onReceipt(listener: (receipt: InteractionReceipt) => void): () => void {
    return this.#semanticMutations?.onReceipt(listener) ?? (() => undefined);
  }

  sessionCount(): number {
    return this.#sessions.size;
  }

  activeControlChannelCount(): number {
    return this.#mirror.activeChannelCount();
  }

  activeControllerLeaseCount(): number {
    let count = 0;
    for (const runtime of this.#sessions.values()) {
      if (runtime.hasController()) count += 1;
    }
    return count;
  }

  authoritySnapshot(session: string): SessionRuntimeAuthoritySnapshot {
    return this.#runtime(session).authoritySnapshot();
  }

  /** Native client activity makes an existing daemon runtime size-passive. */
  noteNativeGeometryActivity(session: string): void {
    this.#sessions.get(session)?.noteNativeGeometryActivity();
  }

  qualificationSnapshot(): SessionRuntimeQualificationSnapshot {
    return Object.freeze({
      generation: this.generation,
      controlChannels: this.activeControlChannelCount(),
      mirrorListeners: this.#mirror.qualificationListeners(),
      listenerDisposal: this.#listenerDisposal,
      controllerLeases: this.activeControllerLeaseCount(),
      sessions: Object.freeze(
        [...this.#sessions.values()].map((runtime) => runtime.qualificationSnapshot()),
      ),
      mutations: this.#semanticMutations?.metrics() ?? null,
      observability: this.#observability.snapshot(),
    });
  }

  dispose(): Promise<void> {
    if (!this.#disposePromise) {
      this.#disposed = true;
      this.#stopExitObserver();
      this.#stopRenameObserver();
      this.#disposePromise = (async () => {
        await this.#semanticMutations?.dispose();
        const runtimes = [...this.#sessions.values()];
        const results = await Promise.allSettled(runtimes.map((runtime) => runtime.dispose()));
        const final = { ...emptyListenerDisposal(), sessions: runtimes.length };
        runtimes.forEach((runtime, index) => {
          const counts = runtime.listenerDisposal;
          if (!counts || results[index]?.status === "rejected") final.failures += 1;
          if (counts)
            for (const key of [
              "owners",
              "failures",
              "canonical",
              "raw",
              "upstream",
              "authority",
              "consumerHandles",
              "deliveryConnections",
              "deliverySources",
              "pendingDeliverySources",
              "pendingSourceCloses",
              "pendingDeliveryClients",
            ] as const)
              final[key] += counts[key];
        });
        this.#listenerDisposal = Object.freeze(final);
        this.#sessions.clear();
        this.#proofPrewarmOwnership.clear();
        await this.#mirror.dispose();
      })();
    }
    return this.#disposePromise;
  }

  #runtime(session: string): SessionRuntime {
    if (this.#disposed) throw new Error("SessionRuntimeRegistry is disposed");
    const existing = this.#sessions.get(session);
    if (existing) {
      const ownership = this.#proofPrewarmOwnership.get(existing);
      if (ownership) ownership.owned = false;
      return existing;
    }
    const runtime: SessionRuntime = new SessionRuntime(
      this.generation,
      session,
      this.#mirror,
      this.#createControllerToken,
      this.#scheduler,
      this.#observability,
      this.#createTraceCorrelator,
      this.#nativeGeometryHysteresisMs,
      (
        owner,
        lease,
        operationId,
        intent,
        origin,
        authorizeBeforeEffect,
      ): Promise<SessionRuntimeIntentResult> =>
        this.#submitAuthorizedIntent(
          owner,
          lease,
          operationId,
          intent,
          null,
          authorizeBeforeEffect,
          origin,
        ),
    );
    this.#sessions.set(session, runtime);
    return runtime;
  }

  #acquireProofPrewarmRuntime(session: string): SessionRuntime {
    const existing = this.#sessions.get(session);
    const runtime = existing ?? this.#runtime(session);
    const ownership = this.#proofPrewarmOwnership.get(runtime);
    if (ownership) ownership.claims += 1;
    else this.#proofPrewarmOwnership.set(runtime, { owned: existing === undefined, claims: 1 });
    return runtime;
  }

  #releaseProofPrewarmRuntime(runtime: SessionRuntime): void {
    const ownership = this.#proofPrewarmOwnership.get(runtime);
    if (!ownership) return;
    ownership.claims -= 1;
    if (ownership.claims > 0) return;
    this.#proofPrewarmOwnership.delete(runtime);
    if (
      !ownership.owned ||
      this.#sessions.get(runtime.session) !== runtime ||
      runtime.hasConsumers() ||
      runtime.trustedInventoryQualified()
    ) {
      return;
    }
    this.#sessions.delete(runtime.session);
    void runtime.dispose().catch(() => undefined);
  }

  async #observeTerminalAttempt<Value>(operation: string, promise: Promise<Value>): Promise<Value> {
    if (!this.#observability.enabled) return promise;
    let startedAtMicros: number;
    try {
      startedAtMicros = this.#observability.nowMicros();
    } catch {
      return promise;
    }
    try {
      return await promise;
    } finally {
      try {
        this.#observability.recordSpan(
          "transport",
          operation,
          startedAtMicros,
          this.#observability.nowMicros(),
        );
      } catch {
        // Diagnostics never change qualification success or failure.
      }
    }
  }
}

class SessionRuntime {
  readonly #mirror: MirrorService;
  readonly #consumers = new Set<SessionRuntimeConsumerImpl>();
  listenerDisposal: ListenerDisposalSummary | null = null;
  readonly #consumersByClientId = new Map<string, SessionRuntimeConsumerImpl>();
  readonly #terminalReplicas = new Map<string, SessionRuntimeTerminalReplicaOwner>();
  readonly #terminalReplicaClocks = new Map<string, { epoch: number; revision: number }>();
  readonly #paneOutputFaults = new PaneOutputFaults(() => this.#scheduler.nowMs());
  /** The renderer's last reported cell size; every pane's image placements use it. */
  #cellPixels: {
    width: number;
    height: number;
    precise?: { width: number; height: number };
  } | null = null;
  #outputTraces: RuntimeTraceCorrelator | null;
  readonly #outputObservations = new Map<
    string,
    { readonly ageMs: number | null; readonly timing?: MirrorOutputTiming }
  >();
  readonly #createTraceCorrelator: (scheduler: SessionRuntimeScheduler) => RuntimeTraceCorrelator;
  readonly #terminalDeliveryHub: SessionRuntimeTerminalDeliveryHub;
  readonly #authority: SessionRuntimeAuthorityArbiter;
  readonly #authorityListeners = new Set<(snapshot: SessionRuntimeAuthoritySnapshot) => void>();
  readonly #scheduler: SessionRuntimeScheduler;
  readonly #observability: SessionRuntimeObservability;
  readonly #createControllerToken: () => string;
  readonly #submitAuthorized: (
    runtime: SessionRuntime,
    lease: SessionRuntimeControllerLease,
    operationId: string,
    intent: SessionRuntimeSemanticIntent,
    origin: AuthoredInteractionOrigin,
    authorizeBeforeEffect: () => void,
  ) => Promise<SessionRuntimeIntentResult>;
  #retention: Awaited<ReturnType<MirrorService["retainSession"]>> | null = null;
  /** Why this runtime's clients end, should the daemon drop it now. */
  dropCause: SessionDropCause = "gone";
  #startPromise: Promise<void> | null = null;
  #restartBarrier: Promise<void> = Promise.resolve();
  #controllerClientId: string | null = null;
  #controllerToken: string | null = null;
  #controllerRevision = 0;
  readonly #completedHandoffs = new Map<string, SessionRuntimeControllerLease>();
  readonly #releasedLeases = new Set<string>();
  #disposed = false;
  #trustedInventoryRuntimeSessionId: string | null = null;
  #trustedInventoryEpoch = 0;

  get trustedInventoryEpoch(): number {
    return this.#trustedInventoryEpoch;
  }
  #activeCausalCellProbes = 0;

  constructor(
    readonly generation: SessionRuntimeGeneration,
    readonly session: string,
    mirror: MirrorService,
    createControllerToken: () => string,
    scheduler: SessionRuntimeScheduler,
    observability: SessionRuntimeObservability,
    createTraceCorrelator: (scheduler: SessionRuntimeScheduler) => RuntimeTraceCorrelator,
    nativeGeometryHysteresisMs: number | undefined,
    submitAuthorized: (
      runtime: SessionRuntime,
      lease: SessionRuntimeControllerLease,
      operationId: string,
      intent: SessionRuntimeSemanticIntent,
      origin: AuthoredInteractionOrigin,
      authorizeBeforeEffect: () => void,
    ) => Promise<SessionRuntimeIntentResult>,
  ) {
    this.#mirror = mirror;
    this.#scheduler = scheduler;
    this.#createTraceCorrelator = createTraceCorrelator;
    this.#outputTraces = observability.enabled ? createTraceCorrelator(scheduler) : null;
    this.#observability = observability;
    this.#createControllerToken = createControllerToken;
    this.#submitAuthorized = submitAuthorized;
    this.#authority = new SessionRuntimeAuthorityArbiter({
      generation,
      session,
      scheduler,
      nativeGeometryHysteresisMs,
      onGeometryAuthorityChanged: (clientId) => {
        this.#mirror.setGeometryParticipation(this.session, clientId !== null);
      },
      onNativeGeometryYieldExpired: () => this.#publishAuthority(),
    });
    this.#terminalDeliveryHub = new SessionRuntimeTerminalDeliveryHub(
      generation,
      session,
      (semanticPaneId) => this.#terminalReplicaOwner(semanticPaneId),
      { scheduler, observability },
    );
  }

  connect(surface: string, clientId: string): SessionRuntimeConsumer {
    if (this.#disposed) throw new Error(`SessionRuntime ${this.session} is disposed`);
    if (this.#consumersByClientId.has(clientId)) {
      throw new TypeError(`SessionRuntime client ${clientId} is already connected`);
    }
    const consumer = new SessionRuntimeConsumerImpl(this, surface, clientId);
    this.#consumers.add(consumer);
    this.#consumersByClientId.set(clientId, consumer);
    this.#authority.connect(clientId, surface);
    this.#publishAuthority();
    return consumer;
  }

  controllerRole(clientId: string): SessionRuntimeControllerRole {
    return this.#controllerClientId === clientId ? "controller" : "viewer";
  }

  controllerSnapshot(): SessionRuntimeControllerSnapshot {
    return {
      generation: this.generation,
      session: this.session,
      controllerClientId: this.#controllerClientId,
      revision: this.#controllerRevision,
    };
  }

  authoritySnapshot(): SessionRuntimeAuthoritySnapshot {
    return this.#authority.snapshot();
  }

  updatePresence(clientId: string, state: SessionRuntimePresenceState): void {
    this.#authority.updatePresence(clientId, state);
    this.#publishAuthority();
  }

  noteActivity(clientId: string, activity: SessionRuntimeActivityKind): void {
    this.#authority.noteActivity(clientId, activity);
    this.#publishAuthority();
  }

  acquireAuthority(
    clientId: string,
    authority: SessionRuntimeAuthorityKind,
  ): SessionRuntimeAuthorityLease | null {
    this.assertNoSharedWindow();
    if (authority === "input" && this.#controllerClientId !== clientId) {
      // Input's executable proof is the compatibility controller lease. The
      // transport synchronization seam must establish/handoff it first.
      return null;
    }
    const lease = this.#authority.claim(clientId, authority);
    this.#publishAuthority();
    return lease;
  }

  releaseAuthority(clientId: string, authority: SessionRuntimeAuthorityKind): void {
    if (authority === "input" && this.#controllerClientId === clientId) {
      throw new SessionRuntimeControllerLeaseError(
        "invalid-client-capability",
        "Release the executable controller before releasing input authority.",
      );
    }
    this.#authority.release(clientId, authority);
    this.#publishAuthority();
  }

  noteNativeGeometryActivity(): void {
    this.#authority.noteNativeGeometryActivity();
    this.#publishAuthority();
  }

  onAuthoritySnapshot(listener: (snapshot: SessionRuntimeAuthoritySnapshot) => void): () => void {
    this.#authorityListeners.add(listener);
    // A binding must start from current retained authority truth. Registration
    // is synchronous and precedes replay, so a re-entrant mutation is observed
    // after this snapshot and cannot be lost between snapshot and subscribe.
    listener(this.#authority.snapshot());
    return () => this.#authorityListeners.delete(listener);
  }

  ownsConsumer(candidate: SessionRuntimeConsumer): boolean {
    return this.#consumers.has(candidate as SessionRuntimeConsumerImpl);
  }

  hasController(): boolean {
    return this.#controllerClientId !== null;
  }

  hasConsumers(): boolean {
    return this.#consumers.size > 0;
  }

  private listenerCounts(): RuntimeListenerCounts {
    const counts = {
      authority: this.#authorityListeners.size,
      mirrorSubscriptions: 0,
      replicaSubscriptions: 0,
      deliveryConnections: 0,
    };
    for (const consumer of this.#consumers) {
      const handles = consumer.qualificationListeners();
      counts.mirrorSubscriptions += handles.mirrorSubscriptions;
      counts.replicaSubscriptions += handles.replicaSubscriptions;
      counts.deliveryConnections += handles.deliveryConnections;
    }
    return Object.freeze(counts);
  }

  captureInputDispatch(semanticPaneId: string | null): () => string | null {
    const owner =
      this.#disposed || semanticPaneId === null
        ? undefined
        : this.#terminalReplicas.get(semanticPaneId);
    const incarnation = owner?.inputDispatchIncarnation() ?? null;
    return () =>
      !this.#disposed &&
      semanticPaneId !== null &&
      owner !== undefined &&
      this.#terminalReplicas.get(semanticPaneId) === owner &&
      owner.inputDispatchIncarnation() === incarnation
        ? incarnation
        : null;
  }

  qualificationSnapshot(): SessionRuntimeQualificationSnapshot["sessions"][number] {
    return Object.freeze({
      session: this.session,
      consumers: this.#consumers.size,
      retained: this.#retention !== null,
      listeners: this.listenerCounts(),
      delivery: this.#terminalDeliveryHub.metrics(),
      convergence: this.#terminalDeliveryHub.convergenceSnapshot(),
      replicas: Object.freeze(
        Object.fromEntries(
          [...this.#terminalReplicas.entries()].map(([paneId, owner]) => [
            paneId,
            owner.qualificationSnapshot(),
          ]),
        ),
      ),
    });
  }

  acquireController(clientId: string): SessionRuntimeControllerLease {
    this.assertNoSharedWindow();
    this.#assertConnected(clientId);
    if (this.#controllerClientId === clientId) {
      this.#authority.updatePresence(clientId, "foreground");
      this.#authority.claim(clientId, "input");
      return this.#currentLease();
    }
    if (this.#controllerClientId !== null) {
      throw new SessionRuntimeControllerLeaseError(
        "controller-conflict",
        `Session ${this.session} already has a controller.`,
      );
    }
    // Compatibility adapter for v1 clients: the historical controller means
    // input authority only. Geometry is acquired lazily by fitViewport and
    // shared focus is never implied by interactivity.
    this.#authority.updatePresence(clientId, "foreground");
    this.#authority.claim(clientId, "input");
    return this.#assignController(clientId);
  }

  handoffController(
    callerClientId: string,
    lease: SessionRuntimeControllerLease,
    targetClientId: string,
  ): SessionRuntimeControllerLease {
    const candidate = this.#validatedLease(lease);
    const parsedTarget = SessionRuntimeClientIdSchemaZ.parse(targetClientId);
    const replayKey = this.#handoffKey(candidate, parsedTarget);
    const replay = this.#completedHandoffs.get(replayKey);
    if (replay && candidate.clientId === callerClientId) {
      if (this.#consumersByClientId.has(parsedTarget) && this.#isCurrentControllerLease(replay)) {
        return replay;
      }
      throw new SessionRuntimeControllerLeaseError(
        "stale-controller-lease",
        "The replayed handoff no longer names the current connected controller.",
      );
    }
    this.assertController(candidate, callerClientId);
    if (!this.#consumersByClientId.has(parsedTarget)) {
      throw new SessionRuntimeControllerLeaseError(
        "controller-target-unavailable",
        "The handoff target is not connected to this session runtime.",
      );
    }
    if (parsedTarget === this.#controllerClientId) return this.#currentLease();
    this.#authority.release(callerClientId, "input");
    this.#authority.release(callerClientId, "geometry");
    this.#authority.updatePresence(callerClientId, "background");
    this.#authority.updatePresence(parsedTarget, "foreground");
    this.#authority.claim(parsedTarget, "input");
    const handedOff = this.#assignController(parsedTarget);
    this.#completedHandoffs.set(replayKey, handedOff);
    if (this.#completedHandoffs.size > 32) {
      this.#completedHandoffs.delete(this.#completedHandoffs.keys().next().value!);
    }
    return handedOff;
  }

  releaseController(callerClientId: string, lease: SessionRuntimeControllerLease): void {
    const candidate = this.#validatedLease(lease);
    const releaseKey = this.#leaseKey(candidate);
    if (this.#releasedLeases.has(releaseKey) && candidate.clientId === callerClientId) return;
    // Surrendering ownership must remain possible while topology is being verified.
    // Exact lease identity is still required; only use/acquisition needs topology authority.
    this.#assertControllerIdentity(candidate, callerClientId);
    this.#releasedLeases.add(releaseKey);
    if (this.#releasedLeases.size > 32) {
      this.#releasedLeases.delete(this.#releasedLeases.values().next().value!);
    }
    this.#clearController();
    this.#authority.release(callerClientId, "input");
    this.#authority.release(callerClientId, "geometry");
  }

  assertController(lease: SessionRuntimeControllerLease, callerClientId?: string): void {
    this.assertNoSharedWindow();
    this.#assertControllerIdentity(lease, callerClientId);
  }

  #assertControllerIdentity(lease: SessionRuntimeControllerLease, callerClientId?: string): void {
    const parsedLease = this.#validatedLease(lease);
    if (
      parsedLease.generation !== this.generation ||
      parsedLease.session !== this.session ||
      (callerClientId !== undefined && parsedLease.clientId !== callerClientId) ||
      parsedLease.clientId !== this.#controllerClientId ||
      parsedLease.token !== this.#controllerToken ||
      parsedLease.revision !== this.#controllerRevision
    ) {
      throw new SessionRuntimeControllerLeaseError(
        "stale-controller-lease",
        "The controller lease is stale or belongs to another session generation.",
      );
    }
  }

  submitIntent(
    callerClientId: string,
    lease: SessionRuntimeControllerLease,
    operationId: string,
    intent: SessionRuntimeSemanticIntent,
  ): Promise<SessionRuntimeIntentResult> {
    try {
      this.assertController(lease, callerClientId);
      const surface = this.#consumersByClientId.get(callerClientId)?.surface;
      if (surface === undefined) throw new Error("Session runtime consumer disappeared");
      return this.#submitAuthorized(
        this,
        lease,
        operationId,
        intent,
        authoredOriginForSurface(surface),
        () => this.assertController(lease, callerClientId),
      );
    } catch (error) {
      return Promise.reject(error);
    }
  }

  sendInput(
    clientId: string,
    lease: SessionRuntimeControllerLease,
    semanticPaneId: string,
    rawInput: SessionRuntimeTerminalInput,
    performanceTraceId?: string,
    rawCausalProbe?: CausalCellProbeV1,
    onCausalResult?: (result: CausalCellLedgerResult) => void,
    expectedLifetime?: PaneStreamInputLifetime,
  ): void {
    this.assertController(lease, clientId);
    const inputLease = this.#authority.leaseFor(clientId, "input");
    if (!inputLease) {
      throw new SessionRuntimeControllerLeaseError(
        "stale-controller-lease",
        "The client no longer owns input authority.",
      );
    }
    const input = SessionRuntimeTerminalInputSchemaZ.parse(rawInput);
    if (performanceTraceId !== undefined) performanceTraceId = z.uuid().parse(performanceTraceId);
    const causalProbe =
      rawCausalProbe === undefined ? null : CausalCellProbeV1SchemaZ.parse(rawCausalProbe);
    if (causalProbe) {
      if (
        causalProbe.traceId !== performanceTraceId ||
        causalProbe.clientId !== clientId ||
        causalProbe.semanticPaneId !== semanticPaneId ||
        causalProbe.generation !== this.generation
      )
        throw new Error("Causal-cell authority binding mismatch");
      if (!onCausalResult) throw new Error("Causal-cell result sink is required");
      if (this.#activeCausalCellProbes >= 16) throw new Error("Causal-cell capacity exhausted");
    }
    const trace: SessionRuntimeTraceContext | null = performanceTraceId
      ? Object.freeze({
          traceId: performanceTraceId,
          scenario: "terminal-input-to-paint",
          authority: { generation: this.generation, incarnation: null },
        })
      : this.#observability.enabled
        ? this.#observability.beginTrace("terminal-input-to-paint", {
            generation: this.generation,
            incarnation: null,
          })
        : null;
    const started = this.#observability.enabled ? this.#observability.nowMicros() : 0;
    const replicaOwner = expectedLifetime
      ? this.#terminalReplicas.get(semanticPaneId)
      : this.#terminalReplicaOwner(semanticPaneId);
    if (!replicaOwner)
      throw new SessionRuntimeInputLifetimeEndedError("Input target lifetime unavailable");
    if (causalProbe) {
      this.#activeCausalCellProbes += 1;
      let settled = false;
      try {
        replicaOwner.armCausalCellProbe(causalProbe, (result) => {
          if (!settled) {
            settled = true;
            this.#activeCausalCellProbes -= 1;
          }
          onCausalResult!(result);
        });
      } catch (error) {
        this.#activeCausalCellProbes -= 1;
        throw error;
      }
    }
    if (trace && performanceTraceId) {
      this.#outputTraces ??= this.#createTraceCorrelator(this.#scheduler);
      replicaOwner.installOutputTraceReader(() => this.#takeOutputTrace(semanticPaneId));
      this.#outputTraces.arm(semanticPaneId, trace);
    }
    try {
      // Synchronous final admission: never create a new owner to satisfy a stale
      // held-input fence, and never await between this check and mirror dispatch.
      if (
        expectedLifetime &&
        (expectedLifetime.generation !== this.generation ||
          this.#terminalReplicas.get(semanticPaneId) !== replicaOwner ||
          replicaOwner.inputAdmissionIncarnation() !== expectedLifetime.incarnation)
      )
        throw new SessionRuntimeInputLifetimeEndedError("Input target lifetime changed");
      if (input.kind === "text")
        this.#mirror.sendText(
          this.session,
          semanticPaneId,
          input.data,
          performanceTraceId,
          causalProbe !== null,
        );
      else if (input.kind === "bytes")
        this.#mirror.sendBytes(
          this.session,
          semanticPaneId,
          Buffer.from(input.data, "hex"),
          performanceTraceId,
        );
      else this.#mirror.sendKey(this.session, semanticPaneId, input.data, performanceTraceId);
      // Admission succeeded. Arm one product write independently of optional
      // qualification traces; rejected control writes must never affect the
      // parser's next unrelated output.
      replicaOwner.prioritizeNextWrite();
    } catch (error) {
      if (causalProbe) replicaOwner.failCausalCell("transport-closed");
      if (trace && performanceTraceId) this.#outputTraces?.take(semanticPaneId);
      throw error;
    }
    if (this.#observability.enabled)
      this.#observability.recordSpan(
        "tmux",
        "raw-input-command",
        started,
        this.#observability.nowMicros(),
        trace,
      );
    if (this.#observability.enabled && trace && performanceTraceId) {
      const scheduledAt = this.#observability.nowMicros();
      setImmediate(() => {
        this.#observability.recordSpan(
          "transport",
          "daemon-event-loop-turn",
          scheduledAt,
          this.#observability.nowMicros(),
          trace,
        );
      });
    }
  }

  failCausalCellProbe(
    semanticPaneId: string,
    traceId: string,
    reason: CausalCellFailureReasonV1,
  ): void {
    this.#terminalReplicas.get(semanticPaneId)?.failCausalCell(reason, traceId);
  }

  noteInputControlReply(traceId: string, ok: boolean): void {
    for (const owner of this.#terminalReplicas.values())
      owner.noteCausalCellControlReply(traceId, ok);
  }

  /**
   * Synchronous control-reader seam. SessionChannel invokes this immediately
   * before feeding the same output bytes to the terminal replica owner, so a
   * subsequent trace take observes timing for that exact output publication.
   */
  noteOutputObserved(
    semanticPaneId: string,
    ageMs: number | null,
    timing?: MirrorOutputTiming,
  ): void {
    if (!this.#observability.enabled) return;
    this.#outputObservations.set(
      semanticPaneId,
      Object.freeze({ ageMs, ...(timing ? { timing } : {}) }),
    );
  }

  fitViewport(
    clientId: string,
    lease: SessionRuntimeControllerLease,
    cols: number,
    rows: number,
    semanticWindowId?: string,
  ): void {
    this.assertController(lease, clientId);
    const geometryLease =
      this.#authority.leaseFor(clientId, "geometry") ?? this.#authority.claim(clientId, "geometry");
    if (!geometryLease) {
      throw new SessionRuntimeControllerLeaseError(
        "invalid-client-capability",
        "The client is not the foreground geometry authority.",
      );
    }
    this.#mirror.setGeometryParticipation(this.session, true);
    if (semanticWindowId === undefined) this.#mirror.fitViewport(this.session, cols, rows);
    else this.#mirror.fitWindowViewport(this.session, semanticWindowId, cols, rows);
  }

  assertGeometryAuthority(clientId: string, lease: SessionRuntimeAuthorityLease): void {
    if (this.#disposed) throw new Error(`SessionRuntime ${this.session} is disposed`);
    this.assertNoSharedWindow();
    const parsed = SessionRuntimeAuthorityLeaseSchemaZ.parse(lease);
    let exact: SessionRuntimeAuthorityLease;
    try {
      exact = this.#authority.assertLease(parsed);
    } catch {
      throw new SessionRuntimeControllerLeaseError(
        "stale-controller-lease",
        "Geometry authority retired.",
      );
    }
    if (exact.clientId !== clientId || exact.authority !== "geometry") {
      throw new SessionRuntimeControllerLeaseError(
        "invalid-client-capability",
        "The client does not own this geometry authority lease.",
      );
    }
  }

  /** Renderer cell size in device pixels; benign, so any connected client may set it. */
  setCellPixels(
    clientId: string,
    width: number,
    height: number,
    precise?: { width: number; height: number },
  ): void {
    this.#assertConnected(clientId);
    this.#mirror.setCellPixels?.(this.session, width, height, precise);
    this.#cellPixels = { width, height, ...(precise ? { precise } : {}) };
    for (const owner of this.#terminalReplicas.values())
      owner.setCellPixels(width, height, precise);
  }

  fitViewportWithAuthority(
    clientId: string,
    lease: SessionRuntimeAuthorityLease,
    cols: number,
    rows: number,
    semanticWindowId?: string,
  ): void {
    this.assertGeometryAuthority(clientId, lease);
    this.#mirror.setGeometryParticipation(this.session, true);
    if (semanticWindowId === undefined) this.#mirror.fitViewport(this.session, cols, rows);
    else this.#mirror.fitWindowViewport(this.session, semanticWindowId, cols, rows);
  }

  async whenReady(): Promise<void> {
    if (this.#disposed) throw new Error(`SessionRuntime ${this.session} is disposed`);
    if (!this.#startPromise) {
      this.#startPromise = (async () => {
        await this.#restartBarrier;
        if (this.#disposed) throw new Error(`SessionRuntime ${this.session} is disposed`);
        const retention = await this.#mirror.retainSession(this.session);
        if (this.#disposed) {
          await retention.close();
          throw new Error(`SessionRuntime ${this.session} is disposed`);
        }
        this.#retention = retention;
      })().catch((error) => {
        this.#startPromise = null;
        throw error;
      });
    }
    await this.#startPromise;
  }

  async describe(): Promise<MirrorSessionDescription> {
    await this.whenReady();
    return await this.#mirror.describeSession(this.session);
  }

  qualifyTrustedInventory(runtimeSessionId: string): void {
    this.assertNoSharedWindow();
    if (this.#disposed || !this.#retention) {
      throw new Error(`SessionRuntime ${this.session} is not retained`);
    }
    this.#trustedInventoryRuntimeSessionId = runtimeSessionId;
  }

  trustedInventoryQualified(): boolean {
    return (
      !this.#disposed &&
      this.#trustedInventoryRuntimeSessionId !== null &&
      !this.#mirror.hasSharedWindowConflict(this.session)
    );
  }

  async describeTrustedInventory(): Promise<TrustedMirrorSessionInventory | null> {
    if (!this.trustedInventoryQualified()) {
      throw new Error(`SessionRuntime ${this.session} is not inventory-qualified`);
    }
    await this.whenReady();
    const expectedRuntimeSessionId = this.#trustedInventoryRuntimeSessionId;
    if (!expectedRuntimeSessionId) return null;
    const inventory = await this.#mirror.describeTrustedInventory(
      this.session,
      expectedRuntimeSessionId,
    );
    if (
      inventory !== null &&
      inventory.runtimeSessionId !== this.#trustedInventoryRuntimeSessionId
    ) {
      return null;
    }
    if (!this.trustedInventoryQualified()) {
      throw new Error(`SessionRuntime ${this.session} changed during trusted inventory discovery`);
    }
    return inventory;
  }

  async attachedSessionIdentity(): Promise<{
    sessionName: string;
    runtimeSessionId: string;
  } | null> {
    await this.whenReady();
    return await this.#mirror.retainedSessionIdentity(this.session);
  }

  async subscribe(
    semanticPaneId: string,
    onEvent: (event: MirrorPaneEvent) => void,
    onLayout?: (event: MirrorLayoutEvent) => void,
  ): Promise<MirrorSubscription> {
    await this.whenReady();
    return await this.#mirror.subscribe({
      session: this.session,
      semanticPaneId,
      onEvent,
      onLayout,
    });
  }

  async subscribeReplica(
    semanticPaneId: string,
    onUpdate: (update: CanonicalTerminalReplicaUpdate) => void,
  ): Promise<TerminalReplicaSubscription> {
    await this.whenReady();
    // A replacement parser must never overlap the faulted owner's terminal or
    // revision epoch. This is intentionally separate from transport readiness:
    // the retained tmux channel may remain healthy while one pane parser fails.
    await this.#restartBarrier;
    const owner = this.#terminalReplicaOwner(semanticPaneId);
    try {
      return await owner.subscribe(onUpdate);
    } catch (error) {
      if (this.#terminalReplicas.get(semanticPaneId) === owner) {
        this.#terminalReplicas.delete(semanticPaneId);
      }
      await owner.dispose("session-restarted");
      throw error;
    }
  }

  historyAnchor(request: HistoryAnchorRequest): HistoryAnchorResult {
    if (this.#disposed) return { status: "unavailable" };
    const owner = this.#terminalReplicas.get(request.proof.semanticPaneId);
    if (!owner) return { status: "unavailable" };
    if (request.operation.kind === "capture") {
      if (!("revision" in request.proof) || !("stateHash" in request.proof))
        return { status: "stale" };
      return owner.captureHistoryAnchor(request.proof, request.operation.historyIndex);
    }
    return owner.resolveHistoryAnchor(request.proof, request.operation.token);
  }

  async captureNativeBacking(
    semanticPaneId: string,
    expected?: NativeBackingIdentity,
  ): Promise<TerminalNativeBackingResponse> {
    const owner = this.#terminalReplicas.get(semanticPaneId);
    if (!owner) return { status: "unavailable" };
    const retained = expected
      ? this.#terminalDeliveryHub.retainedNativeBacking(semanticPaneId, expected)
      : null;
    return retained ?? (await owner.captureNativeBacking());
  }

  async openTerminalDelivery(
    clientId: string,
    surface: string,
    deliverySubscriberId: string,
    deliveryRequestId: string,
    semanticPaneId: string,
    offer: TerminalDeliveryOffer,
    onMessage: (message: TerminalDeliveryServerMessage) => void | Promise<void>,
    deliveryWorkspaceName?: string,
    options?: TerminalDeliveryOpenOptions,
  ): Promise<TerminalDeliveryConnection> {
    const address = WorkspaceIdSchemaZ.parse(deliveryWorkspaceName ?? this.session);
    await this.whenReady();
    await this.#restartBarrier;
    this.#assertConnected(clientId);
    return await this.#terminalDeliveryHub.open(
      deliverySubscriberId,
      semanticPaneId,
      offer,
      onMessage,
      Object.freeze({
        clientId,
        surface,
        laneId: deliverySubscriberId,
        requestId: deliveryRequestId,
      }),
      address,
      options,
    );
  }

  #terminalReplicaOwner(semanticPaneId: string): SessionRuntimeTerminalReplicaOwner {
    let owner = this.#terminalReplicas.get(semanticPaneId);
    if (!owner) {
      this.#outputTraces?.clearPane(semanticPaneId);
      const clock = this.#terminalReplicaClocks.get(semanticPaneId) ?? { epoch: 0, revision: -1 };
      const initialRevision = clock.revision + 1;
      let candidate: SessionRuntimeTerminalReplicaOwner;
      candidate = new SessionRuntimeTerminalReplicaOwner(
        this.generation,
        this.session,
        semanticPaneId,
        this.#mirror,
        {
          incarnation: `${this.generation}:${clock.epoch}`,
          initialRevision,
          onRevision: (revision) => {
            const current = this.#terminalReplicaClocks.get(semanticPaneId) ?? clock;
            if (revision > current.revision) current.revision = revision;
            this.#terminalReplicaClocks.set(semanticPaneId, current);
          },
          onClosed: () => {
            if (this.#terminalReplicas.get(semanticPaneId) !== candidate) return;
            this.#paneOutputFaults.forget(semanticPaneId);
            this.#outputTraces?.clearPane(semanticPaneId);
            this.#terminalReplicas.delete(semanticPaneId);
            const current = this.#terminalReplicaClocks.get(semanticPaneId) ?? clock;
            current.epoch += 1;
            this.#terminalReplicaClocks.set(semanticPaneId, current);
          },
          hold: this.#paneOutputFaults.hold(semanticPaneId),
          onOutputFault: () => this.#paneOutputFaults.note(semanticPaneId),
          onFault: (error) => {
            if (this.#terminalReplicas.get(semanticPaneId) !== candidate) return;
            if (error instanceof StockCaptureTabUnavailableError)
              this.#terminalDeliveryHub.failPaneCapture(semanticPaneId, error);
            this.#outputTraces?.clearPane(semanticPaneId);
            this.#terminalReplicas.delete(semanticPaneId);
            this.#restartBarrier = this.#restartBarrier.then(async () => {
              await candidate.dispose("session-restarted");
              const current = this.#terminalReplicaClocks.get(semanticPaneId) ?? clock;
              current.epoch += 1;
              this.#terminalReplicaClocks.set(semanticPaneId, current);
            });
          },
          scheduler: this.#scheduler,
          observability: this.#observability,
          ...(this.#outputTraces
            ? { takeOutputTrace: () => this.#takeOutputTrace(semanticPaneId) }
            : {}),
        },
      );
      owner = candidate;
      if (this.#cellPixels)
        owner.setCellPixels(
          this.#cellPixels.width,
          this.#cellPixels.height,
          this.#cellPixels.precise,
        );
      this.#terminalReplicas.set(semanticPaneId, owner);
    }
    return owner;
  }

  #takeOutputTrace(semanticPaneId: string): SessionRuntimeTraceContext | null {
    const pending = this.#outputTraces?.take(semanticPaneId) ?? null;
    if (!pending) return null;
    const incarnation = this.#terminalReplicas
      .get(semanticPaneId)
      ?.qualificationSnapshot().incarnation;
    const authority = { generation: this.generation, incarnation: incarnation ?? null };
    if (!this.#observability.enabled) return Object.freeze({ ...pending, authority });
    const trace = this.#observability.beginTrace(pending.scenario, authority, pending.traceId);
    const observation = this.#outputObservations.get(semanticPaneId);
    this.#outputObservations.delete(semanticPaneId);
    if (trace && observation) {
      const observedAtMicros = this.#observability.nowMicros();
      if (observation.ageMs !== null) {
        this.#observability.recordSpan(
          "tmux",
          "tmux-output-server-age",
          observedAtMicros - observation.ageMs * 1_000,
          observedAtMicros,
          trace,
        );
      }
      if (observation.timing) {
        this.#observability.recordSpan(
          "parse",
          "control-stdout-parse",
          observation.timing.receivedAtMicros,
          observation.timing.parsedAtMicros,
          trace,
        );
        this.#observability.recordSpan(
          "reduce",
          "control-output-to-replica",
          observation.timing.parsedAtMicros,
          observedAtMicros,
          trace,
        );
      }
    }
    return trace;
  }

  release(consumer: SessionRuntimeConsumerImpl): void {
    this.#consumers.delete(consumer);
    if (this.#consumersByClientId.get(consumer.clientId) === consumer) {
      this.#consumersByClientId.delete(consumer.clientId);
    }
    if (this.#controllerClientId === consumer.clientId) this.#clearController();
    this.#authority.disconnect(consumer.clientId);
    this.#publishAuthority();
  }

  private assertNoSharedWindow(): void {
    const message = this.#mirror.windowOwnershipMessage(this.session);
    if (message) {
      throw new SessionRuntimeControllerLeaseError("controller-conflict", message);
    }
  }

  invalidateSharedWindowAuthority(): void {
    this.#trustedInventoryRuntimeSessionId = null;
    this.#trustedInventoryEpoch += 1;
    this.#clearController();
    for (const clientId of this.#consumersByClientId.keys()) {
      for (const authority of ["input", "focus", "geometry"] as const)
        this.#authority.release(clientId, authority);
    }
    this.#completedHandoffs.clear();
    this.#publishAuthority();
  }

  noteControlExit(): void {
    this.#trustedInventoryRuntimeSessionId = null;
    this.#trustedInventoryEpoch += 1;
    const retention = this.#retention;
    this.#retention = null;
    this.#startPromise = null;
    this.#outputTraces?.clear();
    this.#outputObservations.clear();
    const owners = [...this.#terminalReplicas.values()];
    this.#terminalReplicas.clear();
    this.#restartBarrier = this.#restartBarrier.then(async () => {
      await this.#terminalDeliveryHub.resetForSessionRestart();
      await Promise.allSettled(owners.map((owner) => owner.dispose("session-restarted")));
      await retention?.close();
      for (const clock of this.#terminalReplicaClocks.values()) clock.epoch += 1;
    });
  }

  async dispose(): Promise<void> {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#trustedInventoryRuntimeSessionId = null;
    this.#trustedInventoryEpoch += 1;
    const consumers = [...this.#consumers];
    const consumerResults = await Promise.allSettled(consumers.map((consumer) => consumer.close()));
    this.#clearController();
    this.#authority.dispose();
    this.#authorityListeners.clear();
    this.#completedHandoffs.clear();
    this.#releasedLeases.clear();
    this.#outputTraces?.clear();
    const owners = [...this.#terminalReplicas.values()];
    const results = await Promise.allSettled(
      owners.map((owner) => owner.dispose("runtime-disposed")),
    );
    const final = {
      ...emptyListenerDisposal(),
      sessions: 1,
      owners: owners.length,
      failures: [...results, ...consumerResults].filter((result) => result.status === "rejected")
        .length,
    };
    for (const owner of owners) {
      const counts = owner.qualificationSnapshot().listeners;
      final.canonical += counts.canonical;
      final.raw += counts.raw;
      final.upstream += counts.upstream;
    }
    for (const consumer of consumers) {
      const counts = consumer.qualificationListeners();
      final.failures += counts.closeFailures;
      final.consumerHandles +=
        counts.mirrorSubscriptions + counts.replicaSubscriptions + counts.deliveryConnections;
    }
    final.authority = this.#authorityListeners.size;
    this.#terminalReplicas.clear();
    await this.#terminalDeliveryHub.close();
    await this.#startPromise?.catch(() => undefined);
    await this.#restartBarrier;
    await this.#retention?.close();
    this.#retention = null;
    const delivery = this.#terminalDeliveryHub.metrics();
    final.deliveryConnections = delivery.connections;
    final.deliverySources = delivery.sourceSubscriptions;
    final.pendingDeliverySources = delivery.pendingSourceSubscriptions;
    final.pendingSourceCloses = delivery.pendingSourceCloses;
    final.pendingDeliveryClients = delivery.pendingClients;
    final.failures += delivery.sourceCloseFailures;
    this.listenerDisposal = Object.freeze(final);
  }

  #assertConnected(clientId: string): void {
    if (!this.#consumersByClientId.has(clientId)) {
      throw new SessionRuntimeControllerLeaseError(
        "controller-target-unavailable",
        "The controller client is not connected to this session runtime.",
      );
    }
  }

  #assignController(clientId: string): SessionRuntimeControllerLease {
    this.#controllerRevision += 1;
    this.#controllerClientId = clientId;
    this.#controllerToken = z.uuid().parse(this.#createControllerToken());
    return this.#currentLease();
  }

  #clearController(): void {
    if (this.#controllerClientId === null && this.#controllerToken === null) return;
    this.#controllerRevision += 1;
    this.#controllerClientId = null;
    this.#controllerToken = null;
  }

  #currentLease(): SessionRuntimeControllerLease {
    if (this.#controllerClientId === null || this.#controllerToken === null) {
      throw new SessionRuntimeControllerLeaseError(
        "stale-controller-lease",
        "The session has no active controller.",
      );
    }
    return {
      generation: this.generation,
      session: this.session,
      clientId: this.#controllerClientId,
      token: this.#controllerToken,
      revision: this.#controllerRevision,
    };
  }

  #handoffKey(lease: SessionRuntimeControllerLease, targetClientId: string): string {
    return `${this.#leaseKey(lease)}\0${targetClientId}`;
  }

  #leaseKey(lease: SessionRuntimeControllerLease): string {
    return `${lease.generation}\0${lease.session}\0${lease.clientId}\0${lease.token}\0${lease.revision}`;
  }

  #isCurrentControllerLease(lease: SessionRuntimeControllerLease): boolean {
    return (
      lease.generation === this.generation &&
      lease.session === this.session &&
      lease.clientId === this.#controllerClientId &&
      lease.token === this.#controllerToken &&
      lease.revision === this.#controllerRevision
    );
  }

  #validatedLease(lease: SessionRuntimeControllerLease): SessionRuntimeControllerLease {
    const parsed = SessionRuntimeControllerLeaseSchemaZ.safeParse(lease);
    if (!parsed.success) {
      throw new SessionRuntimeControllerLeaseError(
        "stale-controller-lease",
        "The controller lease is malformed or belongs to another session generation.",
      );
    }
    return parsed.data;
  }

  #publishAuthority(): void {
    if (this.#disposed) return;
    const snapshot = this.#authority.snapshot();
    for (const listener of this.#authorityListeners) listener(snapshot);
  }
}

class SessionRuntimeConsumerImpl implements SessionRuntimeConsumer {
  readonly #runtime: SessionRuntime;
  readonly generation: SessionRuntimeGeneration;
  readonly session: string;
  readonly clientId: string;
  readonly #subscriptions = new Set<MirrorSubscription>();
  readonly #replicaSubscriptions = new Set<TerminalReplicaSubscription>();
  readonly #deliveryConnections = new Set<TerminalDeliveryConnection>();
  readonly #closedListeners = new Set<(cause: SessionDropCause) => void>();
  #closed = false;

  constructor(
    runtime: SessionRuntime,
    readonly surface: string,
    clientId: string,
  ) {
    this.#runtime = runtime;
    this.generation = runtime.generation;
    this.session = runtime.session;
    this.clientId = clientId;
  }

  controllerRole(): SessionRuntimeControllerRole {
    this.#assertOpen();
    return this.#runtime.controllerRole(this.clientId);
  }

  controllerSnapshot(): SessionRuntimeControllerSnapshot {
    this.#assertOpen();
    return this.#runtime.controllerSnapshot();
  }

  authoritySnapshot(): SessionRuntimeAuthoritySnapshot {
    this.#assertOpen();
    return this.#runtime.authoritySnapshot();
  }

  onAuthoritySnapshot(listener: (snapshot: SessionRuntimeAuthoritySnapshot) => void): () => void {
    this.#assertOpen();
    return this.#runtime.onAuthoritySnapshot(listener);
  }

  updatePresence(state: SessionRuntimePresenceState): void {
    this.#assertOpen();
    this.#runtime.updatePresence(this.clientId, state);
  }

  noteActivity(activity: SessionRuntimeActivityKind): void {
    this.#assertOpen();
    this.#runtime.noteActivity(this.clientId, activity);
  }

  acquireAuthority(authority: SessionRuntimeAuthorityKind): SessionRuntimeAuthorityLease | null {
    this.#assertOpen();
    return this.#runtime.acquireAuthority(this.clientId, authority);
  }

  assertGeometryAuthority(lease: SessionRuntimeAuthorityLease): void {
    this.#assertOpen();
    this.#runtime.assertGeometryAuthority(this.clientId, lease);
  }

  releaseAuthority(authority: SessionRuntimeAuthorityKind): void {
    this.#assertOpen();
    this.#runtime.releaseAuthority(this.clientId, authority);
  }

  acquireController(): SessionRuntimeControllerLease {
    this.#assertOpen();
    return this.#runtime.acquireController(this.clientId);
  }

  handoffController(
    lease: SessionRuntimeControllerLease,
    targetClientId: string,
  ): SessionRuntimeControllerLease {
    this.#assertOpen();
    return this.#runtime.handoffController(this.clientId, lease, targetClientId);
  }

  releaseController(lease: SessionRuntimeControllerLease): void {
    this.#assertOpen();
    this.#runtime.releaseController(this.clientId, lease);
  }

  submitIntent(
    lease: SessionRuntimeControllerLease,
    operationId: string,
    intent: SessionRuntimeSemanticIntent,
  ): Promise<SessionRuntimeIntentResult> {
    this.#assertOpen();
    return this.#runtime.submitIntent(this.clientId, lease, operationId, intent);
  }

  sendInput(
    lease: SessionRuntimeControllerLease,
    semanticPaneId: string,
    input: SessionRuntimeTerminalInput,
    performanceTraceId?: string,
    causalProbe?: CausalCellProbeV1,
    onCausalResult?: (result: CausalCellLedgerResult) => void,
    expectedLifetime?: PaneStreamInputLifetime,
  ): void {
    this.#assertOpen();
    this.#runtime.sendInput(
      this.clientId,
      lease,
      semanticPaneId,
      input,
      performanceTraceId,
      causalProbe,
      onCausalResult,
      expectedLifetime,
    );
  }

  failCausalCellProbe(
    semanticPaneId: string,
    traceId: string,
    reason: CausalCellFailureReasonV1,
  ): void {
    this.#runtime.failCausalCellProbe(semanticPaneId, traceId, reason);
  }

  fitViewport(
    lease: SessionRuntimeControllerLease,
    cols: number,
    rows: number,
    semanticWindowId?: string,
  ): void {
    this.#assertOpen();
    this.#runtime.fitViewport(this.clientId, lease, cols, rows, semanticWindowId);
  }

  setCellPixels(width: number, height: number, precise?: { width: number; height: number }): void {
    this.#assertOpen();
    this.#runtime.setCellPixels(this.clientId, width, height, precise);
  }

  fitViewportWithAuthority(
    lease: SessionRuntimeAuthorityLease,
    cols: number,
    rows: number,
    semanticWindowId?: string,
  ): void {
    this.#assertOpen();
    this.#runtime.fitViewportWithAuthority(this.clientId, lease, cols, rows, semanticWindowId);
  }

  async describe(): Promise<MirrorSessionDescription> {
    this.#assertOpen();
    return await this.#runtime.describe();
  }

  async subscribe(
    semanticPaneId: string,
    onEvent: (event: MirrorPaneEvent) => void,
    onLayout?: (event: MirrorLayoutEvent) => void,
  ): Promise<MirrorSubscription> {
    this.#assertOpen();
    const upstream = await this.#runtime.subscribe(semanticPaneId, onEvent, onLayout);
    if (this.#closed) {
      await upstream.close();
      throw new Error(`SessionRuntime consumer ${this.surface} is closed`);
    }
    let closed = false;
    const subscription: MirrorSubscription = {
      ...upstream,
      close: async () => {
        if (closed) return;
        closed = true;
        this.#subscriptions.delete(subscription);
        await upstream.close();
      },
    };
    this.#subscriptions.add(subscription);
    return subscription;
  }

  async subscribeReplica(
    semanticPaneId: string,
    onUpdate: (update: CanonicalTerminalReplicaUpdate) => void,
  ): Promise<TerminalReplicaSubscription> {
    this.#assertOpen();
    const upstream = await this.#runtime.subscribeReplica(semanticPaneId, onUpdate);
    if (this.#closed) {
      await upstream.close();
      throw new Error(`SessionRuntime consumer ${this.surface} is closed`);
    }
    let closed = false;
    const subscription: TerminalReplicaSubscription = {
      ...upstream,
      close: async () => {
        if (closed) return;
        closed = true;
        this.#replicaSubscriptions.delete(subscription);
        await upstream.close();
      },
    };
    this.#replicaSubscriptions.add(subscription);
    return subscription;
  }

  async openTerminalDelivery(
    deliverySubscriberId: string,
    deliveryRequestId: string,
    semanticPaneId: string,
    offer: TerminalDeliveryOffer,
    onMessage: (message: TerminalDeliveryServerMessage) => void | Promise<void>,
    deliveryWorkspaceName?: string,
    options?: TerminalDeliveryOpenOptions,
  ): Promise<TerminalDeliveryConnection> {
    const address = WorkspaceIdSchemaZ.parse(deliveryWorkspaceName ?? this.session);
    this.#assertOpen();
    const upstream = await this.#runtime.openTerminalDelivery(
      this.clientId,
      this.surface,
      deliverySubscriberId,
      deliveryRequestId,
      semanticPaneId,
      offer,
      onMessage,
      address,
      options,
    );
    if (this.#closed) {
      await upstream.close();
      throw new Error(`SessionRuntime consumer ${this.surface} is closed`);
    }
    let closed = false;
    const connection: TerminalDeliveryConnection = {
      negotiation: upstream.negotiation,
      closed: upstream.closed,
      ack: (ack: TerminalDeliveryAck) => upstream.ack(ack),
      ...(upstream.projectionReceipt ? { projectionReceipt: upstream.projectionReceipt } : {}),
      ...(upstream.materialize ? { materialize: upstream.materialize } : {}),
      ...(upstream.historyRequest ? { historyRequest: upstream.historyRequest } : {}),
      ...(upstream.prioritize ? { prioritize: upstream.prioritize } : {}),
      ...(upstream.pressure ? { pressure: upstream.pressure } : {}),
      ...(upstream.onScreen ? { onScreen: upstream.onScreen } : {}),
      ...(upstream.resumed ? { resumed: upstream.resumed } : {}),
      nack: (nack: TerminalDeliveryNack) => upstream.nack(nack),
      setVisibility: (visibility: TerminalDeliveryVisibility) => upstream.setVisibility(visibility),
      close: async () => {
        if (closed) return;
        closed = true;
        this.#deliveryConnections.delete(connection);
        await upstream.close();
      },
      ...(upstream.graphics ? { graphics: upstream.graphics } : {}),
    };
    this.#deliveryConnections.add(connection);
    return connection;
  }

  #closeFailures = 0;

  qualificationListeners() {
    return Object.freeze({
      closeFailures: this.#closeFailures,
      mirrorSubscriptions: this.#subscriptions.size,
      replicaSubscriptions: this.#replicaSubscriptions.size,
      deliveryConnections: this.#deliveryConnections.size,
    });
  }

  onClosed(listener: (cause: SessionDropCause) => void): () => void {
    this.#assertOpen();
    this.#closedListeners.add(listener);
    return () => this.#closedListeners.delete(listener);
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    const closedListeners = [...this.#closedListeners];
    this.#closedListeners.clear();
    const subscriptions = [...this.#subscriptions];
    const replicaSubscriptions = [...this.#replicaSubscriptions];
    const deliveryConnections = [...this.#deliveryConnections];
    this.#subscriptions.clear();
    this.#replicaSubscriptions.clear();
    this.#deliveryConnections.clear();
    // Authority retirement is synchronous. A slow/frozen mirror subscription
    // must never keep controller leases or previously issued handles alive.
    this.#runtime.release(this);
    for (const listener of closedListeners) listener(this.#runtime.dropCause);
    const mirrorResults = await Promise.allSettled(
      subscriptions.map((subscription) => subscription.close()),
    );
    const replicaResults = await Promise.allSettled(
      replicaSubscriptions.map((subscription) => subscription.close()),
    );
    const deliveryResults = await Promise.allSettled(
      deliveryConnections.map((connection) => connection.close()),
    );
    this.#closeFailures += [...mirrorResults, ...replicaResults, ...deliveryResults].filter(
      (result) => result.status === "rejected",
    ).length;
  }

  #assertOpen(): void {
    if (this.#closed) throw new Error(`SessionRuntime consumer ${this.surface} is closed`);
  }
}
