import { rendererProbe } from "./renderer-probe.ts";
import { createTerminalSelectionWaiter } from "./terminal-selection-waiter.ts";
import { WorkspaceWindowLinkSelectResultSchemaZ } from "@tmux-ide/contracts";
import { windowLinkForPane, windowLinkTarget } from "./application-terminal-workspace-policy.ts";
import { createHash, randomUUID } from "node:crypto";
import type { Accessor, Setter } from "solid-js";
import type { WindowLinkTarget, SessionRuntimeTerminalInput } from "@tmux-ide/contracts";
import {
  currentTuiPerformanceEventSink,
  type TuiTerminalInputOrigin,
  type TuiTerminalInputTrace,
} from "../performance-events.ts";
import {
  type OpenTuiWorkspaceLayout,
  type OpenTuiWorkspaceLayoutSnapshot,
} from "../open-tui-workspace-runtime-port.ts";
import type {
  ApplicationPaneResizePreview,
  ApplicationResizePointerIngress,
} from "./application-terminal-workspace.tsx";
import { prepareCausalCellFixtureV1 } from "./causal-cell-input-fixture.ts";
import type { OpenTuiGenerationHostSnapshot } from "./open-tui-generation-host.ts";
import { selectTerminalPane, type LivePaneSelectionTarget } from "./select-terminal-pane.ts";
import type { PaneSelectionFailure } from "./select-terminal-pane.ts";
import { TerminalPaneInputRouter } from "./terminal-pane-input-router.ts";
import {
  resizeTerminalPane,
  type LivePaneResizeTarget,
  type PaneResizeFailure,
} from "./resize-terminal-pane.ts";
import { ResizeTransactionController } from "@tmux-ide/core";
import { nativePaneResizeCells } from "./pane-resize-geometry.ts";

type DiagnosticSink = (phase: string, details?: Readonly<Record<string, unknown>>) => void;

interface DiagnosticWindowFrameContext {
  readonly kind: "window-switch" | "window-rename";
  readonly traceId: string;
  readonly target: string;
  readonly paneId: string;
  readonly startedAtMicros: number;
  readonly daemonGeneration: string;
  readonly clientGeneration: number;
  readonly rendererEpoch: number;
  readonly sourceEpoch: number;
  readonly generation: string;
  readonly incarnation: string;
  readonly revision: number;
  readonly stateHash: string;
  readonly cols: number;
  readonly rows: number;
}

/**
 * How a selection made behind an admission ended. "failed": the daemon did not
 * select the pane. "superseded": a later selection or a new control replaced it.
 */
export type AdmittedPaneSelectionOutcome = "selected" | "not-admitted" | "failed" | "superseded";

/**
 * Waits between tries of a selection the daemon refused as
 * `pane_inventory_not_ready`: it refuses, before any effect, a pane its
 * inventory has not adopted yet, which is the case for a moment after a pane
 * is created (#764). About 3 s in all.
 */
export const PANE_INVENTORY_RETRY_DELAYS_MS: readonly number[] = [100, 200, 400, 800, 1500];

export interface ApplicationTerminalInteractionControllerOptions {
  /** Test seam for PANE_INVENTORY_RETRY_DELAYS_MS. */
  readonly selectionRetryDelaysMs?: readonly number[];
  readonly generation: Accessor<OpenTuiGenerationHostSnapshot | null>;
  readonly layout: Accessor<OpenTuiWorkspaceLayoutSnapshot>;
  readonly focusedPane?: Accessor<string | null>;
  readonly rendererFocused?: Accessor<boolean>;
  readonly shellPresentation?: Accessor<readonly (string | number | boolean | null)[] | null>;
  readonly setFocusedPane: Setter<string | null>;
  readonly diagnosticsEnabled: boolean;
  /** Gates all per-stage window timing clocks and records in detailed traces. */
  readonly detailedWindowSwitchTiming?: boolean;
  readonly diagnose: DiagnosticSink;
  readonly diagnoseCritical?: (
    key: string,
    phase: string,
    details?: Readonly<Record<string, unknown>>,
  ) => boolean;
  readonly diagnosticHealth?: () => Readonly<{
    droppedRecords: number;
    failed: boolean;
    pendingCriticalRecords: number;
  }>;
  readonly createTraceId?: () => string;
  readonly createOperationId?: () => string;
  readonly nowMicros?: () => number;
  readonly causalCellFixtureEnabled?: () => boolean;
  readonly requestRender?: () => void;
}

export interface ApplicationTerminalInteractionController {
  adoptGeneration(snapshot: OpenTuiGenerationHostSnapshot | null): void;
  cancelPendingInput(): void;
  adoptLayout(snapshot: OpenTuiWorkspaceLayoutSnapshot): void;
  /**
   * With `admission`, input sent from now on is ordered behind this pane, and
   * the pane is selected only if `admission` resolves true and no later
   * selection replaced it; otherwise that input is dropped, never delivered to
   * another pane. (The app's root sends no input while an agent is opening.)
   */
  selectPane(paneId: string): void;
  selectPane(paneId: string, admission: Promise<boolean>): Promise<AdmittedPaneSelectionOutcome>;
  selectPane(
    paneId: string,
    admission?: Promise<boolean>,
  ): void | Promise<AdmittedPaneSelectionOutcome>;
  /**
   * Selects a pane this client just created (#922): ordered now, and sent
   * only once the published layout lists it. A selection sent before then
   * can fail while the client swaps in a runtime for the new pane
   * inventory, leaving the pane shown focused while tmux keeps the old one.
   */
  selectCreatedPane(paneId: string): Promise<AdmittedPaneSelectionOutcome>;
  selectWindowLink(target: WindowLinkTarget): Promise<void>;
  unlinkWindowLink(target: WindowLinkTarget): Promise<string>;
  sendInput(
    input: SessionRuntimeTerminalInput,
    parserOrigin?: Omit<
      TuiTerminalInputOrigin,
      "semanticPaneId" | "generation" | "incarnation" | "revision" | "stateHash"
    >,
  ): Promise<void>;
  sendInputToPane(
    paneId: string,
    input: SessionRuntimeTerminalInput,
    parserOrigin?: Omit<
      TuiTerminalInputOrigin,
      "semanticPaneId" | "generation" | "incarnation" | "revision" | "stateHash"
    >,
  ): Promise<boolean>;
  previewPaneResize(preview: ApplicationPaneResizePreview): void;
  beginResizePointerIngress(input: {
    readonly action: "down" | "drag" | "up";
    readonly x: number;
    readonly y: number;
    readonly gestureId: string | null;
  }): ApplicationResizePointerIngress | null;
  resizePane(preview: ApplicationPaneResizePreview): void;
  cancelPaneResize(): void;
  keyboardResize(axis: "cols" | "rows", direction: -1 | 1): void;
  routeWorkspaceKey(
    event: Readonly<{ name: string; meta: boolean; ctrl: boolean; shift: boolean }>,
  ): boolean;
  cyclePane(): void;
  cycleWindow(): void;
  newWindow(): Promise<string>;
  newAgent(name: string, harness: "claude" | "codex"): Promise<string>;
  zoomPane(semanticPaneId?: string): Promise<string>;
  splitPane(direction: "right" | "down"): Promise<string>;
  renamePane(semanticPaneId: string, name: string): Promise<string>;
  closePane(): Promise<string>;
  observeWindowPresentation(semanticWindowId: string, paneId: string, windowName?: string): void;
  observeDiagnosticWindowFrame():
    | import("../performance-events.ts").TuiWindowPresentationFrameEvidence
    | null;
  settleWindowSwitchFrame(): void;
  settleResizeGuideFrame(): void;
}

function paneForWindow(layout: OpenTuiWorkspaceLayout): string | null {
  return (
    layout.panes.find((pane) => pane.active && pane.pane)?.pane ??
    layout.panes.find((pane) => pane.pane)?.pane ??
    null
  );
}

/** Owns terminal interaction state; the Solid root only binds its methods. */
export function createApplicationTerminalInteractionController(
  options: ApplicationTerminalInteractionControllerOptions,
): ApplicationTerminalInteractionController {
  const createTraceId = options.createTraceId ?? randomUUID;
  const createOperationId = options.createOperationId ?? randomUUID;
  const nowMicros = options.nowMicros ?? (() => Math.floor(performance.now() * 1_000));
  const diagnosticNowMicros = (): number | null => {
    try {
      const value = nowMicros();
      return Number.isSafeInteger(value) && value >= 0 ? value : null;
    } catch {
      return null;
    }
  };
  const causalCellFixtureEnabled =
    options.causalCellFixtureEnabled ?? (() => process.env.TMUX_IDE_CAUSAL_CELL_FIXTURE === "1");
  const diagnose = (phase: string, details?: Readonly<Record<string, unknown>>): void => {
    if (!options.diagnosticsEnabled) return;
    try {
      options.diagnose(phase, details);
    } catch {
      // Diagnostics never own semantic interaction or renderer publication.
    }
  };
  const diagnoseCritical = (
    key: string,
    phase: string,
    details?: Readonly<Record<string, unknown>>,
  ): void => {
    if (!options.diagnosticsEnabled) return;
    try {
      if (options.diagnoseCritical) options.diagnoseCritical(key, phase, details);
      else diagnose(phase, details);
    } catch {
      // Critical diagnostic retention still cannot own semantic interaction.
    }
  };
  type PendingWindowSwitch = {
    readonly selectionKind: "pane" | "window-link";
    readonly windowLink?: WindowLinkTarget;
    readonly traceId: string;
    readonly target: string;
    readonly paneId: string;
    readonly startedAtMicros: number;
    readonly daemonGeneration: string;
    readonly clientGeneration: number;
    readonly rendererEpoch: number;
    readonly sourceEpoch: number;
    readonly generation: string;
    readonly incarnation: string;
    readonly revision: number;
    readonly stateHash: string;
    readonly cols: number;
    readonly rows: number;
    layoutPublished: boolean;
    selectionApplied: boolean;
    presentationPublished: boolean;
    followUpRequested: boolean;
    timing?: {
      receiptAtMicros: number | null;
      layoutAtMicros: number | null;
      presentationAtMicros: number | null;
    };
  };
  let pendingWindowSwitch: PendingWindowSwitch | null = null;
  let pendingWindowRename: {
    readonly traceId: string;
    readonly target: string;
    readonly paneId: string;
    readonly previousName: string;
    readonly windowName: string;
    readonly startedAtMicros: number;
    readonly daemonGeneration: string;
    readonly clientGeneration: number;
    readonly rendererEpoch: number;
    readonly sourceEpoch: number;
    readonly generation: string;
    readonly incarnation: string;
    readonly revision: number;
    readonly stateHash: string;
    readonly cols: number;
    readonly rows: number;
    presentationPublished: boolean;
    followUpRequested: boolean;
  } | null = null;
  let previousCurrentWindow: {
    readonly target: string;
    readonly paneId: string;
    readonly name: string;
  } | null = null;
  let pendingResizeGuide: {
    traceId: string;
    startedAtMicros: number;
    preview: ApplicationPaneResizePreview;
    guideDigest: string;
    readonly workspaceName: string;
    readonly daemonGeneration: string;
    readonly clientGeneration: number;
    readonly rendererEpoch: number;
    readonly sourceEpoch: number;
    readonly generation: string;
    readonly incarnation: string;
    readonly revision: number;
    readonly stateHash: string;
    readonly cols: number;
    readonly rows: number;
    readonly connection: object;
    readonly presentationBeforeDigest: string;
    pointerIngress: ApplicationResizePointerIngress | null;
  } | null = null;
  type PendingPaneResize = {
    readonly source: "keyboard" | "pointer";
    readonly operationId: string;
    readonly semanticPaneId: string;
    readonly axis: "cols" | "rows";
    readonly beforeCells: number;
    readonly requestedCells: number;
    readonly daemonGeneration: string;
    readonly workspaceName: string;
    readonly clientGeneration: number;
    readonly rendererEpoch: number;
    readonly sourceEpoch: number;
    readonly generation: string;
    readonly incarnation: string;
    readonly revision: number;
    readonly stateHash: string;
    readonly cols: number;
    readonly rows: number;
    readonly connection: object;
    readonly presentationBeforeDigest: string;
    readonly pointerIngress: ApplicationResizePointerIngress | null;
    receiptCells: number | null;
    receiptOutcome: "applied" | "unchanged" | null;
    layoutCells: number | null;
    frameRequested: boolean;
  };
  let pendingPaneResize: PendingPaneResize | null = null;
  let paneResizeFrame: PendingPaneResize | null = null;
  let resizePaneIdentity: Pick<
    PendingPaneResize,
    "semanticPaneId" | "incarnation" | "generation" | "sourceEpoch"
  > | null = null;
  const captureResizePaneIdentity = (semanticPaneId: string): void => {
    const identity = options.generation()?.adapter?.paneCanonicalIdentity(semanticPaneId);
    resizePaneIdentity = identity
      ? {
          semanticPaneId,
          incarnation: identity.incarnation,
          generation: identity.generation,
          sourceEpoch: identity.sourceEpoch,
        }
      : null;
  };
  const resizePaneIdentityCurrent = (): boolean => {
    if (!resizePaneIdentity) return false;
    const current = options
      .generation()
      ?.adapter?.paneCanonicalIdentity(resizePaneIdentity.semanticPaneId);
    return (
      current?.incarnation === resizePaneIdentity.incarnation &&
      current?.generation === resizePaneIdentity.generation &&
      current?.sourceEpoch === resizePaneIdentity.sourceEpoch
    );
  };
  let lastResizeGuidePresentationDigest: string | null = null;
  let lastWindowPresentationDigest: string | null = null;
  let diagnosticWindowFrame: DiagnosticWindowFrameContext | null = null;
  let diagnosticWindowFrameExpiresAtMicros = 0;
  let inputAuthorityIdentity: Readonly<{
    daemonGeneration: string;
    clientGeneration: number;
    rendererEpoch: number;
    connection: NonNullable<OpenTuiGenerationHostSnapshot["connection"]>;
    client: NonNullable<OpenTuiGenerationHostSnapshot["client"]>;
    fastLane: NonNullable<OpenTuiGenerationHostSnapshot["fastLane"]>;
    adapter: NonNullable<OpenTuiGenerationHostSnapshot["adapter"]>;
  }> | null = null;

  // Pane selection belongs to the control connection, which can outlive a
  // terminal renderer rebuild. Never carry selection or input across reconnects.
  const controlIdentity = (snapshot: OpenTuiGenerationHostSnapshot | null) => {
    if (
      !snapshot ||
      !["live", "rebinding"].includes(snapshot.status) ||
      !snapshot.connection ||
      !snapshot.client ||
      !snapshot.daemonGeneration
    )
      return null;
    try {
      const generation = snapshot.client.getSnapshot().generation;
      if (!Number.isSafeInteger(generation)) return null;
      return {
        connection: snapshot.connection,
        client: snapshot.client,
        daemon: snapshot.daemonGeneration,
        generation,
        workspace: snapshot.connection.workspaceName,
      };
    } catch {
      return null;
    }
  };
  type ControlIdentity = NonNullable<ReturnType<typeof controlIdentity>>;
  const sameControl = (left: ControlIdentity | null, right: ControlIdentity | null) =>
    left !== null &&
    right !== null &&
    left.connection === right.connection &&
    left.client === right.client &&
    left.daemon === right.daemon &&
    left.generation === right.generation &&
    left.workspace === right.workspace;
  let selectedControl: ControlIdentity | null = null;
  const selectionWaiter = createTerminalSelectionWaiter();
  let observedLayoutEpoch: number | null = null;
  let selectionGeneration: OpenTuiGenerationHostSnapshot | null = null;
  let selectionLayout = options.layout();
  const waitingInput = new Set<{
    control: ControlIdentity;
    weight: number;
    settle: (ready: boolean) => void;
  }>();
  let waitingInputBytes = 0;
  let releasingInput: Promise<void> | null = null;
  const awaitInputRuntime = (weight: number): Promise<boolean> => {
    const control = controlIdentity(options.generation());
    if (!control || waitingInput.size >= 64 || waitingInputBytes + weight > 1024 * 1024)
      return Promise.resolve(false);
    return new Promise((resolve) => {
      const entry = {
        control,
        weight,
        settle: (ready: boolean) => {
          if (!waitingInput.delete(entry)) return;
          waitingInputBytes -= weight;
          clearTimeout(timer);
          resolve(ready);
        },
      };
      const timer = setTimeout(() => entry.settle(false), 5000);
      timer.unref?.();
      waitingInput.add(entry);
      waitingInputBytes += weight;
    });
  };

  const armDiagnosticWindowFrame = (pending: DiagnosticWindowFrameContext): void => {
    diagnosticWindowFrame = pending;
    diagnosticWindowFrameExpiresAtMicros = pending.startedAtMicros + 6_000_000;
  };
  const retireDiagnosticWindowFrameAfterQuietTail = (traceId: string): void => {
    const atMicros = diagnosticNowMicros();
    if (diagnosticWindowFrame?.traceId === traceId && atMicros !== null)
      diagnosticWindowFrameExpiresAtMicros = atMicros + 1_000_000;
  };

  const liveSelectionTarget = (): LivePaneSelectionTarget | null => {
    const active = options.generation();
    if (
      active?.status !== "live" ||
      !active.daemonGeneration ||
      !active.client ||
      !active.connection
    )
      return null;
    return {
      status: "live",
      daemonGeneration: active.daemonGeneration,
      workspaceName: active.connection.workspaceName,
      client: active.client,
    };
  };
  const liveResizeTarget = (): LivePaneResizeTarget | null => {
    const active = options.generation();
    if (
      active?.status !== "live" ||
      !active.daemonGeneration ||
      !active.client ||
      !active.connection
    )
      return null;
    try {
      const clientGeneration = active.client.getSnapshot().generation;
      if (!Number.isSafeInteger(clientGeneration)) return null;
      return {
        status: "live",
        daemonGeneration: active.daemonGeneration,
        workspaceName: active.connection.workspaceName,
        connection: active.connection,
        clientGeneration,
        rendererEpoch: active.rendererEpoch,
        client: active.client,
      };
    } catch {
      return null;
    }
  };
  const paneCells = (
    snapshot: OpenTuiWorkspaceLayoutSnapshot,
    paneId: string,
    axis: "cols" | "rows",
  ): number | null => {
    const window = snapshot.windows.find(({ panes }) => panes.some(({ pane }) => pane === paneId));
    const pane = window?.panes.find(({ pane }) => pane === paneId);
    return pane && window
      ? nativePaneResizeCells(pane, axis, window.paneBorderStatus, window.rows)
      : null;
  };
  const resizePresentationDigest = (
    preview: ApplicationPaneResizePreview | null,
  ): string | null => {
    try {
      const snapshot = options.layout();
      const shell = options.shellPresentation?.() ?? null;
      const guide = preview ? (preview.globalGuide ?? preview.guide) : null;
      const parts: (string | number | boolean | null)[] = [
        "resize-presentation-v1",
        snapshot.current?.cols ?? null,
        snapshot.current?.rows ?? null,
        snapshot.windows.length,
      ];
      for (const window of snapshot.windows) {
        parts.push(
          "window",
          window.semanticWindowId ?? null,
          window.windowName,
          window.currentWindow,
          window.panes.length,
        );
        for (const frame of window.panes)
          parts.push(
            "pane",
            frame.pane,
            frame.left,
            frame.top,
            frame.width,
            frame.height,
            frame.active,
          );
      }
      parts.push(
        "focus",
        options.focusedPane?.() ?? null,
        options.rendererFocused?.() ?? true,
        "shell",
        shell?.length ?? 0,
        ...(shell ?? []),
        "guide",
        preview?.semanticPaneId ?? null,
        preview?.axis ?? null,
        preview?.cells ?? null,
        guide?.x ?? null,
        guide?.y ?? null,
        guide?.width ?? null,
        guide?.height ?? null,
      );
      return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
    } catch {
      return null;
    }
  };
  const resizeDiagnosticDetails = <T extends { readonly connection: unknown }>(value: T) => {
    const details = { ...value };
    Reflect.deleteProperty(details, "connection");
    return details;
  };
  const maybeRequestPaneResizeFrame = (): void => {
    const pending = pendingPaneResize;
    if (!pending || pending.receiptCells === null || pending.layoutCells !== pending.receiptCells)
      return;
    if (!resizePaneIdentityCurrent()) {
      pendingPaneResize = null;
      resizeTransaction.retire();
      return;
    }
    // Detach before settlement: it can synchronously dispatch the latest target.
    pendingPaneResize = null;
    if (options.diagnosticsEnabled && pending.receiptOutcome !== "unchanged") {
      if (paneResizeFrame)
        diagnose("pane-resize-frame-superseded", { operationId: paneResizeFrame.operationId });
      paneResizeFrame = pending;
      pending.frameRequested = true;
      try {
        options.requestRender?.();
      } catch {
        paneResizeFrame = null;
      }
    }
    resizeTransaction.observeLayout({
      operationId: pending.operationId,
      authorityGeneration: pending.daemonGeneration,
      workspaceName: pending.workspaceName,
      semanticPaneId: pending.semanticPaneId,
      axis: pending.axis,
      cells: pending.receiptCells,
    });
  };
  const dispatchPaneResize = (
    preview: ApplicationPaneResizePreview,
    source: "keyboard" | "pointer",
    operationId: string,
    beforeCells: number,
  ): void => {
    const expected = liveResizeTarget();
    const active = options.generation();
    if (!expected || active?.status !== "live" || !active.client) return;
    let clientGeneration: number;
    let identity;
    try {
      clientGeneration = active.client.getSnapshot().generation;
      identity = active.adapter?.paneCanonicalIdentity(preview.semanticPaneId);
    } catch {
      return;
    }
    if (!identity) return;
    pendingPaneResize = {
      source,
      operationId,
      semanticPaneId: preview.semanticPaneId,
      axis: preview.axis,
      beforeCells,
      requestedCells: preview.cells,
      daemonGeneration: expected.daemonGeneration,
      workspaceName: expected.workspaceName,
      clientGeneration,
      rendererEpoch: active.rendererEpoch,
      sourceEpoch: identity.sourceEpoch,
      generation: identity.generation,
      incarnation: identity.incarnation,
      revision: identity.revision,
      stateHash: identity.stateHash,
      cols: identity.cols,
      rows: identity.rows,
      connection: expected.connection,
      presentationBeforeDigest: options.diagnosticsEnabled
        ? (resizePresentationDigest(null) ?? "")
        : "",
      pointerIngress: preview.pointerIngress ?? null,
      receiptCells: null,
      receiptOutcome: null,
      layoutCells: null,
      frameRequested: false,
    };
    diagnose("pane-resize-dispatch", resizeDiagnosticDetails(pendingPaneResize));
    const failure: { current: PaneResizeFailure | null } = { current: null };
    void resizeTerminalPane(
      expected,
      liveResizeTarget,
      {
        operationId,
        semanticPaneId: preview.semanticPaneId,
        axis: preview.axis,
        cells: preview.cells,
      },
      (next) => {
        failure.current = next;
      },
    )
      .then((receipt) => {
        const pending = pendingPaneResize;
        if (!pending || pending.operationId !== operationId) return;
        if (!receipt) {
          diagnoseCritical(`pane-resize:${operationId}:failed`, "pane-resize-failed", {
            ...resizeDiagnosticDetails(pending),
            stage: failure.current?.stage ?? "receipt",
            reason: failure.current?.reason ?? "receipt-invalid",
          });
          resizeTransaction.reject({
            operationId,
            code: failure.current?.reason ?? "receipt-invalid",
            message: failure.current?.stage ?? "receipt",
          });
          pendingPaneResize = null;
          return;
        }
        pending.receiptCells = receipt.cells;
        pending.receiptOutcome = receipt.outcome;
        diagnose("pane-resize-receipt", {
          ...resizeDiagnosticDetails(pending),
          verb: "workspace.pane.resize",
        });
        // A clamp/no-op still needs current canonical truth, not the guide.
        const observed = paneCells(options.layout(), pending.semanticPaneId, pending.axis);
        if (observed === receipt.cells) pending.layoutCells = observed;
        if (receipt.outcome === "unchanged")
          diagnoseCritical(`pane-resize:${operationId}:unchanged`, "pane-resize-unchanged", {
            ...resizeDiagnosticDetails(pending),
            changed: false,
          });
        maybeRequestPaneResizeFrame();
      })
      .catch(() => {
        resizeTransaction.reject({
          operationId,
          code: "transport-rejected",
          message: "dispatch",
        });
        if (pendingPaneResize?.operationId === operationId) pendingPaneResize = null;
      });
  };
  let resizeCommitContext: Readonly<{
    source: "keyboard" | "pointer";
    pointerIngress: ApplicationResizePointerIngress | null;
  }> | null = null;
  const resizeTransaction = new ResizeTransactionController({
    timeoutMs: 5_000,
    operationId: createOperationId,
    now: () => performance.now(),
    schedule: (callback, delayMs) => {
      const timer = setTimeout(callback, delayMs);
      return () => clearTimeout(timer);
    },
    submit: ({ operationId, intent }) => {
      const state = resizeTransaction.state();
      const context = resizeCommitContext;
      const live = liveResizeTarget();
      if (
        state.phase !== "pending" ||
        state.operationId !== operationId ||
        !context ||
        !resizePaneIdentityCurrent() ||
        live?.daemonGeneration !== state.authorityGeneration ||
        live.workspaceName !== state.workspaceName ||
        !options.layout().current?.panes.some((pane) => pane.pane === intent.semanticPaneId)
      )
        throw new Error("resize target retired");
      dispatchPaneResize(
        {
          semanticPaneId: intent.semanticPaneId,
          axis: intent.axis,
          cells: intent.cells,
          guide: { x: 0, y: 0, width: 1, height: 1 },
          ...(context.pointerIngress ? { pointerIngress: context.pointerIngress } : {}),
        },
        context.source,
        operationId,
        state.canonicalCells,
      );
    },
    onState: (state) => {
      if (state.phase === "idle" && state.outcome?.kind === "settled") resizeCommitContext = null;
      if (state.phase === "idle" && state.outcome?.kind === "reverted") {
        diagnose("pane-resize-transaction-reverted", {
          operationId: state.outcome.operationId,
          reason: state.outcome.reason.kind,
        });
        if (pendingPaneResize?.operationId === state.outcome.operationId) pendingPaneResize = null;
      }
    },
  });
  const maybeRequestWindowSwitchFrame = (): void => {
    const pending = pendingWindowSwitch;
    if (
      !pending ||
      pending.followUpRequested ||
      !pending.selectionApplied ||
      !pending.layoutPublished ||
      !pending.presentationPublished
    )
      return;
    pending.followUpRequested = true;
    try {
      options.requestRender?.();
    } catch {
      pendingWindowSwitch = null;
    }
  };

  const beginWindowSwitch = (pane: string, target: string, windowLink?: WindowLinkTarget): void => {
    pendingWindowSwitch = null;
    if (options.diagnosticsEnabled) {
      try {
        const active = options.generation();
        const identity = active?.adapter?.paneCanonicalIdentity(pane);
        const clientGeneration = active?.client?.getSnapshot().generation;
        const startedAtMicros = diagnosticNowMicros();
        if (
          active?.status === "live" &&
          active.daemonGeneration &&
          identity &&
          Number.isSafeInteger(clientGeneration) &&
          startedAtMicros !== null
        ) {
          pendingWindowSwitch = {
            selectionKind: windowLink ? "window-link" : "pane",
            ...(windowLink ? { windowLink } : {}),
            traceId: createTraceId(),
            target,
            paneId: pane,
            startedAtMicros,
            daemonGeneration: active.daemonGeneration,
            clientGeneration: clientGeneration!,
            rendererEpoch: active.rendererEpoch,
            sourceEpoch: identity.sourceEpoch,
            generation: identity.generation,
            incarnation: identity.incarnation,
            revision: identity.revision,
            stateHash: identity.stateHash,
            cols: identity.cols,
            rows: identity.rows,
            layoutPublished: false,
            selectionApplied: false,
            presentationPublished: false,
            followUpRequested: false,
            ...(options.detailedWindowSwitchTiming
              ? {
                  timing: {
                    receiptAtMicros: null,
                    layoutAtMicros: null,
                    presentationAtMicros: null,
                  },
                }
              : {}),
          };
          armDiagnosticWindowFrame({ kind: "window-switch", ...pendingWindowSwitch });
          diagnose("window-switch-start", { ...pendingWindowSwitch });
        } else {
          diagnose("window-switch-untracked", {
            paneId: pane,
            target,
            status: active?.status ?? null,
            daemonGeneration: active?.daemonGeneration ?? null,
            rendererEpoch: active?.rendererEpoch ?? null,
            clientGeneration: clientGeneration ?? null,
            identity: identity ?? null,
            laneCounters: active?.fastLane?.lane.counters() ?? null,
          });
        }
      } catch {
        pendingWindowSwitch = null;
      }
    }
  };

  let linkSelection: {
    target: WindowLinkTarget;
    paneId: string;
    layout: OpenTuiWorkspaceLayoutSnapshot;
    received: boolean;
    diagnostic: PendingWindowSwitch | null;
    resolve: (selected: boolean) => void;
    timer: ReturnType<typeof setTimeout>;
  } | null = null;
  const finishLinkSelection = (selected: boolean) => {
    const pending = linkSelection;
    if (!pending) return;
    linkSelection = null;
    clearTimeout(pending.timer);
    const diagnostic = pending.diagnostic;
    if (diagnostic && pendingWindowSwitch === diagnostic) {
      if (selected) {
        diagnostic.selectionApplied = true;
        maybeRequestWindowSwitchFrame();
      } else {
        diagnoseCritical(`window-switch:${diagnostic.traceId}:failed`, "window-switch-failed", {
          ...diagnostic,
          reason: "window-link-selection-not-applied",
        });
        pendingWindowSwitch = null;
      }
    }
    pending.resolve(selected);
  };
  const reconcileLinkSelection = (snapshot: OpenTuiWorkspaceLayoutSnapshot) => {
    const pending = linkSelection;
    if (!pending) return;
    pending.layout = snapshot;
    const observed = windowLinkTarget(snapshot, pending.target.linkId);
    if (
      !observed ||
      observed.linkRevision !== pending.target.linkRevision ||
      observed.liveSessionId !== pending.target.liveSessionId ||
      observed.expectedSemanticWindowId !== pending.target.expectedSemanticWindowId
    ) {
      finishLinkSelection(false);
      return;
    }
    if (!pending.received || snapshot.windowLinks?.activeLinkId !== pending.target.linkId) return;
    finishLinkSelection(
      snapshot.current !== null && paneForWindow(snapshot.current) === pending.paneId,
    );
  };

  // The one way a pane selection reaches the runtime (#764: also used once an
  // admitted agent selection settles).
  const selectionRetryDelaysMs = options.selectionRetryDelaysMs ?? PANE_INVENTORY_RETRY_DELAYS_MS;
  /**
   * A refusal for an inventory that is not ready happened before any effect,
   * so the same selection may be sent again while it is still the current one.
   * Any other failure is final.
   */
  const selectInRuntime = async (paneId: string): Promise<boolean> => {
    const version = paneInput.selectionVersion;
    for (let attempt = 0; ; attempt++) {
      const failure: { current: PaneSelectionFailure | null } = { current: null };
      if (await selectInRuntimeOnce(paneId, failure)) return true;
      const delayMs = selectionRetryDelaysMs[attempt];
      if (
        delayMs === undefined ||
        failure.current?.backendReason !== "pane_inventory_not_ready" ||
        paneInput.selectionVersion !== version
      )
        return false;
      await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
      if (paneInput.selectionVersion !== version) return false;
    }
  };
  const selectInRuntimeOnce = async (
    paneId: string,
    selectionFailure: { current: PaneSelectionFailure | null },
  ): Promise<boolean> => {
    finishLinkSelection(false);
    const initial = options.generation();
    const selectionControl = controlIdentity(initial);
    const selectionVersion = paneInput.selectionVersion;
    const selectionCurrent = (): boolean =>
      paneInput.selectionVersion === selectionVersion &&
      sameControl(selectionControl, controlIdentity(selectionGeneration));
    const panePresent = () =>
      selectionLayout.windows.some((window) => window.panes.some((pane) => pane.pane === paneId));
    if (initial?.status === "rebinding") {
      // Reserve the optimistic target now, but send its FIRST mutation only
      // after this same control connection has a coherent terminal runtime.
      const ready = await selectionWaiter.wait(() => {
        if (!selectionCurrent()) return false;
        const active = selectionGeneration;
        if (active?.status !== "live" || observedLayoutEpoch !== active.rendererEpoch)
          return "pending";
        return panePresent();
      });
      if (!ready || !selectionCurrent()) return false;
    }
    const expected = liveSelectionTarget();
    let dispatchedRendererEpoch: number | undefined;
    const selecting = pendingWindowSwitch;
    const operationId = selecting?.traceId;
    const receipt = expected
      ? await selectTerminalPane(
          expected,
          () => {
            if (!selectionControl) return liveSelectionTarget();
            return sameControl(selectionControl, controlIdentity(options.generation()))
              ? expected
              : null;
          },
          paneId,
          operationId,
          (failure) => {
            selectionFailure.current = failure;
          },
          windowLinkForPane(options.layout(), paneId) ?? undefined,
          () => {
            dispatchedRendererEpoch = options.generation()?.rendererEpoch;
          },
        )
      : null;
    if (
      receipt === null &&
      selectionFailure.current?.reason === "topology-changed" &&
      selectionCurrent()
    ) {
      // The daemon may have selected the pane before retiring its stream.
      // Observe the replacement runtime; never resubmit an uncertain command
      // or manufacture an operation receipt. Input still waits on this promise.
      const confirmed = await selectionWaiter.wait(() => {
        if (!selectionCurrent()) return false;
        const active = selectionGeneration;
        if (
          active?.status !== "live" ||
          active.rendererEpoch === dispatchedRendererEpoch ||
          observedLayoutEpoch !== active.rendererEpoch
        )
          return "pending";
        if (!panePresent()) return false;
        const current = selectionLayout.current;
        const activePanes = current?.panes.filter((pane) => pane.active) ?? [];
        if (!current?.currentWindow || activePanes.length !== 1) return "pending";
        return activePanes[0]?.pane === paneId ? true : "pending";
      });
      if (selecting && pendingWindowSwitch === selecting) pendingWindowSwitch = null;
      return confirmed && selectionCurrent();
    }
    if (selecting && pendingWindowSwitch === selecting) {
      const receiptAtMicros = options.detailedWindowSwitchTiming ? diagnosticNowMicros() : null;
      if (selecting.timing) selecting.timing.receiptAtMicros = receiptAtMicros;
      selecting.selectionApplied =
        receipt?.applied === true &&
        receipt.operationId === selecting.traceId &&
        receipt.semanticPaneId === selecting.paneId;
      diagnose("window-switch-receipt", {
        traceId: selecting.traceId,
        target: selecting.target,
        paneId: selecting.paneId,
        operationId: receipt?.operationId ?? null,
        selected: receipt !== null,
        applied: receipt?.applied === true,
        daemonGeneration: selecting.daemonGeneration,
        clientGeneration: selecting.clientGeneration,
        rendererEpoch: selecting.rendererEpoch,
        sourceEpoch: selecting.sourceEpoch,
        generation: selecting.generation,
        incarnation: selecting.incarnation,
        revision: selecting.revision,
        stateHash: selecting.stateHash,
        cols: selecting.cols,
        rows: selecting.rows,
        failureStage: selectionFailure.current?.stage ?? (expected ? null : "pre-dispatch"),
        failureReason:
          selectionFailure.current?.reason ?? (expected ? null : "generation-replaced"),
        failureBackendReason: selectionFailure.current?.backendReason ?? null,
        durationMicros:
          receiptAtMicros === null ? null : receiptAtMicros - selecting.startedAtMicros,
        ...(receiptAtMicros === null ? {} : { phaseAtMicros: receiptAtMicros }),
      });
      if (!selecting.selectionApplied) {
        diagnoseCritical(`window-switch:${selecting.traceId}:failed`, "window-switch-failed", {
          traceId: selecting.traceId,
          target: selecting.target,
          paneId: selecting.paneId,
          daemonGeneration: selecting.daemonGeneration,
          clientGeneration: selecting.clientGeneration,
          rendererEpoch: selecting.rendererEpoch,
          sourceEpoch: selecting.sourceEpoch,
          generation: selecting.generation,
          incarnation: selecting.incarnation,
          revision: selecting.revision,
          stateHash: selecting.stateHash,
          cols: selecting.cols,
          rows: selecting.rows,
          stage: selectionFailure.current?.stage ?? (expected ? "receipt" : "pre-dispatch"),
          reason:
            selectionFailure.current?.reason ??
            (expected ? "receipt-invalid" : "generation-replaced"),
          backendReason: selectionFailure.current?.backendReason ?? null,
          durationMicros:
            receiptAtMicros === null ? null : receiptAtMicros - selecting.startedAtMicros,
        });
        pendingWindowSwitch = null;
        return false;
      }
      maybeRequestWindowSwitchFrame();
    }
    return receipt !== null;
  };
  const paneInput = new TerminalPaneInputRouter<{
    readonly input: SessionRuntimeTerminalInput;
    readonly parserOrigin?: Omit<
      TuiTerminalInputOrigin,
      "semanticPaneId" | "generation" | "incarnation" | "revision" | "stateHash"
    >;
  }>({
    select: (paneId) => selectInRuntime(paneId),
    send: async (paneId, routed) => {
      const { input, parserOrigin } = routed;
      const selectionVersion = paneInput.selectionVersion;
      if (options.generation()?.status === "rebinding") {
        if (!(await awaitInputRuntime(Buffer.byteLength(input.data, "utf8")))) return false;
      } else if (releasingInput) {
        await releasingInput;
      }
      if (paneInput.selectionVersion !== selectionVersion || paneInput.focusedPane !== paneId)
        return false;
      const active = options.generation();
      if (active?.status !== "live" || !active.fastLane) return false;
      let fixtureEnabled: boolean;
      let canonical: ReturnType<typeof active.fastLane.lane.paneState> = null;
      let trace: TuiTerminalInputTrace | undefined;
      try {
        const performanceSink = currentTuiPerformanceEventSink();
        fixtureEnabled = Boolean(performanceSink?.beginTerminalInput && causalCellFixtureEnabled());
        if (performanceSink?.beginTerminalInput && (parserOrigin || fixtureEnabled))
          canonical = active.fastLane.lane.paneState(paneId);
        trace = performanceSink?.beginTerminalInput?.(
          parserOrigin && canonical && active.daemonGeneration
            ? {
                ...parserOrigin,
                semanticPaneId: paneId,
                generation: active.daemonGeneration,
                incarnation: canonical.incarnation,
                revision: canonical.revision,
                stateHash: canonical.hash,
              }
            : undefined,
        );
      } catch {
        // Diagnostics are opt-in and must never block the product input path.
        fixtureEnabled = false;
        canonical = null;
        trace = undefined;
      }
      let fixture =
        trace && fixtureEnabled
          ? prepareCausalCellFixtureV1(canonical, input, trace.traceId)
          : null;
      if (fixture) {
        let armed: boolean | undefined;
        try {
          armed = active.fastLane.causalCellLedger?.arm(fixture.probe, nowMicros());
        } catch {
          fixture = null;
          armed = true;
        }
        if (armed !== true) {
          try {
            trace?.cancel();
          } catch {
            // Diagnostics fail open while declining this diagnostic probe.
          }
          trace = undefined;
          fixture = null;
        }
      }
      const pending = active.fastLane.lane.sendInput(
        paneId,
        fixture?.input ?? input,
        trace?.traceId,
        fixture?.probe,
      );
      try {
        trace?.finish();
      } catch {
        // The real input has already been dispatched; diagnostics fail open.
      }
      const outcome = await pending;
      if (outcome.status !== "sent") {
        try {
          trace?.cancel();
        } catch {
          // Diagnostics fail open after the product transport outcome.
        }
        if (fixture)
          try {
            active.fastLane.causalCellLedger?.fail(fixture.probe.traceId, "authority-lost");
          } catch {
            // Diagnostics fail open after the product transport outcome.
          }
      }
      return outcome.status === "sent";
    },
    onFocusedPane: (pane) => {
      rendererProbe()?.cancel("selection-changed", nowMicros());
      options.setFocusedPane(pane);
    },
  });

  return {
    cancelPendingInput() {
      rendererProbe()?.cancel("input-cancelled", nowMicros());
      selectionWaiter.cancel();
      finishLinkSelection(false);
      paneInput.invalidateSelection();
      for (const entry of waitingInput) entry.settle(false);
    },
    adoptGeneration(snapshot) {
      selectionGeneration = snapshot;
      const control = controlIdentity(snapshot);
      if (!sameControl(selectedControl, control)) {
        rendererProbe()?.cancel("control-changed", nowMicros());
        finishLinkSelection(false);
        paneInput.invalidateSelection();
      }
      selectedControl = control;
      selectionWaiter.reconcile();
      if (waitingInput.size > 0 && snapshot?.status === "live" && snapshot.fastLane) {
        // Old waiters resume first; input admitted synchronously by the next
        // layout publication must not overtake them in this microtask turn.
        const barrier = Promise.resolve();
        releasingInput = barrier;
        queueMicrotask(() => {
          if (releasingInput === barrier) releasingInput = null;
        });
      }
      for (const entry of waitingInput) {
        if (!sameControl(entry.control, control)) entry.settle(false);
        else if (snapshot?.status === "live" && snapshot.fastLane) entry.settle(true);
      }
      let next: typeof inputAuthorityIdentity = null;
      if (
        snapshot?.status === "live" &&
        snapshot.daemonGeneration &&
        snapshot.connection &&
        snapshot.client &&
        snapshot.fastLane &&
        snapshot.adapter
      ) {
        try {
          const clientGeneration = snapshot.client.getSnapshot().generation;
          if (Number.isSafeInteger(clientGeneration))
            next = {
              daemonGeneration: snapshot.daemonGeneration,
              clientGeneration: clientGeneration!,
              rendererEpoch: snapshot.rendererEpoch,
              connection: snapshot.connection,
              client: snapshot.client,
              fastLane: snapshot.fastLane,
              adapter: snapshot.adapter,
            };
        } catch {
          next = null;
        }
      }
      const replaced =
        next !== null &&
        inputAuthorityIdentity !== null &&
        (next.daemonGeneration !== inputAuthorityIdentity.daemonGeneration ||
          next.clientGeneration !== inputAuthorityIdentity.clientGeneration ||
          next.rendererEpoch !== inputAuthorityIdentity.rendererEpoch ||
          next.connection !== inputAuthorityIdentity.connection ||
          next.client !== inputAuthorityIdentity.client ||
          next.fastLane !== inputAuthorityIdentity.fastLane ||
          next.adapter !== inputAuthorityIdentity.adapter);
      if (next === null || replaced) {
        rendererProbe()?.cancel("generation-changed", nowMicros());
        finishLinkSelection(false);
        pendingWindowSwitch = null;
        pendingWindowRename = null;
        diagnosticWindowFrame = null;
        pendingPaneResize = null;
        paneResizeFrame = null;
        pendingResizeGuide = null;
        resizeCommitContext = null;
        resizeTransaction.retire();
      }
      inputAuthorityIdentity = next;
    },
    adoptLayout(snapshot) {
      selectionLayout = snapshot;
      observedLayoutEpoch = snapshot.rendererEpoch ?? null;
      selectionWaiter.reconcile();
      reconcileLinkSelection(snapshot);
      paneInput.adoptCanonicalPane(snapshot.current ? paneForWindow(snapshot.current) : null);
      const currentWindow = snapshot.current?.semanticWindowId ?? snapshot.current?.windowName;
      const currentPane = snapshot.current ? paneForWindow(snapshot.current) : null;
      const currentName = snapshot.current?.windowName ?? null;
      if (
        options.diagnosticsEnabled &&
        previousCurrentWindow &&
        currentWindow === previousCurrentWindow.target &&
        currentPane === previousCurrentWindow.paneId &&
        currentName &&
        currentName !== previousCurrentWindow.name
      ) {
        try {
          const active = options.generation();
          const identity = active?.adapter?.paneCanonicalIdentity(currentPane);
          const clientGeneration = active?.client?.getSnapshot().generation;
          pendingWindowRename =
            active?.status === "live" &&
            active.daemonGeneration &&
            identity &&
            Number.isSafeInteger(clientGeneration)
              ? {
                  traceId: createTraceId(),
                  target: currentWindow!,
                  paneId: currentPane,
                  previousName: previousCurrentWindow.name,
                  windowName: currentName,
                  startedAtMicros: nowMicros(),
                  daemonGeneration: active.daemonGeneration,
                  clientGeneration: clientGeneration!,
                  rendererEpoch: active.rendererEpoch,
                  sourceEpoch: identity.sourceEpoch,
                  generation: identity.generation,
                  incarnation: identity.incarnation,
                  revision: identity.revision,
                  stateHash: identity.stateHash,
                  cols: identity.cols,
                  rows: identity.rows,
                  presentationPublished: false,
                  followUpRequested: false,
                }
              : null;
          if (pendingWindowRename) {
            armDiagnosticWindowFrame({ kind: "window-rename", ...pendingWindowRename });
            diagnose("window-rename-start", { ...pendingWindowRename });
          }
        } catch {
          pendingWindowRename = null;
        }
      }
      previousCurrentWindow =
        currentWindow && currentPane && currentName
          ? { target: currentWindow, paneId: currentPane, name: currentName }
          : null;
      if (pendingWindowSwitch && currentWindow === pendingWindowSwitch.target) {
        pendingWindowSwitch.layoutPublished = true;
        if (pendingWindowSwitch.timing && pendingWindowSwitch.timing.layoutAtMicros === null) {
          pendingWindowSwitch.timing.layoutAtMicros = diagnosticNowMicros();
          diagnose("window-switch-layout", {
            ...pendingWindowSwitch,
            phaseAtMicros: pendingWindowSwitch.timing.layoutAtMicros,
          });
        }
      }
      const resizeState = resizeTransaction.state();
      if (
        resizeState.phase !== "idle" &&
        !snapshot.current?.panes.some((pane) => pane.pane === resizeState.semanticPaneId)
      ) {
        resizeTransaction.retire();
        pendingPaneResize = null;
        pendingResizeGuide = null;
      }
      if (pendingPaneResize) {
        const cells = paneCells(snapshot, pendingPaneResize.semanticPaneId, pendingPaneResize.axis);
        if (
          cells !== null &&
          cells !== pendingPaneResize.layoutCells &&
          cells !== pendingPaneResize.beforeCells
        ) {
          pendingPaneResize.layoutCells = cells;
          diagnose("pane-resize-layout", resizeDiagnosticDetails(pendingPaneResize));
        }
      }
      maybeRequestWindowSwitchFrame();
      maybeRequestPaneResizeFrame();
    },
    selectPane: ((paneId: string, admission?: Promise<boolean>) => {
      finishLinkSelection(false);
      if (!admission) {
        paneInput.selectPane(paneId);
        selectionWaiter.reconcile();
        return;
      }
      let outcome!: Promise<AdmittedPaneSelectionOutcome>;
      // Ordered now; selected only once admitted, otherwise held input drops.
      paneInput.selectPane(paneId, {
        presentOptimistically: false,
        selection: () => {
          // A later selection supersedes this one: never select it after all.
          const version = paneInput.selectionVersion;
          outcome = admission.then(async (admitted): Promise<AdmittedPaneSelectionOutcome> => {
            if (!admitted) return "not-admitted";
            if (paneInput.selectionVersion !== version) return "superseded";
            if (await selectInRuntime(paneId)) return "selected";
            return paneInput.selectionVersion === version ? "failed" : "superseded";
          });
          return outcome.then((result) => result === "selected");
        },
      });
      selectionWaiter.reconcile();
      return outcome;
    }) as ApplicationTerminalInteractionController["selectPane"],
    selectCreatedPane(paneId) {
      const listed = selectionWaiter.wait(() =>
        selectionLayout.windows.some((window) => window.panes.some((pane) => pane.pane === paneId))
          ? true
          : "pending",
      );
      return this.selectPane(paneId, listed);
    },
    async unlinkWindowLink(target) {
      const expected = liveSelectionTarget();
      const observed = windowLinkTarget(options.layout(), target.linkId);
      if (
        !expected ||
        !observed ||
        observed.liveSessionId !== target.liveSessionId ||
        observed.linkRevision !== target.linkRevision ||
        observed.expectedSemanticWindowId !== target.expectedSemanticWindowId
      )
        return "Window link changed; reopen its menu";
      try {
        if (
          !expected.client.ownsRuntimeAuthority?.("input") &&
          !(await expected.client.requestAuthority("input"))
        )
          return "Window unlink requires input control";
        const current = liveSelectionTarget();
        if (
          current?.client !== expected.client ||
          current.daemonGeneration !== expected.daemonGeneration
        )
          return "Session changed; reopen the window menu";
        await expected.client.dispatch({
          kind: "semantic-intent",
          intent: {
            verb: "workspace.window.link.unlink",
            workspaceName: expected.workspaceName,
            target,
          },
        });
        return "Window link removed";
      } catch {
        return "Window link could not be removed; it may be the last link or have changed";
      }
    },
    async selectWindowLink(target) {
      const expected = liveSelectionTarget();
      const snapshot = options.layout();
      const observed = windowLinkTarget(snapshot, target.linkId);
      const backing = snapshot.windows.find(
        (window) => window.semanticWindowId === target.expectedSemanticWindowId,
      );
      const paneId = backing && paneForWindow(backing);
      if (
        !expected ||
        !paneId ||
        !observed ||
        observed.liveSessionId !== target.liveSessionId ||
        observed.linkRevision !== target.linkRevision ||
        observed.expectedSemanticWindowId !== target.expectedSemanticWindowId
      )
        return;
      finishLinkSelection(false);
      beginWindowSwitch(paneId, target.expectedSemanticWindowId, target);
      let resolve!: (selected: boolean) => void;
      const settled = new Promise<boolean>((done) => {
        resolve = done;
      });
      const pending = {
        target,
        paneId,
        layout: snapshot,
        received: false,
        diagnostic: pendingWindowSwitch,
        resolve,
        timer: setTimeout(() => {
          if (linkSelection === pending) finishLinkSelection(false);
        }, 5_000),
      };
      pending.timer.unref?.();
      linkSelection = pending;
      // Register input ordering synchronously, before authority or command awaits.
      paneInput.selectPane(paneId, { presentOptimistically: false, selection: () => settled });
      try {
        if (
          !expected.client.ownsRuntimeAuthority?.("input") &&
          !(await expected.client.requestAuthority("input"))
        ) {
          if (linkSelection === pending) finishLinkSelection(false);
          return;
        }
        const current = liveSelectionTarget();
        if (
          linkSelection !== pending ||
          current?.client !== expected.client ||
          current.daemonGeneration !== expected.daemonGeneration
        ) {
          if (linkSelection === pending) finishLinkSelection(false);
          return;
        }
        const wrapper = (await expected.client.dispatch({
          kind: "semantic-intent",
          ...(pending.diagnostic ? { operationId: pending.diagnostic.traceId } : {}),
          intent: {
            verb: "workspace.window.link.select",
            workspaceName: expected.workspaceName,
            target,
          },
        })) as { kind?: string; operationId?: string; result?: unknown };
        const result = WorkspaceWindowLinkSelectResultSchemaZ.safeParse(wrapper.result);
        if (linkSelection !== pending) return;
        if (
          wrapper.kind !== "semantic-intent" ||
          !result.success ||
          result.data.operationId !== wrapper.operationId ||
          (pending.diagnostic && wrapper.operationId !== pending.diagnostic.traceId) ||
          result.data.daemonInstanceId !== expected.daemonGeneration ||
          result.data.workspaceName !== expected.workspaceName ||
          result.data.target.linkId !== target.linkId ||
          result.data.target.liveSessionId !== target.liveSessionId ||
          result.data.target.linkRevision !== target.linkRevision ||
          result.data.target.expectedSemanticWindowId !== target.expectedSemanticWindowId
        ) {
          finishLinkSelection(false);
          return;
        }
        if (pending.diagnostic) {
          const receiptAtMicros = diagnosticNowMicros();
          if (pending.diagnostic.timing)
            pending.diagnostic.timing.receiptAtMicros = receiptAtMicros;
          diagnose("window-switch-receipt", {
            ...pending.diagnostic,
            operationId: wrapper.operationId,
            selected: true,
            applied: true,
            ...(options.detailedWindowSwitchTiming ? { phaseAtMicros: receiptAtMicros } : {}),
          });
        }
        pending.received = true;
        reconcileLinkSelection(pending.layout);
        await settled;
      } catch {
        if (linkSelection === pending) finishLinkSelection(false);
      }
    },
    sendInput: async (input, parserOrigin) => {
      const probe = rendererProbe();
      const state = probe
        ? (options.generation()?.fastLane?.lane.paneState(paneInput.focusedPane ?? "") ?? null)
        : null;
      const measured = probe?.admit(input, state, nowMicros());
      const sent = await paneInput.sendInput({ input: measured ?? input, parserOrigin });
      if (measured && !sent) probe?.cancel("dispatch-rejected", nowMicros());
    },
    sendInputToPane: async (paneId, input, parserOrigin) => {
      const probe = rendererProbe();
      const state = probe ? (options.generation()?.fastLane?.lane.paneState(paneId) ?? null) : null;
      const measured = probe?.admit(input, state, nowMicros());
      const sent = await paneInput.sendInputToPane(paneId, {
        input: measured ?? input,
        parserOrigin,
      });
      if (measured && !sent) probe?.cancel("dispatch-rejected", nowMicros());
      return sent;
    },
    beginResizePointerIngress(input) {
      if (!options.diagnosticsEnabled) return null;
      const atMicros = diagnosticNowMicros();
      if (
        atMicros === null ||
        !["down", "drag", "up"].includes(input.action) ||
        !Number.isSafeInteger(input.x) ||
        input.x < 0 ||
        !Number.isSafeInteger(input.y) ||
        input.y < 0
      )
        return null;
      try {
        return Object.freeze({
          gestureId: input.gestureId ?? createTraceId(),
          traceId: createTraceId(),
          action: input.action,
          x: input.x,
          y: input.y,
          atMicros,
        });
      } catch {
        return null;
      }
    },
    previewPaneResize(preview) {
      const live = liveResizeTarget();
      const canonicalCells = paneCells(options.layout(), preview.semanticPaneId, preview.axis);
      const state = resizeTransaction.state();
      if (!resizeCommitContext && live && canonicalCells !== null && state.phase === "idle") {
        resizeCommitContext = { source: "pointer", pointerIngress: preview.pointerIngress ?? null };
        captureResizePaneIdentity(preview.semanticPaneId);
        resizeTransaction.begin({
          authorityGeneration: live.daemonGeneration,
          workspaceName: live.workspaceName,
          semanticPaneId: preview.semanticPaneId,
          axis: preview.axis,
          canonicalCells,
        });
      }
      if (resizeCommitContext?.source === "pointer")
        resizeCommitContext = { source: "pointer", pointerIngress: preview.pointerIngress ?? null };
      resizeTransaction.move(preview.cells);
      if (!options.diagnosticsEnabled) return;
      if (pendingResizeGuide) {
        try {
          const guide = preview.globalGuide ?? preview.guide;
          pendingResizeGuide.preview = preview;
          if (preview.pointerIngress) {
            pendingResizeGuide.traceId = preview.pointerIngress.traceId;
            pendingResizeGuide.startedAtMicros = preview.pointerIngress.atMicros;
            pendingResizeGuide.pointerIngress = preview.pointerIngress;
          }
          pendingResizeGuide.guideDigest = createHash("sha256")
            .update(
              `${preview.semanticPaneId}\0${preview.axis}\0${preview.cells}\0${guide.x}\0${guide.y}\0${guide.width}\0${guide.height}`,
            )
            .digest("hex");
        } catch {
          pendingResizeGuide = null;
        }
        return;
      }
      try {
        const startedAtMicros = preview.pointerIngress?.atMicros ?? diagnosticNowMicros();
        if (startedAtMicros === null) return;
        const active = options.generation();
        const identity = active?.adapter?.paneCanonicalIdentity(preview.semanticPaneId);
        const clientGeneration = active?.client?.getSnapshot().generation;
        if (
          active?.status !== "live" ||
          !active.daemonGeneration ||
          !active.connection ||
          !identity ||
          !Number.isSafeInteger(clientGeneration)
        )
          return;
        const traceId = preview.pointerIngress?.traceId ?? createTraceId();
        const guide = preview.globalGuide ?? preview.guide;
        const guideDigest = createHash("sha256")
          .update(
            `${preview.semanticPaneId}\0${preview.axis}\0${preview.cells}\0${guide.x}\0${guide.y}\0${guide.width}\0${guide.height}`,
          )
          .digest("hex");
        pendingResizeGuide = {
          traceId,
          startedAtMicros,
          preview,
          guideDigest,
          workspaceName: active.connection.workspaceName,
          daemonGeneration: active.daemonGeneration,
          clientGeneration: clientGeneration!,
          rendererEpoch: active.rendererEpoch,
          sourceEpoch: identity.sourceEpoch,
          generation: identity.generation,
          incarnation: identity.incarnation,
          revision: identity.revision,
          stateHash: identity.stateHash,
          cols: identity.cols,
          rows: identity.rows,
          connection: active.connection,
          presentationBeforeDigest:
            lastResizeGuidePresentationDigest ?? resizePresentationDigest(null) ?? "",
          pointerIngress: preview.pointerIngress ?? null,
        };
        diagnose("pane-resize-preview-start", {
          ...resizeDiagnosticDetails(pendingResizeGuide),
          semanticPaneId: preview.semanticPaneId,
          axis: preview.axis,
          cells: preview.cells,
          guide,
          guideDigest,
        });
      } catch {
        pendingResizeGuide = null;
        return;
      }
    },
    resizePane(preview) {
      pendingResizeGuide = null;
      lastResizeGuidePresentationDigest = null;
      if (!resizeCommitContext || resizeCommitContext.source !== "pointer") return;
      resizeCommitContext = { source: "pointer", pointerIngress: preview.pointerIngress ?? null };
      resizeTransaction.move(preview.cells);
      resizeTransaction.release();
      if (options.diagnosticsEnabled)
        try {
          const active = options.generation();
          const identity = active?.adapter?.paneCanonicalIdentity(preview.semanticPaneId);
          diagnose("pane-resize-release", {
            semanticPaneId: preview.semanticPaneId,
            axis: preview.axis,
            requestedCells: preview.cells,
            pointerIngress: preview.pointerIngress ?? null,
            transactionPhase: resizeTransaction.state().phase,
            workspaceName: active?.connection?.workspaceName,
            daemonGeneration: active?.daemonGeneration,
            clientGeneration: active?.client?.getSnapshot().generation,
            rendererEpoch: active?.rendererEpoch,
            sourceEpoch: identity?.sourceEpoch,
            generation: identity?.generation,
            incarnation: identity?.incarnation,
          });
        } catch {
          /* Diagnostics never own gesture completion. */
        }
      // Retain context while a coalesced final target awaits dispatch.
      if (resizeTransaction.state().phase === "idle") resizeCommitContext = null;
    },
    cancelPaneResize() {
      resizeTransaction.cancelDrag();
      pendingResizeGuide = null;
      if (resizeTransaction.state().phase === "idle") resizeCommitContext = null;
    },
    keyboardResize(axis, direction) {
      const paneId = options.focusedPane?.() ?? null;
      if (!paneId) return;
      const beforeCells = paneCells(options.layout(), paneId, axis);
      if (beforeCells === null) return;
      const live = liveResizeTarget();
      if (!live || resizeTransaction.state().phase !== "idle") return;
      if (
        !resizeTransaction.begin({
          authorityGeneration: live.daemonGeneration,
          workspaceName: live.workspaceName,
          semanticPaneId: paneId,
          axis,
          canonicalCells: beforeCells,
        })
      )
        return;
      resizeCommitContext = { source: "keyboard", pointerIngress: null };
      captureResizePaneIdentity(paneId);
      resizeTransaction.move(Math.max(1, beforeCells + direction));
      try {
        resizeTransaction.release();
      } finally {
        if (resizeTransaction.state().phase === "idle") resizeCommitContext = null;
      }
    },
    routeWorkspaceKey(event) {
      const name = event.name.toLowerCase();
      if (event.ctrl && !event.meta && !event.shift && name === "o") {
        this.cyclePane();
        return true;
      }
      if (event.ctrl && !event.meta && !event.shift && name === "t") {
        this.cycleWindow();
        return true;
      }
      if (
        !event.meta ||
        event.ctrl ||
        event.shift ||
        !["left", "right", "up", "down"].includes(name)
      )
        return false;
      const axis = name === "left" || name === "right" ? "cols" : "rows";
      const direction = name === "left" || name === "up" ? -1 : 1;
      this.keyboardResize(axis, direction);
      return true;
    },
    cyclePane() {
      const panes = options.layout().current?.panes.filter(({ pane }) => Boolean(pane)) ?? [];
      if (panes.length < 2) return;
      const focused = options.focusedPane?.() ?? null;
      const activeIndex = panes.findIndex(({ pane }) => pane === focused);
      const fallbackIndex = panes.findIndex(({ active }) => active);
      const currentIndex = activeIndex >= 0 ? activeIndex : fallbackIndex;
      const next = panes[(Math.max(0, currentIndex) + 1) % panes.length]?.pane;
      if (next) paneInput.selectPane(next);
    },
    cycleWindow() {
      const topology = options.layout().windowLinks;
      if (topology) {
        if (topology.links.length < 2) return;
        const current = topology.links.findIndex((link) => link.linkId === topology.activeLinkId);
        const next = topology.links[(current + 1) % topology.links.length]!;
        const target = windowLinkTarget(options.layout(), next.linkId);
        if (target) void this.selectWindowLink(target);
        return;
      }
      const windows = options.layout().windows;
      if (windows.length < 2) return;
      const current = windows.findIndex((window) => window.currentWindow);
      const next = windows[(current + 1 + windows.length) % windows.length];
      const pane = next ? paneForWindow(next) : null;
      const target = next?.semanticWindowId ?? next?.windowName;
      if (!pane || !target) return;
      beginWindowSwitch(pane, target);
      paneInput.selectPane(pane, { presentOptimistically: false });
    },
    async zoomPane(targetPane) {
      const active = options.generation();
      const semanticPaneId = targetPane ?? options.focusedPane?.() ?? null;
      const workspaceName = active?.connection?.workspaceName ?? null;
      const window = options
        .layout()
        .windows.find((window) => window.panes.some((pane) => pane.pane === semanticPaneId));
      if (
        active?.status !== "live" ||
        !active.client ||
        !workspaceName ||
        !semanticPaneId ||
        !window
      )
        return "zoom unavailable: select a live pane first";
      try {
        const response = await active.client.dispatch({
          kind: "owner-action",
          name: "workspace.pane.zoom.toggle",
          input: { workspaceName, semanticPaneId, desired: window.zoomed ? "unzoomed" : "zoomed" },
          operationId: createOperationId(),
        });
        if (options.generation() !== active)
          return "zoom not confirmed: terminal workspace reconnected";
        if (response.kind !== "owner-action" || response.result === null)
          return "zoom not confirmed by the daemon";
        return window.zoomed ? "restored pane layout" : "zoomed pane";
      } catch (error) {
        return `zoom unavailable: ${error instanceof Error ? error.message : String(error)}`;
      }
    },
    async splitPane(direction) {
      const active = options.generation();
      const semanticPaneId = options.focusedPane?.() ?? null;
      const workspaceName = active?.connection?.workspaceName ?? null;
      if (active?.status !== "live" || !active.client || !workspaceName || !semanticPaneId)
        return "split unavailable: terminal workspace is reconnecting";
      try {
        const response = await active.client.dispatch({
          kind: "owner-action",
          name: "workspace.window.split",
          input: { workspaceName, semanticPaneId, direction },
          operationId: createOperationId(),
        });
        if (options.generation() !== active)
          return "split not confirmed: terminal workspace reconnected";
        if (response.kind !== "owner-action" || response.result === null)
          return "split not confirmed by the daemon";
        return direction === "right" ? "split pane right" : "split pane down";
      } catch (error) {
        return `split unavailable: ${error instanceof Error ? error.message : String(error)}`;
      }
    },
    async newAgent(name, harness) {
      const active = options.generation();
      const workspaceName = active?.connection?.workspaceName;
      if (active?.status !== "live" || !active.client || !workspaceName)
        throw new Error("Open a live workspace first");
      const response = await active.client.dispatch({
        kind: "owner-action",
        name: "workspace.pane.create",
        input: {
          workspaceName,
          kind: "agent",
          displayTitle: name,
          harnessProfileId: harness,
          role: "implementer",
          placement: { kind: "window" },
        },
        operationId: createOperationId(),
      });
      if (
        options.generation() !== active ||
        response.kind !== "owner-action" ||
        response.result === null
      )
        throw new Error("Agent creation was not confirmed");
      return `Created ${name}`;
    },
    async newWindow() {
      const active = options.generation();
      const workspaceName = active?.connection?.workspaceName ?? null;
      if (active?.status !== "live" || !active.client || !workspaceName)
        return "new window unavailable: terminal workspace is reconnecting";
      try {
        const response = await active.client.dispatch({
          kind: "owner-action",
          name: "workspace.pane.create",
          input: { workspaceName, kind: "terminal", placement: { kind: "window" } },
          operationId: createOperationId(),
        });
        if (options.generation() !== active)
          return "new window not confirmed: terminal workspace reconnected";
        if (response.kind !== "owner-action" || response.result === null)
          return "new window not confirmed by the daemon";
        return "created terminal window";
      } catch (error) {
        return `new window unavailable: ${error instanceof Error ? error.message : String(error)}`;
      }
    },
    async renamePane(semanticPaneId, name) {
      const active = options.generation();
      const workspaceName = active?.connection?.workspaceName ?? null;
      const nextName = name.trim();
      if (active?.status !== "live" || !active.client || !workspaceName || !nextName)
        return "rename unavailable: terminal workspace is reconnecting";
      try {
        const response = await active.client.dispatch({
          kind: "owner-action",
          name: "workspace.rename",
          input: { workspaceName, scope: "pane", semanticPaneId, name: nextName },
          operationId: createOperationId(),
        });
        if (options.generation() !== active)
          return "rename not confirmed: terminal workspace reconnected";
        if (response.kind !== "owner-action" || response.result === null)
          return "rename not confirmed by the daemon";
        return `renamed pane to ${nextName}`;
      } catch (error) {
        return `rename unavailable: ${error instanceof Error ? error.message : String(error)}`;
      }
    },
    async closePane() {
      const active = options.generation();
      const semanticPaneId = options.focusedPane?.() ?? null;
      const workspaceName = active?.connection?.workspaceName ?? null;
      if (active?.status !== "live" || !active.client || !workspaceName || !semanticPaneId)
        return "close unavailable: terminal workspace is reconnecting";
      try {
        const response = await active.client.dispatch({
          kind: "owner-action",
          name: "workspace.pane.kill",
          input: { workspaceName, semanticPaneId },
          operationId: createOperationId(),
        });
        if (options.generation() !== active)
          return "close not confirmed: terminal workspace reconnected";
        if (response.kind !== "owner-action" || response.result === null)
          return "close not confirmed by the daemon";
        return "closed pane";
      } catch (error) {
        return `close unavailable: ${error instanceof Error ? error.message : String(error)}`;
      }
    },
    observeWindowPresentation(semanticWindowId, paneId, windowName) {
      const rename = pendingWindowRename;
      if (
        rename &&
        !rename.presentationPublished &&
        semanticWindowId === rename.target &&
        paneId === rename.paneId &&
        windowName === rename.windowName
      ) {
        rename.presentationPublished = true;
        diagnose("window-rename-presentation", { ...rename });
      }
      const pending = pendingWindowSwitch;
      if (
        !pending ||
        pending.presentationPublished ||
        semanticWindowId !== pending.target ||
        paneId !== pending.paneId
      )
        return;
      try {
        const active = options.generation();
        const identity = active?.adapter?.paneCanonicalIdentity(paneId);
        const clientGeneration = active?.client?.getSnapshot().generation;
        if (
          active?.status !== "live" ||
          active.daemonGeneration !== pending.daemonGeneration ||
          active.rendererEpoch !== pending.rendererEpoch ||
          clientGeneration !== pending.clientGeneration ||
          identity?.sourceEpoch !== pending.sourceEpoch ||
          identity.generation !== pending.generation ||
          identity.incarnation !== pending.incarnation ||
          identity.revision !== pending.revision ||
          identity.stateHash !== pending.stateHash ||
          identity.cols !== pending.cols ||
          identity.rows !== pending.rows
        ) {
          pendingWindowSwitch = null;
          return;
        }
      } catch {
        pendingWindowSwitch = null;
        return;
      }
      pending.presentationPublished = true;
      if (pending.timing && pending.timing.presentationAtMicros === null)
        pending.timing.presentationAtMicros = diagnosticNowMicros();
      diagnose("window-switch-presentation", {
        ...pending,
        ...(pending.timing?.presentationAtMicros == null
          ? {}
          : { phaseAtMicros: pending.timing.presentationAtMicros }),
      });
      maybeRequestWindowSwitchFrame();
    },
    observeDiagnosticWindowFrame() {
      if (!options.diagnosticsEnabled) return null;
      const observedAtMicros = diagnosticNowMicros();
      if (
        diagnosticWindowFrame &&
        observedAtMicros !== null &&
        observedAtMicros > diagnosticWindowFrameExpiresAtMicros
      )
        diagnosticWindowFrame = null;
      const context = diagnosticWindowFrame;
      try {
        const snapshot = options.layout();
        const active = options.generation();
        const visible = snapshot.current;
        const visibleTarget = visible?.semanticWindowId ?? visible?.windowName ?? null;
        const visiblePane = visible ? paneForWindow(visible) : null;
        const identity = visiblePane ? active?.adapter?.paneCanonicalIdentity(visiblePane) : null;
        const presentationDigest = createHash("sha256")
          .update(
            JSON.stringify({
              daemonGeneration: active?.daemonGeneration ?? null,
              clientGeneration: active?.client?.getSnapshot().generation ?? null,
              rendererEpoch: active?.rendererEpoch ?? null,
              presentedFocusedPaneDigest: createHash("sha256")
                .update(options.focusedPane?.() ?? "")
                .digest("hex"),
              rendererFocused: options.rendererFocused?.() ?? true,
              shellPresentation: options.shellPresentation?.() ?? null,
              visibleTarget,
              visiblePane,
              identity: identity
                ? [
                    identity.sourceEpoch,
                    identity.generation,
                    identity.incarnation,
                    identity.revision,
                    identity.stateHash,
                    identity.cols,
                    identity.rows,
                  ]
                : null,
              windows: snapshot.windows.map((window) => [
                window.semanticWindowId ?? null,
                window.windowName,
                window.currentWindow,
                window.cols,
                window.rows,
                window.panes.map((pane) => [
                  pane.pane ?? null,
                  pane.active,
                  pane.left,
                  pane.top,
                  pane.width,
                  pane.height,
                ]),
              ]),
            }),
          )
          .digest("hex");
        const presentationChanged = lastWindowPresentationDigest
          ? presentationDigest !== lastWindowPresentationDigest
          : null;
        lastWindowPresentationDigest = presentationDigest;
        if (!context) return null;
        const targetVisible = visibleTarget === context.target && visiblePane === context.paneId;
        const identityExact =
          active?.status === "live" &&
          active.daemonGeneration === context.daemonGeneration &&
          active.rendererEpoch === context.rendererEpoch &&
          active.client?.getSnapshot().generation === context.clientGeneration &&
          identity?.sourceEpoch === context.sourceEpoch &&
          identity.generation === context.generation &&
          identity.incarnation === context.incarnation &&
          identity.revision === context.revision &&
          identity.stateHash === context.stateHash &&
          identity.cols === context.cols &&
          identity.rows === context.rows;
        const currentSwitch = pendingWindowSwitch;
        const currentRename = pendingWindowRename;
        const settledTargetFrame =
          targetVisible &&
          identityExact &&
          (context.kind === "window-switch"
            ? currentSwitch?.traceId === context.traceId &&
              currentSwitch.layoutPublished &&
              currentSwitch.selectionApplied &&
              currentSwitch.presentationPublished
            : currentRename?.traceId === context.traceId && currentRename.presentationPublished);
        return Object.freeze({
          kind: context.kind,
          traceId: context.traceId,
          targetIdentityDigest: createHash("sha256").update(context.target).digest("hex"),
          paneIdentityDigest: createHash("sha256").update(context.paneId).digest("hex"),
          daemonGeneration: context.daemonGeneration,
          clientGeneration: context.clientGeneration,
          rendererEpoch: context.rendererEpoch,
          sourceEpoch: context.sourceEpoch,
          generation: context.generation,
          incarnation: context.incarnation,
          revision: context.revision,
          stateHash: context.stateHash,
          cols: context.cols,
          rows: context.rows,
          presentationDigest,
          presentationChanged,
          identityExact,
          targetVisible,
          settledTargetFrame,
        });
      } catch {
        return null;
      }
    },
    settleWindowSwitchFrame() {
      const rename = pendingWindowRename;
      if (rename?.presentationPublished) {
        const valid = (() => {
          try {
            const active = options.generation();
            const identity = active?.adapter?.paneCanonicalIdentity(rename.paneId);
            return (
              active?.status === "live" &&
              active.daemonGeneration === rename.daemonGeneration &&
              active.rendererEpoch === rename.rendererEpoch &&
              active.client?.getSnapshot().generation === rename.clientGeneration &&
              identity?.sourceEpoch === rename.sourceEpoch &&
              identity.generation === rename.generation &&
              identity.incarnation === rename.incarnation &&
              identity.revision === rename.revision &&
              identity.stateHash === rename.stateHash &&
              identity.cols === rename.cols &&
              identity.rows === rename.rows
            );
          } catch {
            return false;
          }
        })();
        pendingWindowRename = null;
        if (valid) {
          retireDiagnosticWindowFrameAfterQuietTail(rename.traceId);
          const renamedAtMicros = diagnosticNowMicros();
          const details = {
            ...rename,
            durationMicros:
              renamedAtMicros === null ? null : renamedAtMicros - rename.startedAtMicros,
          };
          diagnoseCritical(
            `window-rename:${rename.traceId}:presented`,
            "window-rename-presented",
            details,
          );
          let writerHealth = null;
          try {
            writerHealth = options.diagnosticHealth?.() ?? null;
          } catch {
            // Missing health remains explicit in the critical fence.
          }
          diagnoseCritical(`window-rename:${rename.traceId}:fence`, "window-rename-fence", {
            ...details,
            writerHealth,
          });
        }
      }
      if (
        !pendingWindowSwitch?.layoutPublished ||
        !pendingWindowSwitch.selectionApplied ||
        !pendingWindowSwitch.presentationPublished
      )
        return;
      const settled = pendingWindowSwitch;
      try {
        const active = options.generation();
        const identity = active?.adapter?.paneCanonicalIdentity(settled.paneId);
        const clientGeneration = active?.client?.getSnapshot().generation;
        if (
          active?.status !== "live" ||
          active.daemonGeneration !== settled.daemonGeneration ||
          active.rendererEpoch !== settled.rendererEpoch ||
          clientGeneration !== settled.clientGeneration ||
          identity?.sourceEpoch !== settled.sourceEpoch ||
          identity.generation !== settled.generation ||
          identity.incarnation !== settled.incarnation ||
          identity.revision !== settled.revision ||
          identity.stateHash !== settled.stateHash ||
          identity.cols !== settled.cols ||
          identity.rows !== settled.rows
        ) {
          pendingWindowSwitch = null;
          return;
        }
      } catch {
        pendingWindowSwitch = null;
        return;
      }
      pendingWindowSwitch = null;
      retireDiagnosticWindowFrameAfterQuietTail(settled.traceId);
      const frameAtMicros = diagnosticNowMicros();
      const settledDetails = {
        ...settled,
        durationMicros: frameAtMicros === null ? null : frameAtMicros - settled.startedAtMicros,
        ...(options.detailedWindowSwitchTiming && frameAtMicros !== null
          ? { phaseAtMicros: frameAtMicros }
          : {}),
      };
      diagnoseCritical(
        `window-switch:${settled.traceId}:settled`,
        "window-switch-settled",
        settledDetails,
      );
      let writerHealth = null;
      try {
        writerHealth = options.diagnosticHealth?.() ?? null;
      } catch {
        // A missing health proof remains explicit in the retained fence.
      }
      diagnoseCritical(`window-switch:${settled.traceId}:fence`, "window-switch-fence", {
        ...settledDetails,
        writerHealth,
      });
    },
    settleResizeGuideFrame() {
      if (pendingResizeGuide) {
        const settled = pendingResizeGuide;
        pendingResizeGuide = null;
        const settledAtMicros = diagnosticNowMicros();
        let identityExact: boolean;
        let canonicalAfter = null;
        try {
          const active = options.generation();
          const identity = active?.adapter?.paneCanonicalIdentity(settled.preview.semanticPaneId);
          const clientGeneration = active?.client?.getSnapshot().generation;
          const layoutWindow = options.layout().current;
          const layoutPane = layoutWindow?.panes.find(
            ({ pane }) => pane === settled.preview.semanticPaneId,
          );
          canonicalAfter = identity ?? null;
          identityExact =
            active?.status === "live" &&
            active.daemonGeneration === settled.daemonGeneration &&
            active.connection === settled.connection &&
            active.rendererEpoch === settled.rendererEpoch &&
            clientGeneration === settled.clientGeneration &&
            identity?.sourceEpoch === settled.sourceEpoch &&
            identity.generation === settled.generation &&
            identity.incarnation === settled.incarnation &&
            identity.revision >= settled.revision &&
            layoutPane?.width === identity.cols &&
            layoutWindow !== undefined &&
            layoutWindow !== null &&
            nativePaneResizeCells(
              layoutPane,
              "rows",
              layoutWindow.paneBorderStatus,
              layoutWindow.rows,
            ) === identity.rows;
        } catch {
          identityExact = false;
        }
        const guide = settled.preview.globalGuide ?? settled.preview.guide;
        const presentationDigest = resizePresentationDigest(settled.preview);
        lastResizeGuidePresentationDigest = presentationDigest;
        const details = {
          ...resizeDiagnosticDetails(settled),
          semanticPaneId: settled.preview.semanticPaneId,
          axis: settled.preview.axis,
          cells: settled.preview.cells,
          guide,
          guideDigest: settled.guideDigest,
          presentationDigest,
          presentationChanged:
            presentationDigest !== null &&
            settled.presentationBeforeDigest.length === 64 &&
            presentationDigest !== settled.presentationBeforeDigest,
          identityExact,
          canonicalAfter,
          durationMicros:
            settledAtMicros === null ? null : settledAtMicros - settled.startedAtMicros,
        };
        diagnoseCritical(`resize-guide:${settled.traceId}:settled`, "resize-guide-settled", {
          ...details,
        });
        let writerHealth = null;
        try {
          writerHealth = options.diagnosticHealth?.() ?? null;
        } catch {
          // Missing writer health remains explicit in the guide fence.
        }
        diagnoseCritical(`resize-guide:${settled.traceId}:fence`, "resize-guide-fence", {
          ...details,
          writerHealth,
        });
      }
      const pending = paneResizeFrame;
      if (!pending?.frameRequested) return;
      let canonicalAfter = null;
      let identityLineageExact = false;
      try {
        const active = options.generation();
        const identity = active?.adapter?.paneCanonicalIdentity(pending.semanticPaneId);
        const layoutCells = paneCells(options.layout(), pending.semanticPaneId, pending.axis);
        if (identity) {
          canonicalAfter = identity;
          identityLineageExact =
            active?.status === "live" &&
            active.daemonGeneration === pending.daemonGeneration &&
            active.connection === pending.connection &&
            active.rendererEpoch === pending.rendererEpoch &&
            active.client?.getSnapshot().generation === pending.clientGeneration &&
            identity.sourceEpoch === pending.sourceEpoch &&
            identity.generation === pending.generation &&
            identity.incarnation === pending.incarnation &&
            identity.revision >= pending.revision;
          // Layout publication can precede the canonical terminal snapshot. Keep
          // the bounded diagnostic slot until a coherent frame consumes both.
          // A newer operation explicitly supersedes it; diagnostics never hold
          // the resize transaction or request a polling render loop.
          if (
            identityLineageExact &&
            (identity.cols !== paneCells(options.layout(), pending.semanticPaneId, "cols") ||
              identity.rows !== paneCells(options.layout(), pending.semanticPaneId, "rows") ||
              layoutCells !== pending.layoutCells)
          )
            return;
        }
      } catch {
        canonicalAfter = null;
        identityLineageExact = false;
      }
      paneResizeFrame = null;
      const presentationDigest = resizePresentationDigest(null);
      const details = {
        ...resizeDiagnosticDetails(pending),
        canonicalBefore: {
          sourceEpoch: pending.sourceEpoch,
          generation: pending.generation,
          incarnation: pending.incarnation,
          revision: pending.revision,
          stateHash: pending.stateHash,
          cols: pending.cols,
          rows: pending.rows,
        },
        canonicalAfter,
        identityLineageExact,
        presentationDigest,
        presentationChanged:
          presentationDigest !== null &&
          pending.presentationBeforeDigest.length === 64 &&
          presentationDigest !== pending.presentationBeforeDigest,
        changed: pending.layoutCells !== pending.beforeCells,
      };
      diagnoseCritical(
        `pane-resize:${pending.operationId}:settled`,
        "pane-resize-settled",
        details,
      );
      let writerHealth = null;
      try {
        writerHealth = options.diagnosticHealth?.() ?? null;
      } catch {
        // Missing writer health remains explicit in the critical fence.
      }
      diagnoseCritical(`pane-resize:${pending.operationId}:fence`, "pane-resize-fence", {
        ...details,
        writerHealth,
      });
    },
  };
}
