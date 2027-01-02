import { sessionTmuxRun } from "./tmux-unanswered.ts";
import { createPaneReaderResolver } from "./tmux-pane-reader.ts";
import { createNativeBrowserResolver } from "./tmux-native-browser.ts";
import { createNativeSurfaceContextResolver } from "./native-surface-context.ts";
import type { LocalImageOwner } from "../terminal/graphics/local-image-owner.ts";
import { shellEscape } from "./shell.ts";
import {
  createNativeSplitCapabilityProbe,
  createNativeSplitReadiness,
  createStockSplitProbe,
} from "./native-split-capability.ts";
import { executeCanonicalSplitMutation } from "./canonical-split-mutation.ts";
import { createGuardedNativeSplitResize } from "./guarded-native-split-resize.ts";
import { readTmuxVersion } from "@tmux-ide/tmux-bridge";
import { requireSupportedTmuxVersion } from "./tmux-version.ts";
import { PaneSourceDiscovery } from "./pane-source-discovery.ts";
import { createBackgroundNativeCapture } from "./background-native-capture.ts";
import { createOwnedViewerAdapterFactory } from "./owned-viewer-factory.ts";
import { createAuthoredNativeCommandRunner } from "./authored-native-command-runner.ts";
import { createPaneTmux } from "./pane-tmux.ts";
import { AuthoredNativeReceiptEnricher } from "./authored-native-receipt-staging.ts";
import {
  OwnerInteractionObservation,
  nativeInteractionObservationRequested,
} from "./owner-interaction-observation.ts";
import type { SessionRuntimeAutomationAuthority } from "../terminal/session-runtime/semantic-mutation-executor.ts";
import type { SessionRuntimeSemanticIntent } from "@tmux-ide/contracts";
import {
  PaneSourceCredentialAuthority,
  STARTUP_PANE_CREDENTIAL_TIMEOUT_MS,
} from "./pane-source-credentials.ts";
import { createNativeTmuxSessionCreator } from "./tmux-server-session-create.ts";
import type { WorkspacePaneCreateMutationRequest } from "@tmux-ide/contracts";
import { createTmuxSessionMutationFence } from "./tmux-session-mutation-fence.ts";
import { createTmuxSocketPath } from "./tmux-socket-path.ts";
import { createNativeTmuxSessionOpener } from "./tmux-server-session-open.ts";
import { observedAgentSchema } from "./tmux-server-agent-admission.ts";
import { createPaneEditorContextResolver } from "./tmux-pane-editor-context.ts";
import { createHash, randomUUID } from "node:crypto";
import {
  TmuxServerVersionSchemaZ,
  WorkspaceIdSchemaZ,
  WindowLinkTargetSchemaZ,
  type WindowLinkTarget,
} from "@tmux-ide/contracts";
import { WindowSplitLayoutUnavailable } from "../terminal/mirror/window-split-authority.ts";
import { mkdirSync } from "node:fs";
import { z } from "zod";
import type { WorkspaceMultiplexerBackend } from "../command-center/actions/handlers/workspace-multiplexer.ts";
import { isVisibleFleetSession, type LiveSessionSummary } from "../command-center/discovery.ts";
import { WorkspaceTerminalInventoryRuntime } from "../terminal/attachments/native-runtime.ts";
import { createTmuxAgentStatusProbe } from "../terminal/attachments/agent-status-probe.ts";
import { createPaneStreamRuntime } from "../terminal/pane-stream/runtime.ts";
import { createNativeOwnerTeardown } from "./tmux-server-owner-teardown.ts";
import type { TrackTeardownStep } from "./daemon-stop-progress.ts";
import { readSessionKeys } from "../terminal/session-runtime/session-key.ts";
import { liveSessionIdForNativeIdentity } from "./live-session-identity.ts";
import { SessionRuntimeRegistry } from "../terminal/session-runtime/registry.ts";
import { createSessionRuntimeMultiplexerBackend } from "../terminal/session-runtime/multiplexer-backend.ts";
import { TmuxExternalInteractionObserver } from "./tmux-external-interaction-observer.ts";
import { FLEET_FACTS_TMUX_ARGS } from "../command-center/daemon-fleet-facts-observer.ts";
import { createOrphanedControlClientWatch } from "./orphaned-control-clients.ts";
import { InteractionReceiptJournal } from "./interaction-receipt-journal.ts";
import { InteractionObservationStatusStore } from "./interaction-observation-status.ts";
import { InteractionEvidenceAuthority } from "./interaction-evidence-authority.ts";
import {
  createTmuxInteractionObservationHandler,
  externalTmuxInteractionDraft,
} from "./tmux-interaction-observation-handler.ts";
import { WorkspaceMultiplexerAuthority } from "./workspace-multiplexer-verbs.ts";
import {
  WorkspacePaneCreationAuthority,
  createPinnedWorkspaceTmuxAsyncRunner,
  type WorkspacePaneTmuxAuthority,
} from "./workspace-pane-creation.ts";
import { WorkspaceRegistry } from "./workspace-registry.ts";
import {
  createServerGenerationFencedTmuxRunner,
  createServerGenerationFencedTmuxAsyncRunner,
  type NativeTmuxServerIdentity,
} from "./tmux-server-generation-runner.ts";

export interface NativeTmuxServerOwnerOptions {
  readonly localImages?: LocalImageOwner;
  readonly environmentId: string;
  readonly serverId: string;
  readonly generation: string;
  readonly tmuxAuthority: WorkspacePaneTmuxAuthority;
  readonly stateDirectory: string;
  readonly webSocketUrl: string;
  readonly nativeServerIdentity?: NativeTmuxServerIdentity;
  /** Aborted when the daemon stops before this owner is there. */
  readonly signal?: AbortSignal;
  /** Names each step of this owner's teardown for the daemon's stop diagnostics. */
  readonly trackTeardown?: TrackTeardownStep;
}

/** Native display names are not necessarily valid shared-contract record identities. */
function discoveredWorkspaceName(registry: WorkspaceRegistry, sessionName: string): string {
  if (WorkspaceIdSchemaZ.safeParse(sessionName).success && !registry.has(sessionName))
    return sessionName;
  // Existing intent wins even if it occupies a derived ID. Each candidate is
  // deterministic; repeated refreshes retain the already-adopted session alias.
  for (let suffix = 0; suffix <= registry.list().length; suffix += 1) {
    const digest = createHash("sha256")
      .update(`tmux-ide.discovered-workspace.v1\0${sessionName}\0${suffix}`)
      .digest("hex");
    const name = `session-${digest}`;
    if (!registry.has(name)) return name;
  }
  throw new Error("Unable to allocate discovered workspace identity");
}

/** A live session row with the facts the native app's Home shows beside it. */
export interface NativeLiveSessionSummary extends LiveSessionSummary {
  /** Distinct tmux windows of the session (at least one). */
  readonly windowCount: number;
  /** Panes of the session's largest window (#806: streams open window by window). */
  readonly largestWindowPaneCount: number;
  /** tmux `#{session_activity}` in epoch seconds, or null when tmux reports none. */
  readonly lastActivity: number | null;
  /** tmux `#{session_path}`, the session's working directory. */
  readonly sessionPath: string;
}

/** Refresh discovered live membership. A durable workspace only follows its session's name. */
export function createNativeTmuxServerCatalog(
  workspaceRegistry: WorkspaceRegistry,
  run: (
    args: readonly string[],
    signal?: AbortSignal,
    options?: { readonly inventory?: boolean },
  ) => Promise<string>,
  assertOpen: () => void = () => undefined,
  /** Told when the server has no sessions or does not answer; never awaited. */
  onTrouble?: (kind: "no-sessions" | "unanswered") => unknown,
  timeoutMs = 2_000,
): () => Promise<NativeLiveSessionSummary[]> {
  return async (): Promise<NativeLiveSessionSummary[]> => {
    assertOpen();
    const tell = (kind: "no-sessions" | "unanswered"): void => {
      try {
        void Promise.resolve(onTrouble?.(kind)).catch(() => undefined);
      } catch {
        /* A watcher never decides the catalog. */
      }
    };
    const before = workspaceRegistry.sessionNames();
    const raw = await run(
      [
        "-N",
        "if-shell",
        "-F",
        "#{==:#{server_sessions},0}",
        "display-message -p 'tmux-ide-empty-catalog-v1'",
        [
          "list-panes",
          "-a",
          "-F",
          // session_path stays last: tmux rejects tabs in session names but not in paths.
          "#{pid}\t#{session_id}\t#{session_created}\t#{session_name}\t#{pane_id}\t#{window_id}\t#{session_activity}\t#{session_path}",
        ]
          .map(shellEscape)
          .join(" "),
      ],
      AbortSignal.timeout(timeoutMs),
      { inventory: true },
    ).catch((error: unknown) => {
      tell("unanswered");
      throw error;
    });
    assertOpen();
    const rows = new Map<
      string,
      {
        summary: LiveSessionSummary;
        panes: Set<string>;
        windows: Map<string, number>;
        dir: string;
        activity: number | null;
      }
    >();
    // Only the successful server-side zero-session branch proves emptiness.
    // Command errors, unsupported formats and unwitnessed blank output stay failures.
    const empty = raw.trim() === "tmux-ide-empty-catalog-v1";
    if (empty) tell("no-sessions");
    const lines = empty ? [] : raw.trim().split("\n");
    for (const line of lines) {
      const [pid, id, created, name, pane, window, activity, ...pathParts] = line.split("\t");
      const dir = pathParts.join("\t");
      if (
        !pid ||
        !/^\d+$/.test(pid) ||
        !id ||
        !/^\$\d+$/.test(id) ||
        !created ||
        !/^\d+$/.test(created) ||
        !name ||
        !pane ||
        !/^%\d+$/.test(pane) ||
        !window ||
        !/^@\d+$/.test(window) ||
        !dir
      )
        throw new Error("Invalid native server catalog");
      if (!isVisibleFleetSession(name)) continue;
      const liveSessionId = liveSessionIdForNativeIdentity(pid, id, created);
      const row = rows.get(liveSessionId) ?? {
        summary: { liveSessionId, sessionName: name, paneCount: 0 },
        panes: new Set<string>(),
        windows: new Map<string, number>(),
        dir,
        activity: activity && /^\d+$/.test(activity) ? Number(activity) : null,
      };
      if (!row.panes.has(pane)) row.windows.set(window, (row.windows.get(window) ?? 0) + 1);
      row.panes.add(pane);
      rows.set(liveSessionId, row);
    }
    workspaceRegistry.followSessions(
      [...rows.values()].map(({ summary }) => summary),
      before,
    );
    const names = new Set([...rows.values()].map(({ summary }) => summary.sessionName));
    for (const workspace of workspaceRegistry.list())
      if (workspaceRegistry.isVolatile(workspace.name) && !names.has(workspace.sessionName))
        workspaceRegistry.remove(workspace.name);
    for (const { summary, dir } of rows.values())
      if (
        !workspaceRegistry.list().some((workspace) => workspace.sessionName === summary.sessionName)
      )
        workspaceRegistry.add({
          name: discoveredWorkspaceName(workspaceRegistry, summary.sessionName),
          sessionName: summary.sessionName,
          projectDir: dir,
          persistence: "volatile",
        });
    return [...rows.values()].map(({ summary, panes, windows, dir, activity }) => ({
      ...summary,
      paneCount: panes.size,
      windowCount: windows.size,
      largestWindowPaneCount: Math.max(...windows.values()),
      lastActivity: activity,
      sessionPath: dir,
    }));
  };
}

/** One proven server incarnation. Never elects an endpoint or changes ambient tmux authority. */
export async function createNativeTmuxServerOwner(options: NativeTmuxServerOwnerOptions) {
  const generation = z.uuid().parse(options.generation);
  const authority = options.tmuxAuthority;
  requireSupportedTmuxVersion(
    readTmuxVersion({ executable: authority.executablePath, environment: process.env }),
  );
  if (authority.socketSelector.kind !== "path") {
    throw new Error("A server owner requires a proven direct socket authority");
  }
  const socketPath = authority.socketSelector.path;
  mkdirSync(options.stateDirectory, { recursive: true, mode: 0o700 });
  const workspaceRegistry = new WorkspaceRegistry({
    dir: options.stateDirectory,
    listSessions: () => [],
  });
  const sessionMutationFence = createTmuxSessionMutationFence();
  let nativeServerIdentity = options.nativeServerIdentity;
  if (!nativeServerIdentity) {
    const ask = createPinnedWorkspaceTmuxAsyncRunner(authority);
    const answer = await ask(["display-message", "-p", "#{pid}\t#{start_time}"], options.signal);
    const [pid = "", startTime = ""] = answer.split("\t");
    nativeServerIdentity = { pid, startTime };
  }
  const generationRunAsync = createServerGenerationFencedTmuxAsyncRunner(
    authority,
    nativeServerIdentity,
  );
  requireSupportedTmuxVersion(
    await generationRunAsync(["display-message", "-p", "#{version}"], options.signal),
  );
  /** For the chats and the pane credentials, until they don't block any more (#1238). */
  const generationRun = sessionMutationFence.wrap(
    createServerGenerationFencedTmuxRunner(authority, nativeServerIdentity),
  );
  const fencedRunAsync = sessionMutationFence.wrapAsync(generationRunAsync);
  const orphanWatch = createOrphanedControlClientWatch({
    selector: authority.socketSelector,
    serverId: options.serverId,
  });
  void orphanWatch.onOwnership();
  const paneTmux = createPaneTmux({
    run: createPinnedWorkspaceTmuxAsyncRunner(authority),
    server: nativeServerIdentity,
    session: () => sessionMutationFence.snapshot(),
  });
  const multiplexer = new WorkspaceMultiplexerAuthority({
    daemonInstanceId: generation,
    registry: workspaceRegistry,
    tmuxAuthority: authority,
    io: {
      runTmux: (args, output) => fencedRunAsync(args, undefined, output),
      paneTmux,
      runAuthoredNative: createAuthoredNativeCommandRunner({
        environmentId: options.environmentId,
        serverScope: { serverId: options.serverId, generation },
        sessionGuard: () => sessionMutationFence.snapshot(),
        observation: () => observationSelector,
        tmux: paneTmux,
      }),
    },
  });
  const credentialLifetime = new AbortController();
  const paneCreation = new WorkspacePaneCreationAuthority({
    daemonInstanceId: generation,
    registry: workspaceRegistry,
    tmuxAuthority: authority,
    io: {
      runTmux: sessionTmuxRun(
        sessionMutationFence.wrapAsync(generationRunAsync),
        credentialLifetime.signal,
      ),
    },
  });
  let disposed = false;
  let observerStarted: Promise<void> | null = null;
  const interactionReceipts = new InteractionReceiptJournal();
  const interactionEvidence = new InteractionEvidenceAuthority(options.environmentId, {
    serverId: options.serverId,
    generation,
  });
  const interactionObservation = new InteractionObservationStatusStore(options.environmentId, {
    serverId: options.serverId,
    generation,
  });
  const authoredReceiptEnricher = new AuthoredNativeReceiptEnricher({
    journal: interactionReceipts,
    publishRaw: (evidence) => interactionReceipts.appendEvidence(evidence),
    noteGap: () => observationSelector.noteOwnedOperationUncertainty(),
    onFailure: () => observationSelector.failOwnedOperationObservation(),
  });
  const observationSelector = new OwnerInteractionObservation({
    environmentId: options.environmentId,
    serverScope: { serverId: options.serverId, generation },
    tmuxAuthority: authority,
    nativeServerIdentity,
    enabled: nativeInteractionObservationRequested(),
    status: interactionObservation,
    onOwnedPlanComplete: (proof) => {
      sessionRuntimeRegistry.observeOwnedNativePlan(proof);
    },
    publishOwnedEvidence: (decision) => authoredReceiptEnricher.consume(decision),
    publishEvidence: (evidence) => {
      interactionReceipts.appendEvidence(evidence);
    },
  });
  const assertOpen = () => {
    if (disposed) throw new Error("Tmux server owner is retired");
  };
  const sourceCredentials = new PaneSourceCredentialAuthority({
    run: (args) => {
      assertOpen();
      return generationRun(args);
    },
    runAsync: async (args, signal, runOptions) => {
      assertOpen();
      const output = await generationRunAsync(
        args,
        AbortSignal.any([credentialLifetime.signal, ...(signal ? [signal] : [])]),
        runOptions,
      );
      assertOpen();
      return output;
    },
  });
  const sourceDiscovery = new PaneSourceDiscovery(sourceCredentials, () =>
    workspaceRegistry.list(),
  );
  const sessionRuntimeRegistry: SessionRuntimeRegistry = new SessionRuntimeRegistry({
    generation,
    semanticMutations: {
      captureInteractionContext: (intent) => ({
        destination:
          ("semanticPaneId" in intent &&
            interactionEvidence.captureAuthoredEndpoint(
              intent.workspaceName,
              intent.semanticPaneId,
            )) ||
          interactionEvidence.captureUnavailableEndpoint(),
        source: null,
      }),
      validateInteractionContext: (context) => {
        if (
          context.destination.kind !== "pane" ||
          !interactionEvidence.isCurrent(context.destination)
        )
          throw new Error("Interaction target lifetime is no longer current");
      },
      resolveSession: (name) => workspaceRegistry.get(name)?.sessionName ?? null,
      findSessionKeys: (signal) => readSessionKeys(generationRunAsync, signal),
      execute: (operationId, intent, timing, execution, authorizeBeforeEffect, signal) => {
        assertOpen();
        if (intent.verb === "workspace.window.split.resize")
          return executeCanonicalSplitMutation(
            {
              generation,
              registry: sessionRuntimeRegistry,
              resolveSession: (name) => workspaceRegistry.get(name)?.sessionName ?? null,
              runNative: createGuardedNativeSplitResize({
                observation: () => observationSelector,
                runPinnedTmux: fencedRunAsync,
              }),
            },
            operationId,
            intent,
            () => {
              assertOpen();
              if (!authorizeBeforeEffect) throw new Error("Missing execution authorization");
              authorizeBeforeEffect();
            },
          );
        if (intent.verb === "workspace.pane.read")
          return multiplexer.readPane(operationId, intent, execution, {
            authorize: authorizeBeforeEffect,
            signal,
          });
        if (intent.verb === "workspace.pane.send")
          return multiplexer.sendToPane(
            { operationId, expectedDaemonInstanceId: generation, intent },
            execution,
            { authorize: authorizeBeforeEffect, signal },
          );
        if (
          intent.verb === "workspace.window.link.select" ||
          intent.verb === "workspace.window.link.unlink" ||
          intent.verb === "workspace.pane.select"
        ) {
          return multiplexer.mutateWindowLink(
            { operationId, expectedDaemonInstanceId: generation, intent },
            (session, action) => sessionRuntimeRegistry.executeWindowLinkAction(session, action),
            timing,
          );
        }
        if (intent.verb === "workspace.pane.resize") {
          return multiplexer.mutateResize(
            { operationId, expectedDaemonInstanceId: generation, intent },
            (session) => {
              if (!sessionRuntimeRegistry) throw new Error("Session runtime unavailable");
              return sessionRuntimeRegistry.paneResizeTransport(session);
            },
          );
        }
        return multiplexer.mutate(
          { operationId, expectedDaemonInstanceId: generation, intent },
          timing,
          { authorize: authorizeBeforeEffect, signal },
        );
      },
      publishReceipt: (receipt) => interactionReceipts.publish(receipt),
      traceAuthority: { generation, incarnation: null },
    },
    mirror: {
      splitLayoutEpoch: () => observationSelector.nativeServerEpoch,
      splitLayoutPrepare: createNativeSplitReadiness({
        observation: () => observationSelector ?? null,
        runPinnedTmux: fencedRunAsync,
      }),
      splitLayoutCapability: createNativeSplitCapabilityProbe({
        observation: () => observationSelector ?? null,
        runPinnedTmux: fencedRunAsync,
      }),
      splitLayoutStock: createStockSplitProbe({ runPinnedTmux: fencedRunAsync }),
      createOwnedViewerAdapter: createOwnedViewerAdapterFactory({
        environmentId: options.environmentId,
        serverScope: { serverId: options.serverId, generation },
        observation: observationSelector,
        status: interactionObservation,
      }),
      executable: authority.executablePath,
      socketPath,
      resolveSocketPath: createTmuxSocketPath(authority),
      nativeServerIdentity,
      internalReadHookEmission: (pane, marker) => observer.internalReadHookEmission(pane, marker),
    },
  });
  const backgroundCapture = createBackgroundNativeCapture({
    environmentId: options.environmentId,
    serverScope: { serverId: options.serverId, generation },
    observation: () => observationSelector,
    runPinnedTmux: generationRunAsync,
  });
  const terminalInventoryRuntime = new WorkspaceTerminalInventoryRuntime({
    registry: workspaceRegistry,
    sessionRuntimeRegistry,
    tmuxAuthority: { ...authority, trustedCwd: options.stateDirectory, nativeServerIdentity },
    agentStatusProbeFactory: ({ run }) =>
      createTmuxAgentStatusProbe({
        run,
        captureNative: (pane, signal) =>
          backgroundCapture(
            {
              paneId: pane.runtimePaneId,
              nativeIdentity: pane.nativeIdentity ?? null,
              mode: "agent-status",
            },
            signal,
          ),
      }),
    nativeServerEpoch: () => observationSelector.nativeServerEpoch ?? null,
    resolveInteractionEndpoint: (workspaceName, semanticPaneId) =>
      interactionEvidence?.captureAuthoredEndpoint(workspaceName, semanticPaneId) ?? null,
    onInventory: async (snapshot, signal) => {
      multiplexer.adoptPaneInventory(snapshot.panes);
      interactionEvidence.adoptInventory(snapshot.panes);
      await sourceDiscovery.prepare(
        snapshot.panes.map((pane) => ({
          ...pane,
          paneLifetimeId: pane.semanticPaneId
            ? (interactionEvidence?.captureInventoryEndpoint(
                pane.sessionName,
                pane.runtimePaneId,
                pane.semanticPaneId,
              )?.paneLifetimeId ?? null)
            : null,
        })),
        signal,
      );
    },
    onSessionInventory: async (session, snapshot, signal) => {
      multiplexer.adoptSessionPaneInventory(session, snapshot?.panes ?? []);
      interactionEvidence.adoptSessionInventory(session, snapshot?.panes ?? []);
      if (snapshot)
        await sourceDiscovery.prepare(
          snapshot.panes.map((pane) => ({
            ...pane,
            paneLifetimeId: pane.semanticPaneId
              ? (interactionEvidence?.captureInventoryEndpoint(
                  pane.sessionName,
                  pane.runtimePaneId,
                  pane.semanticPaneId,
                )?.paneLifetimeId ?? null)
              : null,
          })),
          signal,
        );
    },
  });
  const observer: TmuxExternalInteractionObserver = new TmuxExternalInteractionObserver({
    daemonInstanceId: generation,
    onAvailability: (available) => observationSelector.stockAvailable(available),
    onGap: (gap) => {
      terminalInventoryRuntime.invalidate();
      observationSelector.stockGap(
        gap.reason === "overflow"
          ? "retention-overflow"
          : gap.reason === "hooks-replaced"
            ? "hooks-replaced"
            : "uncertain-consume",
      );
    },
    internalReadOwnerToken: randomUUID(),
    registry: workspaceRegistry,
    tmuxAuthority: authority,
    io: { runTmux: generationRunAsync },
    resolveCapturedTarget: (target) => {
      const endpoint = interactionEvidence.captureObservedEndpoint(target);
      return endpoint.kind === "pane" ? endpoint : null;
    },
    onUnresolvedObservation: () => {
      observationSelector.stockGap("unresolved-target", 1);
      terminalInventoryRuntime.invalidate();
    },
    onObserved: createTmuxInteractionObservationHandler({
      invalidateInventory: () => terminalInventoryRuntime.invalidate(),
      consumeAuthored: (observation) =>
        sessionRuntimeRegistry.observeTmuxInteraction({
          ...observation,
          operationId: observation.operationId!,
        }),
      publishExternal: (observation) => {
        if (!observationSelector.allowStockPublication()) return;
        interactionReceipts.publish(
          externalTmuxInteractionDraft(
            observation,
            observation.capturedTarget
              ? interactionEvidence.captureObservedEndpoint(observation.capturedTarget)
              : interactionEvidence.captureUnavailableEndpoint(),
          ),
        );
      },
      reportPublicationFailure: () => {
        terminalInventoryRuntime.invalidate();
      },
    }),
  });
  const paneStreamRuntime = createPaneStreamRuntime({
    localImages: options.localImages,
    daemonInstanceId: generation,
    webSocketUrl: options.webSocketUrl,
    sessionRuntimeRegistry,
    semanticPaneCatalog: terminalInventoryRuntime.semanticPaneCatalog,
  });
  const backend = createSessionRuntimeMultiplexerBackend({
    resolvePaneSourceCredential: (credential, session, claimed) =>
      sourceCredentials.resolve(credential, session, claimed),
    resolvePaneSourceBinding: (credential, session, claimed) => {
      const grant = sourceCredentials.resolveBinding(credential, session, claimed);
      return grant ? interactionEvidence.captureSourceBinding(grant) : null;
    },
    registry: sessionRuntimeRegistry,
    resolveSession: (name) => workspaceRegistry.get(name)?.sessionName ?? null,
  });
  const catalog = createNativeTmuxServerCatalog(
    workspaceRegistry,
    generationRunAsync,
    assertOpen,
    orphanWatch.onTrouble,
  );
  const sessionCreator = createNativeTmuxSessionCreator({
    generation,
    registry: workspaceRegistry,
    run: generationRunAsync,
    assertOpen,
  });
  const sessionOpener = createNativeTmuxSessionOpener({
    generation,
    registry: workspaceRegistry,
    run: generationRunAsync,
    assertOpen,
  });
  const openSession = async (liveSessionId: string) => {
    await catalog();
    const result = await sessionOpener.openSession(liveSessionId);
    terminalInventoryRuntime.invalidate();
    return result;
  };
  const resolvePaneEditorContext = createPaneEditorContextResolver({
    generation,
    assertOpen,
    registry: workspaceRegistry,
    catalog,
    inventory: terminalInventoryRuntime,
  });
  const multiplexerBackend: WorkspaceMultiplexerBackend = {
    mutate: async (...args) => {
      assertOpen();
      if (args[0].expectedDaemonInstanceId !== generation)
        throw new Error("Tmux server generation mismatch");
      await catalog();
      observerStarted ??= observer.start();
      await observerStarted;
      assertOpen();
      return backend.mutate(...args);
    },
  };
  const dispose = createNativeOwnerTeardown({
    serverId: options.serverId,
    paneStreams: paneStreamRuntime,
    track: options.trackTeardown,
    markRetired: () => {
      disposed = true;
    },
    begin: (streamsClosed) => {
      credentialLifetime.abort();
      sourceCredentials.dispose();
      authoredReceiptEnricher.dispose();
      const observationDisposal = observationSelector.dispose();
      return [
        ["observation-selector", () => observationDisposal],
        ["session-opener", () => sessionOpener.dispose()],
        ["session-creator", () => sessionCreator.dispose()],
        ["pane-creation", () => paneCreation.dispose()],
        ["pane-streams", () => streamsClosed],
        ["interaction-observer", () => observer.dispose()],
        ["terminal-inventory", () => terminalInventoryRuntime.dispose()],
        ["multiplexer", () => multiplexer.dispose()],
        ["session-runtimes", () => sessionRuntimeRegistry.dispose()],
        ["interaction-receipts", () => interactionReceipts.dispose()],
        ["interaction-evidence", () => interactionEvidence.dispose()],
        ["interaction-observation", () => interactionObservation.dispose()],
      ];
    },
  });
  const giveUp = () => terminalInventoryRuntime.dispose();
  options.signal?.addEventListener("abort", giveUp);
  try {
    await terminalInventoryRuntime.whenReady();
    await catalog();
    await terminalInventoryRuntime.discoverTerminalInventory();
    // One bounded startup pass, sequential to cap subprocess concurrency. New
    // panes/sessions are reconciled on demand, never by a credential poller.
    const startupSignal = AbortSignal.timeout(STARTUP_PANE_CREDENTIAL_TIMEOUT_MS);
    for (const workspace of workspaceRegistry.list()) {
      if (startupSignal.aborted) break;
      try {
        await sourceCredentials.reconcileSessionAsync(workspace.sessionName, startupSignal);
      } catch {
        // A failed grant is unavailable; request-time reconciliation can retry.
      }
    }
    await observationSelector.start();
    observerStarted ??= observer.start();
    await observerStarted;
    options.signal?.throwIfAborted();
  } catch (error) {
    await dispose();
    throw error;
  } finally {
    options.signal?.removeEventListener("abort", giveUp);
  }
  return {
    readServerVersion: async (signal?: AbortSignal) => {
      assertOpen();
      const combined = AbortSignal.any([credentialLifetime.signal, ...(signal ? [signal] : [])]);
      combined.throwIfAborted();
      const output = await generationRunAsync(["display-message", "-p", "#{version}"], combined);
      combined.throwIfAborted();
      assertOpen();
      return TmuxServerVersionSchemaZ.parse(output.trim());
    },
    serverId: options.serverId,
    generation,
    /** #979: this server's fleet facts (`list-panes -a`), read-only. */
    readFleetFacts: (signal?: AbortSignal) => {
      assertOpen();
      return generationRunAsync(FLEET_FACTS_TMUX_ARGS, signal, { inventory: true });
    },
    resolveNativeSurfaceContext: createNativeSurfaceContextResolver({
      generation,
      assertOpen,
      registry: workspaceRegistry,
      catalog,
      inventory: terminalInventoryRuntime,
      run: (args, signal) => generationRunAsync(args, signal),
    }),
    resolvePaneEditorContext,
    nativeBrowser: createNativeBrowserResolver({
      generation,
      assertOpen,
      registry: workspaceRegistry,
      catalog,
      inventory: terminalInventoryRuntime,
      run: generationRunAsync,
    }),
    paneReader: createPaneReaderResolver({
      generation,
      assertOpen,
      registry: workspaceRegistry,
      catalog,
      inventory: terminalInventoryRuntime,
      run: generationRunAsync,
    }),
    catalog,
    readWindowSplitLayout: async (workspaceName: string, input: WindowLinkTarget) => {
      assertOpen();
      const target = WindowLinkTargetSchemaZ.parse(input);
      const sessions = await catalog();
      assertOpen();
      const sessionName = workspaceRegistry.get(workspaceName)?.sessionName;
      if (
        !sessionName ||
        !sessions.some(
          (row) => row.sessionName === sessionName && row.liveSessionId === target.liveSessionId,
        )
      )
        throw new WindowSplitLayoutUnavailable();
      const resource = await sessionRuntimeRegistry.readWindowSplitLayout(sessionName, target);
      assertOpen();
      return resource;
    },
    openSession,
    openAgent: async (
      liveSessionId: string,
      observed: Parameters<typeof sessionOpener.openAgent>[1],
    ) => {
      const target = observedAgentSchema.parse(observed);
      await catalog();
      try {
        return await sessionOpener.openAgent(liveSessionId, target);
      } finally {
        terminalInventoryRuntime.invalidate();
      }
    },
    createSession: sessionCreator.createSession,
    createSessionPane: async (
      liveSessionId: string,
      request: WorkspacePaneCreateMutationRequest,
    ) => {
      assertOpen();
      await catalog();
      const sessionName = workspaceRegistry.get(request.intent.workspaceName)?.sessionName;
      if (!sessionName) throw new Error("Selected workspace is unavailable");
      const result = await sessionMutationFence.execute({
        liveSessionId,
        sessionName,
        run: generationRunAsync,
        mutate: () => paneCreation.create(request),
      });
      terminalInventoryRuntime.invalidate();
      return result;
    },
    mutateSession: async (
      liveSessionId: string,
      request: Parameters<WorkspaceMultiplexerBackend["mutate"]>[0],
      authenticatedHostClientId?: string,
    ) => {
      assertOpen();
      await catalog();
      const sessionName = workspaceRegistry.get(request.intent.workspaceName)?.sessionName;
      if (!sessionName) throw new Error("Selected workspace is unavailable");
      observerStarted ??= observer.start();
      await observerStarted;
      return sessionMutationFence.execute({
        liveSessionId,
        sessionName,
        run: generationRunAsync,
        mutate: () =>
          multiplexerBackend.mutate(request, authenticatedHostClientId, undefined, true),
      });
    },
    submitAutomationIntent: (
      operationId: string,
      intent: SessionRuntimeSemanticIntent,
      authority: SessionRuntimeAutomationAuthority,
    ) => {
      assertOpen();
      return sessionRuntimeRegistry.submitAutomationIntent(operationId, intent, authority);
    },
    workspaceRegistry,
    nativeServerIdentity,
    /** This server process and the runners fenced to it, for the daemon's chat panes. */
    tmux: { identity: nativeServerIdentity, run: generationRun, runAsync: generationRunAsync },
    interactionReceipts,
    get interactionObservation(): InteractionObservationStatusStore | null {
      return disposed ? null : interactionObservation;
    },
    get interactionEvidence(): InteractionEvidenceAuthority | null {
      return disposed ? null : interactionEvidence;
    },
    resolveInteractionSource: (
      credential: string,
      workspaceName: string,
      claimedSemanticPaneId: string,
    ): ReturnType<InteractionEvidenceAuthority["captureSourceBinding"]> => {
      if (disposed) return null;
      const session = workspaceRegistry.get(workspaceName)?.sessionName;
      if (!session) return null;
      const grant = sourceCredentials.resolveBinding(credential, session, claimedSemanticPaneId);
      return grant ? interactionEvidence.captureSourceBinding(grant) : null;
    },
    multiplexerBackend,
    sessionRuntimeRegistry,
    terminalInventoryRuntime,
    paneStreamRuntime,
    dispose,
  };
}

export type BuiltTmuxServerOwner = Awaited<ReturnType<typeof createNativeTmuxServerOwner>>;
/** An owner as the routes see it: without the raw runners. */
export type NativeTmuxServerOwner = Omit<BuiltTmuxServerOwner, "tmux" | "nativeServerIdentity"> &
  Partial<Pick<BuiltTmuxServerOwner, "nativeServerIdentity">>;
