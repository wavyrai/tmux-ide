import { DeviceAccess, type DeviceGrant } from "../../command-center/device-access.ts";
import * as compression from "../graphics/compress-chunk.ts";
import { NativeSurfaceProviderRegistry } from "../graphics/native-surface-provider.ts";
import { LocalImageOwner } from "../graphics/local-image-owner.ts";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readFile, lstat, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { deflateSync, inflateSync } from "node:zlib";
import { OwnedSnapshotChannel } from "../mirror/__tests__/owned-snapshot-channel.ts";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { _resetLogStateForTests, getLogBuffer } from "../../lib/log.ts";
import {
  decodeTerminalGraphicsBinary,
  decodeTerminalGraphicsCompressed,
  decodeTerminalDeliveryBinaryChunk,
  PaneStreamSemanticIntentAckFrameSchemaZ,
  PANE_STREAM_PROTOCOL_VERSION,
  PANE_STREAM_READER_CAPABILITY_VERSION,
  PANE_STREAM_READER_TOPOLOGY_BUNDLE_CAPABILITY_VERSION,
  PANE_STREAM_TOPOLOGY_IN_PLACE_CAPABILITY_VERSION,
  PANE_STREAM_MANY_PANE_CAPABILITY_VERSION,
  PANE_STREAM_REDEEM_PATH,
  PANE_STREAM_WEBSOCKET_SUBPROTOCOL,
  PaneStreamServerFrameSchemaZ,
  readPaneHeldCloseReason,
  ChatPaneBadgeSchemaZ,
} from "@tmux-ide/contracts";
import type {
  MirrorLayoutEvent,
  MirrorPaneEvent,
  MirrorSessionDescription,
} from "../mirror/events.ts";
import type { PaneStreamClientFrame } from "@tmux-ide/contracts";
import type { MirrorSubscribeRequest, MirrorSubscription } from "../mirror/mirror-service.ts";
import type { DirectTerminalSocket } from "../attachments/direct-websocket.ts";
import {
  createSessionRuntimeObservability,
  type SessionRuntimeObservability,
} from "../session-runtime/runtime-observability.ts";
import {
  connectIssuedPaneStreamRuntimeClient,
  type PaneStreamClientSocket,
  type PaneStreamInputTransportStageEvent,
} from "@tmux-ide/daemon-client/pane-stream-client";
import {
  crossProcessOneWayBounds,
  daemonToClientOneWayBounds,
  type PaneStreamClockCalibration,
} from "@tmux-ide/daemon-client/pane-stream-clock-calibration";
import {
  WorkspaceMultiplexerError,
  type WorkspaceMultiplexerErrorCode,
} from "../../lib/workspace-multiplexer-verbs.ts";
import {
  SessionRuntimeIntentError,
  type SessionRuntimeIntentOutcome,
} from "../session-runtime/semantic-mutation-executor.ts";
import { registerTerminalDeliveryObservationOrdinal } from "../session-runtime/terminal-delivery-observation-identity.ts";
import {
  SessionRuntimeControllerLeaseError,
  SessionRuntimeInputLifetimeEndedError,
  SessionRuntimeRegistry,
} from "../session-runtime/registry.ts";
import { ControlModeOwnershipRegistry } from "../mirror/control-mode-ownership.ts";
import { MirrorPaneHeldError } from "../mirror/pane-hold.ts";
import { fixtureAutoReply, fixtureState, FIXTURE } from "../mirror/__tests__/simulated-channel.ts";
import { PaneStreamLeaseManager } from "./lease-manager.ts";
import { logger } from "../../lib/log.ts";
import { createPaneStreamRuntime } from "./runtime.ts";
import {
  PANE_STREAM_DEFERRED_PANE_RETRY_DELAYS_MS,
  PANE_STREAM_OWNER_RETIRED_CLOSE,
  PANE_STREAM_TOPOLOGY_SETTLE_MS,
  PaneStreamAdmissionCoordinator,
  paneStreamCloseForRetirement,
  type PaneStreamMirror,
  type SessionRuntimePaneStreamTransportBinding,
} from "./pane-stream-websocket.ts";
import { LAYOUT_SNAPSHOT_MAX_BYTES } from "./layout-snapshot-frame.ts";

vi.mock("node:zlib", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:zlib")>();
  return { ...actual, inflateSync: vi.fn(actual.inflateSync) };
});

const INSTANCE = "00000000-0000-4000-8000-000000000099";
const ORIGIN = "tmux-ide://app";
const WS_URL = `ws://127.0.0.1:6070${PANE_STREAM_REDEEM_PATH}`;
const SESSION = "alpha";

let requestCounter = 0;
function freshRequestId(): string {
  requestCounter += 1;
  return `00000000-0000-4000-8000-${String(requestCounter).padStart(12, "0")}`;
}

class FakeSocket implements DirectTerminalSocket {
  readyState = 1;
  sentBytes = 0;
  drainedBytes = 0;
  readonly frames: unknown[] = [];
  readonly binaryFrames: Buffer[] = [];
  onTransmit: ((text: string) => void) | null = null;
  closed: { code?: number; reason?: string } | null = null;
  readonly #listeners = new Map<string, Set<(...args: never[]) => void>>();

  get bufferedAmount(): number {
    return this.sentBytes - this.drainedBytes;
  }

  send(data: string | Buffer, options?: { binary?: boolean }): void {
    if (options?.binary) {
      const bytes = Buffer.from(data);
      this.sentBytes += bytes.length;
      this.binaryFrames.push(bytes);
      return;
    }
    const text = typeof data === "string" ? data : data.toString("utf8");
    this.sentBytes += Buffer.byteLength(text, "utf8");
    this.frames.push(JSON.parse(text));
    this.onTransmit?.(text);
  }

  close(code?: number, reason?: string): void {
    if (this.closed) return;
    this.closed = { code, reason };
    this.readyState = 3;
    this.emit("close");
  }

  on(event: string, listener: (...args: never[]) => void): this {
    const set = this.#listeners.get(event) ?? new Set();
    set.add(listener);
    this.#listeners.set(event, set);
    return this;
  }

  off(event: string, listener: (...args: never[]) => void): this {
    this.#listeners.get(event)?.delete(listener);
    return this;
  }

  emit(event: string, ...args: unknown[]): void {
    for (const listener of [...(this.#listeners.get(event) ?? [])]) {
      (listener as (...inner: unknown[]) => void)(...args);
    }
  }

  message(frame: unknown, isBinary = false): void {
    const payload = typeof frame === "string" ? frame : JSON.stringify(frame);
    this.emit("message", Buffer.from(payload, "utf8"), isBinary);
  }

  drainAll(): void {
    this.drainedBytes = this.sentBytes;
  }

  framesOfType(type: string): Array<Record<string, unknown>> {
    return this.frames.filter(
      (frame): frame is Record<string, unknown> =>
        typeof frame === "object" && frame !== null && (frame as { type?: unknown }).type === type,
    );
  }
}

class LoopbackClientSocket implements PaneStreamClientSocket {
  readyState = 0;
  readonly #listeners = new Map<string, Set<(event: { data?: unknown }) => void>>();
  readonly #server: FakeSocket;
  readonly #forward: (frame: Record<string, unknown>) => void;

  constructor(server: FakeSocket, forward: (frame: Record<string, unknown>) => void) {
    this.#server = server;
    this.#forward = forward;
  }

  addEventListener(type: string, listener: (event: { data?: unknown }) => void): void {
    const listeners = this.#listeners.get(type) ?? new Set();
    listeners.add(listener);
    this.#listeners.set(type, listeners);
  }

  removeEventListener(type: string, listener: (event: { data?: unknown }) => void): void {
    this.#listeners.get(type)?.delete(listener);
  }

  send(data: string): void {
    const frame = JSON.parse(data) as Record<string, unknown>;
    queueMicrotask(() => {
      this.#forward(frame);
      this.#server.emit("message", Buffer.from(data, "utf8"), false);
    });
  }

  close(): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.#server.close();
    this.#emit("close");
  }

  open(): void {
    this.readyState = 1;
    this.#emit("open");
  }

  message(data: string): void {
    this.#emit("message", data);
  }

  #emit(type: string, data?: unknown): void {
    for (const listener of this.#listeners.get(type) ?? []) listener({ data });
  }
}

class FakeSub implements MirrorSubscription {
  readonly session: string;
  readonly semanticPaneId: string;
  readonly onEvent: (event: MirrorPaneEvent) => void;
  freezes = 0;
  thaws = 0;
  texts: string[] = [];
  keys: string[] = [];
  closedCount = 0;

  constructor(request: MirrorSubscribeRequest) {
    this.session = request.session;
    this.semanticPaneId = request.semanticPaneId;
    this.onEvent = request.onEvent;
  }

  freeze(): void {
    this.freezes += 1;
  }

  thaw(): void {
    this.thaws += 1;
  }

  sendText(text: string): void {
    this.texts.push(text);
  }

  sendKey(key: string): void {
    this.keys.push(key);
  }

  async close(): Promise<void> {
    this.closedCount += 1;
  }
}

function fixtureWindowLinks(layouts: readonly MirrorLayoutEvent[], revision = 1) {
  const links = layouts.map((layout, index) => ({
    linkId: `window-link.${String(index + 1).padStart(32, "0")}`,
    semanticWindowId: layout.semanticWindowId ?? "window.invalid",
    displayIndex: index,
  }));
  return {
    liveSessionId: `live-session.${"a".repeat(20)}`,
    linkRevision: revision,
    activeLinkId:
      links[
        Math.max(
          0,
          layouts.findIndex((layout) => layout.currentWindow),
        )
      ]?.linkId ?? `window-link.${"0".repeat(32)}`,
    links,
  };
}

class FakeMirror implements PaneStreamMirror {
  panes: string[];
  readonly subs: FakeSub[] = [];
  layoutHandlers: Array<(event: MirrorLayoutEvent) => void> = [];
  authorityHandlers: Array<
    (snapshot: {
      session: string;
      runtimeSessionId: string;
      topologyEpoch: number;
      windowLinks?: ReturnType<typeof fixtureWindowLinks>;
      layouts: readonly MirrorLayoutEvent[];
    }) => void
  > = [];
  initialLayouts: MirrorLayoutEvent[] | null = null;
  runtimeSessionId = "$1";
  layoutRuntimeSessionId = "$1";
  describeGate: Promise<void> | null = null;
  describeFailure = false;
  /** Errors the next layout subscriptions throw, one each, before any works. */
  layoutFailures: Error[] = [];
  /** #872: set by a test that watches a person's retry lift the holds. */
  liftRecoveryHolds?: (session: string, semanticPaneIds: readonly string[]) => void;

  /** A pane's window when it is not the default one (#806 window-scoped streams). */
  windowOf = new Map<string, string>();
  /** #882: panes the description lists as floating (no tiled cell). */
  floating = new Set<string>();

  constructor(panes: string[]) {
    this.panes = panes;
  }

  async describeSession(session: string): Promise<MirrorSessionDescription> {
    await this.describeGate;
    if (this.describeFailure) throw new Error("describe failed");
    return {
      session,
      panes: this.panes.map((semanticPaneId) => ({
        semanticPaneId,
        semanticWindowId: this.windowOf.get(semanticPaneId) ?? "window.mirror.w1",
        role: null,
        paneType: null,
        currentCommand: "sh",
        cwd: null,
        title: semanticPaneId,
        windowName: "main",
        active: false,
        ...(this.floating.has(semanticPaneId) ? { floating: true as const } : {}),
      })),
      diagnostics: [],
      degraded: false,
    };
  }

  async describeSessionAuthority(session: string) {
    return {
      description: await this.describeSession(session),
      runtimeSessionId: this.runtimeSessionId,
    };
  }

  async subscribe(request: MirrorSubscribeRequest): Promise<MirrorSubscription> {
    if (!this.panes.includes(request.semanticPaneId)) {
      throw new Error(`unknown semantic pane ${request.semanticPaneId}`);
    }
    const sub = new FakeSub(request);
    this.subs.push(sub);
    if (request.onLayout) this.layoutHandlers.push(request.onLayout);
    return sub;
  }

  async subscribeLayout(
    _session: string,
    onLayout: (event: MirrorLayoutEvent) => void,
    authority?: {
      readonly expectedSemanticPaneIds: readonly string[];
      readonly expectedRuntimeSessionId: string;
      readonly onAuthority?: (snapshot: {
        session: string;
        runtimeSessionId: string;
        topologyEpoch: number;
        layouts: readonly MirrorLayoutEvent[];
      }) => void;
    },
  ) {
    const failure = this.layoutFailures.shift();
    if (failure) throw failure;
    if (authority) {
      const layouts = this.initialLayouts ?? [
        {
          type: "layout" as const,
          session: SESSION,
          semanticWindowId: "window.mirror.w1",
          windowName: "main",
          currentWindow: true,
          cols: 120,
          rows: 40,
          zoomed: false,
          paneBorderStatus: "off" as const,
          panes: authority.expectedSemanticPaneIds.map((semanticPaneId, index) => ({
            semanticPaneId,
            left: index * 60,
            top: 0,
            width: 60,
            height: 40,
            active: index === 0,
          })),
        },
      ];
      const current = new Map(
        layouts.flatMap((layout) =>
          layout.semanticWindowId ? [[layout.semanticWindowId, layout] as const] : [],
        ),
      );
      let topologyEpoch = 0;
      authority.onAuthority?.({
        session: SESSION,
        runtimeSessionId: this.layoutRuntimeSessionId,
        topologyEpoch,
        layouts: [...current.values()],
        windowLinks: fixtureWindowLinks([...current.values()], topologyEpoch + 1),
      });
      if (authority.onAuthority)
        this.authorityHandlers.push((snapshot) =>
          authority.onAuthority?.({
            ...snapshot,
            windowLinks:
              snapshot.windowLinks ??
              fixtureWindowLinks(snapshot.layouts, snapshot.topologyEpoch + 1),
          }),
        );
      this.layoutHandlers.push((event) => {
        onLayout(event);
        if (event.semanticWindowId) current.set(event.semanticWindowId, event);
        topologyEpoch += 1;
        authority.onAuthority?.({
          session: event.session,
          runtimeSessionId: this.layoutRuntimeSessionId,
          topologyEpoch,
          layouts: [...current.values()],
          windowLinks: fixtureWindowLinks([...current.values()], topologyEpoch + 1),
        });
      });
    } else {
      this.layoutHandlers.push(onLayout);
    }
    return { session: SESSION, close: async () => undefined };
  }

  subFor(pane: string, index = 0): FakeSub {
    const matches = this.subs.filter((sub) => sub.semanticPaneId === pane);
    const sub = matches[index];
    if (!sub) throw new Error(`no subscription ${index} for ${pane}`);
    return sub;
  }
}

function authoritativeLayout(
  panes: readonly string[],
  options: { window?: string; current?: boolean; session?: string } = {},
): MirrorLayoutEvent {
  return {
    type: "layout",
    session: options.session ?? SESSION,
    semanticWindowId: options.window ?? "window.mirror.w1",
    windowName: "main",
    currentWindow: options.current ?? true,
    cols: 120,
    rows: 40,
    zoomed: false,
    paneBorderStatus: "off",
    panes: panes.map((semanticPaneId, index) => ({
      semanticPaneId,
      left: index * 40,
      top: 0,
      width: 40,
      height: 40,
      active: index === 0,
    })),
  };
}

interface Timer {
  callback: () => void;
  delay: number;
  cancelled: boolean;
}

function testScheduler() {
  const timers: Timer[] = [];
  const schedule = (callback: () => void, delay: number): (() => void) => {
    const timer: Timer = { callback, delay, cancelled: false };
    timers.push(timer);
    return () => {
      timer.cancelled = true;
    };
  };
  const runDue = (): void => {
    const due = timers.splice(0);
    for (const timer of due) {
      if (!timer.cancelled) timer.callback();
    }
  };
  return { schedule, runDue, timers };
}

function harness(
  options: {
    nativeSurfaces?: NativeSurfaceProviderRegistry;
    localImages?: LocalImageOwner;
    panes?: string[];
    budgets?: ConstructorParameters<typeof PaneStreamAdmissionCoordinator>[0]["flowBudgets"];
    ticketTtlMs?: number;
    now?: () => number;
    maxInputFramesPerWindow?: number;
    maxInputBytesPerWindow?: number;
    inputRateWindowMs?: number;
    maxSocketBufferedBytes?: number;
    bindSessionRuntime?: ConstructorParameters<
      typeof PaneStreamAdmissionCoordinator
    >[0]["bindSessionRuntime"];
    openTerminalDelivery?: SessionRuntimePaneStreamTransportBinding["openTerminalDelivery"];
    withoutGrantAmendment?: boolean;
    openRetryDelaysMs?: readonly number[];
    deferredPaneRetryDelaysMs?: readonly number[];
    paneReopenDelaysMs?: readonly number[];
    paneBacklogDeadlineMs?: number;
    /** Build the coordinator without the option, so production's delays apply. */
    productionDeferredDelays?: boolean;
    graphics?: import("../session-runtime/terminal-delivery-hub.ts").TerminalDeliveryGraphics;
    observability?: SessionRuntimeObservability;
    diagnosticSharedNowMicros?: () => number;
    diagnosticAfterFrameParse?: () => void;
    explicitAuthorityReplay?: boolean;
    ownershipWaitMs?: number;
    /** What the session runtime does with a presence frame. */
    onPresence?: () => void;
    /** Receives what the daemon calls when it drops the session. */
    onSessionDropped?: (drop: (cause: "renamed" | "gone") => void) => void;
  } = {},
) {
  const mirror = new FakeMirror(options.panes ?? ["pane.editor", "pane.shell"]);
  const now = options.now ?? Date.now;
  const leaseManager = new PaneStreamLeaseManager({
    daemonInstanceId: INSTANCE,
    now,
    ticketTtlMs: options.ticketTtlMs ?? 15_000,
  });
  const scheduler = testScheduler();
  const deliveryListeners = new Map<string, (message: never) => void>();
  const grantAmendments: { added: string[]; removed: string[] }[] = [];
  const deliveryAcks = vi.fn();
  const deliveryNacks = vi.fn();
  const deliveryVisibility = vi.fn();
  const submitIntent = vi.fn(async () => undefined);
  const sendInput = vi.fn();
  const fitViewport = vi.fn();
  let authorityRevision = 1;
  const authorityOwners = { input: "test:interactive", focus: null, geometry: null } as {
    input: string | null;
    focus: string | null;
    geometry: string | null;
  };
  const authoritySnapshot = () => ({
    generation: INSTANCE,
    session: SESSION,
    revision: authorityRevision,
    owners: { ...authorityOwners },
    nativeGeometryYieldUntilMs: 0,
    clients: [
      {
        clientId: "test:interactive",
        surface: "unknown" as const,
        state: "foreground" as const,
        connectedRevision: 1,
        activityRevision: authorityRevision,
      },
    ],
  });
  const activateLegacyAuthority = vi.fn((geometry: boolean) => {
    authorityOwners.input = "test:interactive";
    if (geometry) authorityOwners.geometry = "test:interactive";
    authorityRevision += 1;
    return authoritySnapshot();
  });
  const requestAuthority = vi.fn<
    NonNullable<SessionRuntimePaneStreamTransportBinding["requestAuthority"]>
  >((authority) => {
    authorityOwners[authority] = "test:interactive";
    authorityRevision += 1;
    return {
      generation: INSTANCE,
      session: SESSION,
      clientId: "test:interactive",
      authority,
      token: "00000000-0000-4000-8000-000000000095",
      revision: authorityRevision,
    };
  });
  const coordinator = new PaneStreamAdmissionCoordinator({
    // Existing tests fail a step once and expect the close; retries are opt-in here.
    openRetryDelaysMs: options.openRetryDelaysMs ?? [],
    deferredPaneRetryDelaysMs: options.productionDeferredDelays
      ? undefined
      : (options.deferredPaneRetryDelaysMs ?? []),
    ...(options.paneReopenDelaysMs ? { paneReopenDelaysMs: options.paneReopenDelaysMs } : {}),
    ...(options.paneBacklogDeadlineMs === undefined
      ? {}
      : { paneBacklogDeadlineMs: options.paneBacklogDeadlineMs }),
    nativeSurfaces: options.nativeSurfaces,
    localImages: options.localImages,
    daemonInstanceId: INSTANCE,
    webSocketUrl: WS_URL,
    leaseManager,
    mirror,
    observability: options.observability,
    diagnosticSharedNowMicros: options.diagnosticSharedNowMicros,
    diagnosticAfterFrameParse: options.diagnosticAfterFrameParse,
    bindSessionRuntime:
      options.bindSessionRuntime ??
      ((descriptor) => ({
        generation: INSTANCE,
        session: SESSION,
        clientId: "test:interactive",
        surface: "web" as const,
        ...(options.explicitAuthorityReplay
          ? {
              explicitAuthority: true,
              onAuthoritySnapshot: (listener) => {
                listener(authoritySnapshot());
                return () => undefined;
              },
            }
          : {}),
        deliveryLaneId: "test:interactive:lane-1",
        deliveryRequestId: descriptor.requestId,
        authoritySnapshot,
        activateLegacyAuthority,
        onSessionDropped: (drop) => {
          options.onSessionDropped?.(drop);
          return () => undefined;
        },
        updatePresence: () => {
          options.onPresence?.();
          authorityRevision += 1;
          return authoritySnapshot();
        },
        noteActivity: () => {
          authorityRevision += 1;
          return authoritySnapshot();
        },
        requestAuthority,
        releaseAuthority: (authority) => {
          authorityOwners[authority] = null;
          authorityRevision += 1;
          return authoritySnapshot();
        },
        assertController: () => undefined,
        ...(options.withoutGrantAmendment
          ? {}
          : {
              amendPaneGrant: (change: {
                added: readonly string[];
                removed: readonly string[];
              }) => {
                grantAmendments.push({ added: [...change.added], removed: [...change.removed] });
              },
            }),
        openTerminalDelivery:
          options.openTerminalDelivery ??
          (async (pane, _offer, onMessage, deliveryWorkspaceName) => {
            expect(deliveryWorkspaceName).toBe("workspace.alpha");
            deliveryListeners.set(pane, onMessage as (message: never) => void);
            return {
              negotiation: {
                accepted: true as const,
                negotiated: {
                  protocolVersion: 1 as const,
                  encoding: "semantic-v1" as const,
                  richPlacements: false,
                  generation: INSTANCE,
                  deliveryNonce: "00000000-0000-4000-8000-000000000098",
                },
              },
              graphics: options.graphics,
              ack: deliveryAcks,
              nack: deliveryNacks,
              setVisibility: deliveryVisibility,
              close: async () => undefined,
            };
          }),
        submitIntent,
        sendInput,
        fitViewport,
        close: async () => undefined,
      })),
    flowBudgets: options.budgets,
    maxInputFramesPerWindow: options.maxInputFramesPerWindow,
    maxInputBytesPerWindow: options.maxInputBytesPerWindow,
    inputRateWindowMs: options.inputRateWindowMs,
    maxSocketBufferedBytes: options.maxSocketBufferedBytes,
    ...(options.ownershipWaitMs === undefined ? {} : { ownershipWaitMs: options.ownershipWaitMs }),
    now,
    schedule: scheduler.schedule,
  });
  return {
    mirror,
    leaseManager,
    coordinator,
    scheduler,
    deliveryListeners,
    grantAmendments,
    deliveryAcks,
    deliveryNacks,
    deliveryVisibility,
    submitIntent,
    sendInput,
    fitViewport,
    activateLegacyAuthority,
    requestAuthority,
  };
}

async function connect(
  h: ReturnType<typeof harness>,
  options: {
    panes?: string[];
    viewerMode?: "interactive" | "read-only";
    deliveryAcks?: boolean;
    hostClientId?: string;
    semanticDelivery?: boolean;
    protocolVersions?: number[];
    allowStartupClose?: boolean;
    diagnosticCapabilities?: readonly ("causal-cell-v1" | "clock-bounds-v1")[];
    semanticWindowId?: string;
    retryAskedByPerson?: boolean;
    device?: DeviceGrant;
    manyPane?: {
      visible?: string[];
      warm: string[];
      resume?: {
        pane: string;
        deliveryNonce: string;
        incarnation: string;
        revision: number;
        hash: string;
      }[];
    };
  } = {},
): Promise<{ socket: FakeSocket; requestId: string }> {
  const requestId = freshRequestId();
  const descriptor = await h.coordinator.issue(
    {
      protocolVersion: PANE_STREAM_PROTOCOL_VERSION,
      workspaceName: "workspace.alpha",
      panes: options.panes ?? ["pane.editor", "pane.shell"],
      viewerMode: options.viewerMode ?? "read-only",
      ...(options.semanticWindowId ? { semanticWindowId: options.semanticWindowId } : {}),
      ...(options.retryAskedByPerson ? { retryAskedByPerson: true as const } : {}),
      ...(options.manyPane ? { manyPane: options.manyPane } : {}),
      ...(options.semanticDelivery
        ? {
            terminalDelivery: {
              protocolVersions: options.protocolVersions ?? [1],
              encodings: ["semantic-v1"] as const,
              richPlacements: false,
            },
          }
        : {}),
    },
    {
      requestId,
      projectIdentity: "workspace.alpha",
      sessionName: SESSION,
      rendererOrigin: ORIGIN,
      hostClientId: options.hostClientId ?? `test-host:${requestId}`,
      ...(options.device && { device: options.device }),
    },
  );
  const decision = h.coordinator.reserveUpgrade({
    path: PANE_STREAM_REDEEM_PATH,
    protocols: [PANE_STREAM_WEBSOCKET_SUBPROTOCOL],
    origin: ORIGIN,
    ...(options.device && { device: options.device }),
  });
  if (!decision.accepted) throw new Error(`upgrade rejected: ${decision.code}`);
  const socket = new FakeSocket();
  decision.admission.bind(socket);
  socket.message({
    type: "redeem",
    protocolVersion: PANE_STREAM_PROTOCOL_VERSION,
    ticket: descriptor.redemptionTicket,
    requestId,
    daemonInstanceId: INSTANCE,
    ...(options.deliveryAcks ? { deliveryAcks: true } : {}),
    ...(options.diagnosticCapabilities
      ? { diagnosticCapabilities: options.diagnosticCapabilities }
      : {}),
  });
  await vi.waitFor(() => {
    if (options.allowStartupClose) {
      expect(socket.framesOfType("ready")).toHaveLength(1);
      return;
    }
    expect({ ready: socket.framesOfType("ready").length, closed: socket.closed }).toEqual({
      ready: 1,
      closed: null,
    });
  });
  return { socket, requestId };
}

async function settled(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

describe("PaneStreamAdmissionCoordinator", () => {
  it("composes PaneStreamRuntime with SessionRuntimeRegistry layout authority before semantic seeds", async () => {
    const state = fixtureState();
    state.truthRows = ["%1\t1\t@1\t1"];
    state.windowRows = FIXTURE.windowRows("aaaa,100x50,0,0,1", FIXTURE.layoutW2).slice(0, 1);
    state.descriptorRows = [state.descriptorRows[0]!.replace(/\t2\t2(\t[^\t]*)?$/u, "\t1\t1$1")];
    const observability = createSessionRuntimeObservability({ nowMicros: () => 1_000 });
    const registry = new SessionRuntimeRegistry({
      generation: INSTANCE,
      observability,
      mirror: {
        createIo: (_session, handlers) => {
          const sim = new OwnedSnapshotChannel(
            handlers,
            (command) => {
              const reply = fixtureAutoReply(state)(command);
              if (reply) return reply;
              if (command.startsWith("set-option -po") || command.startsWith("if-shell")) return [];
              if (command.includes("capture-pane -p -V -R")) {
                // This portable fixture has backing-only v1 capability. Returning
                // ANSI text as native JSON would instead model a corrupt capture.
                return [
                  JSON.stringify({
                    version: 1,
                    cols: 1,
                    rows: 1,
                    history: 0,
                    hscrolled: 0,
                    limit: 2000,
                    cursor: [0, 0],
                  }),
                  JSON.stringify({ row: 0, flags: 0, used: 0, cells: [] }),
                ];
              }
              if (command.includes("capture-pane")) return ["seed"];
              if (command.includes("display-message")) {
                if (command.includes("-t %2")) return ["0 0 99 50"];
                if (command.includes("-t %3")) return ["0 0 200 50"];
                return ["0 0 100 50"];
              }
              return [];
            },
            () => ["seed"],
            () => "0 0 100 50",
          );
          return sim;
        },
        controlModeOwnershipRegistry: new ControlModeOwnershipRegistry(),
      },
    });
    const runtime = createPaneStreamRuntime({
      daemonInstanceId: INSTANCE,
      webSocketUrl: WS_URL,
      sessionRuntimeRegistry: registry,
      observability,
    });
    const authority = await registry.describeSessionAuthority(FIXTURE.session);
    expect(authority.runtimeSessionId).toBe("$1");
    const panes = authority.description.panes.map(({ semanticPaneId }) => semanticPaneId).sort();
    const requestId = freshRequestId();
    const descriptor = await runtime.coordinator.issue(
      {
        protocolVersion: PANE_STREAM_PROTOCOL_VERSION,
        workspaceName: "workspace.alpha",
        panes,
        viewerMode: "read-only",
        terminalDelivery: {
          protocolVersions: [1],
          encodings: ["semantic-v1"],
          richPlacements: false,
        },
      },
      {
        requestId,
        projectIdentity: "workspace.alpha",
        sessionName: FIXTURE.session,
        rendererOrigin: ORIGIN,
        hostClientId: `test-host:${requestId}`,
      },
    );
    const decision = runtime.coordinator.reserveUpgrade({
      path: PANE_STREAM_REDEEM_PATH,
      protocols: [PANE_STREAM_WEBSOCKET_SUBPROTOCOL],
      origin: ORIGIN,
    });
    if (!decision.accepted) throw new Error(`upgrade rejected: ${decision.code}`);
    const socket = new FakeSocket();
    decision.admission.bind(socket);
    const clientSocket = new LoopbackClientSocket(socket, () => undefined);
    socket.onTransmit = (text) => queueMicrotask(() => clientSocket.message(text));
    const onFault = vi.fn();
    const client = await connectIssuedPaneStreamRuntimeClient(
      {
        createSocket: () => {
          queueMicrotask(() => clientSocket.open());
          return clientSocket;
        },
        origin: ORIGIN,
        hostClientId: `test-host:${requestId}`,
        stream: {
          protocolVersion: PANE_STREAM_PROTOCOL_VERSION,
          workspaceName: "workspace.alpha",
          panes,
          viewerMode: "read-only",
          terminalDelivery: {
            protocolVersions: [1],
            encodings: ["semantic-v1"],
            richPlacements: false,
          },
        },
        requestInitialInputAuthority: false,
        onNegotiated: () => undefined,
        onTerminalDelivery: () => undefined,
        onFault,
      },
      descriptor,
    );
    await vi.waitFor(() =>
      expect(socket.framesOfType("terminal-delivery-ready").length).toBe(panes.length),
    );
    const operations = observability
      .snapshot()
      .spans.filter((span) => span.traceId === requestId)
      .map(({ operation }) => operation);
    expect(operations).toEqual(
      expect.arrayContaining([
        "pane-stream-server-ready",
        "pane-stream-layout-staged",
        "pane-stream-layout-validated",
        "pane-stream-delivery-open",
        "pane-stream-first-seed",
      ]),
    );
    expect(operations.indexOf("pane-stream-layout-validated")).toBeLessThan(
      operations.indexOf("pane-stream-delivery-open"),
    );
    // Repeated native events while geometry is ownerless must remain valid
    // through the real registry, stream publication and client replay guard.
    let previousAuthority = registry.authoritySnapshot(FIXTURE.session);
    for (let index = 0; index < 2; index++) {
      await settled();
      registry.noteNativeGeometryActivity(FIXTURE.session);
      await settled();
      const next = registry.authoritySnapshot(FIXTURE.session);
      expect(next.nativeGeometryYieldUntilMs).toBeGreaterThan(
        previousAuthority.nativeGeometryYieldUntilMs,
      );
      expect(next.revision).toBeGreaterThan(previousAuthority.revision);
      expect(clientSocket.readyState).toBe(1);
      expect(onFault).not.toHaveBeenCalled();
      previousAuthority = next;
    }
    client.close();
    await runtime.dispose();
    await registry.dispose();
  });

  it("records request-bound detailed lifecycle stages and a typed peer close", async () => {
    const observability = createSessionRuntimeObservability({ nowMicros: () => 1_000 });
    const h = harness({ observability });
    const { socket, requestId } = await connect(h, { semanticDelivery: true });
    await vi.waitFor(() => expect(socket.framesOfType("terminal-delivery-ready")).toHaveLength(2));
    socket.emit("close");
    const spans = observability.snapshot().spans.filter((span) => span.traceId === requestId);
    expect(spans.map(({ operation }) => operation)).toEqual(
      expect.arrayContaining([
        "pane-stream-server-ready",
        "pane-stream-layout-staged",
        "pane-stream-layout-validated",
        "pane-stream-delivery-open",
        "pane-stream-terminal",
      ]),
    );
    expect(spans.find(({ operation }) => operation === "pane-stream-terminal")).toMatchObject({
      authority: { generation: INSTANCE, incarnation: null },
      terminalDelivery: { paneStreamCloseCode: 1000, paneStreamCloseReason: "peer-closed" },
    });
  });

  it("logs every stream close with its code and reason", async () => {
    _resetLogStateForTests();
    const h = harness();
    const { socket } = await connect(h, { semanticDelivery: true });
    await vi.waitFor(() => expect(socket.framesOfType("terminal-delivery-ready")).toHaveLength(2));
    socket.emit("close");
    const closes = getLogBuffer().filter(
      (entry) => entry.component === "pane-stream" && entry.msg === "stream closed",
    );
    expect(closes).toHaveLength(1);
    expect(closes[0]!.level).toBe("info");
    expect(closes[0]!.data).toMatchObject({ code: 1000, reason: "peer-closed", session: SESSION });
  });

  it("logs an admission closed before redemption with its code and reason", async () => {
    _resetLogStateForTests();
    const h = harness();
    await h.coordinator.issue(
      {
        protocolVersion: PANE_STREAM_PROTOCOL_VERSION,
        workspaceName: "workspace.alpha",
        panes: ["pane.editor"],
        viewerMode: "read-only",
      },
      {
        requestId: freshRequestId(),
        projectIdentity: "workspace.alpha",
        sessionName: SESSION,
        rendererOrigin: ORIGIN,
      },
    );
    const decision = h.coordinator.reserveUpgrade({
      path: PANE_STREAM_REDEEM_PATH,
      protocols: [PANE_STREAM_WEBSOCKET_SUBPROTOCOL],
      origin: ORIGIN,
    });
    if (!decision.accepted) throw new Error("upgrade rejected");
    decision.admission.cancelBeforeBind();
    const closes = getLogBuffer().filter(
      (entry) => entry.component === "pane-stream" && entry.msg === "admission closed",
    );
    expect(closes.map((entry) => entry.data)).toEqual([
      expect.objectContaining({ code: 1008, reason: "upgrade-rejected" }),
    ]);
  });

  it("answers normalized clock probes only on the negotiated authenticated connection", async () => {
    let raw = 7_000_000_000_000;
    const shared = vi.fn(() => (raw += 10));
    const h = harness({ diagnosticSharedNowMicros: shared });
    const { socket, requestId } = await connect(h, {
      diagnosticCapabilities: ["clock-bounds-v1"],
    });
    for (let probe = 1; probe <= 5; probe += 1)
      socket.message({ type: "clock-probe", requestId, probe, clientSendMicros: probe - 1 });
    expect(socket.framesOfType("clock-probe-ack")).toHaveLength(5);
    expect(socket.framesOfType("clock-probe-ack")[0]).toEqual({
      type: "clock-probe-ack",
      requestId,
      daemonInstanceId: INSTANCE,
      probe: 1,
      clientSendMicros: 0,
      daemonReceiveMicros: 0,
      daemonSendMicros: 10,
    });
    expect(JSON.stringify(socket.frames)).not.toContain("7000000000000");
    const calls = shared.mock.calls.length;
    socket.message({ type: "clock-probe", requestId, probe: 5, clientSendMicros: 5 });
    expect(shared).toHaveBeenCalledTimes(calls);
    expect(socket.framesOfType("clock-probe-ack")).toHaveLength(5);
    expect(socket.closed?.reason).toBe("protocol-error");
  });

  it("handles escaped clock-probe spellings in the parsed bounded handler without a clock read", async () => {
    let raw = 7_000_000_000_000;
    const shared = vi.fn(() => (raw += 10));
    const h = harness({ diagnosticSharedNowMicros: shared });
    const { socket, requestId } = await connect(h, {
      diagnosticCapabilities: ["clock-bounds-v1"],
    });
    const calls = shared.mock.calls.length;
    socket.message(
      `{"ty\\u0070e":"clock\\u002dprobe","requestId":"${requestId}","probe":2,"clientSendMicros":0}`,
    );
    expect(shared).toHaveBeenCalledTimes(calls);
    expect(socket.framesOfType("clock-probe-ack")).toEqual([]);
    expect(socket.closed?.reason).toBe("protocol-error");
  });

  it("does no shared-clock work without negotiated clock bounds", async () => {
    const shared = vi.fn(() => {
      throw new Error("must not run");
    });
    const h = harness({ diagnosticSharedNowMicros: shared });
    const { socket, requestId } = await connect(h);
    socket.message({ type: "clock-probe", requestId, probe: 1, clientSendMicros: 0 });
    expect(shared).not.toHaveBeenCalled();
    expect(socket.framesOfType("clock-probe-ack")).toEqual([]);
    expect(socket.closed?.reason).toBe("protocol-error");
  });

  it("samples shared callback entry before induced frame parsing work", async () => {
    let sharedRawMicros = 9_000_000_000_000;
    const observability = createSessionRuntimeObservability({ nowMicros: () => 1_000 });
    const h = harness({
      observability,
      diagnosticSharedNowMicros: () => sharedRawMicros,
      diagnosticAfterFrameParse: () => {
        sharedRawMicros += 40_000;
      },
    });
    const { socket } = await connect(h, {
      viewerMode: "interactive",
      panes: ["pane.editor"],
      diagnosticCapabilities: ["clock-bounds-v1"],
    });
    await vi.waitFor(() => expect(h.mirror.subs).toHaveLength(1));
    const traceId = "00000000-0000-4000-8000-000000000091";
    socket.message({
      type: "input",
      kind: "key",
      pane: "pane.editor",
      seq: 1,
      data: "x",
      performanceTraceId: traceId,
    });

    expect(h.mirror.subFor("pane.editor").keys).toEqual(["x"]);
    const spans = observability
      .snapshot()
      .spans.filter((span) => span.traceId === traceId && span.sharedStartedAtMicros !== undefined);
    expect(
      spans.find((span) => span.operation === "pane-stream-socket-message-callback-entry"),
    ).toMatchObject({ sharedStartedAtMicros: 0, sharedEndedAtMicros: 0 });
    expect(
      spans.find((span) => span.operation === "pane-stream-input-frame-ingress"),
    ).toMatchObject({ sharedStartedAtMicros: 40_000, sharedEndedAtMicros: 40_000 });
  });

  it("keeps shared parse diagnostics fail-open for product input", async () => {
    const h = harness({
      diagnosticSharedNowMicros: () => 1,
      diagnosticAfterFrameParse: () => {
        throw new Error("diagnostic parse observer failed");
      },
    });
    const { socket } = await connect(h, {
      viewerMode: "interactive",
      panes: ["pane.editor"],
      diagnosticCapabilities: ["clock-bounds-v1"],
    });
    await vi.waitFor(() => expect(h.mirror.subs).toHaveLength(1));
    socket.message({ type: "input", kind: "key", pane: "pane.editor", seq: 1, data: "x" });
    expect(h.mirror.subFor("pane.editor").keys).toEqual(["x"]);
    expect(socket.framesOfType("input-ack")).toHaveLength(1);
    expect(socket.closed).toBeNull();
  });

  it("bounds induced outbound and inbound delay through the production client/server seams", async () => {
    let worldMicros = 0;
    const observability = createSessionRuntimeObservability({ nowMicros: () => worldMicros });
    const h = harness({
      observability,
      diagnosticSharedNowMicros: () => 9_000_000_000_000 + worldMicros,
    });
    const requestId = freshRequestId();
    const stream = {
      protocolVersion: PANE_STREAM_PROTOCOL_VERSION,
      workspaceName: "workspace.alpha",
      panes: ["pane.editor"],
      viewerMode: "interactive" as const,
      terminalDelivery: {
        protocolVersions: [1],
        encodings: ["semantic-v1" as const],
        richPlacements: false,
      },
    };
    const issued = await h.coordinator.issue(stream, {
      requestId,
      projectIdentity: "workspace.alpha",
      sessionName: SESSION,
      rendererOrigin: ORIGIN,
      hostClientId: "test:interactive",
    });
    const decision = h.coordinator.reserveUpgrade({
      path: PANE_STREAM_REDEEM_PATH,
      protocols: [PANE_STREAM_WEBSOCKET_SUBPROTOCOL],
      origin: ORIGIN,
    });
    if (!decision.accepted) throw new Error(`upgrade rejected: ${decision.code}`);
    const serverSocket = new FakeSocket();
    decision.admission.bind(serverSocket);
    const clientFrames: Record<string, unknown>[] = [];
    const clientSocket = new LoopbackClientSocket(serverSocket, (frame) => {
      clientFrames.push(frame);
      worldMicros += frame.type === "input" ? 40_000 : 10;
    });
    serverSocket.onTransmit = (text) => {
      const frame = JSON.parse(text) as { type?: string };
      queueMicrotask(() => {
        worldMicros += frame.type === "input-ack" ? 70_000 : 10;
        clientSocket.message(text);
      });
    };
    const calibrations: Array<PaneStreamClockCalibration | null> = [];
    const stages: PaneStreamInputTransportStageEvent[] = [];
    const acknowledgements: Array<{ sharedMicros?: number }> = [];
    const opening = connectIssuedPaneStreamRuntimeClient(
      {
        createSocket: () => {
          queueMicrotask(() => clientSocket.open());
          return clientSocket;
        },
        origin: ORIGIN,
        hostClientId: "test:interactive",
        stream,
        onNegotiated: () => undefined,
        onTerminalDelivery: () => undefined,
        onInputTransportStage: (event) => stages.push(event),
        diagnosticNowMicros: () => worldMicros,
        diagnosticSharedNowMicros: () => 8_000_000_000_000 + worldMicros,
        diagnosticNextTurn: (callback) => {
          queueMicrotask(callback);
          return () => undefined;
        },
        diagnosticCapabilities: ["clock-bounds-v1"],
        onClockCalibration: (calibration) => calibrations.push(calibration),
        onInputAck: (event) => acknowledgements.push(event),
        onFault: (error) => {
          throw error;
        },
      },
      issued,
    );
    const client = await opening;
    await expect(client.fitViewport(132, 44, "window.one")).resolves.toBe("ok");
    const viewportFrame = clientFrames.find(
      (frame): frame is Extract<PaneStreamClientFrame, { type: "viewport" }> =>
        frame.type === "viewport",
    );
    expect(viewportFrame).toMatchObject({
      semanticWindowId: "window.one",
      cols: 132,
      rows: 44,
      authorityLease: {
        generation: issued.daemonInstanceId,
        session: SESSION,
        clientId: "test:interactive",
        authority: "geometry",
      },
    });
    const traceId = "00000000-0000-4000-8000-000000000091";
    await expect(
      client.sendTerminalInput(
        { workspaceName: "workspace.alpha", semanticPaneId: "pane.editor" },
        { kind: "key", data: "x" },
        traceId,
      ),
    ).resolves.toBe("ok");
    await vi.waitFor(() =>
      expect(stages.some((stage) => stage.operation === "pane-stream-socket-send-return")).toBe(
        true,
      ),
    );

    const calibration = calibrations[0];
    expect(calibration).not.toBeNull();
    const clientSend = stages.find(
      (stage) => stage.operation === "pane-stream-socket-send-return",
    )!;
    const daemonSpans = observability.snapshot().spans.filter((span) => span.traceId === traceId);
    const callback = daemonSpans.find(
      (span) => span.operation === "pane-stream-socket-message-callback-entry",
    )!;
    const daemonAck = daemonSpans.find(
      (span) => span.operation === "pane-stream-input-ack-socket-send",
    )!;
    const clientAck = acknowledgements[0]!;
    const outbound = crossProcessOneWayBounds(
      calibration!,
      clientSend.sharedMicros!,
      callback.sharedStartedAtMicros!,
    )!;
    const inbound = daemonToClientOneWayBounds(
      calibration!,
      daemonAck.sharedEndedAtMicros!,
      clientAck.sharedMicros!,
    )!;
    expect(
      outbound,
      JSON.stringify({ calibration, clientSend, callback, daemonAck, clientAck }),
    ).not.toBeNull();
    expect(outbound.lowerMicros).toBeLessThanOrEqual(40_000);
    expect(outbound.upperMicros).toBeGreaterThanOrEqual(40_000);
    expect(inbound.lowerMicros).toBeLessThanOrEqual(70_000);
    expect(inbound.upperMicros).toBeGreaterThanOrEqual(70_000);
    expect(
      JSON.stringify({ server: serverSocket.frames, stages, daemonSpans, calibrations }),
    ).not.toContain("8000000000000");
    expect(
      JSON.stringify({ server: serverSocket.frames, stages, daemonSpans, calibrations }),
    ).not.toContain("9000000000000");
    client.close();
  });

  it("binds redeemed transport identity to SessionRuntime and closes it with the socket", async () => {
    const close = vi.fn(async () => undefined);
    const bindSessionRuntime = vi.fn((descriptor: { sessionName: string; leaseId: string }) => ({
      generation: "11111111-1111-4111-8111-111111111111",
      session: descriptor.sessionName,
      clientId: `pane-stream:${descriptor.leaseId}`,
      assertController: () => undefined,
      openTerminalDelivery: async () => {
        throw new Error("not used");
      },
      submitIntent: async () => undefined,
      close,
    }));
    const h = harness({ bindSessionRuntime });
    const { socket } = await connect(h);
    expect(bindSessionRuntime).toHaveBeenCalledWith(
      expect.objectContaining({ sessionName: SESSION, status: "active" }),
    );
    socket.close();
    await vi.waitFor(() => expect(close).toHaveBeenCalledOnce());
  });

  it("redeems a ticket and streams atomic seed batches plus live output for two panes", async () => {
    const h = harness();
    const { socket } = await connect(h);
    await vi.waitFor(() => expect(h.mirror.subs).toHaveLength(2));

    const editor = h.mirror.subFor("pane.editor");
    const shell = h.mirror.subFor("pane.shell");
    // The atomic recipe: reset -> seed -> held delta -> cursor in one burst.
    editor.onEvent({ type: "reset", cols: 120, rows: 40 });
    editor.onEvent({ type: "seed", data: Buffer.from("EDITOR_SEED") });
    editor.onEvent({ type: "delta", data: Buffer.from("HELD") });
    editor.onEvent({ type: "cursor", x: 3, y: 1 });
    shell.onEvent({ type: "reset", cols: 80, rows: 24 });
    shell.onEvent({ type: "seed", data: Buffer.from("SHELL_SEED") });
    shell.onEvent({ type: "cursor", x: 0, y: 0 });

    const batches = socket.framesOfType("seed-batch");
    expect(batches).toHaveLength(2);
    const editorBatch = batches.find((frame) => frame.pane === "pane.editor")!;
    expect(editorBatch.reset).toEqual({ cols: 120, rows: 40 });
    expect(Buffer.from(editorBatch.seed as string, "base64").toString()).toBe("EDITOR_SEED");
    expect(
      (editorBatch.held as string[]).map((held) => Buffer.from(held, "base64").toString()),
    ).toEqual(["HELD"]);
    expect(editorBatch.cursor).toEqual({ x: 3, y: 1 });

    // Live deltas route to their own pane only.
    editor.onEvent({ type: "delta", data: Buffer.from("EDITOR_LIVE") });
    shell.onEvent({ type: "delta", data: Buffer.from("SHELL_LIVE") });
    const outputs = socket.framesOfType("output");
    expect(outputs).toHaveLength(2);
    expect(outputs.map((frame) => frame.pane)).toEqual(["pane.editor", "pane.shell"]);
    expect(Buffer.from(outputs[0]!.data as string, "base64").toString()).toBe("EDITOR_LIVE");

    // Every frame on the wire parses under the contract and carries no
    // runtime tmux address in structural fields.
    for (const frame of socket.frames) {
      const parsed = PaneStreamServerFrameSchemaZ.parse(frame);
      const structural = { ...(parsed as Record<string, unknown>) };
      delete structural.seed;
      delete structural.held;
      delete structural.data;
      expect(JSON.stringify(structural)).not.toMatch(/[%@$][0-9]/u);
    }
  });

  it("enumerates the pane set at issue and rejects unknown panes", async () => {
    const h = harness({ panes: ["pane.editor"] });
    await expect(
      h.coordinator.issue(
        {
          protocolVersion: PANE_STREAM_PROTOCOL_VERSION,
          workspaceName: "workspace.alpha",
          panes: ["pane.editor", "pane.ghost"],
          viewerMode: "read-only",
        },
        {
          requestId: freshRequestId(),
          projectIdentity: "workspace.alpha",
          sessionName: SESSION,
          rendererOrigin: ORIGIN,
        },
      ),
    ).rejects.toMatchObject({ code: "pane-not-found" });
  });

  it("stalls only the exhausted client's pane and thaws it after drain", async () => {
    const h = harness({
      budgets: {
        "ws-send-buffer": { maxOutstanding: 300, resumeAt: 0 },
        "renderer-backlog": { maxOutstanding: 512, resumeAt: 128 },
      },
    });
    const one = await connect(h);
    const two = await connect(h);
    await vi.waitFor(() => expect(h.mirror.subs).toHaveLength(4));
    const editorOne = h.mirror.subFor("pane.editor", 0);
    const shellOne = h.mirror.subFor("pane.shell", 0);
    const editorTwo = h.mirror.subFor("pane.editor", 1);

    // Client one's socket never drains; flood its editor pane past budget.
    // Stall is judged on the drain tick, not synchronously at send.
    const flood = Buffer.alloc(200, 65);
    editorOne.onEvent({ type: "delta", data: flood });
    editorOne.onEvent({ type: "delta", data: flood });
    h.scheduler.runDue();
    expect(editorOne.freezes).toBe(1);
    // Its own quiet pane and the OTHER client's same pane are untouched.
    expect(shellOne.freezes).toBe(0);
    expect(editorTwo.freezes).toBe(0);

    // The healthy client keeps receiving that same pane's frames.
    editorTwo.onEvent({ type: "delta", data: Buffer.from("STILL_FLOWING") });
    expect(
      two.socket
        .framesOfType("output")
        .some(
          (frame) => Buffer.from(frame.data as string, "base64").toString() === "STILL_FLOWING",
        ),
    ).toBe(true);

    // Drain both sockets; the tick returns tickets and thaws the pane.
    one.socket.drainAll();
    two.socket.drainAll();
    h.scheduler.runDue();
    expect(editorOne.thaws).toBe(1);
    expect(h.coordinator.flowSnapshot()).toEqual({});
  });

  it("force-returns tickets and closes subscriptions on WS close within one tick", async () => {
    const h = harness({
      budgets: {
        "ws-send-buffer": { maxOutstanding: 10_000, resumeAt: 1_000 },
        "renderer-backlog": { maxOutstanding: 512, resumeAt: 128 },
      },
    });
    const { socket } = await connect(h);
    await vi.waitFor(() => expect(h.mirror.subs).toHaveLength(2));
    h.mirror.subFor("pane.editor").onEvent({ type: "delta", data: Buffer.from("X") });
    expect(Object.keys(h.coordinator.flowSnapshot())).toHaveLength(1);

    socket.emit("close");
    // Synchronously after the close event: ledger empty, subs closed.
    expect(h.coordinator.flowSnapshot()).toEqual({});
    expect(h.mirror.subFor("pane.editor").closedCount).toBe(1);
    expect(h.mirror.subFor("pane.shell").closedCount).toBe(1);
    await settled();
    expect(h.leaseManager.snapshot().leases).toHaveLength(0);
  });

  it("enforces interactive controller ownership at trusted redemption", async () => {
    let controllerHost: string | null = null;
    const h = harness({
      bindSessionRuntime: (descriptor) => {
        if (!descriptor.hostClientId) throw new Error("trusted host identity required");
        if (descriptor.viewerMode === "interactive") {
          if (controllerHost && controllerHost !== descriptor.hostClientId) {
            throw Object.assign(new Error("controller conflict"), {
              code: "controller-conflict",
            });
          }
          controllerHost = descriptor.hostClientId;
        }
        return {
          generation: INSTANCE,
          session: descriptor.sessionName,
          clientId: descriptor.hostClientId,
          assertController: () => undefined,
          openTerminalDelivery: async () => {
            throw new Error("not used");
          },
          submitIntent: async () => undefined,
          close: async () => undefined,
        };
      },
    });
    const first = await connect(h, {
      viewerMode: "interactive",
      panes: ["pane.editor"],
      hostClientId: "test-host:first",
    });
    const requestId = freshRequestId();
    const descriptor = await h.coordinator.issue(
      {
        protocolVersion: PANE_STREAM_PROTOCOL_VERSION,
        workspaceName: "workspace.alpha",
        panes: ["pane.editor", "pane.shell"],
        viewerMode: "interactive",
      },
      {
        requestId,
        projectIdentity: "workspace.alpha",
        sessionName: SESSION,
        rendererOrigin: ORIGIN,
        hostClientId: "test-host:second",
      },
    );
    const decision = h.coordinator.reserveUpgrade({
      path: PANE_STREAM_REDEEM_PATH,
      protocols: [PANE_STREAM_WEBSOCKET_SUBPROTOCOL],
      origin: ORIGIN,
    });
    if (!decision.accepted) throw new Error(decision.code);
    const second = new FakeSocket();
    decision.admission.bind(second);
    second.message({
      type: "redeem",
      protocolVersion: PANE_STREAM_PROTOCOL_VERSION,
      ticket: descriptor.redemptionTicket,
      requestId,
      daemonInstanceId: INSTANCE,
    });
    await vi.waitFor(() => {
      expect(second.framesOfType("ready")).toHaveLength(0);
      expect(second.closed).toEqual({ code: 1008, reason: "redemption-rejected" });
    });
    // Passive viewers remain independent of controller ownership.
    await expect(
      connect(h, { viewerMode: "read-only", panes: ["pane.editor"] }),
    ).resolves.toBeTruthy();
    first.socket.close();
  });

  it("honors the delivery TTL for a redeem queued behind slow admission work", async () => {
    let now = 1_000;
    const h = harness({ ticketTtlMs: 1_000, now: () => now });
    const requestId = freshRequestId();
    const descriptor = await h.coordinator.issue(
      {
        protocolVersion: PANE_STREAM_PROTOCOL_VERSION,
        workspaceName: "workspace.alpha",
        panes: ["pane.editor"],
        viewerMode: "read-only",
      },
      {
        requestId,
        projectIdentity: "workspace.alpha",
        sessionName: SESSION,
        rendererOrigin: ORIGIN,
      },
    );
    // Occupy the serialized admission queue with a gated issue.
    let releaseGate!: () => void;
    h.mirror.describeGate = new Promise((resolve) => {
      releaseGate = () => resolve();
    });
    const queued = h.coordinator
      .issue(
        {
          protocolVersion: PANE_STREAM_PROTOCOL_VERSION,
          workspaceName: "workspace.alpha",
          panes: ["pane.editor"],
          viewerMode: "read-only",
        },
        {
          requestId: freshRequestId(),
          projectIdentity: "workspace.alpha",
          sessionName: SESSION,
          rendererOrigin: ORIGIN,
        },
      )
      .catch(() => undefined);

    const decision = h.coordinator.reserveUpgrade({
      path: PANE_STREAM_REDEEM_PATH,
      protocols: [PANE_STREAM_WEBSOCKET_SUBPROTOCOL],
      origin: ORIGIN,
    });
    if (!decision.accepted) throw new Error("upgrade rejected");
    const socket = new FakeSocket();
    decision.admission.bind(socket);
    // The frame is DELIVERED in time (now=1500 < 2000)...
    now = 1_500;
    socket.message({
      type: "redeem",
      protocolVersion: PANE_STREAM_PROTOCOL_VERSION,
      ticket: descriptor.redemptionTicket,
      requestId,
      daemonInstanceId: INSTANCE,
    });
    await settled();
    // ...but only EXECUTES after the queue clears, past the ticket TTL.
    now = 5_000;
    h.mirror.describeGate = null;
    releaseGate();
    await queued;
    await vi.waitFor(() => {
      expect(socket.framesOfType("ready")).toHaveLength(1);
    });
  });

  it("rejects a redemption frame delivered after the ticket TTL", async () => {
    let now = 1_000;
    const h = harness({ ticketTtlMs: 1_000, now: () => now });
    const requestId = freshRequestId();
    const descriptor = await h.coordinator.issue(
      {
        protocolVersion: PANE_STREAM_PROTOCOL_VERSION,
        workspaceName: "workspace.alpha",
        panes: ["pane.editor"],
        viewerMode: "read-only",
      },
      {
        requestId,
        projectIdentity: "workspace.alpha",
        sessionName: SESSION,
        rendererOrigin: ORIGIN,
      },
    );
    const decision = h.coordinator.reserveUpgrade({
      path: PANE_STREAM_REDEEM_PATH,
      protocols: [PANE_STREAM_WEBSOCKET_SUBPROTOCOL],
      origin: ORIGIN,
    });
    if (!decision.accepted) throw new Error("upgrade rejected");
    const socket = new FakeSocket();
    decision.admission.bind(socket);
    now = 2_500;
    socket.message({
      type: "redeem",
      protocolVersion: PANE_STREAM_PROTOCOL_VERSION,
      ticket: descriptor.redemptionTicket,
      requestId,
      daemonInstanceId: INSTANCE,
    });
    await vi.waitFor(() => {
      expect(socket.framesOfType("error")).toHaveLength(1);
    });
    expect(socket.framesOfType("error")[0]!.code).toBe("ticket-expired");
    expect(socket.closed).not.toBeNull();
  });

  it("accepts interactive input, acks it, and rejects it on read-only leases", async () => {
    const h = harness();
    const interactive = await connect(h, { viewerMode: "interactive" });
    await vi.waitFor(() => expect(h.mirror.subs).toHaveLength(2));
    interactive.socket.message({
      type: "input",
      kind: "text",
      pane: "pane.editor",
      seq: 1,
      data: "echo hi",
    });
    interactive.socket.message({
      type: "input",
      kind: "key",
      pane: "pane.editor",
      seq: 2,
      data: "Enter",
    });
    expect(h.mirror.subFor("pane.editor").texts).toEqual(["echo hi"]);
    expect(h.mirror.subFor("pane.editor").keys).toEqual(["Enter"]);
    const acks = interactive.socket.framesOfType("input-ack");
    expect(acks.map((frame) => frame.seq)).toEqual([1, 2]);
    expect(h.activateLegacyAuthority).toHaveBeenCalledTimes(1);
    expect(h.activateLegacyAuthority).toHaveBeenCalledWith(false);

    // Out-of-order input closes the connection.
    interactive.socket.message({
      type: "input",
      kind: "text",
      pane: "pane.editor",
      seq: 9,
      data: "x",
    });
    expect(interactive.socket.framesOfType("error")[0]!.code).toBe("input-rejected");
    expect(interactive.socket.closed).not.toBeNull();

    const readOnly = await connect(h, { viewerMode: "read-only", panes: ["pane.shell"] });
    readOnly.socket.message({ type: "input", kind: "text", pane: "pane.shell", seq: 1, data: "x" });
    expect(readOnly.socket.framesOfType("error")[0]!.code).toBe("input-rejected");
    expect(readOnly.socket.closed).not.toBeNull();
  });

  it("marks the pane an accepted input went to as the connection's typed-into pane, and no other", async () => {
    // #424: the delivery hub never holds the typed-into pane behind its
    // neighbours' bulk. Without this call every pane would wait alike.
    const prioritized: string[] = [];
    const h = harness({
      openTerminalDelivery: async (pane) => ({
        negotiation: {
          accepted: true as const,
          negotiated: {
            protocolVersion: 1 as const,
            encoding: "semantic-v1" as const,
            richPlacements: false,
            generation: INSTANCE,
            deliveryNonce: "00000000-0000-4000-8000-000000000098",
          },
        },
        ack: vi.fn(),
        nack: vi.fn(),
        setVisibility: vi.fn(),
        prioritize: () => {
          prioritized.push(pane);
        },
        close: async () => undefined,
      }),
    });
    const { socket } = await connect(h, { viewerMode: "interactive", semanticDelivery: true });
    socket.message({ type: "input", kind: "text", pane: "pane.shell", seq: 1, data: "ls" });
    await vi.waitFor(() => expect(socket.framesOfType("input-ack")).toHaveLength(1));
    expect(prioritized).toEqual(["pane.shell"]);
    // An input the daemon refuses (sequence gap) prioritizes nothing.
    socket.message({ type: "input", kind: "text", pane: "pane.editor", seq: 5, data: "x" });
    await vi.waitFor(() => expect(socket.framesOfType("error")[0]?.code).toBe("input-rejected"));
    expect(prioritized).toEqual(["pane.shell"]);
  });

  it("advertises held lifetime admission only to offered capability and rejects unnegotiated fences", async () => {
    const h = harness();
    for (const offered of [false, true]) {
      const { socket } = await connect(h, {
        viewerMode: "interactive",
        semanticDelivery: true,
        protocolVersions: offered ? [1, 105] : [1],
      });
      expect(socket.framesOfType("ready")[0]?.inputLifetime).toBe(offered ? true : undefined);
      if (!offered) {
        socket.message({
          type: "input",
          kind: "key",
          pane: "pane.editor",
          seq: 1,
          data: "Enter",
          expectedLifetime: { generation: INSTANCE, incarnation: `${INSTANCE}:0` },
        });
        expect(socket.framesOfType("input-ack")).toHaveLength(0);
        expect(socket.framesOfType("error")[0]?.code).toBe("input-rejected");
      } else {
        const expectedLifetime = { generation: INSTANCE, incarnation: `${INSTANCE}:0` };
        socket.message({
          type: "input",
          kind: "key",
          pane: "pane.editor",
          seq: 1,
          data: "Enter",
          expectedLifetime,
        });
        expect(h.sendInput).toHaveBeenLastCalledWith(
          "pane.editor",
          { kind: "key", data: "Enter" },
          undefined,
          undefined,
          undefined,
          expectedLifetime,
        );
      }
    }
  });

  it("does not sample the observability clock for input when diagnostics are disabled", async () => {
    const nowMicros = vi.fn(() => {
      throw new Error("disabled observability clock was sampled");
    });
    const observability: SessionRuntimeObservability = {
      enabled: false,
      nowMicros,
      beginTrace: vi.fn(() => null),
      recordSpan: vi.fn(),
      snapshot: () => ({ spans: [], droppedSpans: 0 }),
    };
    const h = harness({ observability });
    const { socket } = await connect(h, { viewerMode: "interactive", semanticDelivery: true });
    await vi.waitFor(() => expect(socket.framesOfType("terminal-delivery-ready")).toHaveLength(2));
    const beginTraceCallsBeforeInput = vi.mocked(observability.beginTrace).mock.calls.length;
    const recordSpanCallsBeforeInput = vi.mocked(observability.recordSpan).mock.calls.length;
    socket.message({
      type: "input",
      kind: "key",
      pane: "pane.editor",
      seq: 1,
      data: "Enter",
      performanceTraceId: "00000000-0000-4000-8000-000000000093",
    });
    expect(socket.framesOfType("input-ack").map((frame) => frame.seq)).toEqual([1]);
    expect(nowMicros).not.toHaveBeenCalled();
    expect(vi.mocked(observability.beginTrace).mock.calls).toHaveLength(beginTraceCallsBeforeInput);
    expect(vi.mocked(observability.recordSpan).mock.calls).toHaveLength(recordSpanCallsBeforeInput);
    await h.deliveryListeners.get("pane.shell")?.({
      type: "terminal.delivery",
      workspaceName: "workspace.alpha",
      semanticPaneId: "pane.shell",
      generation: INSTANCE,
      incarnation: `${INSTANCE}:0`,
      deliveryNonce: "00000000-0000-4000-8000-000000000098",
      transactionId: "00000000-0000-4000-8000-000000000095",
      protocolVersion: 1,
      encoding: "semantic-v1",
      frame: "seed",
      baseRevision: null,
      canonicalRevision: 0,
      canonicalStateHash: "1111111111111111",
      representationHash: "2222222222222222",
      representationBytes: 1,
      chunkCount: 1,
      canonicalEquivalent: true,
      history: "complete",
      richPlacements: false,
    } as never);
    expect(nowMicros).not.toHaveBeenCalled();
    expect(vi.mocked(observability.beginTrace).mock.calls).toHaveLength(beginTraceCallsBeforeInput);
    expect(vi.mocked(observability.recordSpan).mock.calls).toHaveLength(recordSpanCallsBeforeInput);
  });

  it("keeps daemon input and ACK fail-open when ingress or ACK observation throws", async () => {
    for (const failure of ["clock", "ingress-span", "ack-span"] as const) {
      let now = 0;
      let records = 0;
      let armed = false;
      const observability = createSessionRuntimeObservability({
        nowMicros: () => {
          if (armed && failure === "clock") throw new Error("clock failed");
          return (now += 5);
        },
        onSpan: () => {
          if (!armed) return;
          records += 1;
          if (failure === "ingress-span" && records === 1) throw new Error("ingress failed");
          if (failure === "ack-span" && records === 2) throw new Error("ack failed");
        },
      });
      const h = harness({ observability });
      const { socket } = await connect(h, { viewerMode: "interactive" });
      armed = true;
      socket.message({
        type: "input",
        kind: "key",
        pane: "pane.editor",
        seq: 1,
        data: "Enter",
        performanceTraceId: `00000000-0000-4000-8000-00000000009${failure === "clock" ? 4 : failure === "ingress-span" ? 5 : 6}`,
      });
      expect(h.mirror.subFor("pane.editor").keys).toEqual(["Enter"]);
      expect(socket.framesOfType("input-ack").map((frame) => frame.seq)).toEqual([1]);
      expect(socket.closed).toBeNull();
    }
  });

  it("keeps healthy long-lived input live across rate windows while bounding a flood", async () => {
    let now = 1_000;
    const healthy = harness({
      now: () => now,
      maxInputFramesPerWindow: 2,
      maxInputBytesPerWindow: 1_024,
      inputRateWindowMs: 100,
    });
    const healthyConnection = await connect(healthy, {
      viewerMode: "interactive",
      panes: ["pane.editor"],
    });

    for (let seq = 1; seq <= 6; seq += 1) {
      healthyConnection.socket.message({
        type: "input",
        kind: "text",
        pane: "pane.editor",
        seq,
        data: "x",
      });
      if (seq % 2 === 0) now += 100;
    }
    expect(healthyConnection.socket.framesOfType("input-ack").map((frame) => frame.seq)).toEqual([
      1, 2, 3, 4, 5, 6,
    ]);
    expect(healthyConnection.socket.closed).toBeNull();

    const flooded = harness({
      now: () => now,
      maxInputFramesPerWindow: 2,
      maxInputBytesPerWindow: 1_024,
      inputRateWindowMs: 100,
    });
    const floodedConnection = await connect(flooded, {
      viewerMode: "interactive",
      panes: ["pane.editor"],
    });
    for (let seq = 1; seq <= 3; seq += 1) {
      floodedConnection.socket.message({
        type: "input",
        kind: "text",
        pane: "pane.editor",
        seq,
        data: "x",
      });
    }
    expect(floodedConnection.socket.framesOfType("input-ack").map((frame) => frame.seq)).toEqual([
      1, 2,
    ]);
    expect(floodedConnection.socket.framesOfType("error")[0]!.code).toBe("input-rejected");
    expect(floodedConnection.socket.closed).not.toBeNull();
  });

  it.each([
    ["routes a history request to a delivery that negotiated history on demand", true],
    ["refuses a history request from a stream without history on demand", false],
  ])("%s (capability 122)", async (_name, partial) => {
    const historyRequest = vi.fn();
    const nonce = "00000000-0000-4000-8000-000000000097";
    let emit:
      | ((message: import("@tmux-ide/contracts").TerminalDeliveryServerMessage) => void)
      | undefined;
    const h = harness({
      openTerminalDelivery: async (_pane, _offer, listener) => {
        emit = listener;
        return {
          negotiation: {
            accepted: true,
            negotiated: {
              protocolVersion: 1,
              encoding: "semantic-compact-v1",
              richPlacements: false,
              generation: INSTANCE,
              deliveryNonce: nonce,
              ...(partial ? { partialHistory: "tail-v1" as const } : {}),
            },
          },
          ack: vi.fn(),
          nack: vi.fn(),
          historyRequest,
          setVisibility: vi.fn(),
          close: async () => undefined,
        };
      },
    });
    const { socket } = await connect(h, {
      panes: ["pane.shell"],
      semanticDelivery: true,
      protocolVersions: [1, 122],
    });
    await vi.waitFor(() => expect(socket.framesOfType("terminal-delivery-ready")).toHaveLength(1));
    const request = {
      type: "terminal.delivery.history-request" as const,
      workspaceName: "workspace.alpha",
      semanticPaneId: "pane.shell",
      generation: INSTANCE,
      incarnation: `${INSTANCE}:0`,
      deliveryNonce: nonce,
      canonicalRevision: 3,
      unloadedRows: 1800,
      maxRows: 500,
    };
    emit!({
      type: "terminal.delivery",
      workspaceName: request.workspaceName,
      semanticPaneId: request.semanticPaneId,
      generation: INSTANCE,
      incarnation: request.incarnation,
      deliveryNonce: nonce,
      transactionId: freshRequestId(),
      protocolVersion: 1,
      encoding: "semantic-compact-v1",
      frame: "seed",
      baseRevision: null,
      canonicalRevision: 3,
      canonicalStateHash: "1111111111111111",
      representationHash: "3333333333333333",
      representationBytes: 1,
      chunkCount: 1,
      canonicalEquivalent: true,
      ...(partial
        ? {
            history: "partial" as const,
            historyUnloaded: { rows: 1800, digest: "0123456789abcdef" },
          }
        : { history: "complete" as const }),
      richPlacements: false,
    });
    socket.message({ type: "terminal-delivery-history-request", request });
    if (partial) {
      expect(historyRequest).toHaveBeenCalledExactlyOnceWith(request);
      expect(socket.closed).toBeNull();
    } else {
      expect(historyRequest).not.toHaveBeenCalled();
      expect(socket.closed).not.toBeNull();
    }
  });

  it("routes projection receipts and materialization separately from canonical ACKs", async () => {
    const receipt = vi.fn();
    const materialize = vi.fn();
    const ack = vi.fn();
    let emit:
      | ((message: import("@tmux-ide/contracts").TerminalDeliveryServerMessage) => void)
      | undefined;
    const nonce = "00000000-0000-4000-8000-000000000098";
    const h = harness({
      openTerminalDelivery: async (_pane, _offer, listener) => {
        emit = listener;
        return {
          negotiation: {
            accepted: true,
            negotiated: {
              protocolVersion: 1,
              encoding: "semantic-binary-v1",
              richPlacements: false,
              generation: INSTANCE,
              deliveryNonce: nonce,
              alternateScreenProjection: "deferred-history-v1",
            },
          },
          ack,
          nack: vi.fn(),
          projectionReceipt: receipt,
          materialize,
          setVisibility: vi.fn(),
          close: async () => undefined,
        };
      },
    });
    const { socket } = await connect(h, {
      panes: ["pane.shell"],
      semanticDelivery: true,
      protocolVersions: [1, 111],
    });
    await vi.waitFor(() => expect(socket.framesOfType("terminal-delivery-ready")).toHaveLength(1));
    const address = {
      workspaceName: "workspace.alpha",
      semanticPaneId: "pane.shell",
      generation: INSTANCE,
      incarnation: `${INSTANCE}:0`,
      deliveryNonce: nonce,
    };
    const identity = {
      ...address,
      transactionId: freshRequestId(),
      canonicalRevision: 0,
      canonicalStateHash: "1111111111111111",
      projectionStateHash: "2222222222222222",
      representationHash: "3333333333333333",
    };
    emit!({
      ...identity,
      type: "terminal.projection",
      protocolVersion: 1,
      encoding: "alternate-projection-binary-v1",
      frame: "seed",
      baseRevision: null,
      representationBytes: 1,
      chunkCount: 1,
      canonicalEquivalent: false,
      history: "deferred",
      richPlacements: false,
    });
    expect(socket.framesOfType("terminal-projection-envelope")).toHaveLength(1);
    expect(socket.framesOfType("terminal-delivery-envelope")).toHaveLength(0);
    const projectionReceipt = { ...identity, type: "terminal.projection.receipt" as const };
    socket.message({ type: "terminal-projection-receipt", receipt: projectionReceipt });
    expect(receipt).toHaveBeenCalledExactlyOnceWith(projectionReceipt);
    const request = {
      ...address,
      type: "terminal.projection.materialize" as const,
      requestId: freshRequestId(),
      canonicalRevision: 0,
      projectionStateHash: identity.projectionStateHash,
    };
    socket.message({ type: "terminal-projection-materialize", request });
    expect(materialize).toHaveBeenCalledExactlyOnceWith(request);
    expect(ack).not.toHaveBeenCalled();
    socket.message({
      type: "terminal-projection-receipt",
      receipt: { ...projectionReceipt, deliveryNonce: freshRequestId() },
    });
    expect(receipt).toHaveBeenCalledTimes(1);
    expect(socket.closed).not.toBeNull();
  });

  it("uses one session socket and one runtime binding for semantic delivery, layout and intents", async () => {
    let nowMicros = 10_000;
    const observability = createSessionRuntimeObservability({
      nowMicros: () => (nowMicros += 5),
    });
    const h = harness({ observability });
    const { socket, requestId } = await connect(h, {
      viewerMode: "interactive",
      semanticDelivery: true,
    });
    await vi.waitFor(() => expect(socket.framesOfType("terminal-delivery-ready")).toHaveLength(2));

    // No raw pane subscription remains. Layout is session-scoped and both
    // terminal bodies are sourced by the shared SessionRuntime delivery hub.
    expect(h.mirror.subs).toHaveLength(0);
    expect(h.mirror.layoutHandlers).toHaveLength(1);
    expect(h.deliveryListeners.size).toBe(2);
    const transactionId = "00000000-0000-4000-8000-000000000095";
    await h.deliveryListeners.get("pane.shell")?.({
      type: "terminal.delivery",
      workspaceName: "workspace.alpha",
      semanticPaneId: "pane.shell",
      generation: INSTANCE,
      incarnation: `${INSTANCE}:0`,
      deliveryNonce: "00000000-0000-4000-8000-000000000098",
      transactionId,
      protocolVersion: 1,
      encoding: "semantic-v1",
      frame: "seed",
      baseRevision: null,
      canonicalRevision: 0,
      canonicalStateHash: "1111111111111111",
      representationHash: "2222222222222222",
      representationBytes: 1,
      chunkCount: 1,
      canonicalEquivalent: true,
      history: "complete",
      richPlacements: false,
      performanceTraceId: "00000000-0000-4000-8000-000000000096",
    } as never);
    expect(socket.framesOfType("terminal-delivery-envelope")[0]).toMatchObject({
      envelope: { workspaceName: "workspace.alpha" },
    });
    expect(observability.snapshot().spans).toContainEqual(
      expect.objectContaining({
        traceId: "00000000-0000-4000-8000-000000000096",
        stage: "transport",
        operation: "pane-stream-socket-send",
        terminalDelivery: expect.objectContaining({
          workspaceName: "workspace.alpha",
          semanticPaneId: "pane.shell",
          canonicalGeneration: INSTANCE,
          canonicalIncarnation: `${INSTANCE}:0`,
          canonicalRevision: 0,
          canonicalStateHash: "1111111111111111",
          transactionId,
          deliveryClientId: "test:interactive",
          deliverySurface: "web",
          deliveryLaneId: "test:interactive:lane-1",
          deliveryRequestId: requestId,
          deliveryNonce: "00000000-0000-4000-8000-000000000098",
        }),
      }),
    );
    socket.message({
      type: "terminal-delivery-ack",
      ack: {
        type: "terminal.delivery.ack",
        workspaceName: "workspace.alpha",
        semanticPaneId: "pane.shell",
        generation: INSTANCE,
        incarnation: `${INSTANCE}:0`,
        deliveryNonce: "00000000-0000-4000-8000-000000000098",
        transactionId,
        canonicalRevision: 0,
        canonicalStateHash: "1111111111111111",
        representationHash: "2222222222222222",
      },
    });
    expect(h.deliveryAcks).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceName: "workspace.alpha", transactionId }),
    );

    // The server may publish a replacement incarnation before the client has
    // applied and ACKed the preceding seed. The address cache contains only
    // the latest incarnation; the delivery owner must remain the authority for
    // ordered transaction validation instead of tearing down the whole stream.
    const untracedReplacement = {
      type: "terminal.delivery",
      workspaceName: "workspace.alpha",
      semanticPaneId: "pane.shell",
      generation: INSTANCE,
      incarnation: `${INSTANCE}:1`,
      deliveryNonce: "00000000-0000-4000-8000-000000000098",
      transactionId: "00000000-0000-4000-8000-000000000094",
      protocolVersion: 1,
      encoding: "semantic-v1",
      frame: "seed",
      baseRevision: null,
      canonicalRevision: 0,
      canonicalStateHash: "3333333333333333",
      representationHash: "4444444444444444",
      representationBytes: 1,
      chunkCount: 1,
      canonicalEquivalent: true,
      history: "complete",
      richPlacements: false,
    } as const;
    registerTerminalDeliveryObservationOrdinal(untracedReplacement as never, 77);
    await h.deliveryListeners.get("pane.shell")?.(untracedReplacement as never);
    const untracedSocketSpans = observability
      .snapshot()
      .spans.filter(
        (span) =>
          span.operation === "pane-stream-socket-send" &&
          span.terminalDelivery?.transactionId === "00000000-0000-4000-8000-000000000094",
      );
    expect(untracedSocketSpans).toHaveLength(1);
    expect(untracedSocketSpans).toContainEqual(
      expect.objectContaining({
        traceId: null,
        scenario: null,
        stage: "transport",
        operation: "pane-stream-socket-send",
        terminalDelivery: expect.objectContaining({
          workspaceName: "workspace.alpha",
          semanticPaneId: "pane.shell",
          canonicalGeneration: INSTANCE,
          canonicalIncarnation: `${INSTANCE}:1`,
          canonicalRevision: 0,
          canonicalStateHash: "3333333333333333",
          deliveryOrdinal: 77,
          transactionId: "00000000-0000-4000-8000-000000000094",
          deliveryClientId: "test:interactive",
          deliverySurface: "web",
          deliveryLaneId: "test:interactive:lane-1",
          deliveryRequestId: requestId,
          deliveryNonce: "00000000-0000-4000-8000-000000000098",
        }),
      }),
    );
    socket.message({
      type: "terminal-delivery-ack",
      ack: {
        type: "terminal.delivery.ack",
        workspaceName: "workspace.alpha",
        semanticPaneId: "pane.shell",
        generation: INSTANCE,
        incarnation: `${INSTANCE}:0`,
        deliveryNonce: "00000000-0000-4000-8000-000000000098",
        transactionId,
        canonicalRevision: 0,
        canonicalStateHash: "1111111111111111",
        representationHash: "2222222222222222",
      },
    });
    expect(socket.closed).toBeNull();
    h.deliveryListeners.get("pane.editor")?.({
      type: "terminal.delivery.fault",
      reason: "source-closed",
      message: "closed",
      deliveryNonce: "00000000-0000-4000-8000-000000000098",
    } as never);
    expect(socket.framesOfType("terminal-delivery-fault")).toHaveLength(1);

    const operationId = "00000000-0000-4000-8000-000000000097";
    socket.message({
      type: "semantic-intent",
      operationId,
      intent: {
        verb: "workspace.pane.send",
        workspaceName: "workspace.alpha",
        semanticPaneId: "pane.editor",
        text: "x",
        submit: false,
        origin: "tui",
      },
    });
    await vi.waitFor(() => expect(socket.framesOfType("semantic-intent-ack")).toHaveLength(1));
    expect(socket.framesOfType("semantic-intent-ack")[0]).toMatchObject({
      operationId,
      outcome: { status: "applied" },
    });
    expect(h.submitIntent).toHaveBeenCalledWith(
      operationId,
      expect.objectContaining({ verb: "workspace.pane.send", semanticPaneId: "pane.editor" }),
    );

    const rejectedOperationId = "00000000-0000-4000-8000-000000000096";
    h.submitIntent.mockRejectedValueOnce(
      Object.assign(new Error("another client owns the controller"), {
        code: "controller-conflict",
      }),
    );
    socket.message({
      type: "semantic-intent",
      operationId: rejectedOperationId,
      intent: {
        verb: "workspace.pane.select",
        workspaceName: "workspace.alpha",
        semanticPaneId: "pane.editor",
      },
    });
    await vi.waitFor(() => expect(socket.framesOfType("semantic-intent-ack")).toHaveLength(2));
    expect(socket.framesOfType("semantic-intent-ack")[1]).toEqual({
      type: "semantic-intent-ack",
      operationId: rejectedOperationId,
      outcome: {
        status: "rejected",
        code: "controller-conflict",
        message: "another client owns the controller",
      },
    });
    expect(socket.closed).toBeNull();

    const inventoryRefusalOperationId = "00000000-0000-4000-8000-000000000095";
    const intentLog = vi.spyOn(logger, "info").mockImplementation(() => {});
    h.submitIntent.mockRejectedValueOnce(
      new SessionRuntimeIntentError("rejected", "generic semantic refusal", {
        cause: new WorkspaceMultiplexerError("workspace_unavailable", {
          reason: "pane_inventory_not_ready",
          pane: "%99",
        }),
      }),
    );
    socket.message({
      type: "semantic-intent",
      operationId: inventoryRefusalOperationId,
      intent: {
        verb: "workspace.pane.select",
        workspaceName: "workspace.alpha",
        semanticPaneId: "pane.editor",
      },
    });
    await vi.waitFor(() => expect(socket.framesOfType("semantic-intent-ack")).toHaveLength(3));
    expect(socket.framesOfType("semantic-intent-ack")[2]).toEqual({
      type: "semantic-intent-ack",
      operationId: inventoryRefusalOperationId,
      outcome: {
        status: "rejected",
        code: "pane_inventory_not_ready",
        message: "generic semantic refusal",
      },
    });
    expect(JSON.stringify(socket.framesOfType("semantic-intent-ack")[2])).not.toContain("%99");
    // #764: a refused selection used to leave no trace on either side.
    expect(intentLog.mock.calls.filter(([, message]) => message === "intent rejected")).toEqual([
      [
        "pane-stream",
        "intent rejected",
        expect.objectContaining({
          verb: "workspace.pane.select",
          code: "pane_inventory_not_ready",
          session: expect.any(String),
        }),
      ],
    ]);
    expect(JSON.stringify(intentLog.mock.calls)).not.toContain("%99");
    intentLog.mockRestore();

    // Admission can refuse synchronously before an execution promise exists.
    h.submitIntent.mockImplementationOnce(() => {
      throw new SessionRuntimeControllerLeaseError(
        "stale-controller-lease",
        "Geometry authority retired.",
      );
    });
    expect(() =>
      socket.message({
        type: "semantic-intent",
        operationId: "00000000-0000-4000-8000-000000000086",
        intent: {
          verb: "workspace.pane.resize",
          workspaceName: "workspace.alpha",
          semanticPaneId: "pane.editor",
          axis: "cols",
          cells: 60,
        },
      }),
    ).not.toThrow();
    await vi.waitFor(() => expect(socket.framesOfType("semantic-intent-ack")).toHaveLength(4));
    expect(socket.framesOfType("semantic-intent-ack")[3]).toMatchObject({
      outcome: { status: "rejected", code: "stale-controller-lease" },
    });
    expect(socket.closed).toBeNull();

    const unverifiedLog = vi.spyOn(logger, "info").mockImplementation(() => {});
    h.submitIntent.mockRejectedValueOnce(
      new SessionRuntimeIntentError("rejected", "internal detail", {
        cause: new WorkspaceMultiplexerError("mutation_unverified"),
      }),
    );
    socket.message({
      type: "semantic-intent",
      operationId: "00000000-0000-4000-8000-000000000085",
      intent: {
        verb: "workspace.pane.resize",
        workspaceName: "workspace.alpha",
        semanticPaneId: "pane.editor",
        axis: "cols",
        cells: 60,
      },
    });
    await vi.waitFor(() => expect(socket.framesOfType("semantic-intent-ack")).toHaveLength(5));
    expect(socket.framesOfType("semantic-intent-ack")[4]).toMatchObject({
      outcome: {
        status: "rejected",
        code: "intent-timed-out",
        message: "Mutation outcome is uncertain; do not retry with a new operation ID.",
      },
    });
    expect(unverifiedLog.mock.calls.filter(([, message]) => message === "intent rejected")).toEqual(
      [
        [
          "pane-stream",
          "intent rejected",
          expect.objectContaining({ code: "intent-timed-out", reason: "mutation_unverified" }),
        ],
      ],
    );
    unverifiedLog.mockRestore();

    // A selection that is known not to have worked keeps its own code.
    for (const [index, reason] of [
      "pane_identity_changed_before_select",
      "pane_not_active",
    ].entries()) {
      h.submitIntent.mockRejectedValueOnce(
        new SessionRuntimeIntentError("rejected", "", {
          cause: new WorkspaceMultiplexerError("mutation_unverified", { reason }),
        }),
      );
      socket.message({
        type: "semantic-intent",
        operationId: `00000000-0000-4000-8000-00000000007${index}`,
        intent: {
          verb: "workspace.pane.select",
          workspaceName: "workspace.alpha",
          semanticPaneId: "pane.editor",
        },
      });
      await vi.waitFor(() =>
        expect(socket.framesOfType("semantic-intent-ack")).toHaveLength(6 + index),
      );
      expect(socket.framesOfType("semantic-intent-ack")[5 + index]).toMatchObject({
        outcome: { status: "rejected", code: reason },
      });
    }

    // A code that apps don't know goes out as one that they do.
    h.submitIntent.mockRejectedValueOnce(new WorkspaceMultiplexerError("mutation_failed"));
    socket.message({
      type: "semantic-intent",
      operationId: "00000000-0000-4000-8000-000000000072",
      intent: {
        verb: "workspace.pane.select",
        workspaceName: "workspace.alpha",
        semanticPaneId: "pane.editor",
      },
    });
    await vi.waitFor(() => expect(socket.framesOfType("semantic-intent-ack")).toHaveLength(8));
    expect(socket.framesOfType("semantic-intent-ack")[7]).toMatchObject({
      outcome: { status: "rejected", code: "stream-unavailable" },
    });

    // Apps close the whole connection on an answer that the contract doesn't allow.
    for (const frame of socket.framesOfType("semantic-intent-ack"))
      expect(PaneStreamServerFrameSchemaZ.safeParse(frame).error).toBeUndefined();

    // Every outcome of an action, as an app gets it.
    const failed = (code: WorkspaceMultiplexerErrorCode, reason?: string) =>
      new WorkspaceMultiplexerError(code, reason ? { reason } : {});
    const wrapped = (outcome: SessionRuntimeIntentOutcome, cause?: Error): Error =>
      new SessionRuntimeIntentError(outcome, "what to do", { cause });
    const own = (code: string): [string, unknown, string] => [
      code,
      Object.assign(new Error("no"), { code }),
      code,
    ];
    const outcomes: [name: string, error: unknown, code: string][] = [
      ["rejected", wrapped("rejected"), "intent-rejected"],
      ["timed-out", wrapped("timed-out"), "intent-timed-out"],
      ["busy", wrapped("busy"), "intent-rejected"],
      ["unknown", wrapped("unknown", failed("outcome_unknown")), "intent-timed-out"],
      ["unverified", wrapped("rejected", failed("mutation_unverified")), "intent-timed-out"],
      ["bare unverified", failed("mutation_unverified"), "intent-timed-out"],
      [
        "in a mode",
        wrapped("rejected", failed("mutation_failed", "pane_in_mode")),
        "intent-rejected",
      ],
      ...["pane_inventory_not_ready", "pane_identity_changed_before_select", "pane_not_active"].map(
        (reason): [string, unknown, string] => [
          reason,
          wrapped("rejected", failed("workspace_unavailable", reason)),
          reason,
        ],
      ),
      ...[
        "controller-conflict",
        "controller-target-unavailable",
        "stale-controller-lease",
        "invalid-client-capability",
        "invalid-source-pane-binding",
        "intent-session-mismatch",
      ].map(own),
      ["a code apps don't know", failed("pane_not_found"), "stream-unavailable"],
      ["an outcome apps don't know", { outcome: "new" }, "stream-unavailable"],
      ["no code at all", new Error("no"), "stream-unavailable"],
    ];
    for (const [index, [name, error, code]] of outcomes.entries()) {
      const before = socket.framesOfType("semantic-intent-ack").length;
      h.submitIntent.mockRejectedValueOnce(error);
      socket.message({
        type: "semantic-intent",
        operationId: `00000000-0000-4000-8000-0000000002${String(index).padStart(2, "0")}`,
        intent: {
          verb: "workspace.pane.select",
          workspaceName: "workspace.alpha",
          semanticPaneId: "pane.editor",
        },
      });
      await vi.waitFor(() =>
        expect(socket.framesOfType("semantic-intent-ack")).toHaveLength(before + 1),
      );
      const frame = socket.framesOfType("semantic-intent-ack")[before];
      expect(PaneStreamSemanticIntentAckFrameSchemaZ.safeParse(frame).error, name).toBeUndefined();
      expect(frame, name).toMatchObject({ outcome: { status: "rejected", code } });
      // The two outcomes that share a code with another one differ in their message.
      if (name === "busy" || name === "unknown")
        expect(frame, name).toMatchObject({ outcome: { message: "what to do" } });
    }

    // Terminal input stays FIFO and byte-exact across named keys and bracketed
    // paste while both daemon transport edges retain the originating trace.
    const keyTrace = "00000000-0000-4000-8000-000000000091";
    const pasteTrace = "00000000-0000-4000-8000-000000000092";
    const bracketedPaste = "\u001b[200~alpha\nbeta\u001b[201~";
    socket.message({
      type: "input",
      kind: "key",
      pane: "pane.editor",
      seq: 1,
      data: "Enter",
      performanceTraceId: keyTrace,
    });
    socket.message({
      type: "input",
      kind: "text",
      pane: "pane.editor",
      seq: 2,
      data: bracketedPaste,
      performanceTraceId: pasteTrace,
    });
    expect(h.sendInput.mock.calls).toEqual([
      ["pane.editor", { kind: "key", data: "Enter" }, keyTrace, undefined, undefined, undefined],
      [
        "pane.editor",
        { kind: "text", data: bracketedPaste },
        pasteTrace,
        undefined,
        undefined,
        undefined,
      ],
    ]);
    expect(socket.framesOfType("input-ack").map((frame) => frame.seq)).toEqual([1, 2]);
    for (const traceId of [keyTrace, pasteTrace]) {
      const transportSpans = observability
        .snapshot()
        .spans.filter(
          (span) =>
            span.traceId === traceId &&
            [
              "pane-stream-socket-message-callback-entry",
              "pane-stream-input-frame-ingress",
              "pane-stream-input-ack-socket-send",
            ].includes(span.operation),
        );
      expect(transportSpans.map(({ operation }) => operation)).toEqual([
        "pane-stream-socket-message-callback-entry",
        "pane-stream-input-frame-ingress",
        "pane-stream-input-ack-socket-send",
      ]);
      expect(transportSpans[0]!.startedAtMicros).toBeLessThanOrEqual(
        transportSpans[1]!.startedAtMicros,
      );
    }
    const geometryLease = {
      generation: INSTANCE,
      session: SESSION,
      clientId: "test:interactive",
      authority: "geometry" as const,
      token: "00000000-0000-4000-8000-000000000095",
      revision: 1,
    };
    socket.message({
      type: "viewport",
      seq: 1,
      cols: 132,
      rows: 44,
      authorityLease: geometryLease,
    });
    expect(h.fitViewport).toHaveBeenCalledWith(geometryLease, 132, 44);
    socket.message({
      type: "viewport",
      seq: 2,
      cols: 120,
      rows: 40,
      semanticWindowId: "window.one",
      authorityLease: geometryLease,
    });
    expect(h.fitViewport).toHaveBeenLastCalledWith(geometryLease, 120, 40, "window.one");
    expect(socket.framesOfType("viewport-ack")).toEqual([
      {
        type: "viewport-ack",
        seq: 1,
        cols: 132,
        rows: 44,
        outcome: "ok",
        authorityLease: geometryLease,
      },
      {
        type: "viewport-ack",
        seq: 2,
        cols: 120,
        rows: 40,
        outcome: "ok",
        authorityLease: geometryLease,
      },
    ]);
  });

  it("streams one native source pane while validating the complete session layout", async () => {
    const h = harness({ panes: ["pane.one", "pane.two"] });
    h.mirror.initialLayouts = [authoritativeLayout(["pane.one", "pane.two"])];
    const { socket } = await connect(h, {
      panes: ["pane.two"],
      semanticDelivery: true,
      allowStartupClose: true,
    });
    await vi.waitFor(() => expect(socket.framesOfType("terminal-delivery-ready")).toHaveLength(1));
    expect(socket.framesOfType("error")).toHaveLength(0);
    expect([...h.deliveryListeners.keys()]).toEqual(["pane.two"]);
    expect(socket.framesOfType("layout-snapshot")[0]?.layouts).toHaveLength(1);
    expect(
      socket
        .framesOfType("layout-snapshot")[0]
        ?.layouts[0].panes.map((pane: { pane: string }) => pane.pane),
    ).toEqual(["pane.one", "pane.two"]);
  });

  it("rejects stale semantic topology before any layout, delivery open, or seed escapes", async () => {
    const h = harness({ panes: ["pane.one", "pane.two", "pane.detached"] });
    h.mirror.initialLayouts = [authoritativeLayout(["pane.one", "pane.two"])];

    const { socket } = await connect(h, {
      panes: ["pane.one", "pane.two", "pane.detached"],
      semanticDelivery: true,
      allowStartupClose: true,
    });
    await vi.waitFor(() => expect(socket.framesOfType("error")).toHaveLength(1));

    expect(socket.framesOfType("error")).toEqual([
      {
        type: "error",
        protocolVersion: PANE_STREAM_PROTOCOL_VERSION,
        code: "topology-changed",
        retryable: true,
      },
    ]);
    expect(socket.framesOfType("layout")).toHaveLength(0);
    expect(socket.framesOfType("terminal-delivery-ready")).toHaveLength(0);
    expect(h.deliveryListeners.size).toBe(0);
    expect(socket.closed).toEqual({ code: 1012, reason: "topology-changed" });
  });

  it("opens the tiled panes of a session that also lists a floating pane (#882)", async () => {
    const h = harness({ panes: ["pane.one", "pane.two", "pane.float"] });
    h.mirror.floating.add("pane.float");
    h.mirror.initialLayouts = [authoritativeLayout(["pane.one", "pane.two"])];

    const { socket } = await connect(h, {
      panes: ["pane.one", "pane.two"],
      semanticDelivery: true,
      allowStartupClose: true,
    });
    await vi.waitFor(() => expect(socket.framesOfType("terminal-delivery-ready")).toHaveLength(2));
    expect(socket.framesOfType("error")).toHaveLength(0);
    expect([...h.deliveryListeners.keys()].sort()).toEqual(["pane.one", "pane.two"]);
    expect(
      socket
        .framesOfType("layout-snapshot")[0]
        ?.layouts[0].panes.map((pane: { pane: string }) => pane.pane),
    ).toEqual(["pane.one", "pane.two"]);
  });

  it("refuses a stream for a floating pane: it has no tiled cell to show (#882)", async () => {
    const h = harness({ panes: ["pane.one", "pane.float"] });
    h.mirror.floating.add("pane.float");
    h.mirror.initialLayouts = [authoritativeLayout(["pane.one"])];
    await expect(
      connect(h, { panes: ["pane.one", "pane.float"], semanticDelivery: true }),
    ).rejects.toMatchObject({ code: "pane-not-found" });
  });

  it("rejects a delivery-generation splice before negotiation or seed publication", async () => {
    const close = vi.fn(async () => undefined);
    const h = harness({
      panes: ["pane.one"],
      openTerminalDelivery: async () => ({
        negotiation: {
          accepted: true as const,
          negotiated: {
            protocolVersion: 1 as const,
            encoding: "semantic-v1" as const,
            richPlacements: false,
            generation: "99999999-9999-4999-8999-999999999999",
            deliveryNonce: "00000000-0000-4000-8000-000000000098",
          },
        },
        ack: vi.fn(),
        nack: vi.fn(),
        setVisibility: vi.fn(),
        close,
      }),
    });
    const { socket } = await connect(h, {
      panes: ["pane.one"],
      semanticDelivery: true,
      allowStartupClose: true,
    });
    await vi.waitFor(() => expect(socket.framesOfType("error")).toHaveLength(1));
    expect(socket.framesOfType("layout")).toHaveLength(0);
    expect(socket.framesOfType("terminal-delivery-ready")).toHaveLength(0);
    expect(socket.framesOfType("terminal-delivery-envelope")).toHaveLength(0);
    expect(close).toHaveBeenCalledTimes(1);
    expect(socket.framesOfType("error")[0]?.code).toBe("topology-changed");
  });

  it("rejects same-name tmux session recreation against the private issue incarnation", async () => {
    const h = harness({ panes: ["pane.one"] });
    h.mirror.layoutRuntimeSessionId = "$2";
    const { socket } = await connect(h, {
      panes: ["pane.one"],
      semanticDelivery: true,
      allowStartupClose: true,
    });
    await vi.waitFor(() => expect(socket.framesOfType("error")).toHaveLength(1));
    expect(socket.framesOfType("layout")).toHaveLength(0);
    expect(socket.framesOfType("terminal-delivery-ready")).toHaveLength(0);
    expect(socket.framesOfType("error")[0]?.code).toBe("topology-changed");
  });

  it.each([
    ["silent", []],
    ["duplicate pane", [authoritativeLayout(["pane.one", "pane.one", "pane.detached"])]],
    [
      "two current windows",
      [
        authoritativeLayout(["pane.one", "pane.two"], { window: "window.one" }),
        authoritativeLayout(["pane.detached"], { window: "window.two" }),
      ],
    ],
    [
      "generation/session splice",
      [authoritativeLayout(["pane.one", "pane.two", "pane.detached"], { session: "other" })],
    ],
  ] as const)("fails closed on %s initial authoritative replay", async (_name, layouts) => {
    const h = harness({ panes: ["pane.one", "pane.two", "pane.detached"] });
    h.mirror.initialLayouts = [...layouts];
    const { socket } = await connect(h, {
      panes: ["pane.one", "pane.two", "pane.detached"],
      semanticDelivery: true,
      allowStartupClose: true,
    });
    await vi.waitFor(() => expect(socket.framesOfType("error")).toHaveLength(1));
    expect(socket.framesOfType("error")[0]?.code).toBe("topology-changed");
    expect(socket.framesOfType("layout")).toHaveLength(0);
    expect(h.deliveryListeners.size).toBe(0);
  });

  it("delivers copy key mode changes without replacing terminal deliveries", async () => {
    const h = harness({ panes: ["pane.one", "pane.two"] });
    const layout = { ...authoritativeLayout(["pane.one", "pane.two"]), modeKeys: "vi" as const };
    h.mirror.initialLayouts = [layout];
    const { socket } = await connect(h, {
      panes: ["pane.one", "pane.two"],
      semanticDelivery: true,
    });
    await vi.waitFor(() => expect(socket.framesOfType("terminal-delivery-ready")).toHaveLength(2));
    expect(socket.framesOfType("layout-snapshot")[0]?.layouts[0]?.modeKeys).toBe("vi");
    h.mirror.layoutHandlers[0]?.({ ...layout, modeKeys: "emacs" });
    expect(socket.framesOfType("layout-snapshot").at(-1)?.layouts[0]?.modeKeys).toBe("emacs");
    expect(socket.framesOfType("terminal-delivery-ready")).toHaveLength(2);
    expect(h.deliveryListeners.size).toBe(2);
    expect(socket.closed).toBeNull();
  });

  it("keeps native zoom on the same stream and seeds hidden panes on zoomed attachment", async () => {
    const h = harness({ panes: ["pane.one", "pane.two"] });
    const unzoomed = authoritativeLayout(["pane.one", "pane.two"], { window: "window.one" });
    const zoomed = { ...authoritativeLayout(["pane.two"], { window: "window.one" }), zoomed: true };
    h.mirror.initialLayouts = [zoomed];
    const { socket } = await connect(h, {
      panes: ["pane.one", "pane.two"],
      semanticDelivery: true,
    });
    await vi.waitFor(() => expect(socket.framesOfType("terminal-delivery-ready")).toHaveLength(2));
    expect(socket.closed).toBeNull();
    h.mirror.layoutHandlers[0]?.(unzoomed);
    h.mirror.layoutHandlers[0]?.(zoomed);
    expect(socket.framesOfType("layout-snapshot")).toHaveLength(3);
    expect(socket.closed).toBeNull();
    expect(h.deliveryListeners.size).toBe(2);
  });

  it("opens every delivery only after a refreshed exact detached-window topology", async () => {
    const h = harness({ panes: ["pane.one", "pane.two", "pane.detached"] });
    h.mirror.initialLayouts = [
      authoritativeLayout(["pane.one", "pane.two"], { window: "window.one" }),
      authoritativeLayout(["pane.detached"], { window: "window.two", current: false }),
    ];
    const { socket } = await connect(h, {
      panes: ["pane.one", "pane.two", "pane.detached"],
      semanticDelivery: true,
    });
    await vi.waitFor(() => expect(socket.framesOfType("terminal-delivery-ready")).toHaveLength(3));
    expect(socket.framesOfType("layout-snapshot")).toHaveLength(1);
    expect(socket.framesOfType("layout-snapshot")[0]?.layouts).toHaveLength(2);
    expect(h.deliveryListeners.size).toBe(3);
    expect(socket.closed).toBeNull();
  });

  it.each([
    ["remove", authoritativeLayout(["pane.one"], { window: "window.one" })],
    ["restamp", authoritativeLayout(["pane.one", "pane.restamped"], { window: "window.one" })],
    [
      "add",
      authoritativeLayout(["pane.one", "pane.two", "pane.extra"], {
        window: "window.one",
      }),
    ],
    [
      "move splice",
      authoritativeLayout(["pane.detached", "pane.two"], {
        window: "window.two",
        current: false,
      }),
    ],
    [
      "session splice",
      authoritativeLayout(["pane.one", "pane.two"], {
        window: "window.one",
        session: "other",
      }),
    ],
  ] as const)("retires a live %s topology change before publishing it", async (_name, changed) => {
    const h = harness({ panes: ["pane.one", "pane.two", "pane.detached"] });
    h.mirror.initialLayouts = [
      authoritativeLayout(["pane.one", "pane.two"], { window: "window.one" }),
      authoritativeLayout(["pane.detached"], { window: "window.two", current: false }),
    ];
    const { socket } = await connect(h, {
      panes: ["pane.one", "pane.two", "pane.detached"],
      semanticDelivery: true,
    });
    await vi.waitFor(() => expect(socket.framesOfType("terminal-delivery-ready")).toHaveLength(3));

    h.mirror.layoutHandlers[0]?.(changed);

    expect(socket.framesOfType("layout-snapshot")).toHaveLength(1);
    expect(socket.framesOfType("error").at(-1)?.code).toBe("topology-changed");
    expect(socket.closed).toEqual({ code: 1012, reason: "topology-changed" });
  });

  // #723: a pane split or closed by another tmux client used to end every
  // stream of that session. With capability 119 the stream stays.
  describe("a pane set that changes under a live stream (#723)", () => {
    const IN_PLACE = [1, PANE_STREAM_TOPOLOGY_IN_PLACE_CAPABILITY_VERSION];
    /** A harness whose deliveries record their close. */
    function topologyHarness(
      panes: string[],
      openFailsFor: string[] = [],
      withoutGrantAmendment = false,
      openDelayMs: Record<string, number> = {},
      openError: () => Error = () => new Error("delivery unavailable"),
    ) {
      const closed: string[] = [];
      const opened: string[] = [];
      const h = harness({
        panes,
        withoutGrantAmendment,
        openTerminalDelivery: async (pane, _offer, onMessage) => {
          if (openFailsFor.includes(pane)) throw openError();
          const delayMs = openDelayMs[pane] ?? 0;
          if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
          opened.push(pane);
          h.deliveryListeners.set(pane, onMessage as (message: never) => void);
          return {
            negotiation: {
              accepted: true as const,
              negotiated: {
                protocolVersion: 1 as const,
                encoding: "semantic-v1" as const,
                richPlacements: false,
                generation: INSTANCE,
                deliveryNonce: "00000000-0000-4000-8000-000000000098",
              },
            },
            ack: vi.fn(),
            nack: vi.fn(),
            setVisibility: vi.fn(),
            close: async () => {
              closed.push(pane);
            },
          };
        },
      });
      return { h, closed, opened };
    }
    async function open(
      h: ReturnType<typeof harness>,
      panes: string[],
      protocolVersions: number[] = IN_PLACE,
    ) {
      const { socket } = await connect(h, { panes, semanticDelivery: true, protocolVersions });
      await vi.waitFor(() =>
        expect(socket.framesOfType("terminal-delivery-ready")).toHaveLength(panes.length),
      );
      return socket;
    }
    /** The session now has exactly these panes, and its layout says so. */
    const change = (h: ReturnType<typeof harness>, panes: string[]) => {
      h.mirror.panes = panes;
      h.mirror.layoutHandlers[0]?.(authoritativeLayout(panes));
    };
    const types = (socket: FakeSocket, from: number) =>
      socket.frames.slice(from).map((frame) => (frame as { type: string }).type);

    // Review of #585, round 1: a deferred pane must stop once its stream or
    // its pane is gone, and a refusal must still close with deferral on.
    describe("a pane left out of the opening (#585)", () => {
      const accepted = {
        accepted: true as const,
        negotiated: {
          protocolVersion: 1 as const,
          encoding: "semantic-v1" as const,
          richPlacements: false,
          generation: INSTANCE,
          deliveryNonce: "00000000-0000-4000-8000-000000000098",
        },
      };
      type Open = (pane: string, attempt: number) => Promise<void> | void;
      function deferring(panes: string[], deferred: readonly number[] | null, open: Open) {
        const attempts = new Map<string, number>();
        const closedDeliveries: string[] = [];
        const negotiations = new Map<string, unknown>();
        const h = harness({
          panes,
          openRetryDelaysMs: [1, 1],
          ...(deferred === null
            ? { productionDeferredDelays: true }
            : { deferredPaneRetryDelaysMs: deferred }),
          openTerminalDelivery: async (pane, _offer, onMessage) => {
            const attempt = (attempts.get(pane) ?? 0) + 1;
            attempts.set(pane, attempt);
            await open(pane, attempt);
            h.deliveryListeners.set(pane, onMessage as (message: never) => void);
            return {
              negotiation: (negotiations.get(pane) ?? accepted) as typeof accepted,
              ack: vi.fn(),
              nack: vi.fn(),
              setVisibility: vi.fn(),
              close: async () => {
                closedDeliveries.push(pane);
              },
            };
          },
        });
        return { h, attempts, closedDeliveries, negotiations };
      }
      const failsFirst =
        (pane: string, count: number): Open =>
        (candidate, attempt) => {
          if (candidate === pane && attempt <= count) throw new Error("tmux timed out");
        };
      const readyPanes = (socket: FakeSocket) =>
        socket
          .framesOfType("terminal-delivery-ready")
          .map((frame) => (frame as { pane: string }).pane);
      const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
      const connectBoth = (h: ReturnType<typeof harness>, panes = ["pane.one", "pane.two"]) =>
        connect(h, {
          panes,
          semanticDelivery: true,
          protocolVersions: IN_PLACE,
          allowStartupClose: true,
        });

      it("waits 1 s, 2 s and 4 s in production", async () => {
        expect(PANE_STREAM_DEFERRED_PANE_RETRY_DELAYS_MS).toEqual([1_000, 2_000, 4_000]);
        // Without the option the coordinator defers: the stream stays open and
        // the pane arrives on the first deferred try, about a second later.
        const { h, attempts } = deferring(
          ["pane.one", "pane.two"],
          null,
          failsFirst("pane.two", 3),
        );
        const started = Date.now();
        const { socket } = await connectBoth(h);
        await vi.waitFor(() => expect(readyPanes(socket)).toEqual(["pane.one"]));
        await wait(300);
        expect(socket.closed).toBeNull();
        expect(attempts.get("pane.two")).toBe(3);
        await vi.waitFor(() => expect(readyPanes(socket)).toEqual(["pane.one", "pane.two"]), {
          timeout: 3_000,
        });
        expect(Date.now() - started).toBeGreaterThanOrEqual(900);
        expect(attempts.get("pane.two")).toBe(4);
        socket.close();
      });

      it("stops when the client closes the stream while the pane waits", async () => {
        const { h, attempts } = deferring(
          ["pane.one", "pane.two"],
          [300],
          failsFirst("pane.two", 3),
        );
        const { socket } = await connectBoth(h);
        await vi.waitFor(() => expect(readyPanes(socket)).toEqual(["pane.one"]));
        socket.close();
        const after = socket.frames.length;
        await wait(400);
        expect(attempts.get("pane.two")).toBe(3);
        expect(socket.frames.length).toBe(after);
      });

      it("stops when the pane is removed in place while it waits", async () => {
        const { h, attempts } = deferring(
          ["pane.one", "pane.two"],
          [300],
          failsFirst("pane.two", 3),
        );
        const { socket } = await connectBoth(h);
        await vi.waitFor(() => expect(readyPanes(socket)).toEqual(["pane.one"]));
        change(h, ["pane.one"]);
        await vi.waitFor(() => expect(socket.framesOfType("topology")).toHaveLength(1));
        await wait(400);
        expect(attempts.get("pane.two")).toBe(3);
        expect(readyPanes(socket)).toEqual(["pane.one"]);
        expect(socket.closed).toBeNull();
      });

      it("does not close the stream for a pane removed while its last try was failing", async () => {
        let removeDuring: (() => void) | null = null;
        const { h, attempts } = deferring(["pane.one", "pane.two"], [1], async (pane, attempt) => {
          if (pane !== "pane.two") return;
          if (attempt <= 3) throw new Error("tmux timed out");
          removeDuring?.();
          await wait(80);
          throw new Error("tmux timed out");
        });
        removeDuring = () => change(h, ["pane.one"]);
        const { socket } = await connectBoth(h);
        await vi.waitFor(() => expect(attempts.get("pane.two")).toBe(4));
        await wait(200);
        expect(socket.closed).toBeNull();
        expect(readyPanes(socket)).toEqual(["pane.one"]);
      });

      it("does not close the stream for a pane removed while a held try was in flight (#872)", async () => {
        let removeDuring: (() => void) | null = null;
        const { h, attempts } = deferring(["pane.one", "pane.two"], [1], async (pane, attempt) => {
          if (pane !== "pane.two") return;
          if (attempt <= 3) throw new Error("tmux timed out");
          removeDuring?.();
          await wait(80);
          throw new MirrorPaneHeldError({ retryInMs: 4_000, why: "failed" });
        });
        removeDuring = () => change(h, ["pane.one"]);
        const { socket } = await connectBoth(h);
        await vi.waitFor(() => expect(attempts.get("pane.two")).toBe(4));
        await wait(200);
        expect(socket.closed).toBeNull();
        expect(readyPanes(socket)).toEqual(["pane.one"]);
      });

      it("still closes at once when another pane's offer was not accepted", async () => {
        const { h, negotiations } = deferring(
          ["pane.one", "pane.two"],
          [2_000],
          failsFirst("pane.two", 99),
        );
        negotiations.set("pane.one", { accepted: false, reason: "unsupported" });
        const started = Date.now();
        const { socket } = await connectBoth(h);
        await vi.waitFor(() =>
          expect(socket.closed).toEqual({ code: 1011, reason: "stream-unavailable" }),
        );
        expect(Date.now() - started).toBeLessThan(1_500);
        expect(socket.framesOfType("layout-snapshot")).toEqual([]);
      });

      it("still closes at once when one of several failed panes was refused authority", async () => {
        const { h, attempts } = deferring(
          ["pane.one", "pane.two", "pane.three"],
          [2_000],
          (pane) => {
            if (pane === "pane.two")
              throw new SessionRuntimeControllerLeaseError(
                "invalid-source-pane-binding",
                "outside the grant",
              );
            if (pane === "pane.three") throw new Error("tmux timed out");
          },
        );
        const started = Date.now();
        const { socket } = await connectBoth(h, ["pane.one", "pane.two", "pane.three"]);
        await vi.waitFor(() =>
          expect(socket.closed).toEqual({ code: 1011, reason: "stream-unavailable" }),
        );
        expect(Date.now() - started).toBeLessThan(1_500);
        expect(socket.framesOfType("layout-snapshot")).toEqual([]);
        await wait(400);
        expect(attempts.get("pane.three")).toBe(3);
      });
    });

    it("says so in the ready frame only to a client that offered the capability", async () => {
      const { h } = topologyHarness(["pane.one", "pane.two"]);
      const withIt = await open(h, ["pane.one", "pane.two"]);
      expect(withIt.framesOfType("ready")[0]).toMatchObject({ topologyInPlace: true });
      const without = await open(h, ["pane.one", "pane.two"], [1]);
      expect(Object.keys(without.framesOfType("ready")[0]!)).not.toContain("topologyInPlace");
    });

    // The offer array holds nine numbers on every daemon, and the Mac app's
    // interactive offer is full: 120 carries 118 and 119 in one slot.
    it("takes 120 for 118 and 119 together", async () => {
      const frames = async (protocolVersions: number[]) => {
        const { h } = topologyHarness(["pane.one", "pane.two"]);
        const socket = await open(h, ["pane.one", "pane.two"], protocolVersions);
        change(h, ["pane.one", "pane.two", "pane.three"]);
        await vi.waitFor(() =>
          expect(socket.framesOfType("terminal-delivery-ready")).toHaveLength(3),
        );
        const strip = (frame: Record<string, unknown>) => ({ ...frame, requestId: null });
        return {
          ready: strip(socket.framesOfType("ready")[0]!),
          topology: socket.framesOfType("topology"),
          layouts: socket.framesOfType("layout-snapshot"),
          closed: socket.closed,
        };
      };
      const bundled = await frames([1, PANE_STREAM_READER_TOPOLOGY_BUNDLE_CAPABILITY_VERSION]);
      const separate = await frames([
        1,
        PANE_STREAM_READER_CAPABILITY_VERSION,
        PANE_STREAM_TOPOLOGY_IN_PLACE_CAPABILITY_VERSION,
      ]);
      expect(bundled).toEqual(separate);
      expect(bundled.ready).toMatchObject({ topologyInPlace: true });
      expect(bundled.topology).toHaveLength(1);
      // What 118 adds to a layout is there, which a stream without it does not get.
      const withoutReader = await frames([1, PANE_STREAM_TOPOLOGY_IN_PLACE_CAPABILITY_VERSION]);
      expect(bundled.layouts).not.toEqual(withoutReader.layouts);
    });

    it("gives a client without the capability today's answer, byte for byte", async () => {
      for (const next of [["pane.one"], ["pane.one", "pane.two", "pane.three"]]) {
        const { h, opened } = topologyHarness(["pane.one", "pane.two"]);
        const socket = await open(h, ["pane.one", "pane.two"], [1]);
        const wire: string[] = [];
        socket.onTransmit = (text) => wire.push(text);
        const describes = vi.spyOn(h.mirror, "describeSession");
        change(h, next);
        expect(wire).toEqual([
          '{"type":"error","protocolVersion":2,"code":"topology-changed","retryable":true}',
        ]);
        expect(socket.closed).toEqual({ code: 1012, reason: "topology-changed" });
        // Nothing of the new path ran: no inventory read, no further delivery.
        expect(describes).not.toHaveBeenCalled();
        expect(opened).toEqual(["pane.one", "pane.two"]);
      }
    });

    it("keeps the stream when a pane is closed elsewhere: its delivery ends, the rest goes on", async () => {
      const { h, closed } = topologyHarness(["pane.one", "pane.two"]);
      const socket = await open(h, ["pane.one", "pane.two"]);
      const before = socket.frames.length;
      change(h, ["pane.one"]);
      await vi.waitFor(() => expect(socket.framesOfType("topology")).toHaveLength(1));
      expect(socket.framesOfType("topology")[0]).toEqual({
        type: "topology",
        topologyEpoch: 1,
        panes: ["pane.one"],
        removed: ["pane.two"],
        added: [],
      });
      // The pane set first, then the layout that uses it.
      expect(types(socket, before)).toEqual(["topology", "layout-snapshot"]);
      expect(socket.framesOfType("layout-snapshot").at(-1)).toMatchObject({ topologyEpoch: 1 });
      expect(closed).toEqual(["pane.two"]);
      expect(h.grantAmendments).toEqual([{ added: [], removed: ["pane.two"] }]);
      expect(socket.closed).toBeNull();
      expect(socket.framesOfType("error")).toEqual([]);
      // The surviving pane still delivers.
      await h.deliveryListeners.get("pane.one")?.({
        type: "terminal.delivery.fault",
        reason: "source-closed",
        message: "x",
        deliveryNonce: "00000000-0000-4000-8000-000000000098",
      } as never);
      expect(socket.framesOfType("terminal-delivery-fault")).toHaveLength(1);
    });

    // Found with a real 119 client on a live daemon: its ack for the removed
    // pane's last delivery was already on the wire and closed the stream 1008.
    it("closes as before when the change also comes with other window links (review of #723)", async () => {
      // The window-links check is the only one that keeps a session replaced
      // under the same live layout (another live session id) out of a change
      // followed in place, and with it out of the pane grant.
      const { h, opened } = topologyHarness(["pane.one", "pane.two"]);
      const socket = await open(h, ["pane.one", "pane.two"]);
      const before = opened.length;
      const layouts = [authoritativeLayout(["pane.one", "pane.two", "pane.three"])];
      h.mirror.panes = ["pane.one", "pane.two", "pane.three"];
      h.mirror.authorityHandlers[0]?.({
        session: SESSION,
        runtimeSessionId: "$1",
        topologyEpoch: 100,
        layouts,
        windowLinks: {
          ...fixtureWindowLinks(layouts, 101),
          liveSessionId: `live-session.${"b".repeat(20)}`,
        },
      });
      await vi.waitFor(() =>
        expect(socket.closed).toEqual({ code: 1012, reason: "topology-changed" }),
      );
      expect(socket.framesOfType("topology")).toEqual([]);
      expect(h.grantAmendments).toEqual([]);
      expect(opened.length).toBe(before);
    });

    it("drops a key held for an ownership read whose pane left in place meanwhile (review of #723)", async () => {
      const { h } = topologyHarness(["pane.one", "pane.two"]);
      const { socket } = await connect(h, {
        panes: ["pane.one", "pane.two"],
        semanticDelivery: true,
        protocolVersions: IN_PLACE,
        viewerMode: "interactive",
      });
      await vi.waitFor(() =>
        expect(socket.framesOfType("terminal-delivery-ready")).toHaveLength(2),
      );
      // A session came or went: input waits for window ownership to be read again.
      let pending = true;
      let settle = () => {};
      const mirror = h.mirror as FakeMirror & {
        windowOwnershipPending?: () => boolean;
        verifyWindowOwnership?: () => Promise<void>;
      };
      mirror.windowOwnershipPending = () => pending;
      mirror.verifyWindowOwnership = () =>
        new Promise<void>((resolve) => {
          settle = () => {
            pending = false;
            resolve();
          };
        });
      socket.message({ type: "input", kind: "key", pane: "pane.two", seq: 1, data: "x" });
      socket.message({ type: "input", kind: "key", pane: "pane.one", seq: 1, data: "y" });
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(h.sendInput).not.toHaveBeenCalled();
      change(h, ["pane.one"]);
      await vi.waitFor(() => expect(socket.framesOfType("topology")).toHaveLength(1));
      settle();
      await vi.waitFor(() => expect(h.sendInput).toHaveBeenCalledTimes(1));
      expect(h.sendInput.mock.calls[0]?.[0]).toBe("pane.one");
      expect(socket.framesOfType("input-ack").map((frame) => frame.pane)).toEqual(["pane.one"]);
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(socket.closed).toBeNull();
    });

    it("drops client frames that were on their way for a pane that just left", async () => {
      const { h } = topologyHarness(["pane.one", "pane.two"]);
      const { socket } = await connect(h, {
        panes: ["pane.one", "pane.two"],
        semanticDelivery: true,
        protocolVersions: IN_PLACE,
        viewerMode: "interactive",
      });
      await vi.waitFor(() =>
        expect(socket.framesOfType("terminal-delivery-ready")).toHaveLength(2),
      );
      change(h, ["pane.one"]);
      await vi.waitFor(() => expect(socket.framesOfType("topology")).toHaveLength(1));
      socket.message({
        type: "terminal-delivery-ack",
        ack: {
          type: "terminal.delivery.ack",
          workspaceName: "workspace.alpha",
          semanticPaneId: "pane.two",
          generation: INSTANCE,
          incarnation: `${INSTANCE}:0`,
          deliveryNonce: "00000000-0000-4000-8000-000000000098",
          transactionId: "00000000-0000-4000-8000-000000000077",
          canonicalRevision: 0,
          canonicalStateHash: "1111111111111111",
          representationHash: "2222222222222222",
        },
      });
      socket.message({
        type: "terminal-delivery-visibility",
        workspaceName: "workspace.alpha",
        pane: "pane.two",
        generation: INSTANCE,
        incarnation: `${INSTANCE}:0`,
        deliveryNonce: "00000000-0000-4000-8000-000000000098",
        visibility: "hidden",
      });
      socket.message({ type: "consumed", pane: "pane.two", seq: 1 });
      socket.message({ type: "input", kind: "key", pane: "pane.two", seq: 1, data: "x" });
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(socket.closed).toBeNull();
      expect(h.sendInput).not.toHaveBeenCalled();
      // A pane that never was in the stream is still a protocol error.
      socket.message({ type: "consumed", pane: "pane.ghost", seq: 1 });
      expect(socket.closed).toEqual({ code: 1008, reason: "protocol-error" });
    });

    // Found by the Mac app's 119 client: a tombstone for a pane that stays in
    // the session, and then nothing. The hub drops a pane after its tombstone,
    // so the pane stayed blank until the client gave up.
    describe("a tombstone on a stream that follows its session", () => {
      const tombstone = (pane: string) =>
        ({
          type: "terminal.delivery",
          workspaceName: "workspace.alpha",
          semanticPaneId: pane,
          generation: INSTANCE,
          incarnation: `${INSTANCE}:0`,
          deliveryNonce: "00000000-0000-4000-8000-000000000098",
          transactionId: "00000000-0000-4000-8000-000000000055",
          protocolVersion: 1,
          encoding: "semantic-v1",
          frame: "tombstone",
        }) as never;

      it("closes the stream when the pane is still in the session afterwards", async () => {
        vi.useFakeTimers();
        try {
          const { h } = topologyHarness(["pane.one", "pane.two"]);
          const socket = await open(h, ["pane.one", "pane.two"]);
          const logged = vi.spyOn(logger, "info").mockImplementation(() => {});
          void h.deliveryListeners.get("pane.one")?.(tombstone("pane.one"));
          await vi.advanceTimersByTimeAsync(PANE_STREAM_TOPOLOGY_SETTLE_MS - 1);
          expect(socket.closed).toBeNull();
          await vi.advanceTimersByTimeAsync(2);
          expect(socket.closed).toEqual({ code: 1012, reason: "topology-changed" });
          expect(logged).toHaveBeenCalledWith(
            "pane-stream",
            "stream closed",
            expect.objectContaining({
              cause: "topology-in-place: a pane that stays lost its source",
            }),
          );
          logged.mockRestore();
        } finally {
          vi.useRealTimers();
        }
      });

      it("stays open when the pane's removal follows", async () => {
        const { h } = topologyHarness(["pane.one", "pane.two"]);
        const socket = await open(h, ["pane.one", "pane.two"]);
        void h.deliveryListeners.get("pane.two")?.(tombstone("pane.two"));
        change(h, ["pane.one"]);
        await vi.waitFor(() => expect(socket.framesOfType("topology")).toHaveLength(1));
        await new Promise((resolve) => setTimeout(resolve, PANE_STREAM_TOPOLOGY_SETTLE_MS + 50));
        expect(socket.closed).toBeNull();
      });

      it("stays open when a pane is replaced and the new pane opens slowly (review of #723)", async () => {
        // kill-pane plus split: pane.two's tombstone arrives, then the change that
        // removes it waits for pane.three's delivery. The guard must not close the
        // stream while that change is being applied.
        const { h } = topologyHarness(["pane.one", "pane.two"], [], false, {
          "pane.three": PANE_STREAM_TOPOLOGY_SETTLE_MS + 100,
        });
        const socket = await open(h, ["pane.one", "pane.two"]);
        void h.deliveryListeners.get("pane.two")?.(tombstone("pane.two"));
        change(h, ["pane.one", "pane.three"]);
        await new Promise((resolve) => setTimeout(resolve, PANE_STREAM_TOPOLOGY_SETTLE_MS + 400));
        expect(socket.framesOfType("topology")).toHaveLength(1);
        expect(socket.closed).toBeNull();
      });

      it("still closes when the change applied meanwhile kept the tombstoned pane", async () => {
        // A change that adds a pane but keeps pane.one: the guard decides again
        // once that change is done, and pane.one is still there without a source.
        const { h } = topologyHarness(["pane.one", "pane.two"], [], false, {
          "pane.three": PANE_STREAM_TOPOLOGY_SETTLE_MS + 100,
        });
        const socket = await open(h, ["pane.one", "pane.two"]);
        void h.deliveryListeners.get("pane.one")?.(tombstone("pane.one"));
        change(h, ["pane.one", "pane.two", "pane.three"]);
        await vi.waitFor(() => expect(socket.framesOfType("topology")).toHaveLength(1), {
          timeout: 2_000,
        });
        await vi.waitFor(
          () => expect(socket.closed).toEqual({ code: 1012, reason: "topology-changed" }),
          { timeout: 2_000 },
        );
      });

      it("changes nothing for a stream without the capability", async () => {
        vi.useFakeTimers();
        try {
          const { h } = topologyHarness(["pane.one", "pane.two"]);
          const socket = await open(h, ["pane.one", "pane.two"], [1]);
          void h.deliveryListeners.get("pane.one")?.(tombstone("pane.one"));
          await vi.advanceTimersByTimeAsync(PANE_STREAM_TOPOLOGY_SETTLE_MS * 4);
          expect(socket.closed).toBeNull();
        } finally {
          vi.useRealTimers();
        }
      });
    });

    it("keeps the stream when a pane is added: the new pane is announced, then negotiated", async () => {
      const { h, opened, closed } = topologyHarness(["pane.one", "pane.two"]);
      const socket = await open(h, ["pane.one", "pane.two"]);
      const before = socket.frames.length;
      change(h, ["pane.one", "pane.two", "pane.three"]);
      await vi.waitFor(() =>
        expect(socket.framesOfType("terminal-delivery-ready")).toHaveLength(3),
      );
      expect(socket.framesOfType("topology")[0]).toEqual({
        type: "topology",
        topologyEpoch: 1,
        panes: ["pane.one", "pane.two", "pane.three"],
        removed: [],
        added: ["pane.three"],
      });
      expect(types(socket, before)).toEqual([
        "topology",
        "layout-snapshot",
        "terminal-delivery-ready",
      ]);
      expect(socket.framesOfType("terminal-delivery-ready").at(-1)).toMatchObject({
        pane: "pane.three",
      });
      expect(opened).toEqual(["pane.one", "pane.two", "pane.three"]);
      expect(closed).toEqual([]);
      // The transport's grant was extended by the daemon before the delivery opened.
      expect(h.grantAmendments).toEqual([{ added: ["pane.three"], removed: [] }]);
      expect(socket.closed).toBeNull();
    });

    it("with 126, adds a pane whose delivery does not open as faulted and keeps the stream", async () => {
      const { h, opened } = topologyHarness(["pane.one", "pane.two"], ["pane.three"]);
      const socket = await open(
        h,
        ["pane.one", "pane.two"],
        [...IN_PLACE, PANE_STREAM_MANY_PANE_CAPABILITY_VERSION],
      );
      const before = socket.frames.length;
      change(h, ["pane.one", "pane.two", "pane.three"]);
      await vi.waitFor(() => expect(socket.framesOfType("pane-fault")).toHaveLength(1));
      expect(types(socket, before)).toEqual(["topology", "layout-snapshot", "pane-fault"]);
      expect(socket.framesOfType("topology")[0]).toMatchObject({ added: ["pane.three"] });
      // Production's first reopen wait.
      expect(socket.framesOfType("pane-fault")[0]).toEqual({
        type: "pane-fault",
        pane: "pane.three",
        reason: "open-failed",
        retryInMs: 1_000,
      });
      expect(opened).toEqual(["pane.one", "pane.two"]);
      expect(h.grantAmendments).toEqual([{ added: ["pane.three"], removed: [] }]);
      expect(socket.closed).toBeNull();
      socket.close();
    });

    it("with 126, still closes when an added pane is refused authority", async () => {
      const { h } = topologyHarness(
        ["pane.one", "pane.two"],
        ["pane.three"],
        false,
        {},
        () => new SessionRuntimeControllerLeaseError("invalid-source-pane-binding", "outside"),
      );
      const socket = await open(
        h,
        ["pane.one", "pane.two"],
        [...IN_PLACE, PANE_STREAM_MANY_PANE_CAPABILITY_VERSION],
      );
      change(h, ["pane.one", "pane.two", "pane.three"]);
      await vi.waitFor(() =>
        expect(socket.closed).toEqual({ code: 1012, reason: "topology-changed" }),
      );
      expect(socket.framesOfType("pane-fault")).toEqual([]);
    });

    it("without 126, closes as before when an added pane's delivery does not open", async () => {
      const { h } = topologyHarness(["pane.one", "pane.two"], ["pane.three"]);
      const socket = await open(h, ["pane.one", "pane.two"]);
      change(h, ["pane.one", "pane.two", "pane.three"]);
      await vi.waitFor(() =>
        expect(socket.closed).toEqual({ code: 1012, reason: "topology-changed" }),
      );
      expect(socket.framesOfType("pane-fault")).toEqual([]);
    });

    it("closes as before when the transport cannot extend its grant", async () => {
      const { h, opened } = topologyHarness(["pane.one", "pane.two"], [], true);
      const socket = await open(h, ["pane.one", "pane.two"]);
      change(h, ["pane.one", "pane.two", "pane.three"]);
      await vi.waitFor(() =>
        expect(socket.closed).toEqual({ code: 1012, reason: "topology-changed" }),
      );
      expect(opened).toEqual(["pane.one", "pane.two"]);
      expect(socket.framesOfType("topology")).toEqual([]);
    });

    it("replaces a pane in one step when one closes and another opens", async () => {
      const { h, closed } = topologyHarness(["pane.one", "pane.two"]);
      const socket = await open(h, ["pane.one", "pane.two"]);
      change(h, ["pane.one", "pane.new"]);
      await vi.waitFor(() =>
        expect(socket.framesOfType("terminal-delivery-ready")).toHaveLength(3),
      );
      expect(socket.framesOfType("topology")[0]).toMatchObject({
        panes: ["pane.one", "pane.new"],
        removed: ["pane.two"],
        added: ["pane.new"],
      });
      expect(closed).toEqual(["pane.two"]);
      expect(socket.closed).toBeNull();
    });

    it("follows a second change after the first", async () => {
      const { h } = topologyHarness(["pane.one", "pane.two"]);
      const socket = await open(h, ["pane.one", "pane.two"]);
      change(h, ["pane.one", "pane.two", "pane.three"]);
      await vi.waitFor(() => expect(socket.framesOfType("topology")).toHaveLength(1));
      change(h, ["pane.one", "pane.three"]);
      await vi.waitFor(() => expect(socket.framesOfType("topology")).toHaveLength(2));
      expect(socket.framesOfType("topology")[1]).toMatchObject({
        topologyEpoch: 2,
        panes: ["pane.one", "pane.three"],
        removed: ["pane.two"],
        added: [],
      });
      expect(socket.closed).toBeNull();
    });

    it("takes back a pane that left and returned", async () => {
      const { h, opened } = topologyHarness(["pane.one", "pane.two"]);
      const socket = await open(h, ["pane.one", "pane.two"]);
      change(h, ["pane.one"]);
      await vi.waitFor(() => expect(socket.framesOfType("topology")).toHaveLength(1));
      change(h, ["pane.one", "pane.two"]);
      await vi.waitFor(() => expect(socket.framesOfType("topology")).toHaveLength(2));
      expect(socket.framesOfType("topology")[1]).toMatchObject({
        panes: ["pane.one", "pane.two"],
        removed: [],
        added: ["pane.two"],
      });
      expect(opened).toEqual(["pane.one", "pane.two", "pane.two"]);
      expect(socket.closed).toBeNull();
    });

    it("announces only the newest state when changes arrive while one is being applied", async () => {
      const { h, opened } = topologyHarness(["pane.one", "pane.two"]);
      const socket = await open(h, ["pane.one", "pane.two"]);
      let release!: () => void;
      h.mirror.describeGate = new Promise<void>((resolve) => (release = resolve));
      // A pane appears and vanishes again, then another appears, before the first read returns.
      change(h, ["pane.one", "pane.two", "pane.gone"]);
      change(h, ["pane.one", "pane.two"]);
      change(h, ["pane.one", "pane.two", "pane.kept"]);
      h.mirror.describeGate = null;
      release();
      await vi.waitFor(() =>
        expect(socket.framesOfType("terminal-delivery-ready")).toHaveLength(3),
      );
      expect(socket.framesOfType("topology")).toEqual([
        {
          type: "topology",
          topologyEpoch: 3,
          panes: ["pane.one", "pane.two", "pane.kept"],
          removed: [],
          added: ["pane.kept"],
        },
      ]);
      expect(opened).not.toContain("pane.gone");
      expect(socket.closed).toBeNull();
    });

    describe("a stream issued for one window (#806)", () => {
      const W1 = "window.mirror.w1";
      const W2 = "window.mirror.w2";
      let epoch = 100;
      /** The session now has these windows and panes; its inventory and layout say so. */
      const windows = (h: ReturnType<typeof harness>, panesByWindow: Record<string, string[]>) => {
        h.mirror.panes = Object.values(panesByWindow).flat();
        h.mirror.windowOf = new Map(
          Object.entries(panesByWindow).flatMap(([window, panes]) =>
            panes.map((pane) => [pane, window] as const),
          ),
        );
        const layouts = Object.entries(panesByWindow).map(([window, panes], index) =>
          authoritativeLayout(panes, { window, current: index === 0 }),
        );
        return layouts;
      };
      const publish = (h: ReturnType<typeof harness>, panesByWindow: Record<string, string[]>) => {
        const layouts = windows(h, panesByWindow);
        epoch += 1;
        h.mirror.authorityHandlers[0]?.({
          session: SESSION,
          runtimeSessionId: "$1",
          topologyEpoch: epoch,
          layouts,
        });
      };
      async function openWindow(
        panesByWindow: Record<string, string[]>,
        window = W1,
        protocolVersions: number[] = IN_PLACE,
      ) {
        const all = Object.values(panesByWindow).flat();
        const { h, opened, closed } = topologyHarness(all);
        h.mirror.initialLayouts = windows(h, panesByWindow);
        const { socket } = await connect(h, {
          panes: panesByWindow[window]!,
          semanticDelivery: true,
          protocolVersions,
          semanticWindowId: window,
        });
        await vi.waitFor(() =>
          expect(socket.framesOfType("terminal-delivery-ready")).toHaveLength(
            panesByWindow[window]!.length,
          ),
        );
        return { h, opened, closed, socket };
      }

      it("is issued for exactly the panes of that window", async () => {
        const { socket } = await openWindow({
          [W1]: ["pane.one", "pane.two"],
          [W2]: ["pane.three"],
        });
        expect(socket.framesOfType("ready")[0]).toMatchObject({ panes: ["pane.one", "pane.two"] });
        expect(socket.closed).toBeNull();
      });

      const oneEach = (count: number) =>
        Object.fromEntries(
          Array.from({ length: count }, (_, i) => [`window.mirror.w${i + 1}`, [`pane.p${i + 1}`]]),
        );

      it.each([24, 25, 60, 256])("opens a session of %i windows (#1041)", async (count) => {
        const { socket } = await openWindow(oneEach(count));
        expect(socket.framesOfType("layout-snapshot")[0]!.layouts).toHaveLength(count);
        expect(socket.closed).toBeNull();
      });

      it("closes a stream of the whole session at a 25th window, then issues only one window (#1041)", async () => {
        const all = Object.values(oneEach(24)).flat();
        const { h } = topologyHarness(all);
        h.mirror.initialLayouts = windows(h, oneEach(24));
        const whole = { panes: all, semanticDelivery: true, protocolVersions: IN_PLACE };
        const { socket } = await connect(h, whole);
        await vi.waitFor(() =>
          expect(socket.framesOfType("terminal-delivery-ready")).toHaveLength(24),
        );
        publish(h, oneEach(25));
        await vi.waitFor(() => expect(socket.closed).toMatchObject({ reason: "topology-changed" }));
        // What an app does next: the same panes again, then the window it lists.
        h.mirror.initialLayouts = windows(h, oneEach(25));
        await expect(connect(h, whole)).rejects.toMatchObject({ code: "pane-not-found" });
        const one = { ...whole, panes: ["pane.p1"], semanticWindowId: W1 };
        const again = await connect(h, one);
        await vi.waitFor(() =>
          expect(again.socket.framesOfType("layout-snapshot")[0]!.layouts).toHaveLength(25),
        );
      });

      it("leaves the browser icons out of a first layout that would be too large (#1041)", async () => {
        const session = oneEach(256);
        const { h } = topologyHarness(Object.values(session).flat());
        const icon = "ab".repeat(1024);
        // The widest name there is: a control character is six bytes in JSON.
        const widest = "\u001b".repeat(256);
        h.mirror.initialLayouts = windows(h, session).map((layout) => ({
          ...layout,
          windowName: widest,
          panes: layout.panes.map((pane) => ({
            ...pane,
            displayName: widest,
            browserIcon: icon,
          })),
        }));
        const { socket } = await connect(h, {
          panes: ["pane.p1"],
          semanticDelivery: true,
          protocolVersions: [...IN_PLACE, 117],
          semanticWindowId: W1,
        });
        await vi.waitFor(() => expect(socket.framesOfType("layout-snapshot")).toHaveLength(1));
        const frame = socket.framesOfType("layout-snapshot")[0]!;
        expect(Buffer.byteLength(JSON.stringify(frame))).toBeLessThanOrEqual(
          LAYOUT_SNAPSHOT_MAX_BYTES,
        );
        expect(frame.layouts).toHaveLength(256);
        expect(frame.layouts[255]).toMatchObject({
          windowName: widest,
          panes: [{ displayName: widest, browserIcon: null }],
        });
      });

      // A stream without a window that leases one pane of a larger session: its
      // panes stay within the limit, so only the count of windows can refuse.
      it("never shows a 25th window on a stream without one (#1041)", async () => {
        const one = { panes: ["pane.p1"], semanticDelivery: true, protocolVersions: IN_PLACE };
        for (const when of ["before it opens", "while it is live"]) {
          const { h } = topologyHarness(Object.values(oneEach(24)).flat());
          h.mirror.initialLayouts = windows(h, oneEach(24));
          if (when === "before it opens") {
            // It grows after the issue, and the stream learns of it as it opens.
            const describe = h.mirror.describeSession.bind(h.mirror);
            let described = 0;
            h.mirror.describeSession = async (session) => {
              if ((described += 1) > 1) h.mirror.initialLayouts = windows(h, oneEach(25));
              return describe(session);
            };
          }
          const { socket } = await connect(h, { ...one, allowStartupClose: true });
          if (when === "while it is live") {
            await vi.waitFor(() => expect(socket.framesOfType("layout-snapshot")).toHaveLength(1));
            publish(h, oneEach(25));
          }
          await vi.waitFor(() =>
            expect(socket.closed, when).toMatchObject({ reason: "topology-changed" }),
          );
          for (const frame of socket.framesOfType("layout-snapshot"))
            expect(frame.layouts, when).toHaveLength(24);
        }
      });

      it("follows a session past 24 windows, up to 256 (#1041)", async () => {
        const { h, socket } = await openWindow(oneEach(24));
        publish(h, oneEach(25));
        await vi.waitFor(() =>
          expect(socket.framesOfType("layout-snapshot").at(-1)!.layouts).toHaveLength(25),
        );
        expect(socket.closed).toBeNull();
        publish(h, oneEach(257));
        await vi.waitFor(() => expect(socket.closed).not.toBeNull());
        expect(socket.framesOfType("error").at(-1)).toMatchObject({ code: "topology-changed" });
      });

      it("still lists every window and pane of the session in its layout snapshot", async () => {
        const { socket } = await openWindow({
          [W1]: ["pane.one", "pane.two"],
          [W2]: ["pane.three"],
        });
        await vi.waitFor(() => expect(socket.framesOfType("layout-snapshot")).toHaveLength(1));
        const layouts = socket.framesOfType("layout-snapshot")[0]!.layouts;
        expect(
          layouts.map((layout) => [layout.semanticWindowId, layout.panes.map((pane) => pane.pane)]),
        ).toEqual([
          [W1, ["pane.one", "pane.two"]],
          [W2, ["pane.three"]],
        ]);
        // Only the stream's own window gets deliveries.
        expect(
          socket
            .framesOfType("terminal-delivery-ready")
            .map((frame) => frame.pane)
            .sort(),
        ).toEqual(["pane.one", "pane.two"]);
      });

      it.each([
        ["panes of two windows", ["pane.one", "pane.three"]],
        ["only some panes of the window", ["pane.one"]],
        ["a pane the session does not have", ["pane.one", "pane.two", "pane.nine"]],
      ])("is refused for %s", async (_name, panes) => {
        const { h } = topologyHarness(["pane.one", "pane.two", "pane.three"]);
        windows(h, { [W1]: ["pane.one", "pane.two"], [W2]: ["pane.three"] });
        await expect(
          h.coordinator.issue(
            {
              protocolVersion: PANE_STREAM_PROTOCOL_VERSION,
              workspaceName: "workspace.alpha",
              panes,
              viewerMode: "read-only",
              semanticWindowId: W1,
            },
            {
              requestId: freshRequestId(),
              projectIdentity: "workspace.alpha",
              sessionName: SESSION,
              rendererOrigin: ORIGIN,
              hostClientId: "test-host:window",
            },
          ),
        ).rejects.toMatchObject({ code: "pane-not-found" });
      });

      it("adds a pane split in its window, and only that one", async () => {
        const { h, socket } = await openWindow({ [W1]: ["pane.one"], [W2]: ["pane.three"] });
        publish(h, { [W1]: ["pane.one", "pane.two"], [W2]: ["pane.three", "pane.four"] });
        await vi.waitFor(() => expect(socket.framesOfType("topology")).toHaveLength(1));
        expect(socket.framesOfType("topology")[0]).toMatchObject({
          panes: ["pane.one", "pane.two"],
          removed: [],
          added: ["pane.two"],
        });
        expect(h.grantAmendments).toEqual([{ added: ["pane.two"], removed: [] }]);
        await vi.waitFor(() =>
          expect(socket.framesOfType("terminal-delivery-ready")).toHaveLength(2),
        );
        expect(socket.closed).toBeNull();
      });

      it("takes a pane moved into its window and lets go of one moved out", async () => {
        const { h, socket } = await openWindow({
          [W1]: ["pane.one", "pane.two"],
          [W2]: ["pane.three"],
        });
        publish(h, { [W1]: ["pane.one", "pane.three"], [W2]: ["pane.two"] });
        await vi.waitFor(() => expect(socket.framesOfType("topology")).toHaveLength(1));
        expect(socket.framesOfType("topology")[0]).toMatchObject({
          panes: ["pane.one", "pane.three"],
          removed: ["pane.two"],
          added: ["pane.three"],
        });
        expect(h.grantAmendments).toEqual([
          { added: ["pane.three"], removed: [] },
          { added: [], removed: ["pane.two"] },
        ]);
        expect(socket.closed).toBeNull();
      });

      it("never grants a pane of another window", async () => {
        const { h, opened, socket } = await openWindow({
          [W1]: ["pane.one"],
          [W2]: ["pane.three"],
        });
        publish(h, { [W1]: ["pane.one"], [W2]: ["pane.three", "pane.four", "pane.five"] });
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(h.grantAmendments).toEqual([]);
        expect(opened).toEqual(["pane.one"]);
        expect(socket.framesOfType("topology").flatMap((frame) => frame.added)).toEqual([]);
        expect(socket.closed).toBeNull();
      });

      it("grants nothing a fresh issue for that window would not", async () => {
        const { h, socket } = await openWindow({
          [W1]: ["pane.one", "pane.two"],
          [W2]: ["pane.three"],
        });
        publish(h, { [W1]: ["pane.one", "pane.three"], [W2]: ["pane.two", "pane.four"] });
        await vi.waitFor(() => expect(socket.framesOfType("topology")).toHaveLength(1));
        const followed = socket.framesOfType("topology")[0]!.panes;
        // The same window, issued afresh now, is exactly the followed set...
        await expect(
          h.coordinator.issue(
            {
              protocolVersion: PANE_STREAM_PROTOCOL_VERSION,
              workspaceName: "workspace.alpha",
              panes: followed,
              viewerMode: "read-only",
              semanticWindowId: W1,
            },
            {
              requestId: freshRequestId(),
              projectIdentity: "workspace.alpha",
              sessionName: SESSION,
              rendererOrigin: ORIGIN,
              hostClientId: "test-host:fresh",
            },
          ),
        ).resolves.toBeTruthy();
        // ...and every pane the grant ever gained is in it.
        for (const pane of h.grantAmendments.flatMap((entry) => entry.added))
          expect(followed).toContain(pane);
      });

      it("takes no pane the inventory places in the window while the layout does not show it there", async () => {
        const { h, opened } = await openWindow({
          [W1]: ["pane.one"],
          [W2]: ["pane.three", "pane.four"],
        });
        // A pane appears (so the change is followed), and the inventory now puts
        // pane.three in W1 while the layout still shows it in W2.
        windows(h, { [W1]: ["pane.one", "pane.three"], [W2]: ["pane.four", "pane.five"] });
        epoch += 1;
        h.mirror.authorityHandlers[0]?.({
          session: SESSION,
          runtimeSessionId: "$1",
          topologyEpoch: epoch,
          layouts: [
            authoritativeLayout(["pane.one"], { window: W1, current: true }),
            authoritativeLayout(["pane.three", "pane.four", "pane.five"], {
              window: W2,
              current: false,
            }),
          ],
        });
        await new Promise((resolve) => setTimeout(resolve, PANE_STREAM_TOPOLOGY_SETTLE_MS + 100));
        expect(h.grantAmendments).toEqual([]);
        expect(opened).toEqual(["pane.one"]);
      });

      it("takes nothing from an inventory of another runtime session", async () => {
        const { h, opened, socket } = await openWindow({
          [W1]: ["pane.one"],
          [W2]: ["pane.three"],
        });
        h.mirror.runtimeSessionId = "$9";
        publish(h, { [W1]: ["pane.one", "pane.two"], [W2]: ["pane.three"] });
        await vi.waitFor(() =>
          expect(socket.closed).toEqual({ code: 1012, reason: "topology-changed" }),
        );
        expect(h.grantAmendments).toEqual([]);
        expect(opened).toEqual(["pane.one"]);
      });

      it("closes as before when its window is gone", async () => {
        const { h, socket } = await openWindow({ [W1]: ["pane.one"], [W2]: ["pane.three"] });
        publish(h, { [W2]: ["pane.three"] });
        await vi.waitFor(() =>
          expect(socket.closed).toEqual({ code: 1012, reason: "topology-changed" }),
        );
        expect(h.grantAmendments).toEqual([]);
      });

      it("follows nothing for a client without the capability", async () => {
        const { h, socket } = await openWindow(
          { [W1]: ["pane.one"], [W2]: ["pane.three"] },
          W1,
          [1],
        );
        publish(h, { [W1]: ["pane.one", "pane.two"], [W2]: ["pane.three"] });
        await vi.waitFor(() =>
          expect(socket.closed).toEqual({ code: 1012, reason: "topology-changed" }),
        );
        expect(h.grantAmendments).toEqual([]);
      });
    });

    it("leaves a stream that leased only some panes with those panes", async () => {
      const { h, opened } = topologyHarness(["pane.one", "pane.two"]);
      const socket = await open(h, ["pane.one"]);
      change(h, ["pane.one", "pane.two", "pane.three"]);
      await vi.waitFor(() => expect(socket.framesOfType("topology")).toHaveLength(1));
      expect(socket.framesOfType("topology")[0]).toMatchObject({
        panes: ["pane.one"],
        removed: [],
        added: [],
      });
      expect(opened).toEqual(["pane.one"]);
      expect(socket.closed).toBeNull();
    });

    it.each([
      ["the new pane's delivery cannot be opened", ["pane.one", "pane.two", "pane.bad"]],
      [
        "the stream would hold more panes than allowed",
        ["pane.one", "pane.two", ...Array.from({ length: 23 }, (_, index) => `pane.x${index}`)],
      ],
    ])("closes as before when %s", async (_name, next) => {
      const { h, closed } = topologyHarness(["pane.one", "pane.two"], ["pane.bad"]);
      const logged = vi.spyOn(logger, "info").mockImplementation(() => {});
      const socket = await open(h, ["pane.one", "pane.two"]);
      change(h, next);
      await vi.waitFor(() =>
        expect(socket.closed).toEqual({ code: 1012, reason: "topology-changed" }),
      );
      expect(socket.framesOfType("topology")).toEqual([]);
      expect(socket.framesOfType("error").at(-1)).toMatchObject({ code: "topology-changed" });
      // Whatever was opened for the change is closed again with the stream,
      // and a grant extended for a pane that could not open is taken back.
      expect(closed).toEqual(expect.arrayContaining(["pane.one", "pane.two"]));
      const grantedThenRevoked = h.grantAmendments.flatMap((entry) => entry.added);
      expect(h.grantAmendments.flatMap((entry) => entry.removed)).toEqual(grantedThenRevoked);
      // The close says why the change could not be followed in place.
      expect(logged).toHaveBeenCalledWith(
        "pane-stream",
        "stream closed",
        expect.objectContaining({
          code: 1012,
          cause: expect.stringMatching(/^topology-in-place: /u),
        }),
      );
      logged.mockRestore();
    });

    it("closes as before when the inventory cannot be read or its layout never comes", async () => {
      const failing = topologyHarness(["pane.one", "pane.two"]);
      const first = await open(failing.h, ["pane.one", "pane.two"]);
      failing.h.mirror.describeFailure = true;
      failing.h.mirror.layoutHandlers[0]?.(authoritativeLayout(["pane.one"]));
      await vi.waitFor(() =>
        expect(first.closed).toEqual({ code: 1012, reason: "topology-changed" }),
      );

      vi.useFakeTimers();
      try {
        const lagging = topologyHarness(["pane.one", "pane.two"]);
        const second = await open(lagging.h, ["pane.one", "pane.two"]);
        // The inventory already has three panes; the layout in hand shows one.
        lagging.h.mirror.panes = ["pane.one", "pane.two", "pane.three"];
        lagging.h.mirror.layoutHandlers[0]?.(authoritativeLayout(["pane.one"]));
        await vi.advanceTimersByTimeAsync(PANE_STREAM_TOPOLOGY_SETTLE_MS - 1);
        expect(second.closed).toBeNull();
        await vi.advanceTimersByTimeAsync(2);
        expect(second.closed).toEqual({ code: 1012, reason: "topology-changed" });
        expect(second.framesOfType("topology")).toEqual([]);
      } finally {
        vi.useRealTimers();
      }
    });

    it("waits for the layout that matches the inventory instead of closing", async () => {
      const { h } = topologyHarness(["pane.one", "pane.two"]);
      const socket = await open(h, ["pane.one", "pane.two"]);
      h.mirror.panes = ["pane.one", "pane.two", "pane.three"];
      h.mirror.layoutHandlers[0]?.(authoritativeLayout(["pane.one"]));
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(socket.closed).toBeNull();
      h.mirror.layoutHandlers[0]?.(authoritativeLayout(["pane.one", "pane.two", "pane.three"]));
      await vi.waitFor(() => expect(socket.framesOfType("topology")).toHaveLength(1));
      expect(socket.framesOfType("topology")[0]).toMatchObject({
        topologyEpoch: 2,
        added: ["pane.three"],
      });
      expect(socket.closed).toBeNull();
    });

    // What may enter a transport's pane grant (security review of #723):
    // only panes that the daemon's own inventory lists for the runtime session
    // the stream was issued for, and that the session's own layout shows.
    describe("what can enter the pane grant", () => {
      it("nothing from a session that replaced this one under the same name", async () => {
        const { h, opened } = topologyHarness(["pane.one", "pane.two"]);
        const socket = await open(h, ["pane.one", "pane.two"]);
        // The name now belongs to another runtime session, whose inventory has a new pane.
        h.mirror.runtimeSessionId = "$2";
        change(h, ["pane.one", "pane.two", "pane.foreign"]);
        await vi.waitFor(() =>
          expect(socket.closed).toEqual({ code: 1012, reason: "topology-changed" }),
        );
        expect(h.grantAmendments).toEqual([]);
        expect(opened).toEqual(["pane.one", "pane.two"]);
        expect(socket.framesOfType("topology")).toEqual([]);
      });

      it("nothing from a layout that claims another runtime session", async () => {
        const { h, opened } = topologyHarness(["pane.one", "pane.two"]);
        const socket = await open(h, ["pane.one", "pane.two"]);
        const describes = vi.spyOn(h.mirror, "describeSession");
        h.mirror.panes = ["pane.one", "pane.two", "pane.foreign"];
        h.mirror.layoutRuntimeSessionId = "$9";
        h.mirror.layoutHandlers[0]?.(authoritativeLayout(h.mirror.panes));
        expect(socket.closed).toEqual({ code: 1012, reason: "topology-changed" });
        expect(describes).not.toHaveBeenCalled();
        expect(h.grantAmendments).toEqual([]);
        expect(opened).toEqual(["pane.one", "pane.two"]);
      });

      it("no pane that a layout shows but the session's inventory does not list", async () => {
        vi.useFakeTimers();
        try {
          const { h, opened } = topologyHarness(["pane.one", "pane.two"]);
          const socket = await open(h, ["pane.one", "pane.two"]);
          // The inventory still has two panes; only the layout names a third.
          h.mirror.layoutHandlers[0]?.(
            authoritativeLayout(["pane.one", "pane.two", "pane.foreign"]),
          );
          await vi.advanceTimersByTimeAsync(PANE_STREAM_TOPOLOGY_SETTLE_MS + 1);
          expect(socket.closed).toEqual({ code: 1012, reason: "topology-changed" });
          expect(h.grantAmendments).toEqual([]);
          expect(opened).toEqual(["pane.one", "pane.two"]);
        } finally {
          vi.useRealTimers();
        }
      });

      it("no pane that the inventory lists but the session's layout does not show", async () => {
        vi.useFakeTimers();
        try {
          const { h, opened } = topologyHarness(["pane.one", "pane.two"]);
          const socket = await open(h, ["pane.one", "pane.two"]);
          h.mirror.panes = ["pane.one", "pane.two", "pane.unseen"];
          h.mirror.layoutHandlers[0]?.(authoritativeLayout(["pane.one"]));
          await vi.advanceTimersByTimeAsync(PANE_STREAM_TOPOLOGY_SETTLE_MS + 1);
          expect(socket.closed).toEqual({ code: 1012, reason: "topology-changed" });
          expect(h.grantAmendments).toEqual([]);
          expect(opened).toEqual(["pane.one", "pane.two"]);
        } finally {
          vi.useRealTimers();
        }
      });

      it("no new pane when the inventory cannot state its runtime session", async () => {
        const { h, opened, closed } = topologyHarness(["pane.one", "pane.two"]);
        const socket = await open(h, ["pane.one", "pane.two"]);
        (h.mirror as { describeSessionAuthority?: unknown }).describeSessionAuthority = undefined;
        // Giving a pane up needs no proof of that kind.
        change(h, ["pane.one"]);
        await vi.waitFor(() => expect(socket.framesOfType("topology")).toHaveLength(1));
        expect(closed).toEqual(["pane.two"]);
        expect(socket.closed).toBeNull();
        // Taking one in does.
        change(h, ["pane.one", "pane.three"]);
        await vi.waitFor(() =>
          expect(socket.closed).toEqual({ code: 1012, reason: "topology-changed" }),
        );
        expect(h.grantAmendments).toEqual([{ added: [], removed: ["pane.two"] }]);
        expect(opened).toEqual(["pane.one", "pane.two"]);
      });

      it("nothing for a stream that was issued for only some panes of its session", async () => {
        const { h, opened } = topologyHarness(["pane.one", "pane.two"]);
        const socket = await open(h, ["pane.one"]);
        change(h, ["pane.one", "pane.two", "pane.three"]);
        await vi.waitFor(() => expect(socket.framesOfType("topology")).toHaveLength(1));
        expect(h.grantAmendments).toEqual([]);
        expect(opened).toEqual(["pane.one"]);
      });
    });

    it("still closes for another session's layout, whatever the client offered", async () => {
      const { h } = topologyHarness(["pane.one", "pane.two"]);
      const socket = await open(h, ["pane.one", "pane.two"]);
      h.mirror.layoutHandlers[0]?.(
        authoritativeLayout(["pane.one", "pane.two"], { session: "other" }),
      );
      expect(socket.closed).toEqual({ code: 1012, reason: "topology-changed" });
      expect(socket.framesOfType("topology")).toEqual([]);
    });
  });

  it("publishes same-backing link selection without reopening delivery and rejects unfenced changes", async () => {
    const h = harness({ panes: ["pane.one", "pane.two"] });
    const { socket } = await connect(h, {
      panes: ["pane.one", "pane.two"],
      semanticDelivery: true,
    });
    await vi.waitFor(() => expect(socket.framesOfType("terminal-delivery-ready")).toHaveLength(2));
    const initial = socket.framesOfType("layout-snapshot")[0]!;
    const first = initial.windowLinks.links[0]!;
    const duplicate = { ...first, linkId: `window-link.${"f".repeat(32)}`, displayIndex: 7 };
    const layouts = [
      authoritativeLayout(["pane.one", "pane.two"], { window: first.semanticWindowId }),
    ];
    const topology = {
      ...initial.windowLinks,
      linkRevision: initial.windowLinks.linkRevision + 1,
      links: [first, duplicate],
    };
    h.mirror.authorityHandlers[0]?.({
      session: SESSION,
      runtimeSessionId: "$1",
      topologyEpoch: 1,
      layouts,
      windowLinks: topology,
    });
    h.mirror.authorityHandlers[0]?.({
      session: SESSION,
      runtimeSessionId: "$1",
      topologyEpoch: 2,
      layouts,
      windowLinks: { ...topology, activeLinkId: duplicate.linkId },
    });
    expect(socket.framesOfType("layout-snapshot").at(-1)?.windowLinks.activeLinkId).toBe(
      duplicate.linkId,
    );
    expect(socket.framesOfType("layout-snapshot")).toHaveLength(3);
    expect(socket.framesOfType("terminal-delivery-ready")).toHaveLength(2);
    expect(socket.closed).toBeNull();
    h.mirror.authorityHandlers[0]?.({
      session: SESSION,
      runtimeSessionId: "$1",
      topologyEpoch: 3,
      layouts,
      windowLinks: { ...topology, links: [first, { ...duplicate, displayIndex: 8 }] },
    });
    expect(socket.framesOfType("layout-snapshot")).toHaveLength(3);
    expect(socket.closed).not.toBeNull();
  });

  it("preserves an atomic two-callback current-window switch with exact pane identity", async () => {
    const h = harness({ panes: ["pane.one", "pane.two", "pane.detached"] });
    h.mirror.initialLayouts = [
      authoritativeLayout(["pane.one", "pane.two"], { window: "window.one" }),
      authoritativeLayout(["pane.detached"], { window: "window.two", current: false }),
    ];
    const { socket } = await connect(h, {
      panes: ["pane.one", "pane.two", "pane.detached"],
      semanticDelivery: true,
    });
    await vi.waitFor(() => expect(socket.framesOfType("terminal-delivery-ready")).toHaveLength(3));

    h.mirror.authorityHandlers[0]?.({
      session: SESSION,
      runtimeSessionId: "$1",
      topologyEpoch: 1,
      layouts: [
        authoritativeLayout(["pane.one", "pane.two"], {
          window: "window.one",
          current: false,
        }),
        authoritativeLayout(["pane.detached"], { window: "window.two", current: true }),
      ],
    });

    expect(
      socket
        .framesOfType("layout-snapshot")
        .flatMap((frame) => frame.layouts.map((layout) => layout.currentWindow)),
    ).toEqual([true, false, false, true]);
    expect(socket.framesOfType("error")).toHaveLength(0);
    expect(socket.closed).toBeNull();
  });

  it("atomically removes an absent window and rejects a later incomplete current batch", async () => {
    const h = harness({ panes: ["pane.one", "pane.two", "pane.detached"] });
    h.mirror.initialLayouts = [
      authoritativeLayout(["pane.one", "pane.two"], { window: "window.one" }),
      authoritativeLayout(["pane.detached"], { window: "window.two", current: false }),
    ];
    const { socket } = await connect(h, {
      panes: ["pane.one", "pane.two", "pane.detached"],
      semanticDelivery: true,
    });
    await vi.waitFor(() => expect(socket.framesOfType("terminal-delivery-ready")).toHaveLength(3));
    const authority = h.mirror.authorityHandlers[0]!;
    authority({
      session: SESSION,
      runtimeSessionId: "$1",
      topologyEpoch: 1,
      layouts: [
        authoritativeLayout(["pane.one", "pane.two", "pane.detached"], {
          window: "window.one",
        }),
      ],
    });
    expect(socket.framesOfType("layout-snapshot")).toHaveLength(2);
    expect(socket.framesOfType("layout-snapshot").at(-1)?.layouts).toHaveLength(1);
    expect(socket.framesOfType("layout-snapshot").at(-1)?.layouts[0]?.semanticWindowId).toBe(
      "window.one",
    );

    authority({
      session: SESSION,
      runtimeSessionId: "$1",
      topologyEpoch: 2,
      layouts: [
        authoritativeLayout(["pane.one", "pane.two", "pane.detached"], {
          window: "window.one",
          current: false,
        }),
      ],
    });
    expect(socket.framesOfType("layout-snapshot")).toHaveLength(2);
    expect(socket.framesOfType("error").at(-1)?.code).toBe("topology-changed");
  });

  it("retires only the socket whose delivery sink failed and admits its reconnect", async () => {
    const retirements: Array<(reason: "closed" | "sink-failed") => void> = [];
    const h = harness({
      openTerminalDelivery: async () => {
        let retire!: (reason: "closed" | "sink-failed") => void;
        const closed = new Promise<"closed" | "sink-failed">((resolve) => {
          retire = resolve;
        });
        retirements.push(retire);
        return {
          closed,
          negotiation: {
            accepted: true,
            negotiated: {
              protocolVersion: 1,
              encoding: "semantic-v1",
              richPlacements: false,
              generation: INSTANCE,
              deliveryNonce: "00000000-0000-4000-8000-000000000098",
            },
          },
          ack: () => undefined,
          nack: () => undefined,
          setVisibility: () => undefined,
          close: async () => {
            retire("closed");
          },
        };
      },
    });
    const options = { semanticDelivery: true, panes: ["pane.editor"] };
    const slow = await connect(h, options);
    const healthy = await connect(h, options);
    await vi.waitFor(() =>
      expect(healthy.socket.framesOfType("terminal-delivery-ready")).toHaveLength(1),
    );
    retirements[0]!("sink-failed");
    await vi.waitFor(() =>
      expect(slow.socket.closed).toEqual({ code: 1013, reason: "output-backpressure" }),
    );
    expect(healthy.socket.closed).toBeNull();
    expect(slow.socket.framesOfType("terminal-delivery-fault")).toHaveLength(0);
    const reconnect = await connect(h, options);
    await vi.waitFor(() =>
      expect(reconnect.socket.framesOfType("terminal-delivery-ready")).toHaveLength(1),
    );
    // Retired delivery callbacks cannot close a replacement transport.
    retirements[0]!("sink-failed");
    await Promise.resolve();
    expect(reconnect.socket.closed).toBeNull();
    // Ordinary source retirement preserves existing pane lifecycle semantics.
    retirements[1]!("closed");
    await Promise.resolve();
    expect(healthy.socket.closed).toBeNull();
    healthy.socket.close();
    reconnect.socket.close();
  });

  it("opens pane deliveries concurrently but publishes readiness in descriptor order", async () => {
    let releaseSlow!: () => void;
    const slow = new Promise<void>((resolve) => {
      releaseSlow = resolve;
    });
    const opened: string[] = [];
    const closed: string[] = [];
    const h = harness({
      openTerminalDelivery: async (pane) => {
        opened.push(pane);
        if (pane === "pane.editor") await slow;
        return {
          negotiation: {
            accepted: true,
            negotiated: {
              protocolVersion: 1,
              encoding: "semantic-v1",
              richPlacements: false,
              generation: INSTANCE,
              deliveryNonce: "00000000-0000-4000-8000-000000000098",
            },
          },
          ack: () => undefined,
          nack: () => undefined,
          setVisibility: () => undefined,
          close: async () => {
            closed.push(pane);
          },
        };
      },
    });
    const { socket } = await connect(h, {
      viewerMode: "interactive",
      semanticDelivery: true,
    });
    await vi.waitFor(() => expect(opened).toEqual(["pane.editor", "pane.shell"]));
    // shell opened without waiting for editor, but the document cannot claim
    // coherent readiness until every requested pane has an accepted delivery.
    expect(socket.framesOfType("terminal-delivery-ready")).toHaveLength(0);
    releaseSlow();
    await vi.waitFor(() =>
      expect(socket.framesOfType("terminal-delivery-ready").map(({ pane }) => pane)).toEqual([
        "pane.editor",
        "pane.shell",
      ]),
    );
    socket.close();
    await vi.waitFor(() => expect(closed.sort()).toEqual(["pane.editor", "pane.shell"]));
  });

  it("prioritizes visible sources and initial deliveries ahead of hidden descriptor panes", async () => {
    const order: string[] = [];
    const h = harness({
      panes: ["pane.hidden", "pane.visible"],
      openTerminalDelivery: async (pane) => {
        order.push(pane);
        return {
          negotiation: {
            accepted: true,
            negotiated: {
              protocolVersion: 1,
              encoding: "semantic-v1",
              richPlacements: false,
              generation: INSTANCE,
              deliveryNonce: "00000000-0000-4000-8000-000000000098",
            },
          },
          ack: () => undefined,
          nack: () => undefined,
          setVisibility: () => undefined,
          close: async () => undefined,
        };
      },
    });
    h.mirror.initialLayouts = [
      authoritativeLayout(["pane.hidden"], { window: "window.hidden", current: false }),
      authoritativeLayout(["pane.visible"], { window: "window.visible", current: true }),
    ];
    const { socket } = await connect(h, {
      panes: ["pane.hidden", "pane.visible"],
      semanticDelivery: true,
    });
    await vi.waitFor(() => expect(socket.framesOfType("terminal-delivery-ready")).toHaveLength(2));
    expect(order).toEqual(["pane.visible", "pane.hidden"]);
    expect(socket.framesOfType("terminal-delivery-ready").map(({ pane }) => pane)).toEqual(order);
    expect(socket.framesOfType("layout-snapshot")).toHaveLength(1);
    expect(socket.framesOfType("error")).toHaveLength(0);
    socket.close();
  });

  it("announces every verified observer before a hidden seed stalls its drain", async () => {
    const panes = ["pane.visible", "pane.hidden-one", "pane.hidden-two"];
    const nonce = "00000000-0000-4000-8000-000000000098";
    const h = harness({
      panes,
      budgets: {
        "ws-send-buffer": { maxOutstanding: 300, resumeAt: 0 },
        "renderer-backlog": { maxOutstanding: 512, resumeAt: 128 },
      },
      openTerminalDelivery: async (pane, _offer, onMessage) => {
        if (pane === "pane.hidden-one")
          void onMessage({
            type: "terminal.delivery",
            workspaceName: "workspace.alpha",
            semanticPaneId: pane,
            generation: INSTANCE,
            incarnation: `${INSTANCE}:0`,
            deliveryNonce: nonce,
            transactionId: "00000000-0000-4000-8000-000000000095",
            protocolVersion: 1,
            encoding: "semantic-v1",
            frame: "seed",
            baseRevision: null,
            canonicalRevision: 0,
            canonicalStateHash: "1111111111111111",
            representationHash: "2222222222222222",
            representationBytes: 1,
            chunkCount: 1,
            canonicalEquivalent: true,
            history: "complete",
            richPlacements: false,
          });
        return {
          negotiation: {
            accepted: true,
            negotiated: {
              protocolVersion: 1,
              encoding: "semantic-v1",
              richPlacements: false,
              generation: INSTANCE,
              deliveryNonce: nonce,
            },
          },
          ack: () => undefined,
          nack: () => undefined,
          setVisibility: () => undefined,
          close: async () => undefined,
        };
      },
    });
    h.mirror.initialLayouts = [
      authoritativeLayout([panes[0]!], { window: "window.visible", current: true }),
      authoritativeLayout(panes.slice(1), { window: "window.hidden", current: false }),
    ];
    const { socket } = await connect(h, { panes, semanticDelivery: true });
    await vi.waitFor(() =>
      expect(socket.framesOfType("terminal-delivery-envelope")).toHaveLength(1),
    );
    expect(socket.framesOfType("terminal-delivery-ready").map(({ pane }) => pane)).toEqual(panes);
    expect(socket.bufferedAmount).toBeGreaterThan(300);
    expect(socket.closed).toBeNull();
    socket.close();
  });

  it.each(
    (["drain", "close", "fault", "pre-negotiation"] as const).flatMap((mode) =>
      [false, true].map((binary) => ({ mode, binary })),
    ),
  )(
    "preserves chunk order when live delivery arrives during staged seed drain: $mode binary=$binary",
    async ({ mode, binary }) => {
      const panes = ["pane.shell"];
      let releaseOpen!: () => void;
      const openGate = new Promise<void>((resolve) => {
        releaseOpen = resolve;
      });
      const closeDelivery = vi.fn(async () => undefined);
      let emit!: Parameters<SessionRuntimePaneStreamTransportBinding["openTerminalDelivery"]>[2];
      const transactionId = "00000000-0000-4000-8000-000000000095";
      const chunk = (index: number) => ({
        type: "terminal.delivery.chunk" as const,
        transactionId,
        index,
        bytes: new Uint8Array([index]),
      });
      const nonce = "00000000-0000-4000-8000-000000000098";
      const h = harness({
        panes,
        budgets: {
          "ws-send-buffer": { maxOutstanding: 300, resumeAt: 0 },
          "renderer-backlog": { maxOutstanding: 1048576, resumeAt: 0 },
        },
        openTerminalDelivery: async (pane, _offer, onMessage) => {
          emit = onMessage;
          void onMessage({
            type: "terminal.delivery",
            workspaceName: "workspace.alpha",
            semanticPaneId: pane,
            generation: INSTANCE,
            incarnation: `${INSTANCE}:0`,
            deliveryNonce: nonce,
            transactionId: "00000000-0000-4000-8000-000000000095",
            protocolVersion: 1,
            encoding: binary ? "semantic-binary-v1" : "semantic-v1",
            frame: "seed",
            baseRevision: null,
            canonicalRevision: 0,
            canonicalStateHash: "1111111111111111",
            representationHash: "2222222222222222",
            representationBytes: 3,
            chunkCount: 3,
            canonicalEquivalent: true,
            history: "complete",
            richPlacements: false,
          });
          void onMessage(chunk(0));
          void onMessage(chunk(1));
          if (mode === "pre-negotiation") {
            void onMessage({
              type: "terminal.delivery.fault",
              reason: "source-closed",
              message: "closed",
              deliveryNonce: nonce,
            });
            await openGate;
          }
          return {
            negotiation: {
              accepted: true,
              negotiated: {
                protocolVersion: 1,
                encoding: binary ? "semantic-binary-v1" : "semantic-v1",
                richPlacements: false,
                generation: INSTANCE,
                deliveryNonce: nonce,
              },
            },
            ack: () => undefined,
            nack: () => undefined,
            setVisibility: () => undefined,
            close: closeDelivery,
          };
        },
      });
      const { socket } = await connect(h, {
        panes,
        semanticDelivery: true,
        protocolVersions: binary ? [1, 109] : [1],
      });
      const chunks = () =>
        binary
          ? socket.binaryFrames.map((packet) => decodeTerminalDeliveryBinaryChunk(packet).header)
          : socket.framesOfType("terminal-delivery-chunk");
      if (mode === "pre-negotiation") {
        try {
          expect(socket.framesOfType("terminal-delivery-ready")).toHaveLength(0);
          expect(socket.framesOfType("terminal-delivery-fault")).toHaveLength(0);
        } finally {
          socket.close();
          releaseOpen();
        }
        await vi.waitFor(() => expect(closeDelivery).toHaveBeenCalledTimes(1));
        expect(socket.framesOfType("terminal-delivery-fault")).toHaveLength(0);
        return;
      }
      await vi.waitFor(() =>
        expect(socket.framesOfType("terminal-delivery-envelope")).toHaveLength(1),
      );
      try {
        expect(socket.bufferedAmount).toBeGreaterThan(300);
        if (mode === "fault") {
          await emit({
            type: "terminal.delivery.fault",
            reason: "source-closed",
            message: "closed",
            deliveryNonce: nonce,
          });
          // No credit has been returned: lifecycle truth cannot wait for bulk replay.
          expect(socket.framesOfType("terminal-delivery-fault")).toHaveLength(1);
          expect(chunks()).toHaveLength(0);
          return;
        }
        const live = emit(chunk(2));
        if (mode === "close") {
          socket.close();
          const frameCount = socket.frames.length;
          await live;
          await vi.waitFor(() => expect(closeDelivery).toHaveBeenCalledTimes(1));
          await settled();
          expect(socket.frames).toHaveLength(frameCount);
          return;
        }
        const draining = setInterval(() => {
          socket.drainAll();
          h.scheduler.runDue();
        }, 1);
        try {
          await vi.waitFor(() => expect(chunks()).toHaveLength(3));
          await live;
          expect(chunks().map((frame) => frame.index)).toEqual([0, 1, 2]);
          expect(socket.closed).toBeNull();
        } finally {
          clearInterval(draining);
        }
      } finally {
        socket.close();
      }
    },
  );

  it("publishes no staged layout when a blocked delivery observes a newer invalid authority", async () => {
    let releaseEditor!: () => void;
    const editorGate = new Promise<void>((resolve) => {
      releaseEditor = resolve;
    });
    const h = harness({
      openTerminalDelivery: async (pane) => {
        if (pane === "pane.editor") await editorGate;
        return {
          negotiation: {
            accepted: true,
            negotiated: {
              protocolVersion: 1,
              encoding: "semantic-v1",
              richPlacements: false,
              generation: INSTANCE,
              deliveryNonce: "00000000-0000-4000-8000-000000000098",
            },
          },
          ack: () => undefined,
          nack: () => undefined,
          setVisibility: () => undefined,
          close: async () => undefined,
        };
      },
    });
    const { socket } = await connect(h, {
      viewerMode: "interactive",
      semanticDelivery: true,
    });
    await vi.waitFor(() => expect(h.mirror.authorityHandlers).toHaveLength(1));
    const authority = h.mirror.authorityHandlers[0]!;
    authority({
      session: SESSION,
      runtimeSessionId: "$1",
      topologyEpoch: 1,
      layouts: [authoritativeLayout(["pane.editor", "pane.shell"])],
    });
    authority({
      session: SESSION,
      runtimeSessionId: "$1",
      topologyEpoch: 2,
      layouts: [authoritativeLayout(["pane.editor"])],
    });
    expect(socket.framesOfType("layout-snapshot")).toHaveLength(0);
    expect(socket.framesOfType("terminal-delivery-ready")).toHaveLength(0);
    releaseEditor();
    await vi.waitFor(() => expect(socket.framesOfType("error")).toHaveLength(1));
    expect(socket.framesOfType("error")[0]?.code).toBe("topology-changed");
    expect(socket.framesOfType("layout-snapshot")).toHaveLength(0);
    expect(socket.framesOfType("terminal-delivery-ready")).toHaveLength(0);
  });

  it("closes every partial delivery when one concurrent pane open fails", async () => {
    const closeEditor = vi.fn(async () => undefined);
    let rejectShell!: (error: Error) => void;
    const shell = new Promise<never>((_resolve, reject) => {
      rejectShell = reject;
    });
    const h = harness({
      openTerminalDelivery: async (pane) => {
        if (pane === "pane.shell") return await shell;
        return {
          negotiation: {
            accepted: true,
            negotiated: {
              protocolVersion: 1,
              encoding: "semantic-v1",
              richPlacements: false,
              generation: INSTANCE,
              deliveryNonce: "00000000-0000-4000-8000-000000000098",
            },
          },
          ack: () => undefined,
          nack: () => undefined,
          setVisibility: () => undefined,
          close: closeEditor,
        };
      },
    });
    const { socket } = await connect(h, {
      viewerMode: "interactive",
      semanticDelivery: true,
    });
    const logged = vi.spyOn(logger, "info").mockImplementation(() => {});
    try {
      rejectShell(new Error("shell unavailable"));
      await vi.waitFor(() => expect(closeEditor).toHaveBeenCalledOnce());
      expect(socket.framesOfType("terminal-delivery-ready")).toHaveLength(0);
      expect(socket.closed).toEqual({ code: 1011, reason: "stream-unavailable" });
      // The client is told only "stream-unavailable"; the log says which of the ten origins it was.
      expect(logged).toHaveBeenCalledWith(
        "pane-stream",
        "stream closed",
        expect.objectContaining({
          code: 1011,
          reason: "stream-unavailable",
          cause: "delivery-negotiation-failed",
          error: "shell unavailable",
        }),
      );
    } finally {
      logged.mockRestore();
    }
  });

  it("gives an ordinary close no cause", async () => {
    const h = harness();
    const logged = vi.spyOn(logger, "info").mockImplementation(() => {});
    try {
      const { socket } = await connect(h);
      socket.emit("close");
      await vi.waitFor(() =>
        expect(logged).toHaveBeenCalledWith("pane-stream", "stream closed", expect.any(Object)),
      );
      const closed = logged.mock.calls.find((call) => call[1] === "stream closed")![2]!;
      expect(closed).not.toHaveProperty("cause");
      expect(closed).not.toHaveProperty("error");
    } finally {
      logged.mockRestore();
    }
  });

  it("logs when a connection is first told who holds input, and when that changes", async () => {
    const h = harness();
    const logged = vi.spyOn(logger, "info").mockImplementation(() => {});
    try {
      const { socket } = await connect(h, { viewerMode: "interactive", semanticDelivery: true });
      socket.message({ type: "presence", generation: INSTANCE, state: "foreground" });
      socket.message({ type: "presence", generation: INSTANCE, state: "foreground" });
      const authority = logged.mock.calls.filter((call) => call[1] === "stream input authority");
      // One line for the first snapshot; an unchanged owner adds none.
      expect(authority).toHaveLength(1);
      expect(authority[0]![2]).toMatchObject({
        session: SESSION,
        holdsInput: expect.any(Boolean),
        clients: expect.any(Number),
      });
      expect(authority[0]![2]).toHaveProperty("inputOwner");
      expect(authority[0]![2]).toHaveProperty("connectionClientId");
    } finally {
      logged.mockRestore();
    }
  });

  it("does not park a sibling source-close behind aggregate semantic output pressure", async () => {
    const h = harness({ maxSocketBufferedBytes: 2_000 });
    const { socket } = await connect(h, {
      viewerMode: "interactive",
      semanticDelivery: true,
    });
    await vi.waitFor(() => expect(socket.framesOfType("terminal-delivery-ready")).toHaveLength(2));

    // Raise aggregate buffered bytes without exhausting shell's pane-local
    // ledger. The sibling close callback must settle immediately.
    socket.send(JSON.stringify({ padding: "x".repeat(600) }));
    const close = h.deliveryListeners.get("pane.shell")!({
      type: "terminal.delivery.fault",
      reason: "source-closed",
      message: "closed",
      deliveryNonce: "00000000-0000-4000-8000-000000000098",
    } as never) as unknown;
    await expect(Promise.resolve(close)).resolves.toBeUndefined();
    expect(socket.framesOfType("terminal-delivery-fault")).toHaveLength(1);
  });

  it("generation-fences explicit authority and requires geometry before viewport fit", async () => {
    const h = harness();
    const { socket } = await connect(h, {
      viewerMode: "interactive",
      semanticDelivery: true,
    });
    socket.message({ type: "presence", generation: INSTANCE, state: "foreground" });
    expect(socket.framesOfType("authority-snapshot")).toHaveLength(1);
    const requestId = "00000000-0000-4000-8000-000000000094";
    socket.message({
      type: "authority-request",
      generation: INSTANCE,
      requestId,
      authority: "geometry",
    });
    expect(socket.framesOfType("authority-receipt")).toEqual([
      expect.objectContaining({ requestId, authority: "geometry", status: "granted" }),
    ]);
    const geometryLease = socket.framesOfType("authority-receipt")[0]!.lease;
    socket.message({
      type: "viewport",
      seq: 1,
      cols: 111,
      rows: 33,
      authorityLease: geometryLease,
    });
    expect(h.fitViewport).toHaveBeenCalledWith(geometryLease, 111, 33);

    const stale = harness();
    const staleConnection = await connect(stale, {
      viewerMode: "interactive",
      semanticDelivery: true,
    });
    staleConnection.socket.message({
      type: "authority-request",
      generation: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      requestId: "00000000-0000-4000-8000-000000000093",
      authority: "geometry",
    });
    expect(staleConnection.socket.framesOfType("error")[0]?.code).toBe("protocol-error");
  });

  it.each(["input", "geometry"] as const)(
    "rejects conflicting %s authority without terminating the connection and permits recovery",
    async (authority) => {
      const h = harness();
      const { socket } = await connect(h, {
        viewerMode: "interactive",
        semanticDelivery: true,
      });
      h.requestAuthority.mockImplementationOnce(() => {
        throw new SessionRuntimeControllerLeaseError(
          "controller-conflict",
          "Window ownership is being verified. Retry after session discovery completes.",
        );
      });
      const request = {
        type: "authority-request",
        generation: INSTANCE,
        requestId: "00000000-0000-4000-8000-000000000094",
        authority,
      };
      expect(() => socket.message(request)).not.toThrow();
      expect(socket.framesOfType("authority-receipt")).toEqual([
        expect.objectContaining({ authority, status: "rejected", lease: null }),
      ]);
      expect(socket.closed).toBeNull();
      expect(h.sendInput).not.toHaveBeenCalled();
      expect(h.fitViewport).not.toHaveBeenCalled();

      socket.message({ ...request, requestId: "00000000-0000-4000-8000-000000000093" });
      expect(socket.framesOfType("authority-receipt")[1]).toEqual(
        expect.objectContaining({ authority, status: "granted", lease: expect.any(Object) }),
      );
      expect(socket.closed).toBeNull();
    },
  );

  it("contains unexpected authority failures to the requesting connection", async () => {
    const h = harness();
    const { socket } = await connect(h, { viewerMode: "interactive", semanticDelivery: true });
    h.requestAuthority.mockImplementationOnce(() => {
      throw new Error("Unexpected authority failure");
    });
    expect(() =>
      socket.message({
        type: "authority-request",
        generation: INSTANCE,
        requestId: "00000000-0000-4000-8000-000000000094",
        authority: "geometry",
      }),
    ).not.toThrow();
    expect(socket.framesOfType("authority-receipt")).toHaveLength(0);
    expect(socket.framesOfType("error")[0]?.code).toBe("input-rejected");
    expect(socket.closed).not.toBeNull();
    expect(h.fitViewport).not.toHaveBeenCalled();
    expect(h.sendInput).not.toHaveBeenCalled();
  });

  it("replays retained authority immediately for an explicit late binding", async () => {
    const h = harness({ explicitAuthorityReplay: true });
    const { socket } = await connect(h, {
      viewerMode: "interactive",
      semanticDelivery: true,
    });
    expect(socket.framesOfType("authority-snapshot")).toEqual([
      expect.objectContaining({
        snapshot: expect.objectContaining({ generation: INSTANCE, session: SESSION, revision: 1 }),
      }),
    ]);
  });

  it("returns an exact typed conflict when the granted geometry lease retires before viewport", async () => {
    const h = harness();
    const { socket } = await connect(h, {
      viewerMode: "interactive",
      semanticDelivery: true,
    });
    const requestId = "00000000-0000-4000-8000-000000000084";
    socket.message({
      type: "authority-request",
      generation: INSTANCE,
      requestId,
      authority: "geometry",
    });
    const lease = socket.framesOfType("authority-receipt")[0]!.lease;
    h.fitViewport.mockImplementationOnce(() => {
      throw new SessionRuntimeControllerLeaseError(
        "stale-controller-lease",
        "Geometry authority retired.",
      );
    });
    socket.message({ type: "viewport", seq: 1, cols: 140, rows: 46, authorityLease: lease });
    expect(socket.framesOfType("viewport-ack")).toEqual([
      {
        type: "viewport-ack",
        seq: 1,
        cols: 140,
        rows: 46,
        outcome: "geometry-authority-conflict",
        authorityLease: lease,
      },
    ]);
    expect(socket.closed).toBeNull();
  });

  it("permanently disables legacy escalation after the first explicit authority frame", async () => {
    const h = harness();
    const { socket } = await connect(h, {
      viewerMode: "interactive",
      semanticDelivery: true,
    });
    socket.message({ type: "presence", generation: INSTANCE, state: "foreground" });
    socket.message({ type: "input", kind: "text", pane: "pane.editor", seq: 1, data: "x" });
    expect(socket.framesOfType("error")[0]?.code).toBe("input-rejected");
    expect(h.activateLegacyAuthority).not.toHaveBeenCalled();
    expect(h.sendInput).not.toHaveBeenCalled();
  });

  it("meters renderer backlog for acking clients and thaws on consumed frames", async () => {
    const h = harness({
      budgets: {
        "ws-send-buffer": { maxOutstanding: 1 << 20, resumeAt: 256 << 10 },
        "renderer-backlog": { maxOutstanding: 2, resumeAt: 1 },
      },
    });
    const { socket } = await connect(h, { deliveryAcks: true, panes: ["pane.editor"] });
    await vi.waitFor(() => expect(h.mirror.subs).toHaveLength(1));
    const editor = h.mirror.subFor("pane.editor");
    editor.onEvent({ type: "delta", data: Buffer.from("1") });
    editor.onEvent({ type: "delta", data: Buffer.from("2") });
    socket.drainAll();
    h.scheduler.runDue();
    expect(editor.freezes).toBe(0);
    editor.onEvent({ type: "delta", data: Buffer.from("3") });
    socket.drainAll();
    h.scheduler.runDue();
    expect(editor.freezes).toBe(1);

    socket.message({ type: "consumed", pane: "pane.editor", seq: 3 });
    expect(editor.thaws).toBe(1);

    // A non-acking client sending consumed frames is a protocol error.
    const plain = await connect(h, { panes: ["pane.shell"] });
    plain.socket.message({ type: "consumed", pane: "pane.shell", seq: 1 });
    expect(plain.socket.framesOfType("error")[0]!.code).toBe("protocol-error");
  });

  it("sends closed for a pane that vanished between issue and redeem, and closes when all panes are gone", async () => {
    const h = harness({ panes: ["pane.editor", "pane.shell"] });
    const requestId = freshRequestId();
    const descriptor = await h.coordinator.issue(
      {
        protocolVersion: PANE_STREAM_PROTOCOL_VERSION,
        workspaceName: "workspace.alpha",
        panes: ["pane.editor", "pane.shell"],
        viewerMode: "read-only",
      },
      {
        requestId,
        projectIdentity: "workspace.alpha",
        sessionName: SESSION,
        rendererOrigin: ORIGIN,
      },
    );
    // Both panes vanish before redemption (a successful describe omitting
    // them IS absence — unlike a describe failure).
    h.mirror.panes = [];
    const decision = h.coordinator.reserveUpgrade({
      path: PANE_STREAM_REDEEM_PATH,
      protocols: [PANE_STREAM_WEBSOCKET_SUBPROTOCOL],
      origin: ORIGIN,
    });
    if (!decision.accepted) throw new Error("upgrade rejected");
    const socket = new FakeSocket();
    decision.admission.bind(socket);
    socket.message({
      type: "redeem",
      protocolVersion: PANE_STREAM_PROTOCOL_VERSION,
      ticket: descriptor.redemptionTicket,
      requestId,
      daemonInstanceId: INSTANCE,
    });
    await vi.waitFor(() => {
      expect(socket.framesOfType("closed")).toHaveLength(2);
    });
    expect(socket.closed?.reason).toBe("panes-closed");
  });

  it("gates the upgrade on path, subprotocol, and a pending origin", async () => {
    const h = harness();
    await h.coordinator.issue(
      {
        protocolVersion: PANE_STREAM_PROTOCOL_VERSION,
        workspaceName: "workspace.alpha",
        panes: ["pane.editor"],
        viewerMode: "read-only",
      },
      {
        requestId: freshRequestId(),
        projectIdentity: "workspace.alpha",
        sessionName: SESSION,
        rendererOrigin: ORIGIN,
      },
    );
    expect(
      h.coordinator.reserveUpgrade({
        path: "/v1/terminal/attachments/redeem",
        protocols: [PANE_STREAM_WEBSOCKET_SUBPROTOCOL],
        origin: ORIGIN,
      }),
    ).toMatchObject({ accepted: false, code: "invalid-path" });
    expect(
      h.coordinator.reserveUpgrade({
        path: PANE_STREAM_REDEEM_PATH,
        protocols: ["tmux-ide-terminal.v1"],
        origin: ORIGIN,
      }),
    ).toMatchObject({ accepted: false, code: "invalid-subprotocol" });
    expect(
      h.coordinator.reserveUpgrade({
        path: PANE_STREAM_REDEEM_PATH,
        protocols: [PANE_STREAM_WEBSOCKET_SUBPROTOCOL],
        origin: "http://evil.example",
      }),
    ).toMatchObject({ accepted: false, code: "origin-rejected" });
    expect(
      h.coordinator.reserveUpgrade({
        path: PANE_STREAM_REDEEM_PATH,
        protocols: [PANE_STREAM_WEBSOCKET_SUBPROTOCOL],
        origin: ORIGIN,
      }).accepted,
    ).toBe(true);
  });

  it("binds upgrade admission to the issuing browser-document host", async () => {
    const h = harness();
    await h.coordinator.issue(
      {
        protocolVersion: PANE_STREAM_PROTOCOL_VERSION,
        workspaceName: "workspace.alpha",
        panes: ["pane.editor"],
        viewerMode: "read-only",
      },
      {
        requestId: freshRequestId(),
        projectIdentity: "workspace.alpha",
        sessionName: SESSION,
        rendererOrigin: ORIGIN,
        hostClientId: "web:document-a",
      },
    );
    expect(
      h.coordinator.reserveUpgrade({
        path: PANE_STREAM_REDEEM_PATH,
        protocols: [PANE_STREAM_WEBSOCKET_SUBPROTOCOL],
        origin: ORIGIN,
        hostClientId: "web:document-b",
      }),
    ).toMatchObject({ accepted: false, code: "origin-rejected" });
    expect(
      h.coordinator.reserveUpgrade({
        path: PANE_STREAM_REDEEM_PATH,
        protocols: [PANE_STREAM_WEBSOCKET_SUBPROTOCOL],
        origin: ORIGIN,
        hostClientId: "web:document-a",
      }).accepted,
    ).toBe(true);
    await h.coordinator.shutdown();
  });

  it("shuts down cleanly, retiring pendings and closing live connections", async () => {
    const h = harness();
    const { socket } = await connect(h);
    await h.coordinator.issue(
      {
        protocolVersion: PANE_STREAM_PROTOCOL_VERSION,
        workspaceName: "workspace.alpha",
        panes: ["pane.editor"],
        viewerMode: "read-only",
      },
      {
        requestId: freshRequestId(),
        projectIdentity: "workspace.alpha",
        sessionName: SESSION,
        rendererOrigin: ORIGIN,
      },
    );
    await h.coordinator.shutdown();
    expect(socket.closed).not.toBeNull();
    expect(h.coordinator.snapshot()).toMatchObject({
      pendingTickets: 0,
      liveConnections: 0,
      shuttingDown: true,
    });
    expect(h.leaseManager.snapshot().leases).toHaveLength(0);
    // A whole-daemon shutdown keeps its historical close.
    expect(socket.closed).toEqual({ code: 1001, reason: "daemon-shutdown" });
  });

  // #840: a tmux server owner retired under a live daemon is not a daemon shutdown.
  it("tells live and unredeemed sockets to reconnect when only the owner is retired", async () => {
    const h = harness();
    const { socket } = await connect(h);
    await h.coordinator.issue(
      {
        protocolVersion: PANE_STREAM_PROTOCOL_VERSION,
        workspaceName: "workspace.alpha",
        panes: ["pane.editor"],
        viewerMode: "read-only",
      },
      {
        requestId: freshRequestId(),
        projectIdentity: "workspace.alpha",
        sessionName: SESSION,
        rendererOrigin: ORIGIN,
      },
    );
    const decision = h.coordinator.reserveUpgrade({
      path: PANE_STREAM_REDEEM_PATH,
      protocols: [PANE_STREAM_WEBSOCKET_SUBPROTOCOL],
      origin: ORIGIN,
    });
    if (!decision.accepted) throw new Error("expected an admission");
    const unredeemed = new FakeSocket();
    decision.admission.bind(unredeemed as never);
    const retired = h.coordinator.shutdown(PANE_STREAM_OWNER_RETIRED_CLOSE);
    // A later plain shutdown (the upgrade boundary, the runtime) joins the first one.
    expect(h.coordinator.shutdown()).toBe(retired);
    await retired;
    expect(socket.closed).toEqual({ code: 1012, reason: "tmux-server-retired" });
    expect(unredeemed.closed).toEqual({ code: 1012, reason: "tmux-server-retired" });
    expect(h.coordinator.snapshot()).toMatchObject({ liveConnections: 0, shuttingDown: true });
  });

  it("maps every reason an owner is disposed to what its streams are told", () => {
    const told = (retirement: Parameters<typeof paneStreamCloseForRetirement>[0]) => {
      const close = paneStreamCloseForRetirement(retirement);
      return `${close.code} ${close.reason}`;
    };
    expect(told(undefined)).toBe("1001 daemon-shutdown");
    expect(told("shutdown")).toBe("1001 daemon-shutdown");
    expect(told("generation-restart")).toBe("1012 daemon-restarting");
    expect(told("server-gone")).toBe("1012 tmux-server-retired");
    expect(told("server-replaced")).toBe("1012 tmux-server-retired");
    expect(told("removed")).toBe("1012 tmux-server-retired");
  });
});

describe("a paired device's stream", () => {
  const devices = () => {
    const access = new DeviceAccess();
    const admit = (deviceId: string) =>
      access.admit({ deviceId, rights: "full", credential: `${deviceId}-${"x".repeat(40)}` });
    return { access, phone: admit("phone"), tablet: admit("tablet") };
  };
  const issueFor = (h: ReturnType<typeof harness>, device?: DeviceGrant) => {
    const requestId = freshRequestId();
    return h.coordinator.issue(
      {
        protocolVersion: PANE_STREAM_PROTOCOL_VERSION,
        workspaceName: "workspace.alpha",
        panes: ["pane.editor"],
        viewerMode: "read-only",
      },
      {
        requestId,
        projectIdentity: "workspace.alpha",
        sessionName: SESSION,
        rendererOrigin: ORIGIN,
        hostClientId: `test-host:${requestId}`,
        ...(device && { device }),
      },
    );
  };
  const mayRedeem = (h: ReturnType<typeof harness>, device: DeviceGrant | null) => {
    const decision = h.coordinator.reserveUpgrade({
      path: PANE_STREAM_REDEEM_PATH,
      protocols: [PANE_STREAM_WEBSOCKET_SUBPROTOCOL],
      origin: ORIGIN,
      device,
    });
    if (decision.accepted) decision.admission.cancelBeforeBind();
    return decision.accepted;
  };

  it("has a ticket nobody else can redeem, and can't redeem the owner's", async () => {
    const { phone, tablet } = devices();
    const own = harness();
    await issueFor(own, phone);
    expect([null, tablet, phone].map((device) => mayRedeem(own, device))).toEqual([
      false,
      false,
      true,
    ]);
    const owners = harness();
    await issueFor(owners);
    expect([null, phone].map((device) => mayRedeem(owners, device))).toEqual([true, false]);
  });

  it("closes, and loses its ticket, when the device's rights end", async () => {
    const { access, phone, tablet } = devices();
    const h = harness();
    const mine = await connect(h, { device: phone });
    const other = await connect(h, { device: tablet });
    const owner = await connect(h);
    await issueFor(h, phone);
    expect(h.coordinator.snapshot().pendingTickets).toBe(1);

    access.setRights("phone", "read-only");
    expect(mine.socket.closed).toEqual({ code: 1008, reason: "device-access-ended" });
    expect([other.socket.closed, owner.socket.closed]).toEqual([null, null]);
    await vi.waitFor(() => expect(h.coordinator.snapshot().pendingTickets).toBe(0));
    await expect(issueFor(h, phone)).rejects.toThrow();
  });
});

describe("legacy graphics decompression bounds", () => {
  it.each([
    { name: "matching pixels", width: 1, height: 1, length: 4, accepted: true },
    {
      name: "oversized inflated payload",
      width: 1,
      height: 1,
      length: 1024 * 1024,
      accepted: false,
    },
    { name: "truncated pixels", width: 1, height: 1, length: 3, accepted: false },
    {
      name: "image beyond legacy limit",
      width: 4096,
      height: 2049,
      length: 4096 * 2049 * 4,
      accepted: false,
    },
  ])("serves only exact bounded pixels: $name", async ({ width, height, length, accepted }) => {
    vi.mocked(inflateSync).mockClear();
    const digest = "a".repeat(32);
    const data = deflateSync(Buffer.alloc(length, 1));
    const image = { imageId: 1, digest, width, height, format: "rgba-zlib" as const, data };
    const h = harness({
      openTerminalDelivery: async () => ({
        negotiation: {
          accepted: true as const,
          negotiated: {
            protocolVersion: 1 as const,
            encoding: "semantic-v1" as const,
            richPlacements: false,
            generation: INSTANCE,
            deliveryNonce: "00000000-0000-4000-8000-000000000098",
          },
        },
        ack: () => undefined,
        nack: () => undefined,
        setVisibility: () => undefined,
        close: async () => undefined,
        graphics: {
          subscribe(listener) {
            listener({
              revision: 1,
              images: [{ ...image, bytes: data.length, placeholder: null }],
              placements: [],
            });
            return () => undefined;
          },
          image: () => image,
        },
      }),
    });
    const { socket } = await connect(h, { panes: ["pane.editor"], semanticDelivery: true });
    socket.drainAll();
    socket.message({ type: "terminal-graphics-request", pane: "pane.editor", digests: [digest] });
    await new Promise<void>((resolve) => setImmediate(resolve));
    h.scheduler.runDue();
    const blobs = socket.framesOfType("terminal-graphics-blob");
    socket.close();
    expect(blobs).toHaveLength(accepted ? 1 : 0);
    if (width === 1) {
      // Output rejection alone cannot prove the decoder avoided allocating the oversized data.
      expect(inflateSync).toHaveBeenCalledWith(data, { maxOutputLength: 4 });
    } else {
      expect(inflateSync).not.toHaveBeenCalled();
    }
    if (accepted) {
      expect(blobs[0]).toMatchObject({ blob: { total: 4, format: "rgba" } });
      expect(Buffer.from(blobs[0]!.data as string, "base64")).toEqual(Buffer.alloc(4, 1));
    }
    socket.close();
  });
});

describe("graphics geometry capability announcement", () => {
  for (const announce of [false, true]) {
    it.each([
      { versions: [1, 101, 103], precise: false },
      { versions: [1, 101, 102, 103, 104], precise: true },
    ])(
      `announces cell geometry before image delivery (subscription emitted: ${announce}, versions: $versions)`,
      async ({ versions, precise }) => {
        const h = harness({
          graphics: {
            subscribe(listener) {
              if (announce) listener({ revision: 1, images: [], placements: [] });
              return () => undefined;
            },
            image: () => null,
          },
        });
        const { socket } = await connect(h, {
          panes: ["pane.editor"],
          semanticDelivery: true,
          protocolVersions: versions,
        });
        const frames = socket.framesOfType("terminal-graphics");
        socket.close();
        expect(frames).toHaveLength(1);
        expect(frames[0]!.state).toEqual({
          revision: announce ? 1 : 0,
          images: [],
          placements: [],
          cellPixels: true,
          ...(precise ? { preciseCellPixels: true } : {}),
        });
      },
    );
  }
});

describe("exact byte input capability 106", () => {
  it("advertises only an offered byte lane and preserves NUL/non-UTF8 without text conversion", async () => {
    for (const offered of [false, true]) {
      const h = harness();
      const { socket } = await connect(h, {
        viewerMode: "interactive",
        semanticDelivery: true,
        protocolVersions: offered ? [1, 105, 106] : [1, 105],
      });
      expect(socket.framesOfType("ready")[0]?.inputBytes).toBe(offered ? true : undefined);
      const expectedLifetime = { generation: INSTANCE, incarnation: `${INSTANCE}:0` };
      socket.message({
        type: "input",
        kind: "bytes",
        pane: "pane.editor",
        seq: 1,
        data: "00ff80c3281b4d",
        expectedLifetime,
      });
      if (offered) {
        expect(h.sendInput).toHaveBeenLastCalledWith(
          "pane.editor",
          { kind: "bytes", data: "00ff80c3281b4d" },
          undefined,
          undefined,
          undefined,
          expectedLifetime,
        );
        expect(socket.framesOfType("input-ack")).toHaveLength(1);
      } else {
        expect(h.sendInput).not.toHaveBeenCalled();
        expect(socket.framesOfType("input-ack")).toHaveLength(0);
        expect(socket.framesOfType("error")[0]?.code).toBe("input-rejected");
        expect(socket.closed).not.toBeNull();
      }
    }
  });
  it("rejects malformed and over-limit bytes before runtime admission", async () => {
    for (const data of ["", "0", "zz", "ff".repeat(1025)]) {
      const h = harness();
      const { socket } = await connect(h, {
        viewerMode: "interactive",
        semanticDelivery: true,
        protocolVersions: [1, 106],
      });
      socket.message({ type: "input", kind: "bytes", pane: "pane.editor", seq: 1, data });
      expect(h.sendInput).not.toHaveBeenCalled();
      expect(socket.framesOfType("input-ack")).toHaveLength(0);
      expect(socket.closed).not.toBeNull();
    }
  });
});

describe("negotiated binary graphics", () => {
  it.each([
    { binary: false, format: "png" as const },
    { binary: true, format: "png" as const },
    { binary: true, format: "rgba-zlib" as const },
    { binary: true, format: "png" as const, capability: 109 },
    { binary: true, format: "png" as const, capability: 110 },
  ])(
    "preserves encoded bytes and legacy framing (binary $binary, format $format)",
    async ({ binary, format, capability }) => {
      const digest = "a".repeat(32);
      const data =
        format === "png"
          ? Buffer.from([0, 128, 255, 13, 10])
          : deflateSync(Buffer.from([0, 128, 255, 0]));
      const image = { imageId: 1, digest, width: 1, height: 1, format, data };
      const h = harness({
        graphics: {
          subscribe(listener) {
            listener({
              revision: 1,
              images: [
                {
                  imageId: 1,
                  digest,
                  width: 1,
                  height: 1,
                  format,
                  bytes: data.length,
                  placeholder: null,
                },
              ],
              placements: [],
            });
            return () => undefined;
          },
          image: () => image,
        },
      });
      const { socket } = await connect(h, {
        panes: ["pane.editor"],
        semanticDelivery: true,
        protocolVersions: binary ? [1, 101, 102, capability ?? 107] : [1, 101, 102],
      });
      socket.drainAll();
      const beforeBlobBytes = socket.sentBytes;
      socket.message({ type: "terminal-graphics-request", pane: "pane.editor", digests: [digest] });
      await new Promise<void>((resolve) => setImmediate(resolve));
      h.scheduler.runDue();
      expect(socket.framesOfType("terminal-graphics")[0]).toMatchObject({
        state: binary ? { binaryBlobs: true } : { revision: 1 },
      });
      expect(socket.framesOfType("terminal-graphics-blob")).toHaveLength(binary ? 0 : 1);
      expect(socket.binaryFrames).toHaveLength(binary ? 1 : 0);
      if (binary) {
        expect(socket.sentBytes - beforeBlobBytes).toBe(socket.binaryFrames[0]!.length);
        const decoded = decodeTerminalGraphicsBinary(socket.binaryFrames[0]!);
        expect(decoded.header).toEqual({
          pane: "pane.editor",
          blob: { digest, format, width: 1, height: 1, total: data.length, offset: 0 },
        });
        expect(Buffer.from(decoded.bytes)).toEqual(data);
      } else {
        expect(socket.framesOfType("terminal-graphics")[0]!.state as object).not.toHaveProperty(
          "binaryBlobs",
        );
        expect(
          Buffer.from(socket.framesOfType("terminal-graphics-blob")[0]!.data as string, "base64"),
        ).toEqual(data);
      }
      socket.close();
    },
  );
});

describe("negotiated local graphics leases", () => {
  it.each([true, false])(
    "uses exact owner files and inline fallback (offered %s)",
    async (offered) => {
      const root = await mkdtemp(join(tmpdir(), "pane-local-images-"));
      const generation = randomUUID(); // Canonical owner differs from pane-stream scope INSTANCE.
      const owner = await LocalImageOwner.create({
        root,
        generation,
        pid: process.pid,
        startedAt: new Date().toISOString(),
      });
      const data = Buffer.from([1, 2, 128, 255]);
      const digest = createHash("sha256").update(data).digest("hex").slice(0, 32);
      const image = { imageId: 1, digest, width: 1, height: 1, format: "rgba" as const, data };
      const h = harness({
        localImages: owner,
        graphics: {
          subscribe(listener) {
            listener({
              revision: 1,
              images: [
                {
                  imageId: 1,
                  digest,
                  width: 1,
                  height: 1,
                  format: "rgba",
                  bytes: data.length,
                  placeholder: null,
                },
              ],
              placements: [],
            });
            return () => {};
          },
          image: (requested) => (requested === digest ? image : null),
        },
      });
      try {
        const { socket } = await connect(h, {
          panes: ["pane.editor"],
          semanticDelivery: true,
          protocolVersions: offered ? [1, 101, 102, 108] : [1, 101, 102, 107],
        });
        socket.drainAll();
        socket.message({
          type: "terminal-graphics-request",
          pane: "pane.editor",
          digests: [digest],
        });
        if (!offered) {
          await vi.waitFor(() => expect(socket.binaryFrames).toHaveLength(1));
          expect(socket.framesOfType("terminal-graphics-local")).toHaveLength(0);
          expect(socket.framesOfType("terminal-graphics")[0]!.state).not.toHaveProperty(
            "localFiles",
          );
        } else {
          await vi.waitFor(() =>
            expect(socket.framesOfType("terminal-graphics-local")).toHaveLength(1),
          );
          const local = socket.framesOfType("terminal-graphics-local")[0]!;
          expect(local.generation).toBe(generation);
          expect(local.path).toContain(`/local-images-${generation}/`);
          expect(await readFile(local.path as string)).toEqual(data);
          expect(socket.binaryFrames).toHaveLength(0);
          socket.message({
            type: "terminal-graphics-local-release",
            pane: "pane.shell",
            generation,
            leaseId: local.leaseId,
          });
          await new Promise<void>((resolve) => setImmediate(resolve));
          expect((await lstat(local.path as string)).isFile()).toBe(true);
          socket.message({
            type: "terminal-graphics-local-release",
            pane: "pane.editor",
            generation,
            leaseId: local.leaseId,
          });
          await vi.waitFor(async () => {
            await expect(lstat(local.path as string)).rejects.toMatchObject({ code: "ENOENT" });
          });
          socket.message({
            type: "terminal-graphics-request",
            pane: "pane.editor",
            digests: [digest],
            preferInline: true,
          });
          await vi.waitFor(() => expect(socket.binaryFrames).toHaveLength(1));
          expect(Buffer.from(decodeTerminalGraphicsBinary(socket.binaryFrames[0]!).bytes)).toEqual(
            data,
          );
          vi.spyOn(owner, "acquire").mockRejectedValueOnce(new Error("storage unavailable"));
          socket.message({
            type: "terminal-graphics-request",
            pane: "pane.editor",
            digests: [digest],
          });
          await vi.waitFor(() => expect(socket.binaryFrames).toHaveLength(2));
          expect(socket.framesOfType("terminal-graphics-local")).toHaveLength(1);
          socket.message({
            type: "terminal-graphics-request",
            pane: "pane.editor",
            digests: [digest],
          });
          await vi.waitFor(() =>
            expect(socket.framesOfType("terminal-graphics-local")).toHaveLength(2),
          );
          const pending = socket.framesOfType("terminal-graphics-local")[1]!;
          const second = await connect(h, {
            panes: ["pane.editor"],
            semanticDelivery: true,
            protocolVersions: [1, 101, 102, 108],
          });
          second.socket.drainAll();
          second.socket.message({
            type: "terminal-graphics-request",
            pane: "pane.editor",
            digests: [digest],
          });
          await vi.waitFor(() =>
            expect(second.socket.framesOfType("terminal-graphics-local")).toHaveLength(1),
          );
          const shared = second.socket.framesOfType("terminal-graphics-local")[0]!;
          expect(shared.path).toBe(pending.path);
          socket.close();
          expect(await readFile(shared.path as string)).toEqual(data);
          second.socket.message({
            type: "terminal-graphics-local-release",
            pane: "pane.editor",
            generation,
            leaseId: shared.leaseId,
          });
          await vi.waitFor(async () => {
            await expect(lstat(pending.path as string)).rejects.toMatchObject({ code: "ENOENT" });
          });
          second.socket.close();
          await h.coordinator.shutdown();
        }
        socket.close();
      } finally {
        await h.coordinator.shutdown();
        await owner.dispose();
        await rm(root, { recursive: true, force: true });
      }
    },
  );
});

describe("negotiated raw pixel compression", () => {
  it.each([107, 113, 114])("preserves bytes and requires capability %s", async (capability) => {
    const data = Buffer.alloc(32 * 32 * 4, 42);
    const digest = createHash("sha256").update(data).digest("hex").slice(0, 32);
    const image = { imageId: 1, digest, width: 32, height: 32, format: "rgba" as const, data };
    const h = harness({
      graphics: {
        subscribe(listener) {
          listener({
            revision: 1,
            images: [{ ...image, bytes: data.length, placeholder: null }],
            placements: [],
          });
          return () => undefined;
        },
        image: () => image,
      },
    });
    const { socket } = await connect(h, {
      panes: ["pane.editor"],
      semanticDelivery: true,
      protocolVersions: [1, 101, 102, capability],
    });
    try {
      socket.drainAll();
      socket.message({ type: "terminal-graphics-request", pane: "pane.editor", digests: [digest] });
      await vi.waitFor(() => {
        h.scheduler.runDue();
        expect(socket.binaryFrames).toHaveLength(1);
      });
      const state = socket.framesOfType("terminal-graphics")[0]!.state as Record<string, unknown>;
      expect(state.compressedBlobs).toBe(capability === 107 ? undefined : true);
      const decoded =
        capability === 107
          ? decodeTerminalGraphicsBinary(socket.binaryFrames[0]!)
          : decodeTerminalGraphicsCompressed(socket.binaryFrames[0]!);
      expect(decoded.header.blob).toEqual({
        digest,
        width: 32,
        height: 32,
        format: "rgba",
        total: data.length,
        offset: 0,
      });
      expect(capability === 107 ? Buffer.from(decoded.bytes) : inflateSync(decoded.bytes)).toEqual(
        data,
      );
    } finally {
      socket.close();
    }
  });
});

describe("compression completion lifetime", () => {
  it.each(["closed", "superseded"])("drops results after %s", async (reason) => {
    const data = Buffer.alloc(4096, 42);
    const digest = "a".repeat(32);
    const image = { imageId: 1, digest, width: 32, height: 32, format: "rgba" as const, data };
    let current: typeof image | undefined = image;
    let finish!: (result: Uint8Array | null) => void;
    const spy = vi.spyOn(compression, "compressGraphicsChunk").mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const h = harness({
      graphics: {
        subscribe(listener) {
          listener({
            revision: 1,
            images: [
              {
                imageId: 1,
                digest,
                width: 32,
                height: 32,
                format: "rgba",
                bytes: data.length,
                placeholder: null,
              },
            ],
            placements: [],
          });
          return () => undefined;
        },
        image: () => current,
      },
    });
    const { socket } = await connect(h, {
      panes: ["pane.editor"],
      semanticDelivery: true,
      protocolVersions: [1, 101, 102, 113],
    });
    try {
      socket.drainAll();
      socket.message({ type: "terminal-graphics-request", pane: "pane.editor", digests: [digest] });
      await vi.waitFor(() => expect(spy).toHaveBeenCalledOnce());
      if (reason === "closed") socket.close();
      else current = undefined;
      finish(Uint8Array.of(1, 2, 3));
      await new Promise<void>((resolve) => setImmediate(resolve));
      h.scheduler.runDue();
      expect(socket.binaryFrames).toHaveLength(0);
    } finally {
      finish?.(null);
      spy.mockRestore();
      socket.close();
    }
  });
});

describe("native surface negotiation with a registered provider", () => {
  it("requires opt-in and routes retirement only to the original producer connection", async () => {
    const nativeSurfaces = new NativeSurfaceProviderRegistry(INSTANCE);
    const clients: Array<{
      offer(value: unknown): boolean;
      retire: ReturnType<typeof vi.fn>;
      close: ReturnType<typeof vi.fn>;
    }> = [];
    const unregister = nativeSurfaces.register({
      auditToken: [8, 7, 6, 5, 4, 3, 2, 1],
      open: (context) => {
        const client = { offer: context.offer, retire: vi.fn(), close: vi.fn() };
        clients.push(client);
        return { start() {}, retire: client.retire, fallback() {}, close: client.close };
      },
    });
    const h = harness({ nativeSurfaces });
    const receiver = () => ({
      type: "terminal-surface-receiver",
      version: 1,
      generation: INSTANCE,
      connectionNonce: randomUUID(),
      challenge: randomUUID(),
      pid: 123,
      slot: 0,
      auditToken: [1, 2, 3, 4, 5, 6, 7, 8],
    });
    try {
      const unoffered = await connect(h, { semanticDelivery: true });
      unoffered.socket.message(receiver());
      expect(clients).toHaveLength(0);
      expect(unoffered.socket.framesOfType("terminal-surface-fallback")).toHaveLength(1);
      const first = await connect(h, {
        semanticDelivery: true,
        protocolVersions: [1, 101, 114, 102, 103, 104, 116, 105, 106],
      });
      const identity = receiver();
      first.socket.message(identity);
      first.socket.message(identity);
      expect(clients).toHaveLength(1);
      expect(first.socket.framesOfType("terminal-surface-peer")).toHaveLength(1);
      expect(
        clients[0]!.offer({
          type: "terminal-surface-offer",
          version: 1,
          pane: "pane.editor",
          generation: INSTANCE,
          incarnation: "pane:1",
          deliveryNonce: randomUUID(),
          canonicalRevision: 1,
          canonicalStateHash: "0000000000000001",
          sequence: 1,
          surfaceId: randomUUID(),
          storageTicket: randomUUID(),
          placement: { row: 0, column: 0, rows: 1, columns: 1 },
          format: "bgra8-straight",
          width: 16,
          height: 16,
          stride: 64,
          allocationBytes: 1024,
        }),
      ).toBe(true);
      expect(first.socket.framesOfType("terminal-surface-offer")).toHaveLength(1);
      expect(first.socket.framesOfType("terminal-surface-offer")[0]).toMatchObject({
        deliveryNonce: "00000000-0000-4000-8000-000000000098",
        canonicalRevision: 1,
        canonicalStateHash: "0000000000000001",
        incarnation: "pane:1",
      });
      const second = await connect(h, {
        semanticDelivery: true,
        protocolVersions: [1, 101, 114, 102, 103, 104, 116, 105, 106],
      });
      const otherIdentity = receiver();
      second.socket.message(otherIdentity);
      expect(clients[1]!.offer(first.socket.framesOfType("terminal-surface-offer")[0])).toBe(true);
      second.socket.message({
        type: "terminal-surface-retired",
        version: 1,
        generation: INSTANCE,
        connectionNonce: identity.connectionNonce,
        sequence: 1,
      });
      expect(second.socket.closed).not.toBeNull();
      expect(clients[0]!.retire).not.toHaveBeenCalled();
      expect(clients[1]!.retire).not.toHaveBeenCalled();
      unregister();
      expect(first.socket.framesOfType("terminal-surface-fallback")).toHaveLength(1);
      first.socket.message({
        type: "terminal-surface-retired",
        version: 1,
        generation: INSTANCE,
        connectionNonce: identity.connectionNonce,
        sequence: 1,
      });
      expect(clients[0]!.retire).toHaveBeenCalledExactlyOnceWith(1);
      expect(first.socket.closed).toBeNull();
      first.socket.message({
        type: "terminal-surface-retired",
        version: 1,
        generation: INSTANCE,
        connectionNonce: identity.connectionNonce,
        sequence: 1,
      });
      expect(first.socket.closed).not.toBeNull();
    } finally {
      await h.coordinator.shutdown();
      nativeSurfaces.close();
    }
  });
});

describe("native surface negotiation without an enabled provider", () => {
  const receiver = () => ({
    type: "terminal-surface-receiver",
    version: 1,
    generation: INSTANCE,
    connectionNonce: randomUUID(),
    challenge: randomUUID(),
    pid: 123,
    slot: 0,
    auditToken: [1, 2, 3, 4, 5, 6, 7, 8],
  });
  it("rejects native control before redemption", async () => {
    const h = harness();
    try {
      await h.coordinator.issue(
        {
          protocolVersion: PANE_STREAM_PROTOCOL_VERSION,
          workspaceName: "workspace.alpha",
          panes: ["pane.editor"],
          viewerMode: "read-only",
        },
        {
          requestId: freshRequestId(),
          projectIdentity: "workspace.alpha",
          sessionName: SESSION,
          rendererOrigin: ORIGIN,
          hostClientId: "test-native-unredeemed",
        },
      );
      const decision = h.coordinator.reserveUpgrade({
        path: PANE_STREAM_REDEEM_PATH,
        protocols: [PANE_STREAM_WEBSOCKET_SUBPROTOCOL],
        origin: ORIGIN,
      });
      if (!decision.accepted) throw new Error("fixture upgrade refused");
      const socket = new FakeSocket();
      decision.admission.bind(socket);
      socket.message(receiver());
      expect(socket.closed).not.toBeNull();
      expect(socket.framesOfType("terminal-surface-fallback")).toHaveLength(0);
    } finally {
      await h.coordinator.shutdown();
    }
  });
  it.each(["legacy", "oversized"])("rejects %s native control", async (mode) => {
    const h = harness();
    const { socket } = await connect(h, { semanticDelivery: mode !== "legacy" });
    try {
      socket.message(
        mode === "oversized" ? " ".repeat(16385) + JSON.stringify(receiver()) : receiver(),
      );
      expect(socket.closed).not.toBeNull();
      expect(socket.framesOfType("terminal-surface-fallback")).toHaveLength(0);
    } finally {
      await h.coordinator.shutdown();
    }
  });
  it("returns one scoped fallback and preserves the authenticated terminal stream", async () => {
    const h = harness();
    const { socket } = await connect(h, { semanticDelivery: true });
    try {
      const frame = receiver();
      socket.message(frame);
      socket.message(frame);
      expect(socket.framesOfType("terminal-surface-fallback")).toEqual([
        {
          type: "terminal-surface-fallback",
          version: 1,
          generation: INSTANCE,
          connectionNonce: frame.connectionNonce,
          reason: "unsupported",
        },
      ]);
      socket.message({
        type: "terminal-surface-fallback",
        version: 1,
        generation: INSTANCE,
        connectionNonce: frame.connectionNonce,
        reason: "unsupported",
      });
      expect(socket.closed).toBeNull();
      expect(socket.framesOfType("terminal-surface-peer")).toHaveLength(0);
      expect(socket.framesOfType("terminal-surface-offer")).toHaveLength(0);
    } finally {
      await h.coordinator.shutdown();
    }
  });
  it.each(["generation", "connectionNonce", "challenge", "pid", "slot", "auditToken"])(
    "rejects receiver rebinding through %s",
    async (field) => {
      const h = harness();
      const { socket } = await connect(h, { semanticDelivery: true });
      try {
        const frame = receiver();
        socket.message(frame);
        socket.message({
          ...frame,
          [field]:
            field === "auditToken"
              ? [2, 2, 2, 2, 2, 2, 2, 2]
              : field === "pid"
                ? 124
                : field === "slot"
                  ? 1
                  : randomUUID(),
        });
        expect(socket.closed).not.toBeNull();
        expect(socket.framesOfType("terminal-surface-fallback")).toHaveLength(1);
      } finally {
        await h.coordinator.shutdown();
      }
    },
  );
  it("rejects stale generation before returning a fallback", async () => {
    const h = harness();
    const { socket } = await connect(h, { semanticDelivery: true });
    try {
      socket.message({ ...receiver(), generation: randomUUID() });
      expect(socket.closed).not.toBeNull();
      expect(socket.framesOfType("terminal-surface-fallback")).toHaveLength(0);
    } finally {
      await h.coordinator.shutdown();
    }
  });
  it("does not accept another socket's fallback scope or an unissued retirement", async () => {
    const h = harness();
    const first = await connect(h, { semanticDelivery: true });
    const second = await connect(h, { semanticDelivery: true });
    try {
      const frame = receiver();
      first.socket.message(frame);
      second.socket.message(receiver());
      second.socket.message({
        type: "terminal-surface-fallback",
        version: 1,
        generation: INSTANCE,
        connectionNonce: frame.connectionNonce,
        reason: "storage",
      });
      expect(second.socket.closed).not.toBeNull();
      expect(first.socket.closed).toBeNull();
      first.socket.message({
        type: "terminal-surface-retired",
        version: 1,
        generation: INSTANCE,
        connectionNonce: frame.connectionNonce,
        sequence: 1,
      });
      expect(first.socket.closed).not.toBeNull();
    } finally {
      await h.coordinator.shutdown();
    }
  });
});

describe("native availability on an existing terminal connection", () => {
  it("announces a late provider without issuing another terminal ready frame", async () => {
    const nativeSurfaces = new NativeSurfaceProviderRegistry(INSTANCE);
    const h = harness({
      nativeSurfaces,
      graphics: { subscribe: () => () => undefined, image: () => null },
    });
    nativeSurfaces.demand.presence(SESSION, false);
    const { socket } = await connect(h, {
      semanticDelivery: true,
      protocolVersions: [1, 101, 116],
    });
    try {
      expect(nativeSurfaces.demand.required("pane.editor")).toBe(true);
      const watch = { type: "terminal-surface-watch", version: 1, generation: INSTANCE };
      socket.message(watch);
      await Promise.resolve();
      expect(socket.framesOfType("terminal-surface-available")).toEqual([
        {
          type: "terminal-surface-available",
          version: 1,
          generation: INSTANCE,
          connectionNonce: null,
        },
      ]);
      const start = vi.fn();
      nativeSurfaces.register({
        auditToken: [8, 7, 6, 5, 4, 3, 2, 1],
        open: () => ({ start, retire() {}, fallback() {}, close() {} }),
      });
      await Promise.resolve();
      const availability = socket.framesOfType("terminal-surface-available").at(-1)!;
      socket.message({
        type: "terminal-surface-receiver",
        version: 1,
        generation: INSTANCE,
        connectionNonce: availability.connectionNonce,
        challenge: randomUUID(),
        pid: 123,
        slot: 0,
        auditToken: [1, 2, 3, 4, 5, 6, 7, 8],
      });
      expect(start).toHaveBeenCalledOnce();
      expect(nativeSurfaces.demand.required("pane.editor")).toBe(false);
      const terminal = await connect(h, { panes: ["pane.editor"] });
      expect(nativeSurfaces.demand.required("pane.editor")).toBe(true);
      expect(nativeSurfaces.demand.required("pane.shell")).toBe(false);
      terminal.socket.close();
      await vi.waitFor(() => expect(nativeSurfaces.demand.required("pane.editor")).toBe(false));
      expect(socket.framesOfType("terminal-surface-peer")).toHaveLength(1);
      socket.message(watch);
      await Promise.resolve();
      expect(socket.framesOfType("terminal-surface-available")).toHaveLength(2);
      expect(socket.framesOfType("ready")).toHaveLength(1);
      expect(socket.closed).toBeNull();
    } finally {
      await h.coordinator.shutdown();
      nativeSurfaces.close();
    }
  });
});

it("delivers browser icons only to clients offering capability 117", async () => {
  for (const offered of [false, true]) {
    const h = harness();
    const layout = authoritativeLayout(["pane.editor", "pane.shell"]);
    layout.panes[0]!.browserIcon = "ff00807f".repeat(256);
    h.mirror.initialLayouts = [layout];
    const { socket } = await connect(h, {
      semanticDelivery: true,
      protocolVersions: offered ? [1, 117] : [1],
    });
    const frame = socket.framesOfType("layout-snapshot")[0];
    expect(frame?.layouts[0]?.panes[0]?.browserIcon).toBe(
      offered ? "ff00807f".repeat(256) : undefined,
    );
    socket.close();
  }
});

it("delivers reader names only with capability 118, which also carries 117's browser icons", async () => {
  for (const [versions, icon, reader] of [
    [[1], false, false],
    [[1, 117], true, false],
    [[1, 118], true, true],
  ] as const) {
    const h = harness();
    const layout = authoritativeLayout(["pane.editor", "pane.shell"]);
    layout.panes[0]!.browserIcon = "ff00807f".repeat(256);
    layout.panes[1]!.reader = { name: "notes.md" };
    h.mirror.initialLayouts = [layout];
    const { socket } = await connect(h, {
      semanticDelivery: true,
      protocolVersions: [...versions],
    });
    const panes = socket.framesOfType("layout-snapshot")[0]?.layouts[0]?.panes;
    expect(panes?.[0]?.browserIcon).toBe(icon ? "ff00807f".repeat(256) : undefined);
    expect(panes?.[1]?.reader).toEqual(reader ? { name: "notes.md" } : undefined);
    expect(panes?.[0]?.reader).toEqual(reader ? null : undefined);
    expect(JSON.stringify(panes)).not.toContain("/");
    socket.close();
  }
  // #585: on a loaded host one slow answer closed the whole stream with 1011,
  // and nothing was tried twice.
});

it("delivers a browser's kind only with capability 123, and nothing else changes without it (#718)", async () => {
  const frames: Record<string, string> = {};
  for (const versions of [
    [1, 118],
    [1, 118, 123],
    [1, 120],
    [1, 120, 123],
  ]) {
    const h = harness();
    const layout = authoritativeLayout(["pane.editor", "pane.shell"]);
    layout.panes[0]!.browserKind = "plain";
    h.mirror.initialLayouts = [layout];
    const { socket } = await connect(h, { semanticDelivery: true, protocolVersions: versions });
    const panes = socket.framesOfType("layout-snapshot")[0]!.layouts[0]!.panes;
    const offered = versions.includes(123);
    expect(panes[0]!.browserKind).toBe(offered ? "plain" : undefined);
    expect(panes[1]!.browserKind).toBe(offered ? null : undefined);
    frames[versions.join(",")] = JSON.stringify(
      panes.map(({ browserKind: _kind, ...rest }) => {
        void _kind;
        return rest;
      }),
    );
    if (!offered) expect(JSON.stringify(panes)).not.toContain("browserKind");
    socket.close();
  }
  // Apart from the new field, a 123 client sees exactly what the same offer without 123 sees.
  expect(frames["1,118,123"]).toBe(frames["1,118"]);
  expect(frames["1,120,123"]).toBe(frames["1,120"]);
});

it("delivers a chat pane's badge only with capability 125, and nothing else changes without it (#892)", async () => {
  const frames: Record<string, string> = {};
  for (const versions of [
    [1, 120, 123],
    [1, 120, 123, 125],
    [1, 118],
    [1, 118, 125],
    [1, 124],
    [1, 123],
  ]) {
    const h = harness();
    const layout = authoritativeLayout(["pane.editor", "pane.shell"]);
    layout.panes[1]!.chat = ChatPaneBadgeSchemaZ.parse({
      chatId: "chat_abc",
      harness: "claude-code",
    });
    h.mirror.initialLayouts = [layout];
    const { socket } = await connect(h, { semanticDelivery: true, protocolVersions: versions });
    const panes = socket.framesOfType("layout-snapshot")[0]!.layouts[0]!.panes;
    const offered = versions.includes(125);
    expect(panes[1]!.chat).toEqual(
      offered ? { chatId: "chat_abc", harness: "claude-code" } : undefined,
    );
    expect(panes[0]!.chat).toBe(offered ? null : undefined);
    frames[versions.join(",")] = JSON.stringify(
      panes.map(({ chat: _chat, ...rest }) => {
        void _chat;
        return rest;
      }),
    );
    if (!offered) expect(JSON.stringify(panes)).not.toContain("chat");
    socket.close();
  }
  // Apart from the new field, a 125 client sees exactly what the same offer without 125 sees.
  expect(frames["1,120,123,125"]).toBe(frames["1,120,123"]);
  expect(frames["1,118,125"]).toBe(frames["1,118"]);
});

describe("a step of the opening that fails", () => {
  const negotiation = {
    accepted: true as const,
    negotiated: {
      protocolVersion: 1 as const,
      encoding: "semantic-v1" as const,
      richPlacements: false,
      generation: INSTANCE,
      deliveryNonce: "00000000-0000-4000-8000-000000000098",
    },
  };
  function flaky(
    failures: number,
    error: () => Error = () => new Error("tmux timed out"),
    deferredPaneRetryDelaysMs: readonly number[] = [],
    extra: Parameters<typeof harness>[0] = {},
  ) {
    const attempts = new Map<string, number>();
    const closedDeliveries: string[] = [];
    const h = harness({
      ...extra,
      panes: ["pane.one", "pane.two"],
      openRetryDelaysMs: [1, 1],
      deferredPaneRetryDelaysMs,
      openTerminalDelivery: async (pane, _offer, onMessage) => {
        const attempt = (attempts.get(pane) ?? 0) + 1;
        attempts.set(pane, attempt);
        if (pane === "pane.two" && attempt <= failures) throw error();
        h.deliveryListeners.set(pane, onMessage as (message: never) => void);
        return {
          negotiation,
          ack: vi.fn(),
          nack: vi.fn(),
          setVisibility: vi.fn(),
          close: async () => {
            closedDeliveries.push(pane);
          },
        };
      },
    });
    return { h, attempts, closedDeliveries };
  }

  it("opens without a pane that still fails, and adds that pane when a later try works (#585)", async () => {
    // One pane's failed delivery closed the whole session with 1011, so a busy
    // host lost every pane for one slow one.
    const logged = vi.spyOn(logger, "info").mockImplementation(() => {});
    onTestFinished(() => logged.mockRestore());
    // Three opening tries fail; the second deferred try works.
    const { h, attempts } = flaky(4, undefined, [1, 1, 1]);
    const { socket } = await connect(h, {
      panes: ["pane.one", "pane.two"],
      semanticDelivery: true,
      allowStartupClose: true,
    });
    await vi.waitFor(() => expect(socket.framesOfType("terminal-delivery-ready")).toHaveLength(2));
    expect(socket.closed).toBeNull();
    expect(attempts.get("pane.two")).toBe(5);
    const order = socket.frames
      .map((frame) => frame as { type: string; pane?: string })
      .filter(({ type }) => type === "terminal-delivery-ready" || type === "layout-snapshot")
      .map(({ type, pane }) => (pane ? `${type}:${pane}` : type));
    // The layout names both panes; the late pane is announced after the other.
    expect(order).toEqual([
      "layout-snapshot",
      "terminal-delivery-ready:pane.one",
      "terminal-delivery-ready:pane.two",
    ]);
    expect(logged.mock.calls.filter(([, message]) => message === "pane delivery deferred")).toEqual(
      [
        [
          "pane-stream",
          "pane delivery deferred",
          expect.objectContaining({ pane: "pane.two", attempt: 1, error: "tmux timed out" }),
        ],
        [
          "pane-stream",
          "pane delivery deferred",
          expect.objectContaining({ pane: "pane.two", attempt: 2, error: "tmux timed out" }),
        ],
      ],
    );
    socket.close();
  });

  it("closes at once, without deferred tries, when every pane failed", async () => {
    const attempts = new Map<string, number>();
    const h = harness({
      panes: ["pane.one", "pane.two"],
      openRetryDelaysMs: [1],
      deferredPaneRetryDelaysMs: [1, 1],
      openTerminalDelivery: async (pane) => {
        attempts.set(pane, (attempts.get(pane) ?? 0) + 1);
        throw new Error("tmux timed out");
      },
    });
    const { socket } = await connect(h, {
      panes: ["pane.one", "pane.two"],
      semanticDelivery: true,
      allowStartupClose: true,
    });
    await vi.waitFor(() =>
      expect(socket.closed).toEqual({ code: 1011, reason: "stream-unavailable" }),
    );
    expect(Object.fromEntries(attempts)).toEqual({ "pane.one": 2, "pane.two": 2 });
  });

  it("closes at once for a refusal of authority even with deferred tries", async () => {
    const { h, attempts } = flaky(
      99,
      () =>
        new SessionRuntimeControllerLeaseError("invalid-source-pane-binding", "outside the grant"),
      [1, 1],
    );
    const { socket } = await connect(h, {
      panes: ["pane.one", "pane.two"],
      semanticDelivery: true,
      allowStartupClose: true,
    });
    await vi.waitFor(() =>
      expect(socket.closed).toEqual({ code: 1011, reason: "stream-unavailable" }),
    );
    expect(attempts.get("pane.two")).toBe(1);
    expect(socket.framesOfType("layout-snapshot")).toEqual([]);
  });

  // #872: a held pane is refused until its hold ends; deferred tries would
  // only repeat the refusal, so the stream closes at once with the hold.
  it("closes at once with the hold for a pane held at the first open, even with deferred tries", async () => {
    const { h, attempts } = flaky(
      99,
      () => new MirrorPaneHeldError({ retryInMs: 12_000, why: "too-large" }),
      [1, 1],
    );
    const { socket } = await connect(h, {
      panes: ["pane.one", "pane.two"],
      semanticDelivery: true,
      allowStartupClose: true,
    });
    await vi.waitFor(() =>
      expect(socket.closed).toEqual({ code: 1013, reason: "pane-held:12000:too-large" }),
    );
    expect(attempts.get("pane.two")).toBe(1);
    expect(socket.framesOfType("layout-snapshot")).toEqual([]);
  });

  it("closes with the hold, naming the pane, when a deferred try finds the pane held", async () => {
    const logged = vi.spyOn(logger, "info").mockImplementation(() => {});
    onTestFinished(() => logged.mockRestore());
    let tries = 0;
    const closedDeliveries: string[] = [];
    const h = harness({
      panes: ["pane.one", "pane.two"],
      openRetryDelaysMs: [1, 1],
      deferredPaneRetryDelaysMs: [1, 1],
      openTerminalDelivery: async (pane, _offer, onMessage) => {
        if (pane === "pane.two") {
          tries += 1;
          // The opening's three tries fail; by the first deferred try the
          // daemon holds the pane.
          if (tries <= 3) throw new Error("tmux timed out");
          throw new MirrorPaneHeldError({ retryInMs: 4_000, why: "failed" });
        }
        h.deliveryListeners.set(pane, onMessage as (message: never) => void);
        return {
          negotiation,
          ack: vi.fn(),
          nack: vi.fn(),
          setVisibility: vi.fn(),
          close: async () => {
            closedDeliveries.push(pane);
          },
        };
      },
    });
    const { socket } = await connect(h, {
      panes: ["pane.one", "pane.two"],
      semanticDelivery: true,
      allowStartupClose: true,
    });
    await vi.waitFor(() =>
      expect(socket.closed).toEqual({ code: 1013, reason: "pane-held:4000:failed" }),
    );
    // The second deferred try is not made: the first found the hold.
    expect(tries).toBe(4);
    expect(closedDeliveries).toContain("pane.one");
    expect(logged).toHaveBeenCalledWith(
      "pane-stream",
      "stream closed",
      expect.objectContaining({ code: 1013, cause: "pane-held", pane: "pane.two" }),
    );
  });

  it("closes as a topology change when a late pane comes from another daemon generation", async () => {
    let tries = 0;
    const h = harness({
      panes: ["pane.one", "pane.two"],
      openRetryDelaysMs: [1, 1],
      deferredPaneRetryDelaysMs: [1],
      openTerminalDelivery: async (pane, _offer, onMessage) => {
        if (pane === "pane.two" && ++tries <= 3) throw new Error("tmux timed out");
        h.deliveryListeners.set(pane, onMessage as (message: never) => void);
        const generation = pane === "pane.two" ? "00000000-0000-4000-8000-0000000000ff" : INSTANCE;
        return {
          negotiation: { ...negotiation, negotiated: { ...negotiation.negotiated, generation } },
          ack: vi.fn(),
          nack: vi.fn(),
          setVisibility: vi.fn(),
          close: async () => undefined,
        };
      },
    });
    const { socket } = await connect(h, {
      panes: ["pane.one", "pane.two"],
      semanticDelivery: true,
      allowStartupClose: true,
    });
    await vi.waitFor(() =>
      expect(socket.closed).toEqual({ code: 1012, reason: "topology-changed" }),
    );
    expect(tries).toBe(4);
    expect(
      socket
        .framesOfType("terminal-delivery-ready")
        .map((frame) => (frame as { pane: string }).pane),
    ).toEqual(["pane.one"]);
  });

  it("closes with the pane and its cause when every deferred try has failed too", async () => {
    const logged = vi.spyOn(logger, "info").mockImplementation(() => {});
    onTestFinished(() => logged.mockRestore());
    const { h, attempts, closedDeliveries } = flaky(99, undefined, [1, 1]);
    const { socket } = await connect(h, {
      panes: ["pane.one", "pane.two"],
      semanticDelivery: true,
      allowStartupClose: true,
    });
    await vi.waitFor(() =>
      expect(socket.closed).toEqual({ code: 1011, reason: "stream-unavailable" }),
    );
    // Three opening tries, then one per deferred delay.
    expect(attempts.get("pane.two")).toBe(5);
    expect(closedDeliveries).toContain("pane.one");
    expect(logged).toHaveBeenCalledWith(
      "pane-stream",
      "stream closed",
      expect.objectContaining({
        cause: "pane-delivery-open-failed",
        pane: "pane.two",
        error: "tmux timed out",
      }),
    );
  });

  it("is tried again, and the stream opens when the second try works", async () => {
    const logged = vi.spyOn(logger, "info").mockImplementation(() => {});
    const { h, attempts } = flaky(1);
    const { socket } = await connect(h, {
      panes: ["pane.one", "pane.two"],
      semanticDelivery: true,
    });
    await vi.waitFor(() => expect(socket.framesOfType("terminal-delivery-ready")).toHaveLength(2));
    expect(socket.closed).toBeNull();
    expect(Object.fromEntries(attempts)).toEqual({ "pane.one": 1, "pane.two": 2 });
    expect(
      logged.mock.calls.filter(
        ([, message]) => message === "stream open step failed; trying again",
      ),
    ).toEqual([
      [
        "pane-stream",
        "stream open step failed; trying again",
        expect.objectContaining({
          step: "pane-delivery-open",
          attempt: 1,
          error: "tmux timed out",
        }),
      ],
    ]);
    logged.mockRestore();
  });

  it("subscribes to the layout again when the session's inventory was not settled yet", async () => {
    // Release soak, 16 Nov: a stream re-issued right after a pane change closed
    // 1011 semantic-layout-subscribe-failed ("trusted inventory … lacks verified
    // identity"); the next one, 100 ms later, worked.
    const { h } = flaky(0);
    h.mirror.layoutFailures.push(new Error("trusted inventory for alpha lacks verified identity"));
    const { socket } = await connect(h, {
      panes: ["pane.one", "pane.two"],
      semanticDelivery: true,
    });
    await vi.waitFor(() => expect(socket.framesOfType("terminal-delivery-ready")).toHaveLength(2));
    expect(socket.closed).toBeNull();
    expect(h.mirror.layoutFailures).toEqual([]);
  });

  it("does not repeat a layout subscription refused for a changed pane set", async () => {
    const { h } = flaky(0);
    const changed = Object.assign(new Error("topology changed"), {
      name: "MirrorTopologyChangedError",
    });
    h.mirror.layoutFailures.push(changed, new Error("must not be reached"));
    const { socket } = await connect(h, {
      panes: ["pane.one", "pane.two"],
      semanticDelivery: true,
      allowStartupClose: true,
    });
    await vi.waitFor(() =>
      expect(socket.closed).toEqual({ code: 1012, reason: "topology-changed" }),
    );
    expect(h.mirror.layoutFailures).toHaveLength(1);
  });

  it("closes with its cause once every try has failed", async () => {
    const logged = vi.spyOn(logger, "info").mockImplementation(() => {});
    const { h, attempts } = flaky(99);
    const { socket } = await connect(h, {
      panes: ["pane.one", "pane.two"],
      semanticDelivery: true,
      allowStartupClose: true,
    });
    await vi.waitFor(() =>
      expect(socket.closed).toEqual({ code: 1011, reason: "stream-unavailable" }),
    );
    // One try and one per delay.
    expect(attempts.get("pane.two")).toBe(3);
    expect(logged).toHaveBeenCalledWith(
      "pane-stream",
      "stream closed",
      expect.objectContaining({ cause: "delivery-negotiation-failed", error: "tmux timed out" }),
    );
    logged.mockRestore();
  });

  it("is not repeated when it was a refusal of authority", async () => {
    const { h, attempts } = flaky(
      99,
      () =>
        new SessionRuntimeControllerLeaseError("invalid-source-pane-binding", "outside the grant"),
    );
    const { socket } = await connect(h, {
      panes: ["pane.one", "pane.two"],
      semanticDelivery: true,
      allowStartupClose: true,
    });
    await vi.waitFor(() =>
      expect(socket.closed).toEqual({ code: 1011, reason: "stream-unavailable" }),
    );
    expect(attempts.get("pane.two")).toBe(1);
  });

  // #872: a refusal inside a hold closed like a try that failed, and was tried
  // twice more inside the same hold.
  it("closes a held pane's stream with the time left and why, without trying again", async () => {
    const logged = vi.spyOn(logger, "info").mockImplementation(() => {});
    const { h, attempts } = flaky(
      99,
      () => new MirrorPaneHeldError({ retryInMs: 12_000, why: "too-large" }),
    );
    const { socket } = await connect(h, {
      panes: ["pane.one", "pane.two"],
      semanticDelivery: true,
      allowStartupClose: true,
    });
    await vi.waitFor(() =>
      expect(socket.closed).toEqual({ code: 1013, reason: "pane-held:12000:too-large" }),
    );
    expect(attempts.get("pane.two")).toBe(1);
    // What a client reads from the close.
    expect(readPaneHeldCloseReason(socket.closed!.reason)).toEqual({
      retryInMs: 12_000,
      why: "too-large",
    });
    expect(logged).toHaveBeenCalledWith(
      "pane-stream",
      "stream closed",
      expect.objectContaining({ code: 1013, cause: "pane-held" }),
    );
    logged.mockRestore();
  });

  it("names the longest hold, and too large if any held pane is", async () => {
    const holds: Record<string, MirrorPaneHeldError> = {
      "pane.one": new MirrorPaneHeldError({ retryInMs: 30_000, why: "too-large" }),
      "pane.two": new MirrorPaneHeldError({ retryInMs: 4_000, why: "failed" }),
    };
    const h = harness({
      panes: ["pane.one", "pane.two"],
      openRetryDelaysMs: [1, 1],
      openTerminalDelivery: async (pane) => {
        throw holds[pane]!;
      },
    });
    const { socket } = await connect(h, {
      panes: ["pane.one", "pane.two"],
      semanticDelivery: true,
      allowStartupClose: true,
    });
    await vi.waitFor(() =>
      expect(socket.closed).toEqual({ code: 1013, reason: "pane-held:30000:too-large" }),
    );
  });

  it("closes as before when one pane is held and another failed", async () => {
    const h = harness({
      panes: ["pane.one", "pane.two"],
      openRetryDelaysMs: [1, 1],
      openTerminalDelivery: async (pane) => {
        throw pane === "pane.one"
          ? new MirrorPaneHeldError({ retryInMs: 2_000, why: "failed" })
          : new Error("tmux timed out");
      },
    });
    const { socket } = await connect(h, {
      panes: ["pane.one", "pane.two"],
      semanticDelivery: true,
      allowStartupClose: true,
    });
    await vi.waitFor(() =>
      expect(socket.closed).toEqual({ code: 1011, reason: "stream-unavailable" }),
    );
  });

  it.each([true, false])(
    "closes as before when a pane's offer was refused (another pane held: %s)",
    async (otherHeld) => {
      const h = harness({
        panes: ["pane.one", "pane.two"],
        openRetryDelaysMs: [1, 1],
        openTerminalDelivery: async (pane, _offer, onMessage) => {
          if (pane === "pane.one" && otherHeld)
            throw new MirrorPaneHeldError({ retryInMs: 2_000, why: "failed" });
          h.deliveryListeners.set(pane, onMessage as (message: never) => void);
          return {
            negotiation: pane === "pane.two" ? { accepted: false as const } : negotiation,
            ack: vi.fn(),
            nack: vi.fn(),
            setVisibility: vi.fn(),
            close: async () => undefined,
          } as never;
        },
      });
      const { socket } = await connect(h, {
        panes: ["pane.one", "pane.two"],
        semanticDelivery: true,
        allowStartupClose: true,
      });
      await vi.waitFor(() =>
        expect(socket.closed).toEqual({ code: 1011, reason: "stream-unavailable" }),
      );
    },
  );

  it("lifts the holds of the stream's panes before it opens them, for a person's retry only", async () => {
    for (const retryAskedByPerson of [false, true]) {
      const order: string[] = [];
      const h = harness({
        panes: ["pane.one", "pane.two"],
        openTerminalDelivery: async (pane, _offer, onMessage) => {
          order.push(`open ${pane}`);
          h.deliveryListeners.set(pane, onMessage as (message: never) => void);
          return {
            negotiation,
            ack: vi.fn(),
            nack: vi.fn(),
            setVisibility: vi.fn(),
            close: async () => undefined,
          };
        },
      });
      h.mirror.liftRecoveryHolds = (session, panes) =>
        void order.push(`lift ${session} ${panes.join(",")}`);
      const { socket } = await connect(h, {
        panes: ["pane.one", "pane.two"],
        semanticDelivery: true,
        retryAskedByPerson,
      });
      await vi.waitFor(() =>
        expect(socket.framesOfType("terminal-delivery-ready")).toHaveLength(2),
      );
      expect(order).toEqual(
        retryAskedByPerson
          ? [`lift ${SESSION} pane.one,pane.two`, "open pane.one", "open pane.two"]
          : ["open pane.one", "open pane.two"],
      );
      socket.close();
    }
  });

  it("logs why an issue was refused when the session could not be described (#585)", async () => {
    const logged = vi.spyOn(logger, "info").mockImplementation(() => {});
    onTestFinished(() => logged.mockRestore());
    const h = harness({ panes: ["pane.one"] });
    h.mirror.describeFailure = true;
    await expect(
      connect(h, { panes: ["pane.one"], allowStartupClose: true }),
    ).rejects.toMatchObject({ code: "stream-unavailable" });
    expect(logged).toHaveBeenCalledWith(
      "pane-stream",
      "stream refused",
      expect.objectContaining({
        step: "issue",
        cause: "describe-session-failed",
        error: "describe failed",
      }),
    );
  });

  it("logs why a redemption was refused (#585)", async () => {
    const logged = vi.spyOn(logger, "info").mockImplementation(() => {});
    onTestFinished(() => logged.mockRestore());
    const h = harness({ panes: ["pane.one"] });
    const requestId = freshRequestId();
    const descriptor = await h.coordinator.issue(
      {
        protocolVersion: PANE_STREAM_PROTOCOL_VERSION,
        workspaceName: "workspace.alpha",
        panes: ["pane.one"],
        viewerMode: "read-only",
        terminalDelivery: {
          protocolVersions: [1],
          encodings: ["semantic-v1"] as const,
          richPlacements: false,
        },
      },
      {
        requestId,
        projectIdentity: "workspace.alpha",
        sessionName: SESSION,
        rendererOrigin: ORIGIN,
        hostClientId: `test-host:${requestId}`,
      },
    );
    const decision = h.coordinator.reserveUpgrade({
      path: PANE_STREAM_REDEEM_PATH,
      protocols: [PANE_STREAM_WEBSOCKET_SUBPROTOCOL],
      origin: ORIGIN,
    });
    if (!decision.accepted) throw new Error(`upgrade rejected: ${decision.code}`);
    const socket = new FakeSocket();
    decision.admission.bind(socket);
    // Semantic delivery owns its ACKs, so legacy renderer ACKs are refused.
    socket.message({
      type: "redeem",
      protocolVersion: PANE_STREAM_PROTOCOL_VERSION,
      ticket: descriptor.redemptionTicket,
      requestId,
      daemonInstanceId: INSTANCE,
      deliveryAcks: true,
    });
    await vi.waitFor(() =>
      expect(socket.closed).toEqual({ code: 1008, reason: "redemption-rejected" }),
    );
    expect(logged).toHaveBeenCalledWith(
      "pane-stream",
      "stream refused",
      expect.objectContaining({
        step: "redeem",
        code: "stream-unavailable",
        error: expect.stringContaining("legacy renderer ACKs are invalid"),
      }),
    );
  });

  it("logs the cause when the ready frame cannot be sent", async () => {
    const logged = vi.spyOn(logger, "info").mockImplementation(() => {});
    const h = harness({ panes: ["pane.one"] });
    const requestId = freshRequestId();
    const descriptor = await h.coordinator.issue(
      {
        protocolVersion: PANE_STREAM_PROTOCOL_VERSION,
        workspaceName: "workspace.alpha",
        panes: ["pane.one"],
        viewerMode: "read-only",
      },
      {
        requestId,
        projectIdentity: "workspace.alpha",
        sessionName: SESSION,
        rendererOrigin: ORIGIN,
        hostClientId: `test-host:${requestId}`,
      },
    );
    const decision = h.coordinator.reserveUpgrade({
      path: PANE_STREAM_REDEEM_PATH,
      protocols: [PANE_STREAM_WEBSOCKET_SUBPROTOCOL],
      origin: ORIGIN,
    });
    if (!decision.accepted) throw new Error(`upgrade rejected: ${decision.code}`);
    const socket = new FakeSocket();
    const send = socket.send.bind(socket);
    socket.send = (data, options) => {
      if (typeof data === "string" && data.includes('"type":"ready"')) {
        throw new Error("socket write failed");
      }
      send(data, options);
    };
    decision.admission.bind(socket);
    socket.message({
      type: "redeem",
      protocolVersion: PANE_STREAM_PROTOCOL_VERSION,
      ticket: descriptor.redemptionTicket,
      requestId,
      daemonInstanceId: INSTANCE,
    });
    await vi.waitFor(() => expect(socket.closed?.code).toBe(1011));
    expect(logged).toHaveBeenCalledWith(
      "pane-stream",
      "stream closed",
      expect.objectContaining({ cause: "ready-frame-failed", error: "socket write failed" }),
    );
    logged.mockRestore();
  });

  it("reads the session again when the first read fails", async () => {
    const h = harness({ panes: ["pane.one", "pane.two"], openRetryDelaysMs: [1, 1] });
    // The first read is the admission's, answered over HTTP; the second is the opening's.
    const original = h.mirror.describeSession.bind(h.mirror);
    let reads = 0;
    const describe = vi.spyOn(h.mirror, "describeSession").mockImplementation(async (session) => {
      reads += 1;
      if (reads === 2) throw new Error("tmux timed out");
      return original(session);
    });
    const { socket } = await connect(h, {
      panes: ["pane.one", "pane.two"],
      semanticDelivery: true,
    });
    await vi.waitFor(() => expect(socket.framesOfType("terminal-delivery-ready")).toHaveLength(2));
    expect(socket.closed).toBeNull();
    expect(describe.mock.calls.length).toBeGreaterThanOrEqual(3);
  });

  describe("one pane's trouble stays in that pane (capability 126)", () => {
    const MANY_PANE = [
      1,
      PANE_STREAM_TOPOLOGY_IN_PLACE_CAPABILITY_VERSION,
      PANE_STREAM_MANY_PANE_CAPABILITY_VERSION,
    ];
    const open = (
      h: ReturnType<typeof harness>,
      viewerMode: "read-only" | "interactive" = "read-only",
    ) =>
      connect(h, {
        panes: ["pane.one", "pane.two"],
        semanticDelivery: true,
        protocolVersions: MANY_PANE,
        allowStartupClose: true,
        viewerMode,
      });
    const sourceClosed = {
      type: "terminal.delivery.fault",
      reason: "source-closed",
      message: "still streaming",
      deliveryNonce: negotiation.negotiated.deliveryNonce,
    } as never;
    function paneFrames(socket: FakeSocket, pane: string) {
      return socket.frames.filter((frame) => (frame as { pane?: string }).pane === pane) as Array<{
        type: string;
        pane: string;
        [key: string]: unknown;
      }>;
    }

    it("faults a pane that never opens and keeps the other pane streaming", async () => {
      const logged = vi.spyOn(logger, "info").mockImplementation(() => {});
      onTestFinished(() => logged.mockRestore());
      const { h, attempts } = flaky(99, undefined, [1, 1], { paneReopenDelaysMs: [1, 2] });
      const { socket } = await open(h);
      await vi.waitFor(() => expect(attempts.get("pane.two")).toBeGreaterThanOrEqual(6));
      expect(socket.closed).toBeNull();
      expect(socket.framesOfType("pane-fault")[0]).toEqual({
        type: "pane-fault",
        pane: "pane.two",
        reason: "open-failed",
        retryInMs: 1,
      });
      // The last delay repeats: the backoff stops growing at its cap.
      expect(
        socket
          .framesOfType("pane-fault")
          .slice(2)
          .map((frame) => frame.retryInMs),
      ).toEqual(Array(socket.framesOfType("pane-fault").length - 2).fill(2));
      h.deliveryListeners.get("pane.one")!(sourceClosed);
      expect(paneFrames(socket, "pane.one").map(({ type }) => type)).toEqual([
        "terminal-delivery-ready",
        "terminal-delivery-fault",
      ]);
      for (const frame of socket.frames)
        expect(PaneStreamServerFrameSchemaZ.safeParse(frame).success).toBe(true);
      socket.close();
    });

    it("announces the faulted pane once a later try opens it", async () => {
      const { h, attempts } = flaky(5, undefined, [], { paneReopenDelaysMs: [1] });
      const { socket } = await open(h);
      await vi.waitFor(() =>
        expect(socket.framesOfType("terminal-delivery-ready").map(({ pane }) => pane)).toEqual([
          "pane.one",
          "pane.two",
        ]),
      );
      expect(attempts.get("pane.two")).toBe(6);
      expect(socket.framesOfType("pane-fault")).toHaveLength(3);
      expect(socket.closed).toBeNull();
      socket.close();
    });

    it("faults a held pane with its hold, and tries it again only when the hold ends", async () => {
      const { h, attempts } = flaky(
        99,
        () => new MirrorPaneHeldError({ retryInMs: 12_000, why: "too-large" }),
        [1, 1],
        { paneReopenDelaysMs: [1] },
      );
      const { socket } = await open(h);
      await vi.waitFor(() => expect(socket.framesOfType("pane-fault")).toHaveLength(1));
      expect(socket.framesOfType("pane-fault")[0]).toEqual({
        type: "pane-fault",
        pane: "pane.two",
        reason: "held",
        why: "too-large",
        retryInMs: 12_000,
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(attempts.get("pane.two")).toBe(1);
      expect(socket.framesOfType("terminal-delivery-ready").map(({ pane }) => pane)).toEqual([
        "pane.one",
      ]);
      expect(socket.closed).toBeNull();
      socket.close();
    });

    it("keeps the stream open when every pane faulted", async () => {
      const h = harness({
        panes: ["pane.one", "pane.two"],
        paneReopenDelaysMs: [60_000],
        openTerminalDelivery: async () => {
          throw new Error("tmux timed out");
        },
      });
      const { socket } = await open(h);
      await vi.waitFor(() => expect(socket.framesOfType("pane-fault")).toHaveLength(2));
      expect(socket.framesOfType("layout-snapshot")).toHaveLength(1);
      expect(socket.closed).toBeNull();
      socket.close();
    });

    it("still closes for a refusal of authority", async () => {
      const { h } = flaky(
        99,
        () =>
          new SessionRuntimeControllerLeaseError(
            "invalid-source-pane-binding",
            "outside the grant",
          ),
        [1],
        { paneReopenDelaysMs: [1] },
      );
      const { socket } = await open(h);
      await vi.waitFor(() =>
        expect(socket.closed).toEqual({ code: 1011, reason: "stream-unavailable" }),
      );
      expect(socket.framesOfType("pane-fault")).toEqual([]);
    });

    function droppable(extra: Parameters<typeof harness>[0] = {}) {
      const opens: Array<{
        pane: string;
        nonce: string;
        send: (message: never) => unknown;
        retire: (reason: "closed" | "sink-failed") => void;
      }> = [];
      const closedDeliveries: string[] = [];
      const h = harness({
        panes: ["pane.one", "pane.two"],
        paneReopenDelaysMs: [1],
        ...extra,
        openTerminalDelivery: async (pane, _offer, onMessage) => {
          const nonce = randomUUID();
          let retire!: (reason: "closed" | "sink-failed") => void;
          const closed = new Promise<"closed" | "sink-failed">((resolve) => {
            retire = resolve;
          });
          opens.push({ pane, nonce, send: onMessage as (message: never) => unknown, retire });
          return {
            closed,
            negotiation: {
              ...negotiation,
              negotiated: { ...negotiation.negotiated, deliveryNonce: nonce },
            },
            ack: vi.fn(),
            nack: vi.fn(),
            setVisibility: vi.fn(),
            close: async () => {
              closedDeliveries.push(pane);
              retire("closed");
            },
          };
        },
      });
      const latest = (pane: string) => opens.filter((open) => open.pane === pane).at(-1)!;
      return { h, opens, latest, closedDeliveries };
    }
    const chunk = (bytes: number) =>
      ({
        type: "terminal.delivery.chunk",
        transactionId: randomUUID(),
        index: 0,
        bytes: new Uint8Array(bytes),
      }) as never;

    it("drops and reseeds only the pane whose sink failed", async () => {
      const { h, opens, latest, closedDeliveries } = droppable();
      const { socket } = await open(h);
      await vi.waitFor(() =>
        expect(socket.framesOfType("terminal-delivery-ready")).toHaveLength(2),
      );
      const first = latest("pane.one");
      first.retire("sink-failed");
      await vi.waitFor(() =>
        expect(socket.framesOfType("terminal-delivery-ready").map(({ pane }) => pane)).toEqual([
          "pane.one",
          "pane.two",
          "pane.one",
        ]),
      );
      expect(socket.framesOfType("pane-fault")).toEqual([
        { type: "pane-fault", pane: "pane.one", reason: "sink-failed", retryInMs: 0 },
      ]);
      expect(socket.closed).toBeNull();
      expect(closedDeliveries).toEqual(["pane.one"]);
      // The sibling kept its delivery and still streams.
      expect(opens.filter(({ pane }) => pane === "pane.two")).toHaveLength(1);
      latest("pane.two").send(sourceClosed);
      expect(paneFrames(socket, "pane.two").at(-1)?.type).toBe("terminal-delivery-fault");
      // A late ACK for the dropped delivery is dropped, not a protocol error.
      socket.message({
        type: "terminal-delivery-ack",
        ack: {
          type: "terminal.delivery.ack",
          workspaceName: "workspace.alpha",
          semanticPaneId: "pane.one",
          generation: INSTANCE,
          incarnation: `${INSTANCE}:0`,
          deliveryNonce: first.nonce,
          transactionId: randomUUID(),
          canonicalRevision: 0,
          canonicalStateHash: "1111111111111111",
          representationHash: "2222222222222222",
        },
      });
      await Promise.resolve();
      expect(socket.framesOfType("error")).toEqual([]);
      expect(socket.closed).toBeNull();
      // A second failure soon after waits on the backoff.
      latest("pane.one").retire("sink-failed");
      await vi.waitFor(() => expect(socket.framesOfType("pane-fault")).toHaveLength(2));
      expect(socket.framesOfType("pane-fault")[1]).toMatchObject({ retryInMs: 1 });
      socket.close();
    });

    it("reopens alone a pane whose delivery the hub ended as too large", async () => {
      const { h, opens, latest, closedDeliveries } = droppable();
      const { socket } = await open(h);
      await vi.waitFor(() =>
        expect(socket.framesOfType("terminal-delivery-ready")).toHaveLength(2),
      );
      const first = latest("pane.one");
      first.send({
        type: "terminal.delivery.fault",
        reason: "state-too-large",
        message: "Terminal source exceeded the pending update budget; reopen for a fresh snapshot",
        deliveryNonce: first.nonce,
      } as never);
      await vi.waitFor(() =>
        expect(socket.framesOfType("terminal-delivery-ready").map(({ pane }) => pane)).toEqual([
          "pane.one",
          "pane.two",
          "pane.one",
        ]),
      );
      expect(socket.framesOfType("pane-fault")).toEqual([
        { type: "pane-fault", pane: "pane.one", reason: "backlog", retryInMs: 0 },
      ]);
      // The new delivery stands in for the ended one; the client never sees it end.
      expect(socket.framesOfType("terminal-delivery-fault")).toEqual([]);
      expect(closedDeliveries).toEqual(["pane.one"]);
      expect(opens.filter(({ pane }) => pane === "pane.two")).toHaveLength(1);
      expect(socket.closed).toBeNull();
      socket.close();
    });

    it("without 126, passes the hub's too-large fault on as before", async () => {
      const { h, opens, latest } = droppable();
      const { socket } = await connect(h, {
        panes: ["pane.one", "pane.two"],
        semanticDelivery: true,
        protocolVersions: [1, PANE_STREAM_TOPOLOGY_IN_PLACE_CAPABILITY_VERSION],
        allowStartupClose: true,
        viewerMode: "read-only",
      });
      await vi.waitFor(() =>
        expect(socket.framesOfType("terminal-delivery-ready")).toHaveLength(2),
      );
      const first = latest("pane.one");
      first.send({
        type: "terminal.delivery.fault",
        reason: "state-too-large",
        message: "Terminal source exceeded the pending update budget; reopen for a fresh snapshot",
        deliveryNonce: first.nonce,
      } as never);
      await vi.waitFor(() =>
        expect(socket.framesOfType("terminal-delivery-fault")).toHaveLength(1),
      );
      expect(socket.framesOfType("pane-fault")).toEqual([]);
      expect(opens.filter(({ pane }) => pane === "pane.one")).toHaveLength(1);
      socket.close();
    });

    it("starts the backoff afresh once a reopened delivery has lived 30 s", async () => {
      let clock = 1_000_000;
      const { h, latest } = droppable({ now: () => clock, paneReopenDelaysMs: [5_000] });
      const { socket } = await open(h);
      await vi.waitFor(() =>
        expect(socket.framesOfType("terminal-delivery-ready")).toHaveLength(2),
      );
      latest("pane.one").retire("sink-failed");
      await vi.waitFor(() =>
        expect(socket.framesOfType("terminal-delivery-ready")).toHaveLength(3),
      );
      clock += 30_000;
      latest("pane.one").retire("sink-failed");
      await vi.waitFor(() =>
        expect(socket.framesOfType("terminal-delivery-ready")).toHaveLength(4),
      );
      expect(socket.framesOfType("pane-fault").map(({ retryInMs }) => retryInMs)).toEqual([0, 0]);
      latest("pane.one").retire("sink-failed");
      await vi.waitFor(() => expect(socket.framesOfType("pane-fault")).toHaveLength(3));
      expect(socket.framesOfType("pane-fault")[2]).toMatchObject({ retryInMs: 5_000 });
      socket.close();
    });

    it("drops and reseeds only the pane over its backlog cap", async () => {
      const { h, opens, latest } = droppable({
        paneBacklogDeadlineMs: 20,
        budgets: {
          "ws-send-buffer": { maxOutstanding: 1024, resumeAt: 0 },
          "renderer-backlog": { maxOutstanding: 512, resumeAt: 128 },
        },
      });
      const { socket } = await open(h);
      await vi.waitFor(() =>
        expect(socket.framesOfType("terminal-delivery-ready")).toHaveLength(2),
      );
      // The socket never drains: pane.one goes far past its credit, pane.two
      // sends a little and stays under it.
      const stale = latest("pane.one");
      let stalled = false;
      void Promise.resolve(stale.send(chunk(4096))).then(() => {
        stalled = true;
      });
      await latest("pane.two").send(chunk(16));
      await vi.waitFor(() =>
        expect(socket.framesOfType("pane-fault")).toEqual([
          { type: "pane-fault", pane: "pane.one", reason: "backlog", retryInMs: 0 },
        ]),
      );
      await vi.waitFor(() =>
        expect(opens.filter(({ pane }) => pane === "pane.one")).toHaveLength(2),
      );
      await vi.waitFor(() =>
        expect(socket.framesOfType("terminal-delivery-ready")).toHaveLength(3),
      );
      expect(stalled).toBe(true);
      await latest("pane.two").send(chunk(16));
      expect(
        paneFrames(socket, "pane.two").filter(({ type }) => type === "terminal-delivery-chunk"),
      ).toHaveLength(2);
      // The dropped delivery sends nothing more.
      const before = paneFrames(socket, "pane.one").length;
      await stale.send(chunk(16));
      expect(paneFrames(socket, "pane.one")).toHaveLength(before);
      expect(socket.closed).toBeNull();
      socket.close();
    });

    it("takes input for a pane again once it reopens, in sequence after the dropped keys", async () => {
      const { h } = flaky(3, undefined, [], { paneReopenDelaysMs: [100] });
      const { socket } = await open(h, "interactive");
      await vi.waitFor(() => expect(socket.framesOfType("pane-fault")).toHaveLength(1));
      socket.message({ type: "input", kind: "text", pane: "pane.two", seq: 1, data: "lost" });
      await vi.waitFor(() =>
        expect(socket.framesOfType("terminal-delivery-ready").map(({ pane }) => pane)).toEqual([
          "pane.one",
          "pane.two",
        ]),
      );
      socket.message({ type: "input", kind: "text", pane: "pane.two", seq: 2, data: "kept" });
      await vi.waitFor(() => expect(socket.framesOfType("input-ack")).toHaveLength(1));
      expect(socket.framesOfType("input-ack")[0]).toMatchObject({ pane: "pane.two" });
      expect(socket.framesOfType("error")).toEqual([]);
      expect(socket.closed).toBeNull();
      socket.close();
    });

    it("stops replaying a delivery's early messages once its pane is dropped", async () => {
      let opens = 0;
      const h = harness({
        panes: ["pane.one"],
        paneReopenDelaysMs: [60_000],
        paneBacklogDeadlineMs: 20,
        budgets: {
          "ws-send-buffer": { maxOutstanding: 1024, resumeAt: 0 },
          "renderer-backlog": { maxOutstanding: 512, resumeAt: 128 },
        },
        openTerminalDelivery: async (_pane, _offer, onMessage) => {
          opens += 1;
          // The first delivery has two large messages before it is announced.
          if (opens === 1) for (let i = 0; i < 2; i++) void onMessage(chunk(4096));
          return {
            negotiation,
            ack: vi.fn(),
            nack: vi.fn(),
            setVisibility: vi.fn(),
            close: async () => undefined,
          };
        },
      });
      const { socket } = await connect(h, {
        panes: ["pane.one"],
        semanticDelivery: true,
        protocolVersions: MANY_PANE,
        allowStartupClose: true,
      });
      await vi.waitFor(() => expect(socket.framesOfType("pane-fault")).toHaveLength(1));
      await vi.waitFor(() => expect(opens).toBe(2));
      await new Promise((resolve) => setTimeout(resolve, 20));
      const kinds = socket.frames.map((frame) => (frame as { type: string }).type);
      const fault = kinds.indexOf("pane-fault");
      expect(kinds.filter((kind) => kind === "terminal-delivery-chunk")).toHaveLength(1);
      expect(kinds.slice(fault)).not.toContain("terminal-delivery-chunk");
      expect(socket.closed).toBeNull();
      socket.close();
    });

    it("opens a pane again when it is dropped while its reopen replays", async () => {
      let opens = 0;
      const listeners: Array<(message: never) => unknown> = [];
      const h = harness({
        panes: ["pane.one"],
        paneReopenDelaysMs: [150],
        paneBacklogDeadlineMs: 20,
        budgets: {
          "ws-send-buffer": { maxOutstanding: 1024, resumeAt: 0 },
          "renderer-backlog": { maxOutstanding: 512, resumeAt: 128 },
        },
        openTerminalDelivery: async (_pane, _offer, onMessage) => {
          opens += 1;
          listeners.push(onMessage as (message: never) => unknown);
          // The first reopen has two large messages before it is announced:
          // its replay runs past the backlog deadline.
          if (opens === 2) for (let i = 0; i < 2; i++) void onMessage(chunk(4096));
          return {
            negotiation,
            ack: vi.fn(),
            nack: vi.fn(),
            setVisibility: vi.fn(),
            close: async () => undefined,
          };
        },
      });
      const { socket } = await connect(h, {
        panes: ["pane.one"],
        semanticDelivery: true,
        protocolVersions: MANY_PANE,
        allowStartupClose: true,
      });
      await vi.waitFor(() =>
        expect(socket.framesOfType("terminal-delivery-ready")).toHaveLength(1),
      );
      listeners[0]!({
        type: "terminal.delivery.fault",
        reason: "state-too-large",
        message: "Terminal source exceeded the pending update budget; reopen for a fresh snapshot",
        deliveryNonce: negotiation.negotiated.deliveryNonce,
      } as never);
      await vi.waitFor(() => expect(socket.framesOfType("pane-fault")).toHaveLength(2));
      // The second fault told the client to expect the pane again in 150 ms,
      // and the reopen keeps that wait.
      expect(socket.framesOfType("pane-fault").map(({ retryInMs }) => retryInMs)).toEqual([0, 150]);
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(opens).toBe(2);
      await vi.waitFor(() => expect(opens).toBe(3));
      await vi.waitFor(() =>
        expect(socket.framesOfType("terminal-delivery-ready")).toHaveLength(3),
      );
      expect(socket.closed).toBeNull();
      socket.close();
    });

    it("still fails with a protocol error for a nonce it never issued, after a drop", async () => {
      const { h, latest } = droppable();
      const { socket } = await open(h);
      await vi.waitFor(() =>
        expect(socket.framesOfType("terminal-delivery-ready")).toHaveLength(2),
      );
      latest("pane.one").retire("sink-failed");
      await vi.waitFor(() =>
        expect(socket.framesOfType("terminal-delivery-ready")).toHaveLength(3),
      );
      socket.message({
        type: "terminal-delivery-ack",
        ack: {
          type: "terminal.delivery.ack",
          workspaceName: "workspace.alpha",
          semanticPaneId: "pane.one",
          generation: INSTANCE,
          incarnation: `${INSTANCE}:0`,
          deliveryNonce: randomUUID(),
          transactionId: randomUUID(),
          canonicalRevision: 0,
          canonicalStateHash: "1111111111111111",
          representationHash: "2222222222222222",
        },
      });
      await vi.waitFor(() => expect(socket.closed?.reason).toBe("protocol-error"));
    });

    it("closes the stream for a refusal of authority while a pane reopens, and tries no more", async () => {
      let paneOneOpens = 0;
      let retire!: (reason: "closed" | "sink-failed") => void;
      const h = harness({
        panes: ["pane.one", "pane.two"],
        paneReopenDelaysMs: [1],
        openTerminalDelivery: async (pane) => {
          if (pane === "pane.one") {
            paneOneOpens += 1;
            if (paneOneOpens > 1)
              throw new SessionRuntimeControllerLeaseError(
                "invalid-source-pane-binding",
                "outside the grant",
              );
          }
          const closed = new Promise<"closed" | "sink-failed">((resolve) => {
            if (pane === "pane.one") retire = resolve;
          });
          return {
            closed,
            negotiation,
            ack: vi.fn(),
            nack: vi.fn(),
            setVisibility: vi.fn(),
            close: async () => undefined,
          };
        },
      });
      const { socket } = await open(h);
      await vi.waitFor(() =>
        expect(socket.framesOfType("terminal-delivery-ready")).toHaveLength(2),
      );
      retire("sink-failed");
      await vi.waitFor(() =>
        expect(socket.closed).toEqual({ code: 1011, reason: "stream-unavailable" }),
      );
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(paneOneOpens).toBe(2);
      expect(socket.framesOfType("pane-fault")).toEqual([
        { type: "pane-fault", pane: "pane.one", reason: "sink-failed", retryInMs: 0 },
      ]);
    });

    it("drops input for a faulted pane instead of closing the stream", async () => {
      const { h } = flaky(99, undefined, [], { paneReopenDelaysMs: [60_000] });
      const { socket } = await open(h, "interactive");
      await vi.waitFor(() => expect(socket.framesOfType("pane-fault")).toHaveLength(1));
      socket.message({ type: "input", kind: "text", pane: "pane.two", seq: 1, data: "x" });
      socket.message({ type: "input", kind: "text", pane: "pane.one", seq: 1, data: "y" });
      await vi.waitFor(() => expect(socket.framesOfType("input-ack")).toHaveLength(1));
      expect(socket.framesOfType("error")).toEqual([]);
      expect(socket.closed).toBeNull();
      socket.close();
    });
  });
});

it.each([[[1, 117]], [[1, 118]]])(
  "serves zlib graphics without inflating to clients offering %j",
  async (versions) => {
    vi.mocked(inflateSync).mockClear();
    const digest = "b".repeat(32);
    const data = deflateSync(Buffer.alloc(4, 1));
    const image = { imageId: 1, digest, width: 1, height: 1, format: "rgba-zlib" as const, data };
    const h = harness({
      openTerminalDelivery: async () => ({
        negotiation: {
          accepted: true as const,
          negotiated: {
            protocolVersion: 1 as const,
            encoding: "semantic-v1" as const,
            richPlacements: false,
            generation: INSTANCE,
            deliveryNonce: "00000000-0000-4000-8000-000000000097",
          },
        },
        ack: () => undefined,
        nack: () => undefined,
        setVisibility: () => undefined,
        close: async () => undefined,
        graphics: {
          subscribe(listener) {
            listener({
              revision: 1,
              images: [{ ...image, bytes: data.length, placeholder: null }],
              placements: [],
            });
            return () => undefined;
          },
          image: () => image,
        },
      }),
    });
    const { socket } = await connect(h, {
      panes: ["pane.editor"],
      semanticDelivery: true,
      protocolVersions: versions,
    });
    socket.drainAll();
    socket.message({ type: "terminal-graphics-request", pane: "pane.editor", digests: [digest] });
    await new Promise<void>((resolve) => setImmediate(resolve));
    h.scheduler.runDue();
    const blobs = socket.framesOfType("terminal-graphics-blob");
    socket.close();
    expect(blobs).toHaveLength(1);
    expect(blobs[0]).toMatchObject({ blob: { format: "rgba-zlib" } });
    expect(inflateSync).not.toHaveBeenCalled();
  },
);

describe("input while registered-window ownership is read again", () => {
  // Another session created or killed makes the daemon read window ownership
  // again; until then the mirror refuses input and geometry. The stream closed
  // with 1011 on the next keystroke and the client reconnected.
  const PENDING = "Window ownership is being verified. Retry after session discovery completes.";
  const geometryLease = {
    generation: INSTANCE,
    session: SESSION,
    clientId: "test:interactive",
    authority: "geometry" as const,
    token: "00000000-0000-4000-8000-000000000095",
    revision: 1,
  };
  function ownership(h: ReturnType<typeof harness>, pending: boolean) {
    const state = { pending, reads: 0, settle: () => undefined as void };
    const mirror = h.mirror as FakeMirror & {
      windowOwnershipPending?: () => boolean;
      verifyWindowOwnership?: () => Promise<void>;
    };
    mirror.windowOwnershipPending = () => state.pending;
    mirror.verifyWindowOwnership = () => {
      state.reads += 1;
      return new Promise<void>((resolve) => {
        state.settle = () => {
          state.pending = false;
          resolve();
        };
      });
    };
    return state;
  }

  it("waits for the read, then delivers input and geometry in order, and stays open", async () => {
    const h = harness();
    const { socket } = await connect(h, { viewerMode: "interactive", semanticDelivery: true });
    const state = ownership(h, true);
    socket.message({ type: "input", kind: "text", pane: "pane.editor", seq: 1, data: "a" });
    socket.message({
      type: "viewport",
      seq: 1,
      cols: 100,
      rows: 30,
      authorityLease: geometryLease,
    });
    socket.message({ type: "input", kind: "text", pane: "pane.editor", seq: 2, data: "b" });
    await settled();
    expect(h.sendInput).not.toHaveBeenCalled();
    expect(h.fitViewport).not.toHaveBeenCalled();
    expect(socket.closed).toBeNull();
    expect(state.reads).toBeGreaterThan(0);
    state.settle();
    await vi.waitFor(() => expect(h.sendInput).toHaveBeenCalledTimes(2));
    expect(h.sendInput.mock.calls.map((call) => call[1])).toEqual([
      { kind: "text", data: "a" },
      { kind: "text", data: "b" },
    ]);
    expect(h.fitViewport).toHaveBeenCalledWith(geometryLease, 100, 30);
    expect(h.sendInput.mock.invocationCallOrder[0]).toBeLessThan(
      h.fitViewport.mock.invocationCallOrder[0]!,
    );
    expect(h.fitViewport.mock.invocationCallOrder[0]).toBeLessThan(
      h.sendInput.mock.invocationCallOrder[1]!,
    );
    expect(socket.framesOfType("input-ack").map((frame) => frame.seq)).toEqual([1, 2]);
    expect(socket.framesOfType("viewport-ack")[0]?.outcome).toBe("ok");
    expect(socket.closed).toBeNull();
  });

  it("holds a frame the runtime refused because ownership became pending, and sends it after the read", async () => {
    const h = harness();
    const { socket } = await connect(h, { viewerMode: "interactive", semanticDelivery: true });
    const state = ownership(h, false);
    h.sendInput.mockImplementationOnce(() => {
      state.pending = true;
      throw new SessionRuntimeControllerLeaseError("controller-conflict", PENDING);
    });
    socket.message({ type: "input", kind: "key", pane: "pane.editor", seq: 1, data: "Enter" });
    await settled();
    expect(socket.closed).toBeNull();
    expect(socket.framesOfType("input-ack")).toHaveLength(0);
    state.settle();
    await vi.waitFor(() => expect(socket.framesOfType("input-ack")).toHaveLength(1));
    expect(h.sendInput).toHaveBeenCalledTimes(2);
    expect(socket.closed).toBeNull();
  });

  it("grants an authority request after the read instead of rejecting it", async () => {
    // Soak, 14 Nov: after a churn the app's next two streams were refused input
    // authority and never became ready; the terminal was back after 19 s.
    const h = harness();
    const { socket } = await connect(h, { viewerMode: "interactive", semanticDelivery: true });
    const state = ownership(h, true);
    const grant = h.requestAuthority.getMockImplementation()!;
    h.requestAuthority.mockImplementation((authority) => {
      if (state.pending)
        throw new SessionRuntimeControllerLeaseError("controller-conflict", PENDING);
      return grant(authority);
    });
    socket.message({
      type: "authority-request",
      generation: INSTANCE,
      requestId: "00000000-0000-4000-8000-000000000094",
      authority: "input",
    });
    await settled();
    expect(socket.framesOfType("authority-receipt")).toHaveLength(0);
    expect(socket.closed).toBeNull();
    state.settle();
    await vi.waitFor(() =>
      expect(socket.framesOfType("authority-receipt")).toEqual([
        expect.objectContaining({ authority: "input", status: "granted" }),
      ]),
    );
    expect(socket.closed).toBeNull();
  });

  it.each(["at once", "after the ownership read"])(
    "ends only this stream when a message fails %s (#1170)",
    async (when) => {
      let broken = true;
      const h = harness({
        onPresence: () => {
          if (broken) throw new Error("the runtime is gone");
        },
      });
      const { socket } = await connect(h, { viewerMode: "interactive", semanticDelivery: true });
      const other = await connect(h, { viewerMode: "interactive", semanticDelivery: true });
      const presence = { type: "presence", generation: INSTANCE, state: "foreground" };
      const state = ownership(h, when !== "at once");
      // Input waits for the read, and the presence after it for the input.
      if (state.pending)
        socket.message({ type: "input", kind: "text", pane: "pane.editor", seq: 1, data: "a" });
      socket.message(presence);
      if (state.pending) {
        expect(socket.closed).toBeNull();
        state.settle();
      }
      await vi.waitFor(() =>
        expect(socket.closed).toEqual({ code: 1011, reason: "stream-unavailable" }),
      );
      broken = false;
      other.socket.message(presence);
      await settled();
      expect(other.socket.closed).toBeNull();
    },
  );

  it("ends a quiet stream when the daemon drops its session (#1170)", async () => {
    const drops: ((cause: "renamed" | "gone") => void)[] = [];
    const h = harness({ onSessionDropped: (drop) => drops.push(drop) });
    const { socket } = await connect(h, { viewerMode: "interactive", semanticDelivery: true });
    const gone = await connect(h, { viewerMode: "interactive", semanticDelivery: true });
    for (const drop of drops) drop("gone");
    // The panes of a closed session end its stream first, and say why.
    expect(socket.closed).toBeNull();
    gone.socket.close(1000, "panes-closed");
    h.scheduler.runDue();
    expect(socket.closed).toEqual({ code: 1011, reason: "stream-unavailable" });
    expect(gone.socket.closed).toEqual({ code: 1000, reason: "panes-closed" });

    // Renamed: at once, before its panes could say they closed.
    const renamed = await connect(h, { viewerMode: "interactive", semanticDelivery: true });
    drops.at(-1)!("renamed");
    expect(renamed.socket.closed).toEqual({ code: 1011, reason: "stream-unavailable" });
  });

  it("answers a rename sent over the stream before it closes that stream (#1170)", async () => {
    const drops: ((cause: "renamed" | "gone") => void)[] = [];
    const h = harness({ onSessionDropped: (drop) => drops.push(drop) });
    const { socket } = await connect(h, {
      viewerMode: "interactive",
      semanticDelivery: true,
    });
    let applied!: () => void;
    h.submitIntent.mockReturnValueOnce(new Promise<void>((resolve) => (applied = resolve)));
    socket.message({
      type: "semantic-intent",
      operationId: "00000000-0000-4000-8000-000000001170",
      intent: {
        verb: "workspace.rename",
        workspaceName: "workspace.alpha",
        scope: "session",
        name: "new",
      },
    });
    await vi.waitFor(() => expect(h.submitIntent).toHaveBeenCalledOnce());
    // tmux tells the daemon before the command has returned.
    drops[0]!("renamed");
    h.scheduler.runDue();
    expect(socket.closed).toBeNull();
    applied();
    await vi.waitFor(() =>
      expect(socket.closed).toEqual({ code: 1011, reason: "stream-unavailable" }),
    );
    expect(socket.framesOfType("semantic-intent-ack")).toMatchObject([
      { outcome: { status: "applied" } },
    ]);
  });

  it("does not let a release overtake a held request (review of #394, P1)", async () => {
    const h = harness();
    const { socket } = await connect(h, { viewerMode: "interactive", semanticDelivery: true });
    const state = ownership(h, true);
    const grant = h.requestAuthority.getMockImplementation()!;
    h.requestAuthority.mockImplementation((authority) => {
      if (state.pending)
        throw new SessionRuntimeControllerLeaseError("controller-conflict", PENDING);
      return grant(authority);
    });
    socket.message({
      type: "authority-request",
      generation: INSTANCE,
      requestId: "00000000-0000-4000-8000-000000000094",
      authority: "geometry",
    });
    socket.message({
      type: "authority-release",
      generation: INSTANCE,
      requestId: "00000000-0000-4000-8000-000000000093",
      authority: "geometry",
    });
    await settled();
    expect(socket.framesOfType("authority-receipt")).toHaveLength(0);
    state.settle();
    await vi.waitFor(() => expect(socket.framesOfType("authority-receipt")).toHaveLength(2));
    expect(socket.framesOfType("authority-receipt").map((frame) => frame.status)).toEqual([
      "granted",
      "released",
    ]);
    // Released last: a viewport now is refused (input-rejected), as without geometry.
    socket.message({ type: "viewport", seq: 1, cols: 90, rows: 30, authorityLease: geometryLease });
    expect(h.fitViewport).not.toHaveBeenCalled();
  });

  it("holds at most 256 frames, delivers them in order, and closes on the 257th", async () => {
    for (const count of [256, 257]) {
      const h = harness({ maxInputFramesPerWindow: 1000 });
      const { socket } = await connect(h, { viewerMode: "interactive", semanticDelivery: true });
      const state = ownership(h, true);
      for (let seq = 1; seq <= count; seq += 1)
        socket.message({ type: "input", kind: "text", pane: "pane.editor", seq, data: "a" });
      await settled();
      if (count === 257) {
        await vi.waitFor(() => expect(socket.closed?.code).toBe(1011));
        expect(h.sendInput).not.toHaveBeenCalled();
        continue;
      }
      expect(socket.closed).toBeNull();
      state.settle();
      await vi.waitFor(() => expect(socket.framesOfType("input-ack")).toHaveLength(256));
      expect(socket.framesOfType("input-ack").map((frame) => frame.seq)).toEqual(
        Array.from({ length: 256 }, (_, index) => index + 1),
      );
      expect(socket.closed).toBeNull();
    }
  });

  it("checks a held frame again after the read: a conflict found then closes, with no ack", async () => {
    const h = harness();
    const { socket } = await connect(h, { viewerMode: "interactive", semanticDelivery: true });
    const state = ownership(h, true);
    let conflict = false;
    h.sendInput.mockImplementation(() => {
      if (state.pending)
        throw new SessionRuntimeControllerLeaseError("controller-conflict", PENDING);
      if (conflict)
        throw new SessionRuntimeControllerLeaseError(
          "controller-conflict",
          "Linked windows across registered sessions are unsupported.",
        );
    });
    socket.message({ type: "input", kind: "text", pane: "pane.editor", seq: 1, data: "a" });
    await settled();
    conflict = true;
    state.settle();
    await vi.waitFor(() => expect(socket.closed?.code).toBe(1011));
    expect(socket.framesOfType("input-ack")).toHaveLength(0);
  });

  it("holds a viewport the runtime refused because ownership became pending", async () => {
    const h = harness();
    const { socket } = await connect(h, { viewerMode: "interactive", semanticDelivery: true });
    const state = ownership(h, false);
    h.fitViewport.mockImplementationOnce(() => {
      state.pending = true;
      throw new SessionRuntimeControllerLeaseError("controller-conflict", PENDING);
    });
    socket.message({
      type: "viewport",
      seq: 1,
      cols: 100,
      rows: 30,
      authorityLease: geometryLease,
    });
    await settled();
    expect(socket.closed).toBeNull();
    expect(socket.framesOfType("viewport-ack")).toHaveLength(0);
    state.settle();
    await vi.waitFor(() => expect(socket.framesOfType("viewport-ack")).toHaveLength(1));
    expect(socket.framesOfType("viewport-ack")[0]?.outcome).toBe("ok");
    expect(h.fitViewport).toHaveBeenCalledTimes(2);
  });

  it("holds an authority request the runtime refused because ownership became pending", async () => {
    const h = harness();
    const { socket } = await connect(h, { viewerMode: "interactive", semanticDelivery: true });
    const state = ownership(h, false);
    h.requestAuthority.mockImplementationOnce(() => {
      state.pending = true;
      throw new SessionRuntimeControllerLeaseError("controller-conflict", PENDING);
    });
    socket.message({
      type: "authority-request",
      generation: INSTANCE,
      requestId: "00000000-0000-4000-8000-000000000094",
      authority: "input",
    });
    await settled();
    expect(socket.framesOfType("authority-receipt")).toHaveLength(0);
    state.settle();
    await vi.waitFor(() =>
      expect(socket.framesOfType("authority-receipt")).toEqual([
        expect.objectContaining({ authority: "input", status: "granted" }),
      ]),
    );
    expect(h.requestAuthority).toHaveBeenCalledTimes(2);
  });

  it("closes as before when ownership is not read again in time", async () => {
    const h = harness({ ownershipWaitMs: 40 });
    const { socket } = await connect(h, { viewerMode: "interactive", semanticDelivery: true });
    ownership(h, true);
    socket.message({ type: "input", kind: "text", pane: "pane.editor", seq: 1, data: "a" });
    await vi.waitFor(() => expect(socket.closed?.code).toBe(1011));
    expect(h.sendInput).not.toHaveBeenCalled();
  });

  it("still closes for a refusal that is not a pending read", async () => {
    const h = harness();
    const { socket } = await connect(h, { viewerMode: "interactive", semanticDelivery: true });
    ownership(h, false);
    h.sendInput.mockImplementationOnce(() => {
      throw new SessionRuntimeControllerLeaseError(
        "controller-conflict",
        "Linked windows across registered sessions are unsupported.",
      );
    });
    socket.message({ type: "input", kind: "text", pane: "pane.editor", seq: 1, data: "a" });
    await vi.waitFor(() => expect(socket.closed?.code).toBe(1011));
  });
});

describe("input fenced to a pane lifetime that has ended", () => {
  // The control client exited (source restarted) while the user typed: the
  // pane's owner was gone, a key carrying the old lifetime closed the stream
  // with 1011 "Input target lifetime unavailable" (soak x723j; harness 3/3).
  // The fence means "do not deliver to another lifetime": the key is not
  // delivered and not acknowledged, and the pane's own delivery tells the
  // client its lifetime ended. The stream stays.
  it("is not delivered, not acknowledged, and does not close the stream", async () => {
    const h = harness();
    const { socket } = await connect(h, {
      viewerMode: "interactive",
      semanticDelivery: true,
      protocolVersions: [1, 105],
    });
    const expectedLifetime = { generation: INSTANCE, incarnation: `${INSTANCE}:0` };
    h.sendInput.mockImplementationOnce(() => {
      throw new SessionRuntimeInputLifetimeEndedError("Input target lifetime unavailable");
    });
    socket.message({
      type: "input",
      kind: "text",
      pane: "pane.editor",
      seq: 1,
      data: "a",
      expectedLifetime,
    });
    await settled();
    expect(socket.closed).toBeNull();
    expect(socket.framesOfType("input-ack")).toHaveLength(0);
    socket.message({
      type: "input",
      kind: "text",
      pane: "pane.editor",
      seq: 2,
      data: "b",
      expectedLifetime,
    });
    expect(socket.framesOfType("input-ack").map((frame) => frame.seq)).toEqual([2]);
    expect(socket.closed).toBeNull();
  });

  it("still closes for any other failure of the input", async () => {
    const h = harness();
    const { socket } = await connect(h, {
      viewerMode: "interactive",
      semanticDelivery: true,
      protocolVersions: [1, 105],
    });
    h.sendInput.mockImplementationOnce(() => {
      throw new Error("Causal-cell capacity exhausted");
    });
    socket.message({
      type: "input",
      kind: "text",
      pane: "pane.editor",
      seq: 1,
      data: "a",
      expectedLifetime: { generation: INSTANCE, incarnation: `${INSTANCE}:0` },
    });
    await vi.waitFor(() => expect(socket.closed?.code).toBe(1011));
  });
});

describe("redemption carried by the upgrade request (attach-rtt)", () => {
  async function reserve(h: ReturnType<typeof harness>) {
    const requestId = freshRequestId();
    const descriptor = await h.coordinator.issue(
      {
        protocolVersion: PANE_STREAM_PROTOCOL_VERSION,
        workspaceName: "workspace.alpha",
        panes: ["pane.editor", "pane.shell"],
        viewerMode: "read-only",
      },
      {
        requestId,
        projectIdentity: "workspace.alpha",
        sessionName: SESSION,
        rendererOrigin: ORIGIN,
        hostClientId: `test-host:${requestId}`,
      },
    );
    const decision = h.coordinator.reserveUpgrade({
      path: PANE_STREAM_REDEEM_PATH,
      protocols: [PANE_STREAM_WEBSOCKET_SUBPROTOCOL],
      origin: ORIGIN,
    });
    if (!decision.accepted) throw new Error(`upgrade rejected: ${decision.code}`);
    const socket = new FakeSocket();
    decision.admission.bind(socket);
    const frame = {
      type: "redeem",
      protocolVersion: PANE_STREAM_PROTOCOL_VERSION,
      ticket: descriptor.redemptionTicket,
      requestId,
      daemonInstanceId: INSTANCE,
    };
    return { socket, admission: decision.admission, frame };
  }

  it("streams with no frame on the socket", async () => {
    const h = harness();
    const { socket, admission, frame } = await reserve(h);
    admission.redeemFromUpgrade(Buffer.from(JSON.stringify(frame)));
    await vi.waitFor(() =>
      expect({ ready: socket.framesOfType("ready").length, closed: socket.closed }).toEqual({
        ready: 1,
        closed: null,
      }),
    );
  });

  it("closes a socket that also sends the frame: one ticket, one redemption", async () => {
    const h = harness();
    const { socket, admission, frame } = await reserve(h);
    admission.redeemFromUpgrade(Buffer.from(JSON.stringify(frame)));
    socket.message(frame);
    await vi.waitFor(() => expect(socket.closed?.code).toBe(1008));
    expect(socket.framesOfType("ready")).toHaveLength(0);
  });

  it("refuses a malformed carried frame like a malformed first message", async () => {
    const h = harness();
    const { socket, admission } = await reserve(h);
    admission.redeemFromUpgrade(Buffer.from("{not json"));
    await vi.waitFor(() => expect(socket.closed?.code).toBe(1008));
    expect(socket.framesOfType("ready")).toHaveLength(0);
  });
});

describe("capability 126: pane states at open and the buffer-pressure ladder (#975)", () => {
  function manyPaneHarness(onScreen: (pane: string) => boolean = () => true) {
    const opened: Array<{
      pane: string;
      args: number;
      visibility: string | undefined;
      manyPane: boolean | undefined;
    }> = [];
    const pressure: string[] = [];
    const visibilities: string[] = [];
    const h = harness({
      maxSocketBufferedBytes: 100_000,
      openTerminalDelivery: async (pane, _offer, onMessage, _workspace, ...rest) => {
        const options = rest[0] as { initialVisibility?: string; manyPane?: boolean } | undefined;
        opened.push({
          pane,
          args: 4 + rest.length,
          visibility: options?.initialVisibility,
          manyPane: options?.manyPane,
        });
        h.deliveryListeners.set(pane, onMessage as (message: never) => void);
        return {
          negotiation: {
            accepted: true as const,
            negotiated: {
              protocolVersion: 1 as const,
              encoding: "semantic-v1" as const,
              richPlacements: false,
              generation: INSTANCE,
              deliveryNonce: "00000000-0000-4000-8000-000000000098",
            },
          },
          ack: () => undefined,
          nack: () => undefined,
          setVisibility: (visibility) => {
            visibilities.push(`${pane}:${visibility}`);
          },
          pressure: (level) => {
            if (pane === "pane.editor") pressure.push(level);
          },
          onScreen: () => onScreen(pane),
          close: async () => undefined,
        };
      },
    });
    return { h, opened, pressure, visibilities };
  }
  const chunk = (h: ReturnType<typeof harness>, pane: string, bytes: number) =>
    void h.deliveryListeners.get(pane)!({
      type: "terminal.delivery.chunk",
      transactionId: "00000000-0000-4000-8000-000000000097",
      index: 0,
      bytes: new Uint8Array(bytes),
    } as never);

  it("opens the lease's visible panes visible and every other pane as a status pane", async () => {
    const { h, opened } = manyPaneHarness();
    await connect(h, {
      semanticDelivery: true,
      protocolVersions: [1, 126],
      manyPane: { visible: ["pane.editor"], warm: [] },
    });
    await vi.waitFor(() => expect(opened).toHaveLength(2));
    expect(Object.fromEntries(opened.map((open) => [open.pane, open.visibility]))).toEqual({
      "pane.editor": "visible",
      "pane.shell": "hidden",
    });
    // The hub applies 126 exactly when this stream does (review round 1).
    expect(opened.map((open) => open.manyPane)).toEqual([true, true]);
  });

  it("opens every pane as today, with no options, without a 126 lease", async () => {
    const { h, opened } = manyPaneHarness();
    await connect(h, { semanticDelivery: true });
    await vi.waitFor(() => expect(opened).toHaveLength(2));
    expect(opened.map((open) => open.args)).toEqual([4, 4]);
  });

  it("opens every pane as today, with no options, when 126 is offered without a selection", async () => {
    const { h, opened } = manyPaneHarness();
    await connect(h, { semanticDelivery: true, protocolVersions: [1, 126] });
    await vi.waitFor(() => expect(opened).toHaveLength(2));
    expect(opened.map((open) => open.args)).toEqual([4, 4]);
  });

  it("pauses then demotes warm panes as the buffer grows, and closes only when visible bytes alone pass the ceiling", async () => {
    const { h, pressure } = manyPaneHarness((pane) => pane === "pane.editor");
    const { socket } = await connect(h, {
      semanticDelivery: true,
      protocolVersions: [1, 126],
      manyPane: { visible: ["pane.editor"], warm: ["pane.shell"] },
    });
    await vi.waitFor(() => expect(h.deliveryListeners.size).toBe(2));
    // Chunks travel as base64 JSON: 4/3 of their bytes on the socket. The
    // ceiling is 100 kB, so warm panes pause past 25 kB and demote past 50 kB.
    chunk(h, "pane.shell", 17_000);
    h.scheduler.runDue();
    expect(socket.bufferedAmount).toBeLessThan(25_000);
    expect(pressure).toEqual([]);
    chunk(h, "pane.shell", 1_500);
    h.scheduler.runDue();
    expect(socket.bufferedAmount).toBeGreaterThan(25_000);
    expect(socket.bufferedAmount).toBeLessThan(30_000);
    expect(pressure).toEqual(["pause-warm"]);
    chunk(h, "pane.shell", 13_000);
    h.scheduler.runDue();
    expect(socket.bufferedAmount).toBeGreaterThan(40_000);
    expect(socket.bufferedAmount).toBeLessThan(50_000);
    expect(pressure).toEqual(["pause-warm"]);
    chunk(h, "pane.shell", 6_000);
    h.scheduler.runDue();
    expect(socket.bufferedAmount).toBeGreaterThan(50_000);
    expect(socket.bufferedAmount).toBeLessThan(55_000);
    expect(pressure).toEqual(["pause-warm", "demote-warm"]);
    chunk(h, "pane.shell", 50_000);
    h.scheduler.runDue();
    expect(socket.bufferedAmount).toBeGreaterThan(100_000);
    expect(socket.closed).toBeNull();
    chunk(h, "pane.editor", 101_000);
    h.scheduler.runDue();
    expect(socket.closed).toEqual({ code: 1013, reason: "output-backpressure" });
  });

  const showShell = (socket: { message(frame: unknown): void }) =>
    socket.message({
      type: "terminal-delivery-visibility",
      workspaceName: "workspace.alpha",
      pane: "pane.shell",
      generation: INSTANCE,
      // A status pane has had no seed: the app has no incarnation for it yet.
      incarnation: INSTANCE,
      deliveryNonce: "00000000-0000-4000-8000-000000000098",
      visibility: "visible",
    });

  it("lets the app make a status pane visible before it has had any seed", async () => {
    const { h, visibilities } = manyPaneHarness();
    const { socket } = await connect(h, {
      semanticDelivery: true,
      protocolVersions: [1, 126],
      manyPane: { visible: ["pane.editor"], warm: [] },
    });
    await vi.waitFor(() => expect(socket.framesOfType("terminal-delivery-ready")).toHaveLength(2));
    showShell(socket);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(socket.closed).toBeNull();
    expect(visibilities).toEqual(["pane.shell:visible"]);
  });

  it("keeps today's check without a 126 lease: a frame for an unseeded pane is a protocol error", async () => {
    const { h, visibilities } = manyPaneHarness();
    const { socket } = await connect(h, { semanticDelivery: true });
    await vi.waitFor(() => expect(socket.framesOfType("terminal-delivery-ready")).toHaveLength(2));
    showShell(socket);
    expect(socket.closed).toEqual({ code: 1008, reason: "protocol-error" });
    expect(visibilities).toEqual([]);
  });

  it("closes past the ceiling whatever the pane without a 126 lease", async () => {
    const { h, pressure } = manyPaneHarness((pane) => pane === "pane.editor");
    const { socket } = await connect(h, { semanticDelivery: true });
    await vi.waitFor(() => expect(h.deliveryListeners.size).toBe(2));
    chunk(h, "pane.shell", 110_000);
    h.scheduler.runDue();
    expect(socket.closed).toEqual({ code: 1013, reason: "output-backpressure" });
    expect(pressure).toEqual([]);
  });

  describe("a pane's wanted visibility across a fault and its reopen (#976 with #975)", () => {
    function reopenHarness() {
      const opened: Array<{ pane: string; visibility: string | undefined; nonce: string }> = [];
      const told: string[] = [];
      let count = 0;
      const h = harness({
        paneReopenDelaysMs: [1],
        openTerminalDelivery: async (pane, _offer, onMessage, _workspace, ...rest) => {
          const options = rest[0] as { initialVisibility?: string } | undefined;
          const nonce = `00000000-0000-4000-8000-${String(++count).padStart(12, "0")}`;
          opened.push({ pane, visibility: options?.initialVisibility, nonce });
          h.deliveryListeners.set(pane, onMessage as (message: never) => void);
          return {
            negotiation: {
              accepted: true as const,
              negotiated: {
                protocolVersion: 1 as const,
                encoding: "semantic-v1" as const,
                richPlacements: false,
                generation: INSTANCE,
                deliveryNonce: nonce,
              },
            },
            ack: () => undefined,
            nack: () => undefined,
            setVisibility: (state) => {
              told.push(`${nonce}:${state}`);
            },
            close: async () => undefined,
          };
        },
      });
      const nonceOf = (pane: string) => opened.filter((open) => open.pane === pane).at(-1)!.nonce;
      return { h, opened, told, nonceOf };
    }
    const tooLarge = {
      type: "terminal.delivery.fault",
      reason: "state-too-large",
      message: "Terminal source exceeded the pending update budget; reopen for a fresh snapshot",
    };
    const visibility = (pane: string, nonce: string, state: string) => ({
      type: "terminal-delivery-visibility",
      workspaceName: "workspace.alpha",
      pane,
      generation: INSTANCE,
      incarnation: INSTANCE,
      deliveryNonce: nonce,
      visibility: state,
    });

    it.each([
      {
        name: "a status pane shown while it is faulted",
        pane: "pane.shell",
        wanted: "visible",
        during: true,
      },
      {
        name: "a visible pane hidden while it is faulted",
        pane: "pane.editor",
        wanted: "hidden",
        during: true,
      },
      {
        name: "a status pane shown before it faults",
        pane: "pane.shell",
        wanted: "visible",
        during: false,
      },
    ])("reopens $name in the state the app last asked for", async ({ pane, wanted, during }) => {
      const { h, opened, nonceOf } = reopenHarness();
      const { socket } = await connect(h, {
        semanticDelivery: true,
        protocolVersions: [1, 126],
        manyPane: { visible: ["pane.editor"], warm: [] },
      });
      await vi.waitFor(() =>
        expect(socket.framesOfType("terminal-delivery-ready")).toHaveLength(2),
      );
      const old = nonceOf(pane);
      if (!during) socket.message(visibility(pane, old, wanted));
      h.deliveryListeners.get(pane)!({ ...tooLarge, deliveryNonce: old } as never);
      // The app has not seen the new delivery yet: it names the old one.
      if (during) socket.message(visibility(pane, old, wanted));
      await vi.waitFor(() => expect(opened.filter((open) => open.pane === pane)).toHaveLength(2));
      expect(opened.filter((open) => open.pane === pane).map((open) => open.visibility)).toEqual([
        wanted === "visible" ? "hidden" : "visible",
        wanted,
      ]);
      expect(socket.closed).toBeNull();
      socket.close();
    });

    it("hands a wish that names the old delivery to a pane that has already reopened", async () => {
      const { h, opened, told, nonceOf } = reopenHarness();
      const { socket } = await connect(h, {
        semanticDelivery: true,
        protocolVersions: [1, 126],
        manyPane: { visible: ["pane.editor"], warm: [] },
      });
      await vi.waitFor(() =>
        expect(socket.framesOfType("terminal-delivery-ready")).toHaveLength(2),
      );
      const old = nonceOf("pane.shell");
      h.deliveryListeners.get("pane.shell")!({ ...tooLarge, deliveryNonce: old } as never);
      await vi.waitFor(() =>
        expect(opened.filter((open) => open.pane === "pane.shell")).toHaveLength(2),
      );
      socket.message(visibility("pane.shell", old, "visible"));
      expect(told).toEqual([`${nonceOf("pane.shell")}:visible`]);
      expect(socket.closed).toBeNull();
      socket.close();
    });

    it("still fails with a protocol error for a visibility frame naming a nonce it never issued", async () => {
      const { h, opened, told } = reopenHarness();
      const { socket } = await connect(h, {
        semanticDelivery: true,
        protocolVersions: [1, 126],
        manyPane: { visible: ["pane.editor"], warm: [] },
      });
      await vi.waitFor(() =>
        expect(socket.framesOfType("terminal-delivery-ready")).toHaveLength(2),
      );
      // The pane has a retired nonce, so only a nonce of its own may pass quietly.
      const old = opened.filter((open) => open.pane === "pane.shell").at(-1)!.nonce;
      h.deliveryListeners.get("pane.shell")!({ ...tooLarge, deliveryNonce: old } as never);
      await vi.waitFor(() =>
        expect(opened.filter((open) => open.pane === "pane.shell")).toHaveLength(2),
      );
      socket.message(visibility("pane.shell", randomUUID(), "visible"));
      await vi.waitFor(() => expect(socket.closed?.reason).toBe("protocol-error"));
      expect(told).toEqual([]);
      expect(opened.filter((open) => open.pane === "pane.shell")).toHaveLength(2);
    });
  });
});

describe("#978: the resume cursor from the issue body to the ready frame", () => {
  const cursor = {
    pane: "pane.editor",
    deliveryNonce: "00000000-0000-4000-8000-000000000011",
    incarnation: "owner:0",
    revision: 7,
    hash: "0123456789abcdef",
  };
  function resumeHarness() {
    const opened: Array<{ pane: string; resume: unknown }> = [];
    const h = harness({
      openTerminalDelivery: async (pane, _offer, onMessage, _workspace, ...rest) => {
        const options = rest[0] as { resume?: { revision: number; hash: string } } | undefined;
        opened.push({ pane, resume: options?.resume });
        h.deliveryListeners.set(pane, onMessage as (message: never) => void);
        return {
          negotiation: {
            accepted: true as const,
            negotiated: {
              protocolVersion: 1 as const,
              encoding: "semantic-v1" as const,
              richPlacements: false,
              generation: INSTANCE,
              deliveryNonce: "00000000-0000-4000-8000-000000000098",
            },
          },
          // The hub accepts every cursor it is handed here.
          ...(options?.resume
            ? { resumed: { revision: options.resume.revision, hash: options.resume.hash } }
            : {}),
          ack: () => undefined,
          nack: () => undefined,
          setVisibility: () => undefined,
          close: async () => undefined,
        };
      },
    });
    return { h, opened };
  }

  it("hands each pane only its own cursor and says resumed only on that pane's ready frame", async () => {
    const { h, opened } = resumeHarness();
    const { socket } = await connect(h, {
      semanticDelivery: true,
      protocolVersions: [1, 126],
      manyPane: { visible: ["pane.editor", "pane.shell"], warm: [], resume: [cursor] },
    });
    await vi.waitFor(() => expect(socket.framesOfType("terminal-delivery-ready")).toHaveLength(2));
    const { deliveryNonce, incarnation, revision, hash } = cursor;
    expect(Object.fromEntries(opened.map((open) => [open.pane, open.resume]))).toEqual({
      "pane.editor": { deliveryNonce, incarnation, revision, hash },
      "pane.shell": undefined,
    });
    const ready = Object.fromEntries(
      socket.framesOfType("terminal-delivery-ready").map((frame) => [frame.pane, frame.resumed]),
    );
    expect(ready).toEqual({
      "pane.editor": { revision: 7, hash: cursor.hash },
      "pane.shell": undefined,
    });
  });

  it("sends no resumed field when the hub did not accept the cursor", async () => {
    const { h } = resumeHarness();
    const { socket } = await connect(h, {
      semanticDelivery: true,
      protocolVersions: [1, 126],
      manyPane: { visible: ["pane.editor", "pane.shell"], warm: [] },
    });
    await vi.waitFor(() => expect(socket.framesOfType("terminal-delivery-ready")).toHaveLength(2));
    for (const frame of socket.framesOfType("terminal-delivery-ready"))
      expect(frame).not.toHaveProperty("resumed");
  });
});
