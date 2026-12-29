import { randomUUID } from "node:crypto";
import { setTimeout as waitForPublication } from "node:timers/promises";
import {
  WindowSplitResizeTargetSchemaZ,
  type WindowLinkTarget,
  type WindowSplitLayoutResource,
  type WindowSplitResizeTarget,
} from "@tmux-ide/contracts";
import type {
  createGuardedNativeSplitResize,
  GuardedNativeSplitResizeResult,
} from "../../lib/guarded-native-split-resize.ts";
import { WindowSplitAuthority, WindowSplitLayoutUnavailable } from "./window-split-authority.ts";
import { resizeStockSplit, type StockSplitResizeResult } from "../protocol/stock-split-resize.ts";
import { SharedWindowIndex } from "./shared-window-index.ts";
import { RegisteredWindowGuard, type RegisteredWindowReader } from "./registered-window-guard.ts";
import type { OwnedViewerAdapter } from "./owned-viewer-adapter.ts";
import { accessSync, constants, realpathSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import { resolveTmuxExecutable, tmuxClientEnvironment } from "../../lib/tmux-client-execution.ts";
import {
  captureUnixSocketIdentity,
  revalidateUnixSocketIdentity,
} from "../../lib/unix-socket-authority.ts";
import { execFile } from "node:child_process";
/**
 * MirrorService — the daemon-side shared mirror layer (m43 card 1).
 *
 * One {@link SessionChannel} (one tmux control-mode client) per session with
 * at least one subscription, refcounted: the first subscriber spawns the
 * channel, the last one's departure disposes it (detach-client, drain, then
 * signals — never signals first). The public API speaks semantic pane ids
 * only; runtime `%N` addresses live and die inside the channel.
 *
 * Non-goals here (next cards): the wire/WS endpoint, renderers, leases and
 * ownership, PTY-path changes.
 */
import {
  MINIMUM_HISTORY_LIMIT,
  MirrorControlChannel,
  type MirrorChannelHandlers,
  type MirrorChannelIo,
  type MirrorOutputTiming,
} from "./control-channel.ts";
import type {
  MirrorLayoutAuthoritySnapshot,
  MirrorLayoutEvent,
  MirrorPaneEvent,
  MirrorSessionDescription,
} from "./events.ts";
import {
  SessionChannel,
  type MirrorFlowRecoveryObservation,
  type MirrorReseedReason,
  type SessionChannelOptions,
} from "./session-channel.ts";
import type { TextReads } from "./capture-hook.ts";
import { TmuxCellWidths } from "../cells/tmux-cell-widths.ts";
import type { TrustedMirrorSessionInventory } from "./trusted-inventory.ts";
import type { InputAction } from "../protocol/input-coalescer.ts";
import type { NativeGridReadResult } from "./native-grid-reader.ts";
import type { NativeHistoryRequest } from "./native-grid-capture.ts";
import {
  controlModeAuthorityKey,
  processControlModeOwnershipRegistry,
  type ControlModeOwnershipRegistry,
} from "./control-mode-ownership.ts";

export interface MirrorServiceOptions {
  /** Native server epoch for split observations; absent means unsupported. */
  splitLayoutEpoch?: () => string | null;
  /** Explicit split reads may prepare a supported observation owner once. */
  splitLayoutPrepare?: () => Promise<boolean>;
  /** Positively probe this native epoch before issuing handles; absent denies. */
  splitLayoutCapability?: (epoch: string) => boolean | Promise<boolean>;
  /** True only when the server positively lacks the native commands: a stock tmux. */
  splitLayoutStock?: () => Promise<boolean>;
  onSharedWindowConflict?: (session: string, conflicted: boolean) => void;
  /** #764 diagnostics: the registered-window guard's lifecycle and pushes. */
  onWindowOwnershipDiagnostic?: (phase: string, details?: Record<string, unknown>) => void;
  createOwnedViewerAdapter?: (session: string) => OwnedViewerAdapter | undefined;
  nativeServerIdentity?: import("../../lib/tmux-server-generation-runner.ts").NativeTmuxServerIdentity;
  resolveSocketPath?: () => string;
  /** `tmux -L <name>` for every channel — isolated servers in tests. */
  socketName?: string;
  /** `tmux -S <path>` for every channel — the daemon's socket authority. */
  socketPath?: string;
  /** Absolute tmux executable; defaults to `tmux` on PATH. */
  executable?: string;
  /** `tmux -f <file>` — tests pass /dev/null. */
  configFile?: string;
  pauseAfterSeconds?: number;
  /** Enable kitty graphics acknowledgements on attach (default: on unless TMUX_IDE_KITTY_GRAPHICS=0). */
  kittyGraphics?: boolean;
  /** Explicit capture tail override. Omitted preserves native retained history. */
  historyLines?: number;
  internalReadHookEmission?: SessionChannelOptions["internalReadHookEmission"];
  /** Test seam: replace the spawned control channel per session. */
  createIo?: (session: string, handlers: MirrorChannelHandlers) => MirrorChannelIo;
  generatePaneId?: () => string;
  generateWindowId?: () => string;
  /** Test seam; production uses the daemon-generation process registry. */
  controlModeOwnershipRegistry?: ControlModeOwnershipRegistry;
  /** Emitted only after an event-triggered list-clients proof of a native client. */
  onNativeClientActivity?: (session: string) => void;
  /** Proven native viewer presence; null preserves fallback while unknown. */
  onNativeClientPresence?: (session: string, present: boolean | null) => void;
  captureInputWrite?: (
    session: string,
    ...args: Parameters<NonNullable<SessionChannelOptions["captureInputWrite"]>>
  ) => ReturnType<NonNullable<SessionChannelOptions["captureInputWrite"]>>;
  onInputWrite?: (
    session: string,
    action: InputAction,
    startedAtMicros: number,
    endedAtMicros: number,
    pendingBeforeSend: number,
  ) => void;
  onInputAccepted?: (
    session: string,
    action: InputAction,
    acceptedAtMicros: number,
    ok: boolean,
  ) => void;
  onOutputObserved?: (
    session: string,
    semanticPaneId: string,
    ageMs: number | null,
    timing?: MirrorOutputTiming,
  ) => void;
  onFlowRecoveryObserved?: (session: string, observation: MirrorFlowRecoveryObservation) => void;
  /** Qualification-only clock; absent from production's disabled observer. */
  nowMicros?: () => number;
}

export interface MirrorSubscribeRequest {
  nativeBootstrap?: boolean;
  session: string;
  semanticPaneId: string;
  onEvent: (event: MirrorPaneEvent) => void;
  onLayout?: (event: MirrorLayoutEvent) => void;
}

export interface MirrorSubscription {
  /** Optional raw backing on this exact subscription; it carries no canonical revision. */
  captureNativeBacking?(): Promise<NativeGridReadResult>;
  /** Native metadata on this exact retained pane; null means unavailable. */
  readHistorySize?(): Promise<number | null>;
  /**
   * #873: read older native history rows. The answer is one `history` event on
   * this subscription, in stream order. False when nothing was sent (no
   * event follows).
   */
  requestNativeHistory?(request: NativeHistoryRequest): boolean;
  /**
   * Read tmux's current state with the newest `historyRows` history rows,
   * without pausing the pane. The answer is one `cut` event in stream order.
   * False when nothing was sent (no event follows).
   */
  requestStreamCut?(historyRows: number): boolean;
  readonly session: string;
  readonly semanticPaneId: string;
  /** Park delivery for this subscriber (offscreen freeze). Siblings and other
   *  subscribers of the same pane are untouched. */
  freeze(): void;
  /** Resume after a freeze: continue + a fresh atomic seed batch. */
  thaw(): void;
  /** Request one fresh atomic capture on this exact retained subscription. */
  reseed(reason: MirrorReseedReason): void;
  sendText(text: string): void;
  sendKey(key: string): void;
  close(): Promise<void>;
}

export interface MirrorLayoutSubscription {
  readonly session: string;
  close(): Promise<void>;
}

export interface MirrorAuthoritativeLayoutRequest {
  readonly expectedSemanticPaneIds: readonly string[];
  readonly expectedRuntimeSessionId: string;
  readonly onAuthority?: (snapshot: MirrorLayoutAuthoritySnapshot) => void;
}

export interface MirrorSessionRetention {
  readonly session: string;
  close(): Promise<void>;
}

interface ChannelEntry {
  splitAuthority?: WindowSplitAuthority;
  /** Set once this channel's split authority serves a stock tmux server. */
  stockSplitEpoch?: string;
  channel: SessionChannel;
  started: Promise<void>;
  refs: number;
  releaseAuthority: () => void;
  retired: boolean;
}

/** Backoff for re-reading registered windows after a failed read (#764). */
const OWNERSHIP_RETRY_MS = [100, 250, 500, 1_000] as const;

export class MirrorService {
  private readonly opts: MirrorServiceOptions;
  private readonly channels = new Map<string, ChannelEntry>();
  /** #1157: the width of characters as this service's tmux server counts them. */
  readonly cellWidths = new TmuxCellWidths();
  private readonly textReads = new Map<string, TextReads>();
  private readonly sharedWindows = new SharedWindowIndex<SessionChannel>();
  private readonly channelSessions = new Map<SessionChannel, string>();
  private registeredWindows: RegisteredWindowGuard | null = null;
  private readonly registeredConflicts = new Set<string>();

  setRegisteredWindowReader(reader: RegisteredWindowReader): {
    invalidate(): void;
    dispose(): void;
  } {
    this.registeredWindows?.dispose();
    const guard = new RegisteredWindowGuard(reader);
    this.registeredWindows = guard;
    this.invalidateRegisteredWindows();
    return {
      invalidate: () => {
        if (this.registeredWindows === guard) this.invalidateRegisteredWindows();
      },
      dispose: () => guard.dispose(),
    };
  }

  private invalidateRegisteredWindows(): void {
    this.opts.onWindowOwnershipDiagnostic?.("guard-invalidate", {
      wasPending: this.registeredWindows?.pending() ?? null,
    });
    this.registeredWindows?.invalidate();
    this.scheduleOwnershipVerify();
  }

  /**
   * Until a read proves ownership again, every retained session refuses input
   * and geometry. A workspace added or removed (another session created or
   * killed) invalidates without any channel resyncing, and nothing else read
   * again until the next stream was issued: the next keystroke closed the
   * stream. Read again at once (coalesced) while a channel is retained; a
   * failed read takes the #764 retry path.
   */
  private ownershipVerifyScheduled = false;
  private scheduleOwnershipVerify(): void {
    if (this.ownershipVerifyScheduled || this.disposed) return;
    this.ownershipVerifyScheduled = true;
    const timer = setTimeout(() => {
      this.ownershipVerifyScheduled = false;
      if (this.disposed || this.channelSessions.size === 0 || !this.registeredWindows?.pending())
        return;
      void this.verifyRegisteredWindows().catch(() => {});
    }, 0);
    timer.unref?.();
  }

  /**
   * #764: a failed re-read must not leave every session "being verified"
   * for good. Nothing else re-reads until the next operation, so retry with
   * a short bounded backoff while a channel is retained; success pushes
   * any conflict as usual.
   */
  private ownershipRetries = 0;
  private ownershipRetry: ReturnType<typeof setTimeout> | null = null;
  private retryRegisteredWindows(guard: RegisteredWindowGuard): void {
    if (this.ownershipRetry || this.disposed || guard !== this.registeredWindows) return;
    if (this.channelSessions.size === 0) return;
    const delay =
      OWNERSHIP_RETRY_MS[Math.min(this.ownershipRetries, OWNERSHIP_RETRY_MS.length - 1)]!;
    this.ownershipRetries += 1;
    this.ownershipRetry = setTimeout(() => {
      this.ownershipRetry = null;
      if (this.disposed || guard !== this.registeredWindows || !guard.pending()) return;
      void this.verifyRegisteredWindows().catch(() => {});
    }, delay);
    this.ownershipRetry.unref?.();
  }

  async verifyRegisteredWindows(): Promise<void> {
    const guard = this.registeredWindows;
    if (!guard) return;
    const diagnostic = this.opts.onWindowOwnershipDiagnostic;
    diagnostic?.("guard-verify-start", { pending: guard.pending() });
    try {
      await guard.verify();
    } catch (error) {
      const detail = (error as { detail?: unknown } | null)?.detail;
      diagnostic?.("guard-verify-failed", {
        reason: error instanceof Error ? error.message.slice(0, 200) : "unknown",
        // Which origin of the failure it was, when the thrower said so.
        ...(typeof detail === "string" ? { detail: detail.slice(0, 80) } : {}),
      });
      this.retryRegisteredWindows(guard);
      throw error;
    }
    this.ownershipRetries = 0;
    if (guard !== this.registeredWindows || this.disposed)
      throw new Error("Window ownership changed during discovery");
    const blocked: string[] = [];
    for (const [channel, session] of this.channelSessions) {
      if (guard.blocked(session)) {
        blocked.push(session);
        channel.setGeometryParticipation(false);
        if (!this.registeredConflicts.has(session)) {
          this.registeredConflicts.add(session);
          diagnostic?.("guard-conflict-push", { session });
          this.opts.onSharedWindowConflict?.(session, true);
        }
      } else if (this.registeredConflicts.delete(session)) {
        // The registered-window conflict cleared: report it like a shared-window
        // clear, so idle clients re-read the inventory (perf plan F13).
        this.opts.onSharedWindowConflict?.(session, false);
      }
    }
    diagnostic?.("guard-verify-ok", { blocked, channels: this.channelSessions.size });
  }
  private readonly pendingDisposals = new Set<Promise<void>>();
  private readonly drainingChannels = new Map<string, Promise<void>>();
  private readonly sessionExitListeners = new Set<(session: string) => void>();
  private readonly sessionRenamedListeners = new Set<(session: string) => void>();
  private readonly owner = Symbol("MirrorService control-mode owner");
  private disposed = false;

  constructor(opts: MirrorServiceOptions = {}) {
    this.opts = opts;
  }

  /** Enumerate a session's panes under semantic identity (spinning the
   *  channel up if needed; it is released again when no subscription holds it). */
  async describeSession(session: string): Promise<MirrorSessionDescription> {
    const entry = await this.acquire(session);
    try {
      return entry.channel.describe();
    } finally {
      this.release(session, entry);
    }
  }

  async describeSessionAuthority(
    session: string,
    expectedSemanticPaneIds?: readonly string[],
  ): Promise<{
    readonly description: MirrorSessionDescription;
    readonly runtimeSessionId: string;
  }> {
    const entry = await this.acquire(session);
    try {
      const identity = await entry.channel.attachedSessionIdentity();
      let description = entry.channel.describe();
      if (
        expectedSemanticPaneIds?.some(
          (id) => !description.panes.some((pane) => pane.semanticPaneId === id),
        )
      ) {
        // A mutation receipt and fresh catalog can precede debounced mirror
        // discovery. Join the verified native inventory before declaring a
        // requested pane absent; never substitute receipt IDs for tmux truth.
        await entry.channel.describeTrustedInventory(identity.runtimeSessionId, true);
        description = entry.channel.describe();
      }
      if (this.disposed || entry.retired || this.channels.get(session) !== entry)
        throw new Error("Mirror authority retired during description");
      return { description, runtimeSessionId: identity.runtimeSessionId };
    } finally {
      this.release(session, entry);
    }
  }

  /**
   * Daemon-private raw inventory from an already-retained channel. This seam
   * never creates or starts authority; a retirement race returns null.
   */
  async describeTrustedInventory(
    session: string,
    expectedRuntimeSessionId: string,
  ): Promise<TrustedMirrorSessionInventory | null> {
    const entry = this.channels.get(session);
    if (!entry || entry.retired) return null;
    await entry.started;
    if (this.channels.get(session) !== entry || entry.retired) return null;
    const inventory = await entry.channel.describeTrustedInventory(expectedRuntimeSessionId);
    if (this.channels.get(session) !== entry || entry.retired) return null;
    return inventory;
  }

  hasRetainedSession(session: string): boolean {
    const entry = this.channels.get(session);
    return entry !== undefined && !entry.retired;
  }

  /** At once, from the channel that is open for this name; null without one. */
  liveSessionId(session: string): ReturnType<SessionChannel["liveSessionId"]> {
    const entry = this.channels.get(session);
    return entry && !entry.retired ? entry.channel.liveSessionId() : null;
  }

  async retainedSessionIdentity(
    session: string,
  ): Promise<{ sessionName: string; runtimeSessionId: string } | null> {
    const entry = this.channels.get(session);
    if (!entry || entry.retired) return null;
    await entry.started;
    if (this.channels.get(session) !== entry || entry.retired) return null;
    const identity = await entry.channel.attachedSessionIdentity();
    if (this.channels.get(session) !== entry || entry.retired) return null;
    return identity;
  }

  /**
   * #872: a person asked to retry these panes now. Each one's next recovery
   * asks tmux even inside a hold after failed recoveries. A session without a
   * channel has no hold to lift.
   */
  liftRecoveryHolds(session: string, semanticPaneIds: readonly string[]): void {
    const entry = this.channels.get(session);
    if (!entry || entry.retired) return;
    for (const semanticPaneId of semanticPaneIds) entry.channel.liftRecoveryHold(semanticPaneId);
  }

  async subscribe(request: MirrorSubscribeRequest): Promise<MirrorSubscription> {
    const entry = await this.acquire(request.session);
    let handle;
    try {
      handle = entry.channel.subscribePane(
        request.semanticPaneId,
        request.onEvent,
        request.onLayout,
        request.nativeBootstrap,
      );
    } catch (cause) {
      this.release(request.session, entry);
      throw cause;
    }
    let closed = false;
    return {
      session: request.session,
      semanticPaneId: request.semanticPaneId,
      freeze: () => handle.freeze(),
      thaw: () => handle.thaw(),
      reseed: (reason) => handle.reseed(reason),
      readHistorySize: () => handle.readHistorySize(),
      requestNativeHistory: (historyRequest) => handle.requestNativeHistory(historyRequest),
      requestStreamCut: (historyRows) => handle.requestStreamCut(historyRows),
      captureNativeBacking: () => handle.captureNativeBacking(),
      sendText: (text) => {
        this.assertWindowOwnership(request.session);
        handle.sendText(text);
      },
      sendKey: (key) => {
        this.assertWindowOwnership(request.session);
        handle.sendKey(key);
      },
      close: async () => {
        if (closed) return;
        closed = true;
        handle.close();
        this.release(request.session, entry);
        await Promise.allSettled([...this.pendingDisposals]);
      },
    };
  }

  /** Retain one session channel for layout only; no pane feed or seed is created. */
  async subscribeLayout(
    session: string,
    onLayout: (event: MirrorLayoutEvent) => void,
    authority?: MirrorAuthoritativeLayoutRequest,
  ): Promise<MirrorLayoutSubscription> {
    const entry = await this.acquire(session);
    let handle;
    try {
      const identity = await entry.channel.attachedSessionIdentity();
      if (
        authority &&
        (authority.expectedRuntimeSessionId.length === 0 ||
          identity.runtimeSessionId !== authority.expectedRuntimeSessionId)
      ) {
        const error = new Error(`authoritative layout for ${session} changed topology`);
        error.name = "MirrorTopologyChangedError";
        throw error;
      }
      handle = await entry.channel.subscribeAuthoritativeLayout(
        onLayout,
        authority?.expectedSemanticPaneIds,
        authority?.onAuthority,
      );
      if (this.channels.get(session) !== entry || entry.retired) {
        handle.close();
        throw new Error(`mirror session ${session} retired during layout subscription`);
      }
    } catch (cause) {
      this.release(session, entry);
      throw cause;
    }
    let closed = false;
    return {
      session,
      close: async () => {
        if (closed) return;
        closed = true;
        handle.close();
        this.release(session, entry);
        await Promise.allSettled([...this.pendingDisposals]);
      },
    };
  }

  paneResizeTransport(session: string) {
    const entry = this.channels.get(session);
    if (!entry || entry.retired) throw new Error(`Mirror session ${session} is unavailable`);
    const run = entry.channel.paneResizeTransport();
    return (args: readonly string[]) => {
      if (entry.retired || this.channels.get(session) !== entry)
        return Promise.reject(new Error("Resize mirror session retired"));
      this.assertWindowOwnership(session);
      return run(args);
    };
  }

  /** Read existing canonical ownership only; never attach or retain a new channel. */
  async readWindowSplitLayout(
    session: string,
    target: WindowLinkTarget,
  ): Promise<WindowSplitLayoutResource> {
    const entry = this.channels.get(session);
    if (this.disposed || !entry || entry.retired) throw new WindowSplitLayoutUnavailable();
    await entry.started;
    if (this.disposed || entry.retired || this.channels.get(session) !== entry)
      throw new WindowSplitLayoutUnavailable();
    if (this.opts.splitLayoutPrepare) {
      let ready = false;
      try {
        ready = await this.opts.splitLayoutPrepare();
      } catch {
        /* Unavailable owner. */
      }
      if (!ready) {
        // Anything but a positive "no such command" stays a refusal.
        const stock = await this.#stockSplitServer();
        if (!stock || this.disposed || entry.retired || this.channels.get(session) !== entry)
          throw new WindowSplitLayoutUnavailable();
        return this.#readStockSplitLayout(entry, target);
      }
      if (this.disposed || entry.retired || this.channels.get(session) !== entry)
        throw new WindowSplitLayoutUnavailable();
    }
    if (entry.stockSplitEpoch) throw new WindowSplitLayoutUnavailable();
    const epoch = this.opts.splitLayoutEpoch?.();
    let supported = false;
    try {
      supported = Boolean(epoch && (await this.opts.splitLayoutCapability?.(epoch)));
    } catch {
      // Unsupported/retired servers never receive actionable split handles.
    }
    if (
      !supported ||
      this.disposed ||
      entry.retired ||
      this.channels.get(session) !== entry ||
      this.opts.splitLayoutEpoch?.() !== epoch
    )
      throw new WindowSplitLayoutUnavailable();
    entry.splitAuthority ??= new WindowSplitAuthority({
      describe: (window) => entry.channel.describeSplitLayout(window),
      serverEpoch: () => this.opts.splitLayoutEpoch?.() ?? null,
    });
    return entry.splitAuthority.read(target);
  }

  async #stockSplitServer(): Promise<boolean> {
    try {
      return (await this.opts.splitLayoutStock?.()) === true;
    } catch {
      return false;
    }
  }

  #readStockSplitLayout(entry: ChannelEntry, target: WindowLinkTarget): WindowSplitLayoutResource {
    if (entry.splitAuthority && !entry.stockSplitEpoch) throw new WindowSplitLayoutUnavailable();
    const epoch = (entry.stockSplitEpoch ??= randomUUID());
    entry.splitAuthority ??= new WindowSplitAuthority({
      describe: (window) => entry.channel.describeSplitLayout(window, true),
      serverEpoch: () => epoch,
      stock: true,
    });
    return entry.splitAuthority.read(target);
  }

  /** Resolve only issued handles, then revalidate immediately at native dispatch. */
  async resizeWindowSplit(
    session: string,
    target: WindowSplitResizeTarget,
    operationId: string,
    authorizeBeforeEffect: () => void,
    runNative: ReturnType<typeof createGuardedNativeSplitResize>,
  ): Promise<
    (GuardedNativeSplitResizeResult | StockSplitResizeResult) & {
      successor?: { resource: WindowSplitLayoutResource; splitId: string } | null;
    }
  > {
    const captured = WindowSplitResizeTargetSchemaZ.parse(target);
    const entry = this.channels.get(session);
    const current = () => {
      if (this.disposed || !entry || entry.retired || this.channels.get(session) !== entry)
        throw new WindowSplitLayoutUnavailable();
      if (!entry.splitAuthority) throw new WindowSplitLayoutUnavailable();
      return entry.splitAuthority;
    };
    current();
    await entry!.started;
    const resolved = current().resolve(captured);
    const successor = current().prepareSuccessor(captured);
    const authorize = () => {
      current().resolve(captured);
      authorizeBeforeEffect();
    };
    const result = entry!.stockSplitEpoch
      ? await resizeStockSplit(resolved.request, resolved.session.created, authorize, {
          readOptions: (windowId) => entry!.channel.stockSplitOptions(windowId),
          send: (command) => entry!.channel.stockSplitCommand(command),
        })
      : await runNative(resolved.request, {
          operationId,
          serverEpoch: resolved.serverEpoch,
          session: resolved.session,
          anchor: resolved.anchor,
          authorizeBeforeEffect: authorize,
        });
    if (result.status !== "applied") return result;
    // Native success is retained even if canonical publication is late or diverges.
    // This grace period observes only; it never retries a native mutation.
    const deadline = performance.now() + 100;
    for (;;) {
      try {
        current();
      } catch {
        return { ...result, successor: null };
      }
      const next = successor(result.layout);
      if (next !== undefined) return { ...result, successor: next };
      if (performance.now() >= deadline) return { ...result, successor: null };
      await waitForPublication(5);
    }
  }

  async executeWindowLinkAction(
    session: string,
    request: { action: "select" | "unlink"; target?: WindowLinkTarget; paneId?: string },
  ) {
    const entry = this.channels.get(session);
    if (!entry || entry.retired) throw new Error(`Mirror session ${session} is unavailable`);
    this.assertWindowOwnership(session);
    return entry.channel.executeWindowLinkAction(request);
  }

  /** Synchronous hot input on an already-retained SessionRuntime channel. */
  sendText(
    session: string,
    semanticPaneId: string,
    text: string,
    performanceTraceId?: string,
    isolated = false,
  ): void {
    const entry = this.channels.get(session);
    if (!entry || entry.retired) throw new Error(`Mirror session ${session} is unavailable`);
    this.assertWindowOwnership(session);
    entry.channel.sendText(semanticPaneId, text, performanceTraceId, isolated);
  }

  sendBytes(
    session: string,
    semanticPaneId: string,
    data: Uint8Array,
    performanceTraceId?: string,
  ): void {
    const entry = this.channels.get(session);
    if (!entry || entry.retired) throw new Error(`Mirror session ${session} is unavailable`);
    this.assertWindowOwnership(session);
    entry.channel.sendBytes(semanticPaneId, data, performanceTraceId);
  }

  sendKey(session: string, semanticPaneId: string, key: string, performanceTraceId?: string): void {
    const entry = this.channels.get(session);
    if (!entry || entry.retired) throw new Error(`Mirror session ${session} is unavailable`);
    this.assertWindowOwnership(session);
    entry.channel.sendKey(semanticPaneId, key, performanceTraceId);
  }

  private assertWindowOwnership(session: string): void {
    const message = this.windowOwnershipMessage(session);
    if (message) throw new Error(message);
  }

  /** Registered-window ownership is being read again; input waits for it. */
  windowOwnershipPending(): boolean {
    return this.registeredWindows?.pending() ?? false;
  }

  windowOwnershipMessage(session: string): string | null {
    if (this.registeredWindows?.pending())
      return "Window ownership is being verified. Retry after session discovery completes.";
    if (this.hasSharedWindowConflict(session))
      return "Linked windows across registered sessions are unsupported. Unlink the shared window before controlling this session.";
    return null;
  }

  hasSharedWindowConflict(session: string): boolean {
    const entry = this.channels.get(session);
    return (
      (this.registeredWindows?.blocked(session) ?? false) ||
      (!!entry && this.sharedWindows.conflicted(entry.channel))
    );
  }

  private updateWindowMembership(channel: SessionChannel, windows: readonly string[]): void {
    // A topology read may finish after retirement. It must not resurrect the
    // old channel's membership or conflict with its replacement.
    if (!this.channelSessions.has(channel)) return;
    for (const [peer, conflict] of this.sharedWindows.update(channel, windows)) {
      const session = this.channelSessions.get(peer);
      if (session === undefined) continue;
      if (conflict) peer.setGeometryParticipation(false);
      this.opts.onWindowOwnershipDiagnostic?.("membership-conflict-push", { session, conflict });
      this.opts.onSharedWindowConflict?.(session, conflict);
    }
  }

  fitViewport(session: string, cols: number, rows: number): void {
    const entry = this.channels.get(session);
    if (!entry || entry.retired) throw new Error(`Mirror session ${session} is unavailable`);
    this.assertWindowOwnership(session);
    entry.channel.fitViewport(cols, rows);
  }

  fitWindowViewport(session: string, semanticWindowId: string, cols: number, rows: number): void {
    const entry = this.channels.get(session);
    if (!entry || entry.retired) throw new Error(`Mirror session ${session} is unavailable`);
    this.assertWindowOwnership(session);
    entry.channel.fitWindowViewport(semanticWindowId, cols, rows);
  }

  setCellPixels(
    session: string,
    width: number,
    height: number,
    precise?: { width: number; height: number },
  ): void {
    const entry = this.channels.get(session);
    if (!entry || entry.retired) return;
    entry.channel.setCellPixels(width, height, precise);
  }

  clearWindowViewports(session: string): void {
    const entry = this.channels.get(session);
    if (entry && !entry.retired) entry.channel.clearWindowViewports();
  }

  /** Keep the retained control client passive unless the arbiter elects it. */
  setGeometryParticipation(session: string, active: boolean): void {
    const entry = this.channels.get(session);
    if (!entry || entry.retired) return;
    entry.channel.setGeometryParticipation(active && !this.hasSharedWindowConflict(session));
  }

  /**
   * Keep one session channel alive independently of renderer subscriptions.
   * The daemon SessionRuntime registry owns this retention; clients never do.
   */
  async retainSession(session: string): Promise<MirrorSessionRetention> {
    const entry = await this.acquire(session);
    let closed = false;
    return {
      session,
      close: async () => {
        if (closed) return;
        closed = true;
        this.release(session, entry);
        await Promise.allSettled([...this.pendingDisposals]);
      },
    };
  }

  /** SessionRuntime's reconnect seam; runtime addresses never cross it. */
  onSessionExit(listener: (session: string) => void): () => void {
    if (this.disposed) throw new Error("MirrorService is disposed");
    this.sessionExitListeners.add(listener);
    return () => this.sessionExitListeners.delete(listener);
  }

  /** Told the old name of a session that tmux renamed while a channel holds it. */
  onSessionRenamed(listener: (session: string) => void): () => void {
    if (this.disposed) throw new Error("MirrorService is disposed");
    this.sessionRenamedListeners.add(listener);
    return () => this.sessionRenamedListeners.delete(listener);
  }

  /** Fall-behind telemetry for an ACTIVE session channel; null when no
   *  channel is running for the session. */
  ageTelemetry(session: string): { maxAgeMs: number; byPane: Record<string, number> } | null {
    return this.channels.get(session)?.channel.ageTelemetry() ?? null;
  }

  /** Flow-ledger snapshot (semantic ids) for an ACTIVE session channel. */
  flowSnapshot(session: string): { backpressured: string[]; requested: string[] } | null {
    return this.channels.get(session)?.channel.flowSnapshot() ?? null;
  }

  // Cumulative scalar totals sampled after each retired channel finishes disposal.
  // Keep evidence of residual listeners without retaining retired channel objects.
  private readonly retiredListenerCounts = {
    channels: 0,
    failures: 0,
    pane: 0,
    layout: 0,
    layoutAuthority: 0,
  };

  qualificationListeners() {
    const active = { pane: 0, layout: 0, layoutAuthority: 0 };
    for (const entry of this.channels.values()) {
      const counts = entry.channel.qualificationListeners();
      active.pane += counts.pane;
      active.layout += counts.layout;
      active.layoutAuthority += counts.layoutAuthority;
    }
    return Object.freeze({
      active: Object.freeze(active),
      retired: Object.freeze({ ...this.retiredListenerCounts }),
      pendingDisposals: this.pendingDisposals.size,
      sessionExit: this.sessionExitListeners.size,
    });
  }

  private async disposeObservedChannel(channel: SessionChannel): Promise<void> {
    try {
      await channel.dispose();
    } catch (error) {
      this.retiredListenerCounts.failures += 1;
      throw error;
    } finally {
      const counts = channel.qualificationListeners();
      this.retiredListenerCounts.channels += 1;
      this.retiredListenerCounts.pane += counts.pane;
      this.retiredListenerCounts.layout += counts.layout;
      this.retiredListenerCounts.layoutAuthority += counts.layoutAuthority;
    }
  }

  activeChannelCount(): number {
    return this.channels.size;
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    if (this.ownershipRetry) clearTimeout(this.ownershipRetry);
    this.ownershipRetry = null;
    this.registeredWindows?.dispose();
    this.sessionExitListeners.clear();
    this.sessionRenamedListeners.clear();
    const entries = [...this.channels.values()];
    this.channels.clear();
    await Promise.allSettled(
      entries.map(async (entry) => {
        entry.retired = true;
        entry.splitAuthority?.dispose();
        this.updateWindowMembership(entry.channel, []);
        this.channelSessions.delete(entry.channel);
        try {
          await this.disposeObservedChannel(entry.channel);
        } finally {
          entry.releaseAuthority();
        }
      }),
    );
    await Promise.allSettled([...this.pendingDisposals]);
  }

  private async acquire(session: string): Promise<ChannelEntry> {
    if (this.disposed) throw new Error("MirrorService is disposed");
    await this.drainingChannels.get(session);
    if (this.disposed) throw new Error("MirrorService is disposed");
    let entry = this.channels.get(session);
    if (!entry) {
      const releaseAuthority = (
        this.opts.controlModeOwnershipRegistry ?? processControlModeOwnershipRegistry
      ).claim(
        controlModeAuthorityKey(session, {
          socketName: this.opts.socketName,
          socketPath: this.opts.socketPath,
        }),
        this.owner,
      );
      let channel: SessionChannel;
      let ownedViewer: OwnedViewerAdapter | undefined;
      try {
        ownedViewer = this.opts.createIo
          ? undefined
          : this.opts.createOwnedViewerAdapter?.(session);
        const initialSocket = this.opts.resolveSocketPath
          ? this.opts.resolveSocketPath()
          : this.opts.socketPath;
        const mutationSocketIdentity = initialSocket
          ? captureUnixSocketIdentity(initialSocket)
          : null;
        const executable = mutationSocketIdentity
          ? realpathSync(this.opts.executable ?? resolveTmuxExecutable())
          : null;
        if (executable) {
          accessSync(executable, constants.X_OK);
          if (!isAbsolute(executable) || !statSync(executable).isFile())
            throw new Error("Invalid pinned tmux executable");
        }
        const environment = Object.freeze(
          tmuxClientEnvironment(process.env, executable ?? this.opts.executable),
        );
        const channelOptions: SessionChannelOptions = {
          session,
          onWindowMembership: (windows) => this.updateWindowMembership(channel, windows),
          hasSharedWindowConflict: () => this.hasSharedWindowConflict(session),
          beforeIdentityRepair: () => this.verifyRegisteredWindows(),
          onWindowTopologyChanged: () => {
            this.opts.onWindowOwnershipDiagnostic?.("topology-notification", {
              session,
              current: this.channelSessions.has(channel),
            });
            if (this.channelSessions.has(channel)) this.invalidateRegisteredWindows();
          },
          onSessionRenamed: () => {
            const active = this.channels.get(session);
            if (active?.channel !== channel) return;
            for (const listener of this.sessionRenamedListeners) listener(session);
            // Not when its last reader goes: whoever opens the old name now
            // would join this channel, and keep it on the renamed session.
            this.retire(session, active);
          },
          ownedViewer,
          createIo: (handlers) =>
            this.opts.createIo?.(session, handlers) ??
            new MirrorControlChannel({
              session,
              handlers,
              socketName: this.opts.socketName,
              socketPath: this.opts.socketPath,
              resolveSocketPath: this.opts.resolveSocketPath,
              executable: this.opts.executable,
              nativeServerIdentity: this.opts.nativeServerIdentity,
              configFile: this.opts.configFile,
              pauseAfterSeconds: this.opts.pauseAfterSeconds,
              kittyGraphics: this.opts.kittyGraphics ?? process.env.TMUX_IDE_KITTY_GRAPHICS !== "0",
              minimumHistoryLimit: MINIMUM_HISTORY_LIMIT,
              nowMicros: this.opts.nowMicros,
              nativeViewer: ownedViewer?.controlOptions(),
              nativeViewerReady: ownedViewer
                ? {
                    get: () => ownedViewer!.controlOptions(),
                    subscribe: (listener) => ownedViewer!.subscribeReady(listener),
                  }
                : undefined,
            }),
          executeWindowLinkGuard: (args) => {
            if (!mutationSocketIdentity || !executable)
              throw new Error("Window link mutation requires a pinned socket authority");
            if (this.opts.resolveSocketPath) this.opts.resolveSocketPath();
            const socket = revalidateUnixSocketIdentity(mutationSocketIdentity);
            return new Promise((resolve) => {
              execFile(
                executable,
                ["-N", "-u", "-S", socket, ...args],
                {
                  // On SIGTERM tmux ends with 0, and a time limit would look like an empty answer.
                  timeout: 5000,
                  killSignal: "SIGKILL",
                  maxBuffer: 65536,
                  encoding: "utf8",
                  env: environment,
                },
                (error, stdout) => {
                  const status = !error
                    ? 0
                    : typeof error.code === "number" && !error.killed
                      ? error.code
                      : null;
                  resolve({ status, stdout });
                },
              );
            });
          },
          historyLines: this.opts.historyLines,
          textReads: this.textReadsOf(session),
          cellWidths: this.cellWidths,
          internalReadHookEmission: this.opts.internalReadHookEmission,
          generatePaneId: this.opts.generatePaneId,
          generateWindowId: this.opts.generateWindowId,
          onExit: () => {
            // The channel died underneath its subscribers (tmux exit/detach):
            // drop the entry so the next acquire starts fresh; open handles
            // already received their `closed` events.
            const active = this.channels.get(session);
            if (active?.channel === channel) {
              this.retire(session, active);
              for (const listener of this.sessionExitListeners) listener(session);
            }
          },
          onNativeClientActivity: () => this.opts.onNativeClientActivity?.(session),
          onNativeClientPresence: this.opts.onNativeClientPresence
            ? (present) => this.opts.onNativeClientPresence?.(session, present)
            : undefined,
          captureInputWrite: (action, semanticPaneId) =>
            this.opts.captureInputWrite?.(session, action, semanticPaneId),
          onInputWrite: (action, startedAtMicros, endedAtMicros, pendingBeforeSend) =>
            this.opts.onInputWrite?.(
              session,
              action,
              startedAtMicros,
              endedAtMicros,
              pendingBeforeSend,
            ),
          onInputAccepted: (action, acceptedAtMicros, ok) =>
            this.opts.onInputAccepted?.(session, action, acceptedAtMicros, ok),
          onOutputObserved: (semanticPaneId, ageMs, timing) =>
            this.opts.onOutputObserved?.(session, semanticPaneId, ageMs, timing),
          onFlowRecoveryObserved: (observation) =>
            this.opts.onFlowRecoveryObserved?.(session, observation),
        };
        channel = new SessionChannel(channelOptions);
      } catch (cause) {
        ownedViewer?.dispose();
        releaseAuthority();
        throw cause;
      }
      this.channelSessions.set(channel, session);
      entry = {
        channel,
        started: channel.start(),
        refs: 0,
        releaseAuthority,
        retired: false,
      };
      this.channels.set(session, entry);
    }
    entry.refs += 1;
    try {
      await entry.started;
    } catch (cause) {
      this.release(session, entry);
      throw cause;
    }
    // A control client can exit after its start promise settles but before this
    // continuation runs. Never hand that retired entry to a caller as ready:
    // release its provisional ref, wait for the drain, and acquire the single
    // successor through the same ownership path.
    if (entry.retired) {
      this.release(session, entry);
      return await this.acquire(session);
    }
    return entry;
  }

  private textReadsOf(session: string): TextReads {
    let reads = this.textReads.get(session);
    if (!reads) this.textReads.set(session, (reads = { blockedUntilMs: 0 }));
    return reads;
  }

  private release(session: string, entry: ChannelEntry): void {
    entry.refs -= 1;
    if (entry.refs > 0) return;
    this.retire(session, entry);
  }

  private retire(session: string, entry: ChannelEntry): void {
    if (entry.retired) return;
    entry.retired = true;
    entry.splitAuthority?.dispose();
    this.updateWindowMembership(entry.channel, []);
    this.channelSessions.delete(entry.channel);
    if (this.channels.get(session) === entry) this.channels.delete(session);
    const disposal = this.disposeObservedChannel(entry.channel)
      .catch(() => {})
      .finally(() => entry.releaseAuthority());
    this.drainingChannels.set(session, disposal);
    this.pendingDisposals.add(disposal);
    void disposal.finally(() => {
      this.pendingDisposals.delete(disposal);
      if (this.drainingChannels.get(session) === disposal) this.drainingChannels.delete(session);
    });
  }
}
