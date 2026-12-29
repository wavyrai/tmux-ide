import { z } from "zod";
import {
  WorkspaceIdSchemaZ,
  TerminalAttachmentSemanticPaneIdSchemaZ,
  SessionRuntimeSemanticIntentSchemaZ,
  type SessionRuntimeControllerLease,
  type WorkspaceMultiplexerMutationResult,
  type SessionRuntimeActivityKind,
  type SessionRuntimeAuthorityKind,
  type SessionRuntimeAuthorityLease,
  type SessionRuntimeAuthoritySnapshot,
  type SessionRuntimePresenceState,
  type SessionRuntimeSemanticIntent,
  type SessionRuntimeTerminalInput,
  type CausalCellProbeV1,
  type PaneStreamInputLifetime,
  type TerminalDeliveryOffer,
  type TerminalDeliveryServerMessage,
} from "@tmux-ide/contracts";
import type {
  SessionDropCause,
  SessionRuntimeConsumer,
  SessionRuntimeExecutionHandle,
  SessionRuntimeRegistry,
} from "./registry.ts";
import { SessionRuntimeControllerLeaseError } from "./registry.ts";
import type { CausalCellLedgerResult } from "./causal-cell-ledger.ts";
import type { TerminalDeliveryOpenOptions } from "./terminal-delivery-hub.ts";

const TransportSchemaZ = z.enum(["terminal-attachment", "pane-stream"]);
const LeaseIdSchemaZ = z.uuid();
const HostClientIdSchemaZ = z
  .string()
  .min(1)
  .max(4096)
  .refine((v) => !/[\0\r\n]/u.test(v));

export type SessionRuntimeTransport = z.infer<typeof TransportSchemaZ>;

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

export interface SessionRuntimeTransportBindingRequest {
  readonly transport: SessionRuntimeTransport;
  readonly transportLeaseId: string;
  readonly diagnosticRequestId?: string;
  readonly session: string;
  /** Minted by the trusted host generation, never accepted from renderer JSON. */
  readonly hostClientId: string;
  /** Exact daemon-resolved grant. */
  readonly allowedSourcePaneIds: readonly string[];
  readonly interactive: boolean;
  readonly ownsGeometry?: boolean;
  /** New authority protocol; skips implicit v1 controller acquisition. */
  readonly explicitAuthority?: boolean;
}

interface SharedClient {
  readonly consumer: SessionRuntimeConsumer;
  refs: number;
  interactiveRefs: number;
  lease: SessionRuntimeControllerLease | null;
  readonly grantRefs: Map<string, number>;
  /** Live geometry-capable transports in admission order; newest wins. */
  readonly geometryTransportLeaseIds: string[];
}

function assertLiveScope(
  shared: SharedClient,
  lease: SessionRuntimeControllerLease,
  semanticPaneId?: string,
): void {
  if (shared.interactiveRefs <= 0 || shared.lease !== lease) {
    throw new SessionRuntimeControllerLeaseError(
      "stale-controller-lease",
      "The transport no longer owns live interactive authority.",
    );
  }
  if (semanticPaneId !== undefined && (shared.grantRefs.get(semanticPaneId) ?? 0) <= 0) {
    throw new SessionRuntimeControllerLeaseError(
      "invalid-source-pane-binding",
      "The source pane is no longer in the host's live transport grant.",
    );
  }
}

function assertLiveControllerPrincipal(
  shared: SharedClient,
  lease: SessionRuntimeControllerLease,
): void {
  if (shared.lease !== lease) {
    throw new SessionRuntimeControllerLeaseError(
      "stale-controller-lease",
      "The host no longer owns session controller authority.",
    );
  }
}

function holdsCurrentLease(shared: SharedClient): boolean {
  const lease = shared.lease;
  if (!lease) return false;
  const snapshot = shared.consumer.controllerSnapshot();
  return snapshot.controllerClientId === lease.clientId && snapshot.revision === lease.revision;
}

/**
 * Gives the controller back. The session may have taken it away meanwhile, as
 * when a rename left its windows with two names; then there is nothing to give.
 */
function surrenderController(shared: SharedClient): void {
  const { lease } = shared;
  shared.lease = null;
  if (!lease) return;
  try {
    shared.consumer.releaseController(lease);
  } catch (error) {
    if (
      !(error instanceof SessionRuntimeControllerLeaseError) ||
      error.code !== "stale-controller-lease"
    )
      throw error;
  }
}

const clientsByRegistry = new WeakMap<object, Map<string, SharedClient>>();

function authenticatedSurface(transport: SessionRuntimeTransport, hostClientId: string): string {
  // The production host and development gateway mint these principals
  // server-side and bind them to the document session before either transport
  // reaches the daemon. Classify both transports identically so an attachment
  // that arrives before pane-stream cannot poison the shared client's surface.
  if (
    /^(?:web|dev-web):[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(
      hostClientId,
    )
  )
    return "web";
  if (transport !== "pane-stream") return transport;
  if (/^opentui:[1-9][0-9]*$/u.test(hostClientId)) return "opentui";
  // `dev-web-direct` is generated inside the weaker direct browser host and is
  // intentionally not treated as an authenticated server-minted principal.
  return transport;
}

export class SessionRuntimeTransportBinding {
  readonly #binder: SessionRuntimeTransportBinder;
  readonly #shared: SharedClient;
  readonly #allowedSourcePaneIds: Set<string>;
  readonly #contributedSourcePaneIds: Set<string>;
  readonly #interactive: boolean;
  readonly #explicitAuthority: boolean;
  readonly #deliverySubscriberId: string;
  readonly #transportLeaseId: string;
  readonly #diagnosticRequestId: string;
  readonly #intentHandles = new Map<string, SessionRuntimeExecutionHandle>();
  readonly #causalCellProbes = new Map<string, string>();
  #baseHandle: SessionRuntimeExecutionHandle | null;
  #baseHandleLease: SessionRuntimeControllerLease | null;
  #geometryAuthorityLease: SessionRuntimeAuthorityLease | null = null;
  #closed = false;

  get explicitAuthority(): boolean {
    return this.#explicitAuthority;
  }

  constructor(
    binder: SessionRuntimeTransportBinder,
    shared: SharedClient,
    allowedSourcePaneIds: readonly string[],
    contributedSourcePaneIds: readonly string[],
    interactive: boolean,
    transportLeaseId: string,
    diagnosticRequestId: string,
    ownsGeometry: boolean,
    explicitAuthority: boolean,
  ) {
    this.#binder = binder;
    this.#shared = shared;
    this.#allowedSourcePaneIds = new Set(allowedSourcePaneIds);
    this.#contributedSourcePaneIds = new Set(contributedSourcePaneIds);
    this.#interactive = interactive;
    this.#explicitAuthority = explicitAuthority;
    // Host identity is the stable controller principal. Delivery identity is a
    // transport lifecycle: overlapping reconnects need independent ACK,
    // visibility and close namespaces even when they share controller power.
    this.#deliverySubscriberId = `${shared.consumer.clientId}:${transportLeaseId}`;
    this.#transportLeaseId = transportLeaseId;
    this.#diagnosticRequestId = diagnosticRequestId;
    if (interactive && ownsGeometry) shared.geometryTransportLeaseIds.push(transportLeaseId);
    if (interactive && !explicitAuthority && shared.lease === null)
      shared.lease = shared.consumer.acquireController();
    const lease = shared.lease;
    this.#baseHandle =
      interactive && lease
        ? binder.registry.createExecutionHandle(
            shared.consumer,
            lease,
            allowedSourcePaneIds,
            (semanticPaneId) => {
              this.#assertIntentScopeOpen();
              assertLiveScope(shared, lease, semanticPaneId);
              if (semanticPaneId !== undefined && !this.#allowedSourcePaneIds.has(semanticPaneId)) {
                throw new SessionRuntimeControllerLeaseError(
                  "invalid-source-pane-binding",
                  "The pane is outside this transport binding's live grant.",
                );
              }
            },
          )
        : null;
    this.#baseHandleLease = this.#baseHandle ? lease : null;
  }

  get generation(): string {
    return this.#shared.consumer.generation;
  }
  get session(): string {
    return this.#shared.consumer.session;
  }
  get clientId(): string {
    return this.#shared.consumer.clientId;
  }

  get surface(): string {
    return this.#shared.consumer.surface;
  }

  get deliveryLaneId(): string {
    return this.#deliverySubscriberId;
  }

  get deliveryRequestId(): string {
    return this.#diagnosticRequestId;
  }

  authoritySnapshot(): SessionRuntimeAuthoritySnapshot {
    this.#assertOpen();
    return this.#shared.consumer.authoritySnapshot();
  }

  /** One-way first-use adapter for clients that predate authority frames. */
  activateLegacyAuthority(geometry: boolean): SessionRuntimeAuthoritySnapshot {
    this.#assertOpen();
    if (!this.#interactive) return this.#shared.consumer.authoritySnapshot();
    this.#binder.activateController(this.#shared);
    this.#shared.consumer.acquireAuthority("input");
    if (geometry) this.#shared.consumer.acquireAuthority("geometry");
    return this.#shared.consumer.authoritySnapshot();
  }

  onAuthoritySnapshot(listener: (snapshot: SessionRuntimeAuthoritySnapshot) => void): () => void {
    this.#assertOpen();
    return this.#shared.consumer.onAuthoritySnapshot(listener);
  }

  /** Told when the daemon drops the session under this transport. */
  onSessionDropped(listener: (cause: SessionDropCause) => void): () => void {
    this.#assertOpen();
    return this.#shared.consumer.onClosed?.(listener) ?? (() => undefined);
  }

  updatePresence(state: SessionRuntimePresenceState): SessionRuntimeAuthoritySnapshot {
    this.#assertOpen();
    this.#shared.consumer.updatePresence(state);
    return this.#shared.consumer.authoritySnapshot();
  }

  noteActivity(activity: SessionRuntimeActivityKind): SessionRuntimeAuthoritySnapshot {
    this.#assertOpen();
    this.#shared.consumer.noteActivity(activity);
    return this.#shared.consumer.authoritySnapshot();
  }

  requestAuthority(authority: SessionRuntimeAuthorityKind): SessionRuntimeAuthorityLease | null {
    this.#assertOpen();
    if (!this.#interactive) return null;
    if (authority === "input" && this.#explicitAuthority) {
      // Synchronize the historical execution controller first. Its internal
      // handoff updates the arbiter without publishing; the explicit claim
      // below then publishes one snapshot where UI owner and executor agree.
      this.#binder.activateController(this.#shared);
    }
    const lease = this.#shared.consumer.acquireAuthority(authority);
    if (authority === "geometry") {
      const previousIndex = this.#shared.geometryTransportLeaseIds.indexOf(this.#transportLeaseId);
      if (previousIndex >= 0) this.#shared.geometryTransportLeaseIds.splice(previousIndex, 1);
      this.#geometryAuthorityLease = lease;
      if (lease) this.#shared.geometryTransportLeaseIds.push(this.#transportLeaseId);
    }
    return lease;
  }

  releaseAuthority(authority: SessionRuntimeAuthorityKind): SessionRuntimeAuthoritySnapshot {
    this.#assertOpen();
    // It holds nothing itself; what its client holds belongs to another stream.
    if (!this.#interactive) return this.#shared.consumer.authoritySnapshot();
    if (authority === "geometry") {
      const geometryIndex = this.#shared.geometryTransportLeaseIds.indexOf(this.#transportLeaseId);
      const wasCurrent =
        geometryIndex >= 0 && geometryIndex === this.#shared.geometryTransportLeaseIds.length - 1;
      if (geometryIndex >= 0) this.#shared.geometryTransportLeaseIds.splice(geometryIndex, 1);
      this.#geometryAuthorityLease = null;
      if (wasCurrent && this.#shared.geometryTransportLeaseIds.length === 0) {
        this.#shared.consumer.releaseAuthority("geometry");
      }
      return this.#shared.consumer.authoritySnapshot();
    }
    if (authority === "input" && this.#explicitAuthority && this.#shared.lease) {
      this.#baseHandle = null;
      this.#baseHandleLease = null;
      this.#intentHandles.clear();
      surrenderController(this.#shared);
      // releaseController uses the compatibility adapter directly; publish
      // the now-empty input authority snapshot through the typed seam.
      this.#shared.consumer.releaseAuthority("input");
    } else {
      this.#shared.consumer.releaseAuthority(authority);
    }
    return this.#shared.consumer.authoritySnapshot();
  }

  assertController(semanticPaneId?: string): void {
    this.#assertOpen();
    if (!this.#interactive) throw new Error("Passive transport has no input authority");
    this.#ensureBaseHandle();
    if (!this.#baseHandle)
      throw new SessionRuntimeControllerLeaseError(
        "stale-controller-lease",
        "The interactive transport does not own input authority.",
      );
    this.#binder.registry.assertExecutionHandle(this.#baseHandle, semanticPaneId);
  }

  /**
   * The session's pane set changed under this live transport (#723). The
   * caller is the daemon's own stream boundary, and the panes come from its
   * trusted inventory of this binding's session: a client can never name a
   * pane here. The grant stays exact: added panes join it, removed panes leave
   * it, and every execution handle is rebuilt from the amended set.
   * All-or-nothing: an invalid pane id changes nothing.
   */
  amendPaneGrant(change: {
    readonly added: readonly string[];
    readonly removed: readonly string[];
  }): void {
    this.#assertOpen();
    const added = change.added.map((paneId) =>
      TerminalAttachmentSemanticPaneIdSchemaZ.parse(paneId),
    );
    const removed = change.removed.map((paneId) =>
      TerminalAttachmentSemanticPaneIdSchemaZ.parse(paneId),
    );
    for (const paneId of removed) {
      if (!this.#allowedSourcePaneIds.delete(paneId)) continue;
      if (!this.#contributedSourcePaneIds.delete(paneId)) continue;
      const next = (this.#shared.grantRefs.get(paneId) ?? 0) - 1;
      if (next > 0) this.#shared.grantRefs.set(paneId, next);
      else this.#shared.grantRefs.delete(paneId);
    }
    for (const paneId of added) {
      if (this.#allowedSourcePaneIds.has(paneId)) continue;
      this.#allowedSourcePaneIds.add(paneId);
      // As at bind: only an interactive transport contributes authorship.
      if (!this.#interactive) continue;
      this.#contributedSourcePaneIds.add(paneId);
      this.#shared.grantRefs.set(paneId, (this.#shared.grantRefs.get(paneId) ?? 0) + 1);
    }
    // Handles carry a copy of the grant; the next use rebuilds them.
    this.#baseHandle = null;
    this.#baseHandleLease = null;
    this.#intentHandles.clear();
  }

  openTerminalDelivery(
    semanticPaneId: string,
    offer: TerminalDeliveryOffer,
    onMessage: (message: TerminalDeliveryServerMessage) => void | Promise<void>,
    deliveryWorkspaceName?: string,
    options?: TerminalDeliveryOpenOptions,
  ) {
    const address = WorkspaceIdSchemaZ.parse(deliveryWorkspaceName ?? this.session);
    this.#assertOpen();
    if (!this.#allowedSourcePaneIds.has(semanticPaneId)) {
      throw new SessionRuntimeControllerLeaseError(
        "invalid-source-pane-binding",
        "The pane is not in the transport's live grant.",
      );
    }
    return this.#shared.consumer.openTerminalDelivery(
      this.#deliverySubscriberId,
      this.#diagnosticRequestId,
      semanticPaneId,
      offer,
      onMessage,
      address,
      options,
    );
  }

  submitIntent(operationId: string, intentInput: SessionRuntimeSemanticIntent) {
    this.#assertOpen();
    const intent = SessionRuntimeSemanticIntentSchemaZ.parse(intentInput);
    const paneId = "semanticPaneId" in intent ? intent.semanticPaneId : undefined;
    this.assertController(paneId);
    if (!this.#shared.lease) {
      throw new SessionRuntimeControllerLeaseError(
        "stale-controller-lease",
        "The transport no longer owns controller authority.",
      );
    }
    const geometryFence =
      intent.verb === "workspace.pane.resize" || intent.verb === "workspace.window.split.resize"
        ? this.#captureResizeGeometryFence()
        : undefined;
    const scopeKey = paneId ?? "session";
    // Geometry authority is operation-specific; never reuse an input-only handle.
    let handle = geometryFence ? undefined : this.#intentHandles.get(scopeKey);
    if (!handle) {
      const lease = this.#shared.lease;
      handle = this.#binder.registry.createExecutionHandle(
        this.#shared.consumer,
        lease,
        [...this.#allowedSourcePaneIds],
        () => {
          this.#assertIntentScopeOpen();
          geometryFence?.();
          assertLiveScope(this.#shared, lease, paneId);
          if (paneId !== undefined && !this.#allowedSourcePaneIds.has(paneId)) {
            throw new SessionRuntimeControllerLeaseError(
              "invalid-source-pane-binding",
              "The pane is outside this transport binding's live grant.",
            );
          }
        },
        geometryFence,
      );
      if (!geometryFence) this.#intentHandles.set(scopeKey, handle);
    }
    // Existing viewer transport protocol acknowledges reads without returning contents.
    // Private snapshots are available only through the dedicated automation boundary.
    return this.#binder.registry
      .submitAuthenticatedIntent(handle, operationId, intent)
      .then((result): WorkspaceMultiplexerMutationResult | void => {
        if (!result || result.verb === "workspace.pane.read") return;
        return result;
      });
  }

  #captureResizeGeometryFence(): () => void {
    const assertTransport = () => {
      this.#assertOpen();
      if (this.#shared.geometryTransportLeaseIds.at(-1) !== this.#transportLeaseId)
        throw new SessionRuntimeControllerLeaseError(
          "invalid-client-capability",
          "The transport does not own the live geometry lease.",
        );
    };
    assertTransport();
    const lease = this.#explicitAuthority
      ? this.#geometryAuthorityLease
      : this.requestAuthority("geometry");
    if (!lease)
      throw new SessionRuntimeControllerLeaseError(
        "stale-controller-lease",
        "Geometry authority retired.",
      );
    const captured = Object.freeze({ ...lease });
    const authorize = () => {
      assertTransport();
      if (
        !this.#geometryAuthorityLease ||
        !sameAuthorityLease(captured, this.#geometryAuthorityLease)
      )
        throw new SessionRuntimeControllerLeaseError(
          "stale-controller-lease",
          "Geometry authority retired.",
        );
      this.#shared.consumer.assertGeometryAuthority(captured);
    };
    authorize();
    return authorize;
  }

  sendInput(
    semanticPaneId: string,
    input: SessionRuntimeTerminalInput,
    performanceTraceId?: string,
    causalProbe?: CausalCellProbeV1,
    onCausalResult?: (result: CausalCellLedgerResult) => void,
    expectedLifetime?: PaneStreamInputLifetime,
  ): void {
    this.assertController(semanticPaneId);
    const lease = this.#shared.lease;
    if (!lease) {
      throw new SessionRuntimeControllerLeaseError(
        "stale-controller-lease",
        "The transport no longer owns controller authority.",
      );
    }
    if (causalProbe) this.#causalCellProbes.set(causalProbe.traceId, semanticPaneId);
    try {
      this.#shared.consumer.sendInput(
        lease,
        semanticPaneId,
        input,
        performanceTraceId,
        causalProbe,
        causalProbe
          ? (result) => {
              this.#causalCellProbes.delete(causalProbe.traceId);
              onCausalResult?.(result);
            }
          : onCausalResult,
        expectedLifetime,
      );
    } catch (error) {
      if (causalProbe) this.#causalCellProbes.delete(causalProbe.traceId);
      throw error;
    }
  }

  setCellPixels(width: number, height: number, precise?: { width: number; height: number }): void {
    this.#assertOpen();
    // The size counts for every viewer of the session. Not an error: a client
    // may report it on each stream without knowing which ones may set it.
    if (!this.#interactive) return;
    this.#shared.consumer.setCellPixels?.(width, height, precise);
  }

  fitViewport(
    expectedLease: SessionRuntimeAuthorityLease,
    cols: number,
    rows: number,
    semanticWindowId?: string,
  ): void {
    this.#assertOpen();
    if (this.#shared.geometryTransportLeaseIds.at(-1) !== this.#transportLeaseId) {
      throw new SessionRuntimeControllerLeaseError(
        "invalid-client-capability",
        "The transport does not own the live geometry lease.",
      );
    }
    if (!this.#explicitAuthority) {
      const controller = this.#shared.lease;
      if (!controller)
        throw new SessionRuntimeControllerLeaseError(
          "stale-controller-lease",
          "Geometry authority retired.",
        );
      if (semanticWindowId === undefined) this.#shared.consumer.fitViewport(controller, cols, rows);
      else this.#shared.consumer.fitViewport(controller, cols, rows, semanticWindowId);
      return;
    }
    const lease = this.#geometryAuthorityLease;
    if (!lease || !sameAuthorityLease(lease, expectedLease))
      throw new SessionRuntimeControllerLeaseError(
        "stale-controller-lease",
        "Geometry authority retired.",
      );
    if (semanticWindowId === undefined)
      this.#shared.consumer.fitViewportWithAuthority(lease, cols, rows);
    else this.#shared.consumer.fitViewportWithAuthority(lease, cols, rows, semanticWindowId);
  }

  executionHandleForSource(semanticPaneId: string): SessionRuntimeExecutionHandle {
    this.assertController(semanticPaneId);
    return this.#binder.registry.bindExecutionSource(this.#baseHandle!, semanticPaneId);
  }

  handoffController(target: SessionRuntimeTransportBinding): void {
    this.#assertOpen();
    target.#assertOpen();
    // TODO(m56.1e-c): handoff needs an explicit transport-mode transition so
    // a passive descriptor can be reissued as interactive before receiving
    // controller power. Until that protocol exists, accepting this target
    // would lie about its effective viewer mode.
    if (!target.#interactive)
      throw new Error("Cannot hand controller authority to a passive transport");
    if (target.#shared === this.#shared) return;
    if (!this.#shared.lease) throw new Error("Transport is not the controller");
    const handedOff = this.#shared.consumer.handoffController(
      this.#shared.lease,
      target.#shared.consumer.clientId,
    );
    this.#shared.lease = null;
    target.#shared.lease = handedOff;
    this.#baseHandle = null;
    this.#baseHandleLease = null;
    this.#intentHandles.clear();
    target.#intentHandles.clear();
    target.#baseHandle = target.#binder.registry.createExecutionHandle(
      target.#shared.consumer,
      handedOff,
      [...target.#allowedSourcePaneIds],
      (semanticPaneId) => assertLiveScope(target.#shared, handedOff, semanticPaneId),
    );
    target.#baseHandleLease = handedOff;
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    for (const [traceId, semanticPaneId] of [...this.#causalCellProbes]) {
      this.#shared.consumer.failCausalCellProbe(semanticPaneId, traceId, "transport-closed");
    }
    this.#causalCellProbes.clear();
    const geometryIndex = this.#shared.geometryTransportLeaseIds.indexOf(this.#transportLeaseId);
    const wasCurrent =
      geometryIndex >= 0 && geometryIndex === this.#shared.geometryTransportLeaseIds.length - 1;
    if (geometryIndex >= 0) this.#shared.geometryTransportLeaseIds.splice(geometryIndex, 1);
    this.#geometryAuthorityLease = null;
    if (wasCurrent && this.#shared.geometryTransportLeaseIds.length === 0) {
      try {
        this.#shared.consumer.releaseAuthority("geometry");
      } catch {
        // A concurrently retired generation already invalidated this exact lease.
      }
    }
    this.#intentHandles.clear();
    await this.#binder.release(this.#shared, this.#contributedSourcePaneIds, this.#interactive);
  }

  toJSON(): { generation: string; session: string; clientId: string; interactive: boolean } {
    return {
      generation: this.generation,
      session: this.session,
      clientId: this.clientId,
      interactive: this.#interactive,
    };
  }

  #assertOpen(): void {
    if (this.#closed) throw new Error("SessionRuntime transport binding is closed");
  }

  #ensureBaseHandle(): void {
    if (this.#baseHandle && this.#baseHandleLease === this.#shared.lease) return;
    if (this.#baseHandle) {
      this.#baseHandle = null;
      this.#baseHandleLease = null;
      this.#intentHandles.clear();
    }
    if (!this.#interactive || !this.#shared.lease) return;
    const lease = this.#shared.lease;
    this.#baseHandle = this.#binder.registry.createExecutionHandle(
      this.#shared.consumer,
      lease,
      [...this.#allowedSourcePaneIds],
      (semanticPaneId) => {
        this.#assertIntentScopeOpen();
        assertLiveScope(this.#shared, lease, semanticPaneId);
        if (semanticPaneId !== undefined && !this.#allowedSourcePaneIds.has(semanticPaneId)) {
          throw new SessionRuntimeControllerLeaseError(
            "invalid-source-pane-binding",
            "The pane is outside this transport binding's live grant.",
          );
        }
      },
    );
    this.#baseHandleLease = lease;
  }

  #assertIntentScopeOpen(): void {
    if (!this.#closed) return;
    throw new SessionRuntimeControllerLeaseError(
      "invalid-source-pane-binding",
      "The transport binding closed before the queued operation reached its effect.",
    );
  }
}

export class SessionRuntimeTransportBinder {
  readonly registry: Pick<
    SessionRuntimeRegistry,
    | "connect"
    | "generation"
    | "createExecutionHandle"
    | "bindExecutionSource"
    | "assertExecutionHandle"
    | "submitAuthenticatedIntent"
  >;
  readonly #clients: Map<string, SharedClient>;

  constructor(registry: SessionRuntimeTransportBinder["registry"]) {
    this.registry = registry;
    const registryKey = registry as object;
    const existing = clientsByRegistry.get(registryKey);
    this.#clients = existing ?? new Map<string, SharedClient>();
    if (!existing) clientsByRegistry.set(registryKey, this.#clients);
  }

  bind(request: SessionRuntimeTransportBindingRequest): SessionRuntimeTransportBinding {
    const transport = TransportSchemaZ.parse(request.transport);
    LeaseIdSchemaZ.parse(request.transportLeaseId); // connection association, never identity
    if (request.diagnosticRequestId !== undefined)
      LeaseIdSchemaZ.parse(request.diagnosticRequestId);
    const hostClientId = HostClientIdSchemaZ.parse(request.hostClientId);
    const allowedSourcePaneIds = request.allowedSourcePaneIds.map((paneId) =>
      TerminalAttachmentSemanticPaneIdSchemaZ.parse(paneId),
    );
    // Read-only subscriptions are visibility, never authorship proof. A host
    // controlling A while passively observing B may attribute only A.
    const contributedSourcePaneIds = request.interactive ? allowedSourcePaneIds : [];
    const key = `${request.session}\0${hostClientId}`;
    let shared = this.#clients.get(key);
    if (!shared) {
      shared = {
        consumer: this.registry.connect(
          request.session,
          authenticatedSurface(transport, hostClientId),
          hostClientId,
        ),
        refs: 0,
        interactiveRefs: 0,
        lease: null,
        grantRefs: new Map(),
        geometryTransportLeaseIds: [],
      };
      this.#clients.set(key, shared);
    }
    shared.refs += 1;
    if (request.interactive) shared.interactiveRefs += 1;
    for (const paneId of contributedSourcePaneIds) {
      shared.grantRefs.set(paneId, (shared.grantRefs.get(paneId) ?? 0) + 1);
    }
    try {
      return new SessionRuntimeTransportBinding(
        this,
        shared,
        allowedSourcePaneIds,
        contributedSourcePaneIds,
        request.interactive,
        request.transportLeaseId,
        request.diagnosticRequestId ?? request.transportLeaseId,
        request.ownsGeometry === true,
        request.explicitAuthority === true,
      );
    } catch (error) {
      this.release(shared, new Set(contributedSourcePaneIds), request.interactive).catch(
        () => undefined,
      );
      throw error;
    }
  }

  resolveExecutionHandle(
    session: string,
    hostClientId: string,
    sourceSemanticPaneId?: string,
  ): SessionRuntimeExecutionHandle | undefined {
    const shared = this.#clients.get(`${session}\0${hostClientId}`);
    if (!shared?.lease) return undefined;
    if (
      sourceSemanticPaneId !== undefined &&
      (shared.grantRefs.get(sourceSemanticPaneId) ?? 0) === 0
    ) {
      return undefined;
    }
    const grants = sourceSemanticPaneId === undefined ? [] : [sourceSemanticPaneId];
    const lease = shared.lease;
    const base = this.registry.createExecutionHandle(
      shared.consumer,
      lease,
      grants,
      (semanticPaneId) => {
        if (semanticPaneId === undefined) assertLiveControllerPrincipal(shared, lease);
        else assertLiveScope(shared, lease, semanticPaneId);
      },
    );
    return sourceSemanticPaneId === undefined
      ? base
      : this.registry.bindExecutionSource(base, sourceSemanticPaneId);
  }

  activateController(target: SharedClient): void {
    if (target.lease && holdsCurrentLease(target)) return;
    target.lease = null;
    const controllerClientId = target.consumer.controllerSnapshot().controllerClientId;
    const current =
      controllerClientId === null || controllerClientId === target.consumer.clientId
        ? undefined
        : [...this.#clients.values()].find(
            (candidate) =>
              candidate !== target &&
              candidate.consumer.session === target.consumer.session &&
              candidate.consumer.clientId === controllerClientId,
          );
    if (!current) {
      // Free, already ours, or held by a principal outside this binder (for
      // example the command-center owner route): plain acquisition decides.
      target.lease = target.consumer.acquireController();
      return;
    }
    // A transport-bound holder whose binding lost its executable lease can
    // never type again, yet it would keep every other viewer locked out. Re-
    // derive its exact current lease so the handoff below reclaims it; a live
    // holder simply hands off as before. Either way only one client can type.
    const previous =
      current.lease && holdsCurrentLease(current)
        ? current.lease
        : current.consumer.acquireController();
    const handedOff = current.consumer.handoffController(previous, target.consumer.clientId);
    // Drop the holder's lease only after the runtime accepted the handoff; a
    // refusal (e.g. during topology verification) must leave it executable.
    current.lease = null;
    target.lease = handedOff;
  }

  async release(
    shared: SharedClient,
    grants: ReadonlySet<string>,
    interactive: boolean,
  ): Promise<void> {
    if (shared.refs <= 0) return;
    for (const paneId of grants) {
      const next = (shared.grantRefs.get(paneId) ?? 0) - 1;
      if (next > 0) shared.grantRefs.set(paneId, next);
      else shared.grantRefs.delete(paneId);
    }
    if (interactive) {
      shared.interactiveRefs -= 1;
    }
    shared.refs -= 1;
    if (shared.refs > 0) return;
    try {
      // A same-host passive session channel keeps the controller PRINCIPAL
      // continuous across interactive pane retargeting. It contributes no
      // source-pane grant and cannot type; the lease retires with the last
      // host/session ref, while a passive-only host never acquires one.
      surrenderController(shared);
    } finally {
      // A refused surrender must never strand the controller on a client with
      // no transport: closing the consumer retires whatever it still owns.
      for (const [key, candidate] of this.#clients) {
        if (candidate === shared) this.#clients.delete(key);
      }
      await shared.consumer.close();
    }
  }
}
