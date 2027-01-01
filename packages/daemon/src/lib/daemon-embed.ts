import { saveBundledTmuxChecks } from "./bundled-tmux-check.ts";
import { exactTargetAsync } from "@tmux-ide/tmux-bridge/session-target";
import { createPaneReaderResolver } from "./tmux-pane-reader.ts";
import { createNativeBrowserResolver } from "./tmux-native-browser.ts";
import {
  daemonCrashSnapshotStart,
  startDaemonCrashSnapshot,
  type CrashSnapshotSource,
} from "./daemon-crash-snapshot.ts";
import { createNativeSurfaceContextResolver } from "./native-surface-context.ts";
import { NativeSurfaceProviderRegistry } from "../terminal/graphics/native-surface-provider.ts";
import {
  DAEMON_EVENTS_PUSH_HEADER,
  TmuxServerVersionSchemaZ,
  type TmuxServerScope,
} from "@tmux-ide/contracts";
import {
  createNativeSplitCapabilityProbe,
  createNativeSplitReadiness,
  createStockSplitProbe,
} from "./native-split-capability.ts";
import { executeCanonicalSplitMutation } from "./canonical-split-mutation.ts";
import { createGuardedNativeSplitResize } from "./guarded-native-split-resize.ts";
import { WindowLinkTargetSchemaZ } from "@tmux-ide/contracts";
import { WindowSplitLayoutUnavailable } from "../terminal/mirror/window-split-authority.ts";
import { requireSupportedTmuxVersion } from "./tmux-version.ts";
import { assertSessionAtStart, readTmuxAtStart } from "./tmux-at-start.ts";
import { dirname, join } from "node:path";
import { LocalImageOwner, cleanupLocalImageOwner } from "../terminal/graphics/local-image-owner.ts";
import { createClaudeTeamMembershipReader } from "../terminal/attachments/claude-team-names.ts";
import { PaneSourceDiscovery } from "./pane-source-discovery.ts";
import { createTmuxServerPresence } from "./tmux-server-presence.ts";
import { createBackgroundNativeCapture } from "./background-native-capture.ts";
import { createOwnedViewerAdapterFactory } from "./owned-viewer-factory.ts";
import { publishOwnerInteractionReceipt } from "./interaction-receipt-publication.ts";
import { createAuthoredNativeCommandRunner } from "./authored-native-command-runner.ts";
import { createPaneTmux } from "./pane-tmux.ts";
import type { AuthoredExecutionContext } from "../terminal/session-runtime/semantic-mutation-executor.ts";
import { AuthoredNativeReceiptEnricher } from "./authored-native-receipt-staging.ts";
import {
  OwnerInteractionObservation,
  nativeInteractionObservationRequested,
} from "./owner-interaction-observation.ts";
import { createNativeTmuxSessionCreator } from "./tmux-server-session-create.ts";
import { createTmuxSessionMutationFence } from "./tmux-session-mutation-fence.ts";
import { createTmuxSocketPath } from "./tmux-socket-path.ts";
import { createSharedRead } from "./shared-read.ts";
import { createNativeTmuxSessionOpener } from "./tmux-server-session-open.ts";
import { observedAgentSchema } from "./tmux-server-agent-admission.ts";
import { createPaneEditorContextResolver } from "./tmux-pane-editor-context.ts";
import { acceptProjectStarts, stopProjectStarts } from "./project-start.ts";
import { requireDaemonTmuxServer, useDaemonTmuxServer } from "./daemon-tmux-server.ts";
import { createDaemonTmuxServerProof } from "./daemon-tmux-server-proof.ts";
import {
  createServerGenerationFencedTmuxRunner,
  createServerGenerationFencedTmuxAsyncRunner,
} from "./tmux-server-generation-runner.ts";
import { createNativeTmuxServerCatalog, type BuiltTmuxServerOwner } from "./tmux-server-owner.ts";
import { readSessionKeys } from "../terminal/session-runtime/session-key.ts";
import { createEmbeddedTmuxServerOwners } from "./embedded-tmux-server-owners.ts";
import { retirementKeepsGeneration, type TmuxServerOwnerRetirement } from "./tmux-server-owners.ts";
import {
  PANE_STREAM_DAEMON_RESTARTING_CLOSE,
  paneStreamCloseForRetirement,
  type PaneStreamShutdownClose,
} from "../terminal/pane-stream/pane-stream-websocket.ts";
import { type TmuxServerProof } from "./tmux-server-proof.ts";
import { assertCanonicalDaemonServerIntent } from "./canonical-daemon-bootstrap.ts";
import { resolveTmuxServerIntent, resolveRuntimeNamespace } from "./runtime-namespace.ts";
import { createFleetPreviewCapture } from "../command-center/resources/fleet-preview-route.ts";
import { mountTerminalNativeBackingRoute } from "../command-center/resources/terminal-native-backing-route.ts";
import { startOwnedEmbeddedDaemon } from "./embedded-daemon-lifecycle.ts";
/**
 * Programmatic tmux-ide daemon entrypoint.
 *
 * This is the shared runtime used by the standalone daemon process and by
 * embedders such as Electron's main process.
 */

import { readTmuxVersion } from "@tmux-ide/tmux-bridge";
import { randomBytes, randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { createRuntimeTraceWriter } from "./runtime-trace-writer.ts";
import { createServer, type Server } from "node:http";
import { createRequire } from "node:module";
import type { Socket } from "node:net";
import { performance } from "node:perf_hooks";
import { WebSocket, WebSocketServer } from "ws";
import type { DeviceAccess, DeviceGrant } from "../command-center/device-access.ts";
import { ownerBearerMatches } from "../command-center/owner-authority.ts";
import { refuseUpgrade, refuseWebSocket } from "./refuse-upgrade.ts";
import {
  admitDeviceUpgrades,
  answerUnclaimedUpgrades,
  onUpgrade,
} from "../server/upgrade-routes.ts";
import {
  classifyIncomingBrowserRequest,
  rawHeaderValues,
  secretMatches,
} from "../command-center/browser-origin-policy.ts";
import { createTmuxAuthorityReplacementProbe } from "./tmux-authority-replacement.ts";
import { createTmuxSocketFence } from "./tmux-socket-fence.ts";
import { fleetSessionIdForName } from "../command-center/resources/fleet-catalog.ts";
import {
  DAEMON_WIRE_PROTOCOL_VERSION,
  DaemonInstanceIdentitySchemaZ,
  PANE_STREAM_REDEEM_PATH,
  PaneStreamLoopbackWebSocketUrlSchemaZ,
  TERMINAL_ATTACHMENT_REDEEM_PATH,
  TerminalAttachmentLoopbackWebSocketUrlSchemaZ,
  type DaemonInstanceIdentity,
  type SessionRuntimeSemanticIntent,
} from "@tmux-ide/contracts";
import {
  classifySessionInspectionError,
  DaemonSessionMonitor,
  isConfirmedMissingTmuxTarget,
  parseDaemonMonitorPanes,
  readPortProcessFactsAsync,
} from "./daemon-session-monitor.ts";
import { DaemonShutdownError, DaemonStartupError } from "./errors.ts";
import {
  broadcastInteractionReceipt,
  broadcastResourceChanged,
  broadcastTerminalsChanged,
  handleWsEventsConnection,
  reconcileFleetServerObservers,
  setFleetFactsObserverDiagnostics,
  setFleetFactsTmuxRunner,
  setFleetPushSource,
  shutdownWsEventObservation,
} from "../command-center/ws-events.ts";
import { negotiatePush } from "../command-center/fleet-push.ts";
import { createSessionFaviconResolver } from "./session-favicon.ts";
import { FLEET_FACTS_TMUX_ARGS } from "../command-center/daemon-fleet-facts-observer.ts";
import { requestFleetFactsRead } from "../command-center/fleet-facts-trigger.ts";
import type { DaemonRestartRequest } from "./daemon-restart-request.ts";
import {
  setDaemonShutdownBackend,
  setDaemonRestartBackend,
} from "../command-center/actions/handlers/daemon-shutdown.ts";
import type { WorkspaceMultiplexerBackend } from "../command-center/actions/handlers/workspace-multiplexer.ts";
import { isLoopbackAddress, resolveLoopbackBind } from "./loopback-address.ts";
import { retireRemoteAccessSetting } from "./remote-access-removal.ts";
import {
  getDefaultWorkspaceRegistry,
  readWorkspaceRegistrySessionInventory,
  WORKSPACE_REGISTRY_TMUX_TIMEOUT_MS,
  type WorkspaceRegistry,
} from "./workspace-registry.ts";
import {
  createPinnedWorkspaceTmuxRunner,
  createPinnedWorkspaceTmuxAsyncRunner,
  resolveWorkspacePaneTmuxAuthority,
  WorkspacePaneCreationAuthority,
} from "./workspace-pane-creation.ts";
import {
  readLiveSessionSummariesOf,
  readSessionsOf,
  readAdoptedFleetAsync,
  type FleetSessionFacts,
  type SessionsReader,
} from "../command-center/discovery.ts";
import { readCatalogFleet } from "./catalog-fleet-read.ts";
import { WorkspaceOpenAuthority, WorkspaceOpenError } from "./workspace-open.ts";
import { WorkspacePromotionAuthority, WorkspacePromotionError } from "./workspace-promotion.ts";
import { WorkspaceOpenHandoffCoordinator } from "./workspace-open-handoff.ts";
import { FleetLifecycleAuthority } from "./fleet-lifecycle-authority.ts";
import { createSessionCreationServer } from "./session-creation-server.ts";
import { sessionTmuxRun } from "./tmux-unanswered.ts";
import { AppWindowMutationAuthority } from "./app-window-mutation.ts";
import { WorkspaceMultiplexerAuthority } from "./workspace-multiplexer-verbs.ts";
import { replaceOtherUpdater } from "./chrome-updater-owner.ts";
import { getCurrentVersion } from "./update-check.ts";
import { TmuxExternalInteractionObserver } from "./tmux-external-interaction-observer.ts";
import { createOrphanedControlClientWatch } from "./orphaned-control-clients.ts";
import {
  createTmuxInteractionObservationHandler,
  externalTmuxInteractionDraft,
} from "./tmux-interaction-observation-handler.ts";
import { InteractionReceiptJournal } from "./interaction-receipt-journal.ts";
import { InteractionObservationStatusStore } from "./interaction-observation-status.ts";
import { InteractionEvidenceAuthority } from "./interaction-evidence-authority.ts";
import {
  createNativeTerminalAttachmentRuntime,
  type NativeTerminalAttachmentRuntime,
  WorkspaceTerminalInventoryRuntime,
} from "../terminal/attachments/native-runtime.ts";
import { createTmuxAgentStatusProbe } from "../terminal/attachments/agent-status-probe.ts";
import {
  attachTerminalAttachmentWebSocket,
  type TerminalAttachmentWebSocketBoundary,
} from "../server/terminal-attachment-upgrade.ts";
import { attachNativeSurfaceProvider } from "../server/native-surface-provider-upgrade.ts";
import { attachRemoteBridge, type RemoteBridgeBoundary } from "../server/remote-bridge-upgrade.ts";
import { attachPortForward, type PortForwardBoundary } from "../server/port-forward-upgrade.ts";
import { attachChatLane, type ChatLaneBoundary } from "../server/chat-lane-upgrade.ts";
import { ChatService, defaultChatRoot, type ChatHarness } from "../chat/chat-service.ts";
import { daemonRemoteClipboardHub } from "../terminal/remote-bridge/clipboard-hub.ts";
import {
  attachPaneStreamWebSocket,
  type PaneStreamWebSocketBoundary,
} from "../server/pane-stream-upgrade.ts";
import { daemonWebSocketHeartbeat } from "../server/websocket-heartbeat.ts";
import {
  createPaneStreamRuntime,
  type PaneStreamRuntime,
} from "../terminal/pane-stream/runtime.ts";
import { SessionRuntimeRegistry } from "../terminal/session-runtime/registry.ts";
import { createSessionRuntimeObservability } from "../terminal/session-runtime/runtime-observability.ts";
import { createSessionRuntimeMultiplexerBackend } from "../terminal/session-runtime/multiplexer-backend.ts";
import {
  PaneSourceCredentialAuthority,
  reconcilePaneSourceCredentialsAtStartup,
} from "./pane-source-credentials.ts";
import { createSessionNameReader, withSessionNames } from "./renamed-session-actions.ts";
import { setActivationBackend, type ProjectActivationOptions } from "./active-projects.ts";
import { readOrMintEnvironmentId } from "./environment-identity.ts";
import { captureDaemonProvenance } from "./daemon-provenance.ts";
import { logger, registerLogSecret, setLogIdentity } from "./log.ts";
import { startChatRuntime, type ChatRuntime } from "../chat/chat-runtime.ts";
import { createStopProgress, type DaemonStopProgress } from "./daemon-stop-progress.ts";
export type { DaemonStopProgress } from "./daemon-stop-progress.ts";
import { createDaemonPluginSupervisor, pluginsEnabled } from "../plugins/daemon-plugins.ts";
import type { PluginSupervisor } from "../plugins/supervisor.ts";
import {
  canonicalDaemonUrl,
  getCanonicalDaemonInfoPath,
  clearCanonicalDaemonInfoIfOwned,
  clearCanonicalDaemonInfoIfUnchanged,
  inspectCanonicalDaemonInfo,
  isCanonicalDaemonAlive,
  isCanonicalDaemonRecordOwnerProvenDead,
  probeCanonicalDaemonHealth,
  probeCanonicalDaemonIdentity,
  releaseCanonicalDaemonClaim,
  tryAcquireCanonicalDaemonClaim,
  writeCanonicalDaemonInfo,
  matchesCanonicalDaemonPredecessor,
  type CanonicalDaemonClaimIntent,
  type CanonicalDaemonPredecessor,
  type CanonicalDaemonClaim,
  type CanonicalDaemonInfo,
} from "./canonical-daemon.ts";
import { acceptUpgrade } from "./accept-upgrade.ts";

const requireFromHere = createRequire(import.meta.url);
const DEFAULT_HOSTNAME = "127.0.0.1";
const DEFAULT_GRACEFUL_MS = 2000;
const EMBEDDED_SESSION_NAME = "__embedded__";
const TAKEOVER_TIMEOUT_MS = 10_000;
const TAKEOVER_POLL_MS = 50;
const TAKEOVER_DEADLINE_TEST_OVERRIDE = Symbol.for(
  "tmux-ide.daemon-embed.takeover-deadline-ms.test-only",
);

type PackageVersionLoader = () => unknown;

function loadBundledPackage(): unknown {
  return requireFromHere("../../package.json");
}

/**
 * Resolve diagnostic version metadata without making daemon startup depend on
 * package.json being present next to a bundled executable.
 */
export function resolveDaemonProductVersion(
  explicit: string | undefined,
  loadPackage: PackageVersionLoader = loadBundledPackage,
): string {
  if (typeof explicit === "string" && explicit.trim().length > 0) return explicit.trim();
  try {
    const pkg = loadPackage();
    if (pkg && typeof pkg === "object" && "version" in pkg) {
      const version = (pkg as { version?: unknown }).version;
      if (typeof version === "string" && version.trim().length > 0) return version.trim();
    }
  } catch {
    // Bundled/single-file hosts may have no package.json at this relative path.
  }
  return "0.0.0";
}

export interface EmbeddedDaemonOptions {
  /** @internal Headless lifecycle only; explicit reservation, never inferred from ancestry. */
  supervisionId?: string;
  /**
   * @internal How this process came to own the daemon: the foreground
   * `--headless` owner or a host embedding `startEmbeddedDaemon` directly.
   * Stamped into the daemon record for triage; defaults to "embedded".
   */
  launcher?: "headless" | "embedded";
  /**
   * @internal The crash snapshot's file and builder (#783). They live in the
   * chrome adapter, so the process that owns a headless daemon passes them in;
   * without them the daemon writes no snapshot.
   */
  crashSnapshotSource?: CrashSnapshotSource;
  /** @internal Successful previous generation stop in this same process. */
  predecessor?: CanonicalDaemonPredecessor;
  /** @internal Let the foreground lifecycle owner serialize settings restarts. */
  requestRestart?: (request: DaemonRestartRequest) => Promise<void>;
  /** @internal Reconcile existing intent after a retired tmux server generation. */
  restoreTmuxWorkspaces?: boolean;
  sessionName?: string;
  port?: number;
  /** A loopback address, or a name that resolves to nothing else; the rest is refused. */
  bindHostname?: string;
  localBypassToken?: string | null;
  takeoverIfRunning?: boolean;
  silent?: boolean;
  /** Diagnostic product version advertised by daemon.json. */
  productVersion?: string;
  /**
   * @internal Run the plugin host for `~/.tmux-ide/init.lua` and plugins.
   * Only the canonical headless owner sets this; `TMUX_IDE_PLUGINS=0` overrides it.
   */
  plugins?: boolean;
  /**
   * @internal The chat placeholder's argv before `chat <id>` (#893). Defaults
   * to this CLI; tests whose process can't re-run the CLI pass the built one.
   */
  chatPlaceholderCli?: readonly string[];
  /**
   * @internal The chat agents (#933). Defaults to Claude Code's, which ships
   * with tmux-ide; live tests pass a scripted one.
   */
  chatHarnesses?: readonly ChatHarness[];
  /**
   * @internal Paired devices this daemon admits. Nothing in the product passes
   * it yet, so a daemon answers its owner only; tests inject one.
   */
  devices?: DeviceAccess;
  /** @internal The composed HTTP app and server, for the test that walks every route. */
  inspectHttp?: (http: { readonly app: import("hono").Hono; readonly server: Server }) => void;
  /** @deprecated Use bindHostname. */
  hostname?: string;
}

export interface EmbeddedDaemonHandle {
  /** Evidence that this generation must retire before accepting a new tmux server. */
  tmuxAuthorityReplaced?(): Promise<boolean>;
  /** The process of this generation's own tmux server is gone; false while it is only slow. */
  ownTmuxServerGone?(): boolean;
  readonly instanceId: string;
  readonly pid: number;
  readonly port: number;
  readonly apiBaseUrl: string;
  readonly wsUrl: string;
  readonly localBypassToken: string | null;
  /** Diagnostic only: normal pane-stream startup must keep this false. */
  compatibilityTerminalAttachmentRuntimeConstructed(): boolean;
  activateProject(
    projectName: string,
    options?: ProjectActivationOptions,
  ): Promise<{ stop: () => Promise<void> }>;
  /** `restarting`: a new generation follows in this process; streams are told to reconnect. */
  stop(opts?: { gracefulMs?: number; restarting?: boolean }): Promise<void>;
  /** Where a stop is right now; lets a deadline say what was still open (#839). */
  stopDiagnostics?(): DaemonStopProgress;
  /**
   * Last resort for a stop that will not finish: synchronously withdraw
   * daemon.json and the startup claim so the forced exit leaves no stale owner.
   */
  abandon?(): void;
}

function validatePort(port: number): void {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new DaemonStartupError(`Invalid daemon port: ${port}`, "port_invalid");
  }
}

/**
 * Renderer descriptors are always local capabilities, even when the HTTP
 * server listens on a wildcard. Explicit remote-only binds are deliberately
 * unsupported rather than leaking an unreachable or remotely addressable URL.
 */
export function terminalAttachmentWebSocketUrl(bindHostname: string, port: number): string {
  const descriptorHostname =
    bindHostname === "0.0.0.0" ? "127.0.0.1" : bindHostname === "::" ? "::1" : bindHostname;
  if (!["127.0.0.1", "localhost", "::1"].includes(descriptorHostname)) {
    throw new TypeError("Terminal attachment listener must include a canonical loopback address.");
  }
  return TerminalAttachmentLoopbackWebSocketUrlSchemaZ.parse(
    canonicalDaemonUrl("ws", descriptorHostname, port, TERMINAL_ATTACHMENT_REDEEM_PATH),
  );
}

/** Pane-stream descriptors share the loopback-only discipline above. */
export function paneStreamWebSocketUrl(bindHostname: string, port: number): string {
  const descriptorHostname =
    bindHostname === "0.0.0.0" ? "127.0.0.1" : bindHostname === "::" ? "::1" : bindHostname;
  if (!["127.0.0.1", "localhost", "::1"].includes(descriptorHostname)) {
    throw new TypeError("Pane-stream listener must include a canonical loopback address.");
  }
  return PaneStreamLoopbackWebSocketUrlSchemaZ.parse(
    canonicalDaemonUrl("ws", descriptorHostname, port, PANE_STREAM_REDEEM_PATH),
  );
}

/**
 * Start both direct-terminal retirement barriers before awaiting either one.
 * The runtime call closes admission and PTYs; the boundary call detaches the
 * upgrade listener. Returning failures lets the outer daemon shutdown keep
 * retiring legacy transports, HTTP, and canonical publication.
 */
export async function retireTerminalAttachmentTransport(
  runtime: Pick<NativeTerminalAttachmentRuntime, "dispose"> | null,
  boundary: Pick<TerminalAttachmentWebSocketBoundary, "close">,
): Promise<readonly unknown[]> {
  let runtimeDisposal: Promise<void>;
  try {
    runtimeDisposal = runtime?.dispose() ?? Promise.resolve();
  } catch (error) {
    runtimeDisposal = Promise.reject(error);
  }

  let boundaryClose: Promise<void>;
  try {
    boundaryClose = boundary.close();
  } catch (error) {
    boundaryClose = Promise.reject(error);
  }

  const results = await Promise.allSettled([runtimeDisposal, boundaryClose]);
  return results.flatMap((result) => (result.status === "rejected" ? [result.reason] : []));
}

async function pickFreePort(hostname: string): Promise<number> {
  const probe = createServer();
  return await new Promise<number>((resolve, reject) => {
    probe.once("error", reject);
    probe.listen(0, hostname, () => {
      const address = probe.address();
      const port = typeof address === "object" && address ? address.port : null;
      probe.close(() => {
        if (port) resolve(port);
        else reject(new DaemonStartupError("Could not allocate daemon port", "bind_failed"));
      });
    });
  });
}

function bearerToken(authHeader: string | string[] | undefined): string | null {
  const value = Array.isArray(authHeader) ? authHeader[0] : authHeader;
  if (!value?.startsWith("Bearer ")) return null;
  return value.slice("Bearer ".length);
}

/** Only the Authorization header: a `?token=` in the URL is never read. */
function requestToken(req: import("node:http").IncomingMessage): string | null {
  return bearerToken(req.headers.authorization);
}

/**
 * The port forward's off switch (#899): `TMUX_IDE_PORT_FORWARD=off` (or `0`,
 * `false`, `no`) in the daemon's environment at start. On by default.
 */
export function portForwardEnabled(env: NodeJS.ProcessEnv): boolean {
  const raw = env.TMUX_IDE_PORT_FORWARD?.trim().toLowerCase();
  return !(raw === "off" || raw === "0" || raw === "false" || raw === "no");
}

/** One tmux server process, by the pid and start time its runners are fenced to. */
function chatServerIdentity(server: { readonly pid: string; readonly startTime: string }): string {
  return `${server.pid}:${server.startTime}`;
}

/**
 * Ports a forward must never dial: this daemon's own and the canonical
 * daemon's. A loopback-bound daemon trusts loopback peers on some routes, so
 * forwarding one to the Mac would hand any web page there a shell.
 */
export function daemonPorts(
  server: import("node:http").Server,
  canonicalPort: () => number | null = canonicalDaemonPort,
): number[] {
  const ports: number[] = [];
  const address = server.address();
  if (address && typeof address !== "string") ports.push(address.port);
  const canonical = canonicalPort();
  if (canonical !== null) ports.push(canonical);
  return ports;
}

function canonicalDaemonPort(): number | null {
  const canonical = inspectCanonicalDaemonInfo();
  return canonical.status === "valid" ? canonical.info.port : null;
}

/**
 * The gate for the legacy `/ws/events` upgrade.
 *
 * A browser may connect only from the daemon's own served origin; any other
 * page is refused before the upgrade. Every caller, browser or not, must
 * present the per-generation local bypass token, the only credential these
 * upgrades take. It lives in the canonical daemon record (mode 0600 in a 0700
 * directory), so holding it proves the caller runs as this user. Being on
 * loopback proves nothing: any local account, and any page in the user's
 * browser, can reach loopback.
 */
/**
 * `forbidden` (a foreign browser origin, or a duplicated credential header)
 * is refused before the upgrade with 403; `credential-required` is upgraded
 * and closed with 1008, as before, so existing clients keep their close reason.
 */
export type LegacyUpgradeDecision = "authorized" | "forbidden" | "credential-required";

export function decideLegacyUpgrade(
  req: import("node:http").IncomingMessage,
  opts: {
    readonly localBypassToken?: string | null;
    readonly bindHostname?: string | null;
  },
): LegacyUpgradeDecision {
  if (classifyIncomingBrowserRequest(req, opts.bindHostname) === "foreign") {
    return "forbidden";
  }
  if (rawHeaderValues(req, "authorization").length > 1) return "forbidden";
  return secretMatches(requestToken(req), opts.localBypassToken)
    ? "authorized"
    : "credential-required";
}

function rejectUpgradeWithPolicy(
  wss: WebSocketServer,
  req: import("node:http").IncomingMessage,
  socket: Socket,
  head: Buffer,
): void {
  acceptUpgrade(wss, req, socket, head, (ws) => {
    refuseWebSocket(ws, 1008, "Daemon credential required");
  });
}

export function attachWebSockets(
  server: Server,
  opts: {
    localBypassToken?: string | null;
    bindHostname?: string | null;
    daemonIdentity: DaemonInstanceIdentity;
    ownerToken?: string | null;
    readSessions?: SessionsReader;
  },
): {
  closeClients: () => void;
  closeServers: () => Promise<void>;
} {
  const eventsWss = new WebSocketServer({ noServer: true });
  const heartbeat = daemonWebSocketHeartbeat();
  // #979: one answer per upgrade, used for both the 101 header and the socket.
  const eventDevices = new WeakMap<import("node:http").IncomingMessage, DeviceGrant>();
  const eventsSocket = (req: import("node:http").IncomingMessage) => {
    const url = new URL(req.url ?? "/ws/events", "http://daemon.local");
    const mode = url.searchParams.get("mode") === "semantic" ? "semantic" : "legacy";
    const device = eventDevices.get(req) ?? null;
    const ownerAuthorized =
      device !== null || ownerBearerMatches(req.headers.authorization, opts.ownerToken ?? null);
    return {
      mode,
      ownerAuthorized,
      device,
      push: negotiatePush(url.searchParams.get("push"), { mode, ownerAuthorized, device }),
    } as const;
  };
  eventsWss.on("headers", (headers, req) => {
    heartbeat.advertise(headers);
    const { push } = eventsSocket(req);
    if (push.length > 0) headers.push(`${DAEMON_EVENTS_PUSH_HEADER}: ${push.join(",")}`);
  });
  const clients = new Set<WebSocket>();

  const track = (ws: WebSocket): void => {
    clients.add(ws);
    ws.on("close", () => clients.delete(ws));
    ws.on("error", () => clients.delete(ws));
  };

  /** Answers a refused upgrade; true when the caller may go on. */
  const admitted = (
    wss: WebSocketServer,
    req: import("node:http").IncomingMessage,
    socket: import("node:net").Socket,
    head: Buffer,
    device: DeviceGrant | null,
  ): boolean => {
    const decision = decideLegacyUpgrade(req, opts);
    if (decision === "forbidden") {
      refuseUpgrade(socket, 403);
      return false;
    }
    if (decision === "credential-required" && !device) {
      rejectUpgradeWithPolicy(wss, req, socket, head);
      return false;
    }
    return true;
  };

  const stopEvents = onUpgrade(
    server,
    "daemon-events",
    (pathname) => pathname === "/ws/events",
    (req, socket, head, device) => {
      if (!admitted(eventsWss, req, socket, head, device)) return;
      if (device) eventDevices.set(req, device);
      acceptUpgrade(eventsWss, req, socket, head, (ws) => {
        track(ws);
        heartbeat.watch(ws, "ws-events");
        const { mode, ownerAuthorized, push } = eventsSocket(req);
        handleWsEventsConnection(ws, opts.daemonIdentity, {
          mode,
          ownerAuthorized,
          ...(push.length > 0 ? { push } : {}),
          ...(device && { device }),
          ...(opts.readSessions && { readSessions: opts.readSessions }),
        });
      });
    },
  );
  return {
    closeClients: () => {
      for (const ws of clients) {
        if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
          closeWsGoingAway(ws);
        }
      }
    },
    closeServers: async () => {
      stopEvents();
      for (const ws of clients) {
        if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CLOSING) {
          ws.terminate();
        }
      }
      const closeWss = (wss: WebSocketServer) =>
        Promise.race([new Promise<void>((resolve) => wss.close(() => resolve())), delay(100)]);
      await closeWss(eventsWss);
    },
  };
}

function waitForServerClose(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((err) => {
      if (err) reject(err);
      else resolve();
    });
  });
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function generateLocalBypassToken(): string {
  return randomBytes(32).toString("base64url");
}

interface TakeoverDeadline {
  readonly signal: AbortSignal;
  readonly expiresAt: number;
  remainingMs(): number;
  dispose(): void;
}

function createTakeoverDeadline(timeoutMs: number): TakeoverDeadline {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new TypeError("Takeover deadline must be a positive finite duration.");
  }
  const controller = new AbortController();
  const expiresAt = performance.now() + timeoutMs;
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  return {
    signal: controller.signal,
    expiresAt,
    remainingMs: () => Math.max(0, expiresAt - performance.now()),
    dispose: () => clearTimeout(timer),
  };
}

function takeoverTimeoutMs(): number {
  const override = (globalThis as Record<PropertyKey, unknown>)[TAKEOVER_DEADLINE_TEST_OVERRIDE];
  return typeof override === "number" ? override : TAKEOVER_TIMEOUT_MS;
}

function throwTakeoverTimeout(message: string): never {
  throw new DaemonStartupError(message, "canonical_takeover_timeout");
}

function assertTakeoverDeadline(deadline: TakeoverDeadline, message: string): void {
  if (deadline.signal.aborted || deadline.remainingMs() <= 0) throwTakeoverTimeout(message);
}

async function waitForTakeoverPoll(deadline: TakeoverDeadline): Promise<void> {
  assertTakeoverDeadline(deadline, "Canonical daemon did not quiesce before the takeover deadline");
  const waitMs = Math.min(TAKEOVER_POLL_MS, deadline.remainingMs());
  await new Promise<void>((resolve) => {
    const timer = setTimeout(finish, waitMs);
    const onAbort = () => finish();
    function finish(): void {
      clearTimeout(timer);
      deadline.signal.removeEventListener("abort", onAbort);
      resolve();
    }
    deadline.signal.addEventListener("abort", onAbort, { once: true });
  });
  assertTakeoverDeadline(deadline, "Canonical daemon did not quiesce before the takeover deadline");
}

function sameCanonicalInstance(left: CanonicalDaemonInfo, right: CanonicalDaemonInfo): boolean {
  return (
    left.pid === right.pid &&
    left.port === right.port &&
    left.protocolVersion === right.protocolVersion &&
    left.instanceId === right.instanceId &&
    left.startedAt === right.startedAt &&
    left.bindHostname === right.bindHostname
  );
}

async function requestValidatedDaemonShutdown(
  info: CanonicalDaemonInfo,
  deadline: TakeoverDeadline,
  intent: ReturnType<typeof resolveTmuxServerIntent>,
): Promise<void> {
  if (info.supervisionId)
    throw new DaemonStartupError(
      "A supervised daemon cannot be taken over",
      "canonical_takeover_refused",
    );
  const identity = await probeCanonicalDaemonIdentity(info, deadline.signal);
  assertTakeoverDeadline(
    deadline,
    "Canonical daemon did not answer the takeover request before the takeover deadline",
  );
  if (
    !identity ||
    identity.pid !== info.pid ||
    identity.protocolVersion !== info.protocolVersion ||
    identity.protocolVersion !== DAEMON_WIRE_PROTOCOL_VERSION ||
    identity.instanceId !== info.instanceId ||
    identity.startedAt !== info.startedAt
  ) {
    throw new DaemonStartupError(
      "Canonical daemon identity changed before takeover",
      "canonical_takeover_identity_mismatch",
    );
  }
  await assertCanonicalDaemonServerIntent(info, intent);
  assertTakeoverDeadline(deadline, "Tmux server intent proof exceeded the takeover deadline");
  const health = await probeCanonicalDaemonHealth(info, deadline.signal);
  assertTakeoverDeadline(
    deadline,
    "Canonical daemon did not answer the takeover request before the takeover deadline",
  );
  if (
    !health ||
    health.protocolVersion !== info.protocolVersion ||
    health.protocolVersion !== DAEMON_WIRE_PROTOCOL_VERSION
  ) {
    throw new DaemonStartupError(
      "Canonical daemon protocol or health is incompatible with takeover",
      "canonical_takeover_refused",
    );
  }
  const current = inspectCanonicalDaemonInfo();
  if (
    current.status !== "valid" ||
    current.info.supervisionId ||
    !sameCanonicalInstance(current.info, info)
  ) {
    throw new DaemonStartupError(
      "Canonical daemon generation changed before takeover",
      "canonical_takeover_identity_mismatch",
    );
  }

  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (info.authToken) headers.Authorization = `Bearer ${info.authToken}`;

  let response: Response;
  try {
    response = await fetch(
      canonicalDaemonUrl("http", info.bindHostname, info.port, "/api/v2/action/daemon.shutdown"),
      {
        method: "POST",
        headers,
        body: JSON.stringify({ reason: "takeover", expectedInstanceId: info.instanceId }),
        signal: deadline.signal,
      },
    );
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") {
      throw new DaemonStartupError(
        "Canonical daemon did not answer the takeover request in time",
        "canonical_takeover_timeout",
        { cause: error },
      );
    }
    throw new DaemonStartupError(
      "Canonical daemon did not accept the takeover request",
      "canonical_takeover_refused",
      { cause: error as Error },
    );
  }

  const envelope = (await response.json().catch(() => null)) as {
    ok?: unknown;
    result?: { stopping?: unknown };
    error?: { code?: unknown };
  } | null;
  assertTakeoverDeadline(
    deadline,
    "Canonical daemon did not answer the takeover request before the takeover deadline",
  );
  if (envelope?.error?.code === "daemon_instance_mismatch") {
    throw new DaemonStartupError(
      "Canonical daemon generation changed before shutdown",
      "canonical_takeover_identity_mismatch",
    );
  }
  if (!response.ok || envelope?.ok !== true || envelope.result?.stopping !== true) {
    throw new DaemonStartupError(
      `Canonical daemon refused takeover (HTTP ${response.status})`,
      "canonical_takeover_refused",
    );
  }
}

async function waitForTakeoverQuiescence(
  info: CanonicalDaemonInfo,
  deadline: TakeoverDeadline,
): Promise<void> {
  while (!deadline.signal.aborted) {
    const current = inspectCanonicalDaemonInfo();
    if (current.status === "valid" && !sameCanonicalInstance(current.info, info)) {
      throw new DaemonStartupError(
        "Another daemon generation won the takeover race",
        "canonical_already_running",
      );
    }
    const recordOwnerGone =
      current.status === "missing" || (await isCanonicalDaemonRecordOwnerProvenDead(current));
    const [identity, health] = await Promise.all([
      probeCanonicalDaemonIdentity(info, deadline.signal),
      probeCanonicalDaemonHealth(info, deadline.signal),
    ]);
    assertTakeoverDeadline(
      deadline,
      "Canonical daemon retained its generation after accepting takeover",
    );
    if (recordOwnerGone && identity === null && health === null) return;
    await waitForTakeoverPoll(deadline);
  }
  throwTakeoverTimeout("Canonical daemon retained its generation after accepting takeover");
}

async function acquireCanonicalDaemonClaimAfterTakeover(
  info: CanonicalDaemonInfo,
  deadline: TakeoverDeadline,
): Promise<CanonicalDaemonClaim> {
  while (!deadline.signal.aborted) {
    const current = inspectCanonicalDaemonInfo();
    if (current.status === "valid" && !sameCanonicalInstance(current.info, info)) {
      throw new DaemonStartupError(
        "Another daemon generation won the takeover race",
        "canonical_already_running",
      );
    }
    const attempt = tryAcquireCanonicalDaemonClaim();
    if (attempt.status === "acquired") {
      try {
        await waitForTakeoverQuiescence(info, deadline);
        return attempt.claim;
      } catch (error) {
        releaseCanonicalDaemonClaim(attempt.claim);
        throw error;
      }
    }
    if (attempt.status === "invalid") {
      throw new DaemonStartupError(
        `Canonical daemon claim is invalid: ${attempt.detail}`,
        "canonical_record_invalid",
      );
    }
    await waitForTakeoverPoll(deadline);
  }
  throwTakeoverTimeout(
    "Canonical daemon did not release its startup claim after accepting takeover",
  );
}

function acquireCanonicalDaemonClaim(
  intent: CanonicalDaemonClaimIntent = { kind: "ordinary" },
): CanonicalDaemonClaim {
  const attempt = tryAcquireCanonicalDaemonClaim(intent);
  if (attempt.status === "busy") {
    throw new DaemonStartupError(
      `Canonical daemon startup is owned by PID ${attempt.owner.pid}`,
      "canonical_claim_busy",
    );
  }
  if (attempt.status === "invalid") {
    throw new DaemonStartupError(
      `Canonical daemon claim is invalid: ${attempt.detail}`,
      "canonical_record_invalid",
    );
  }
  return attempt.claim;
}

function closeWsGoingAway(ws: WebSocket): void {
  const reason = Buffer.from("going away");
  const payload = Buffer.allocUnsafe(2 + reason.length);
  payload.writeUInt16BE(1001, 0);
  reason.copy(payload, 2);
  const frame = Buffer.concat([Buffer.from([0x88, payload.length]), payload]);
  const socket = (ws as unknown as { _socket?: Socket })._socket;
  if (socket && !socket.destroyed && socket.writable) {
    socket.end(frame);
    return;
  }
  ws.close(1001, reason);
}

async function startHttpServer({
  sessionName,
  requestedPort,
  bindHostname,
  dir,
  localBypassToken,
  silent,
  readProjectAuth,
  tmuxServerProof,
  daemonIdentity,
  workspacePaneCreationBackend,
  chatService,
  chatPaneBackend,
  workspaceOpenBackend,
  workspaceOpenHandoffBackend,
  fleetLifecycleBackend,
  workspacePromotionBackend,
  appWindowMutationBackend,
  workspaceMultiplexerBackend,
  workspaceRegistry,
  terminalInventoryRuntime,
  getTerminalAttachmentRuntime,
  peekTerminalAttachmentRuntime,
  paneStreamRuntime,
  catalogLiveSessions,
  readSessions,
  catalogFleet,
  fleetPreviewCapture,
  sessionRuntimeRegistry,
  serverOwners,
  pluginBackend,
  devices,
  inspectHttp,
}: {
  devices?: DeviceAccess;
  inspectHttp?: EmbeddedDaemonOptions["inspectHttp"];
  serverOwners: Awaited<ReturnType<typeof createEmbeddedTmuxServerOwners>>;
  pluginBackend: PluginSupervisor | null;
  sessionName: string;
  requestedPort: number;
  bindHostname: string;
  dir: string;
  localBypassToken?: string | null;
  silent?: boolean;
  readProjectAuth?: boolean;
  tmuxServerProof: () => Promise<TmuxServerProof | null>;
  daemonIdentity: {
    productVersion: string;
    instanceId: string;
    startedAt: string;
    environmentId?: string;
  };
  workspacePaneCreationBackend: WorkspacePaneCreationAuthority;
  /** The daemon's one ChatService: the lane serves it, the chat runtime owns its panes. */
  chatService: ChatService;
  chatPaneBackend?: ChatRuntime;
  workspaceOpenBackend: WorkspaceOpenAuthority;
  workspaceOpenHandoffBackend: WorkspaceOpenHandoffCoordinator;
  fleetLifecycleBackend: FleetLifecycleAuthority;
  workspacePromotionBackend: WorkspacePromotionAuthority;
  appWindowMutationBackend: AppWindowMutationAuthority;
  workspaceMultiplexerBackend: WorkspaceMultiplexerBackend;
  workspaceRegistry: WorkspaceRegistry;
  sessionRuntimeRegistry: SessionRuntimeRegistry;
  terminalInventoryRuntime: WorkspaceTerminalInventoryRuntime;
  getTerminalAttachmentRuntime: () => NativeTerminalAttachmentRuntime;
  peekTerminalAttachmentRuntime: () => NativeTerminalAttachmentRuntime | null;
  paneStreamRuntime: PaneStreamRuntime;
  catalogLiveSessions: () => ReturnType<typeof readLiveSessionSummariesOf>;
  readSessions: SessionsReader;
  catalogFleet: () => FleetSessionFacts[] | null | Promise<FleetSessionFacts[] | null>;
  fleetPreviewCapture: (
    liveSessionId: string,
    signal?: AbortSignal,
  ) => string | null | Promise<string | null>;
}): Promise<{
  server: Server;
  sockets: Set<Socket>;
  closeClients: () => void;
  closeWsServers: () => Promise<void>;
  terminalAttachmentBoundary: TerminalAttachmentWebSocketBoundary;
  paneStreamBoundary: PaneStreamWebSocketBoundary;
}> {
  const { createApp } = await import("../command-center/server.ts");
  const { getRequestListener } = await import(requireFromHere.resolve("@hono/node-server"));
  const { AuthService } = await import("./auth/auth-service.ts");
  const { AuthConfigSchema } = await import("./auth/types.ts");

  let authConfig = AuthConfigSchema.parse({});
  if (readProjectAuth !== false) {
    try {
      const { resolveConfig } = await import("./resolved-config.ts");
      const { launchConfig } = await resolveConfig(dir);
      if (launchConfig?.auth) authConfig = AuthConfigSchema.parse(launchConfig.auth);
    } catch {
      // Config not readable — use defaults.
    }
  }

  const authService = new AuthService(authConfig.secret);

  let remoteBridge: RemoteBridgeBoundary | null = null;
  let portForward: PortForwardBoundary | null = null;
  const portForwardSwitchedOn = portForwardEnabled(process.env);
  let chatLane: ChatLaneBoundary | null = null;
  const app = createApp({
    tmuxServerOwners: serverOwners.owners,
    tmuxServerOfflineReasons: serverOwners.offlineReasons,
    authService,
    authConfig,
    remoteAccess: {
      bindHostname,
      localBypassToken: localBypassToken ?? null,
      ownerToken: localBypassToken ?? null,
    },
    daemonIdentity,
    tmuxServerProof,
    workspacePaneCreationBackend,
    ...(chatPaneBackend && { chatPaneBackend }),
    workspaceOpenBackend,
    workspaceOpenHandoffBackend,
    fleetLifecycleBackend,
    workspacePromotionBackend,
    appWindowMutationBackend,
    // Named in this function's parameter type since the verb routes shipped and
    // never forwarded, so every multiplexer verb answered "not available from
    // this daemon" in every real process. Only the in-test dispatcher, which is
    // handed the authority directly, ever reached it.
    workspaceMultiplexerBackend,
    workspaceRegistry,
    terminalAttachmentIssueBackend: {
      issue: (request, context) => getTerminalAttachmentRuntime().admission.issue(request, context),
    },
    paneStreamIssueBackend: paneStreamRuntime.coordinator,
    nativeSurfaceProviderSupported: () =>
      serverOwners.isDefaultCurrent() && paneStreamRuntime.nativeSurfaces !== undefined,
    nativeSurfaceProviderAvailable: () =>
      serverOwners.isDefaultCurrent() && paneStreamRuntime.nativeSurfaces?.available === true,
    // These three belong to the machine, not to one tmux server, so they stay
    // when the default server is replaced or comes after the daemon.
    remoteBridgeAvailable: () => remoteBridge !== null && !!localBypassToken,
    portForwardAvailable: () => portForward !== null && portForwardSwitchedOn && !!localBypassToken,
    chatLaneAvailable: () => chatLane !== null && !!localBypassToken,
    // `POST /api/v2/uploads` (#900) into `<stateHome>/uploads`, owner bearer only.
    uploads: {},
    applicationShellInventoryBackend: terminalInventoryRuntime,
    startupReadinessAttachmentBackend: terminalInventoryRuntime,
    catalogLiveSessions,
    readSessions,
    catalogFleet,
    fleetPreviewCapture,
    pluginBackend,
    ...(devices && { devices }),
  });
  mountTerminalNativeBackingRoute(app, {
    ownerToken: localBypassToken ?? null,
    generation: daemonIdentity.instanceId,
    resolveSession: (workspace) => workspaceRegistry.get(workspace)?.sessionName ?? null,
    capture: (session, pane, expected) =>
      sessionRuntimeRegistry.captureNativeBacking(session, pane, expected),
  });
  app.get("/api/daemon/health", (c: { json: (body: unknown, status?: number) => Response }) => {
    return c.json({
      ok: true,
      session: sessionName,
      compatibilityTerminalAttachmentRuntimeConstructed: peekTerminalAttachmentRuntime() !== null,
    });
  });

  const server = createServer(getRequestListener(app.fetch));
  if (devices) admitDeviceUpgrades(server, devices);
  answerUnclaimedUpgrades(server);
  const sockets = new Set<Socket>();
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    // `upgrade` hands the raw TCP socket to our route boundaries. A route can
    // deliberately decline an unrelated path, leaving no protocol-specific
    // owner to observe a later peer reset. Keep error ownership at this common
    // accepted-socket boundary so ECONNRESET is connection-local and can never
    // terminate the canonical daemon during client/session teardown.
    socket.on("error", () => sockets.delete(socket));
  });

  const { closeClients, closeServers: closeWsServers } = attachWebSockets(server, {
    localBypassToken,
    bindHostname,
    daemonIdentity: DaemonInstanceIdentitySchemaZ.parse({
      protocolVersion: DAEMON_WIRE_PROTOCOL_VERSION,
      ...daemonIdentity,
    }),
    ownerToken: localBypassToken,
    readSessions,
  });
  const terminalAttachmentBoundary = attachTerminalAttachmentWebSocket(
    server,
    (create) =>
      (create ? getTerminalAttachmentRuntime() : peekTerminalAttachmentRuntime())?.admission ??
      null,
  );
  const paneStreamSocketBoundary = attachPaneStreamWebSocket(
    server,
    paneStreamRuntime.coordinator,
    PANE_STREAM_REDEEM_PATH,
    () => serverOwners.isDefaultCurrent(),
  );
  const nativeProviderBoundary = paneStreamRuntime.nativeSurfaces
    ? attachNativeSurfaceProvider(
        server,
        paneStreamRuntime.nativeSurfaces,
        localBypassToken ?? null,
        () => serverOwners.isDefaultCurrent(),
      )
    : null;
  remoteBridge = attachRemoteBridge(server, {
    ownerToken: localBypassToken ?? null,
    hub: daemonRemoteClipboardHub,
  });
  portForward = attachPortForward(server, {
    ownerToken: localBypassToken ?? null,
    enabled: () => portForwardSwitchedOn,
    reservedPorts: () => daemonPorts(server),
  });
  chatLane = attachChatLane(server, {
    ownerToken: localBypassToken ?? null,
    chats: chatService,
  });
  const paneStreamBoundary: PaneStreamWebSocketBoundary = {
    async close() {
      portForward?.close();
      portForward = null;
      remoteBridge?.close();
      remoteBridge = null;
      chatLane?.close();
      chatLane = null;
      // Shutdown, not close: chats stay restorable by the next daemon (#893).
      await chatService.shutdown();
      nativeProviderBoundary?.close();
      await paneStreamSocketBoundary.close();
    },
  };
  serverOwners.attach(server);

  try {
    await new Promise<void>((resolve, reject) => {
      const onError = (err: NodeJS.ErrnoException) => {
        server.off("listening", onListening);
        if (err.code === "EADDRINUSE") {
          reject(
            new DaemonStartupError(`Port ${requestedPort} is already in use`, "port_in_use", {
              cause: err,
            }),
          );
        } else {
          reject(
            new DaemonStartupError(
              `Failed to bind daemon on port ${requestedPort}`,
              "bind_failed",
              { cause: err },
            ),
          );
        }
      };
      const onListening = () => {
        server.off("error", onError);
        if (!silent) {
          console.log(
            `[daemon] Command Center on http://${bindHostname}:${requestedPort} (session: ${sessionName})`,
          );
        }
        resolve();
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(requestedPort, bindHostname);
    });
  } catch (error) {
    await Promise.allSettled([
      Promise.resolve().then(() => terminalAttachmentBoundary.close()),
      Promise.resolve().then(() => paneStreamBoundary.close()),
      Promise.resolve().then(() => closeClients()),
      ...[...sockets].map((socket) => Promise.resolve().then(() => socket.destroy())),
      ...(server.listening ? [waitForServerClose(server)] : []),
      Promise.resolve().then(() => closeWsServers()),
    ]);
    throw error;
  }

  inspectHttp?.({ app, server });
  return {
    server,
    sockets,
    closeClients,
    closeWsServers,
    terminalAttachmentBoundary,
    paneStreamBoundary,
  };
}

export async function startEmbeddedDaemon(
  opts: EmbeddedDaemonOptions,
): Promise<EmbeddedDaemonHandle> {
  if (opts.supervisionId && !opts.requestRestart)
    throw new DaemonStartupError(
      "Supervised startup requires the foreground lifecycle owner",
      "canonical_record_invalid",
    );
  return opts.requestRestart
    ? startEmbeddedDaemonGeneration(opts)
    : startOwnedEmbeddedDaemon(opts, startEmbeddedDaemonGeneration);
}

async function startEmbeddedDaemonGeneration(
  opts: EmbeddedDaemonOptions,
): Promise<EmbeddedDaemonHandle> {
  const tmuxServerIntent = resolveTmuxServerIntent();
  requireDaemonTmuxServer();
  const sessionName = opts.sessionName ?? EMBEDDED_SESSION_NAME;
  const sessionless = opts.sessionName == null;
  const requestedBind = opts.bindHostname ?? opts.hostname ?? DEFAULT_HOSTNAME;
  // Awaited for a name only: for an address, the claim below stays synchronous.
  const bindHostname = isLoopbackAddress(requestedBind)
    ? requestedBind
    : await resolveLoopbackBind(requestedBind);
  if (bindHostname === null)
    throw new DaemonStartupError(
      `The daemon listens on this machine only and can't bind to ${JSON.stringify(requestedBind)}. ` +
        "Use 127.0.0.1, ::1 or localhost, and SSH to reach it from another machine.",
      "bind_failed",
    );
  const localBypassToken = opts.localBypassToken ?? generateLocalBypassToken();
  const claimIntent: CanonicalDaemonClaimIntent = opts.supervisionId
    ? { kind: "supervised", supervisionId: opts.supervisionId, predecessor: opts.predecessor }
    : { kind: "ordinary" };
  if (opts.supervisionId) {
    const reserved = inspectCanonicalDaemonInfo();
    const binding =
      reserved.status === "reserved"
        ? reserved.reservation.supervisionId
        : reserved.status === "valid"
          ? reserved.info.supervisionId
          : undefined;
    if (binding !== opts.supervisionId)
      throw new DaemonStartupError(
        "Matching supervisor reservation is required",
        "canonical_record_invalid",
      );
  }
  let claim: CanonicalDaemonClaim;
  if (opts.takeoverIfRunning) {
    const state = inspectCanonicalDaemonInfo();
    if (state.status === "valid" && (await isCanonicalDaemonAlive(state.info))) {
      const takeoverDeadline = createTakeoverDeadline(takeoverTimeoutMs());
      try {
        await requestValidatedDaemonShutdown(state.info, takeoverDeadline, tmuxServerIntent);
        claim = await acquireCanonicalDaemonClaimAfterTakeover(state.info, takeoverDeadline);
      } finally {
        takeoverDeadline.dispose();
      }
    } else {
      claim = acquireCanonicalDaemonClaim(claimIntent);
    }
  } else {
    claim = acquireCanonicalDaemonClaim(claimIntent);
  }
  let startedChats: { dispose(): Promise<void> } | null = null;
  try {
    // After the claim, so only the one owner rewrites the settings.
    retireRemoteAccessSetting();
    const existingCanonical = inspectCanonicalDaemonInfo();
    if (existingCanonical.status === "invalid") {
      if (await isCanonicalDaemonRecordOwnerProvenDead(existingCanonical)) {
        if (!clearCanonicalDaemonInfoIfUnchanged(existingCanonical, claim)) {
          throw new DaemonStartupError(
            "Canonical daemon metadata changed while stale state was being removed",
            "canonical_record_invalid",
          );
        }
      } else {
        throw new DaemonStartupError(
          `Canonical daemon metadata is ${existingCanonical.reason}: ${existingCanonical.detail}. ` +
            "Refusing to start another owner.",
          "canonical_record_invalid",
        );
      }
    } else if (existingCanonical.status === "valid") {
      if (
        (await isCanonicalDaemonAlive(existingCanonical.info)) &&
        !(
          opts.supervisionId &&
          matchesCanonicalDaemonPredecessor(existingCanonical, opts.predecessor, opts.supervisionId)
        )
      ) {
        throw new DaemonStartupError(
          `Canonical daemon is already running on port ${existingCanonical.info.port}`,
          "canonical_already_running",
        );
      } else {
        if (
          !existingCanonical.info.supervisionId &&
          !clearCanonicalDaemonInfoIfUnchanged(existingCanonical, claim)
        ) {
          throw new DaemonStartupError(
            "Canonical daemon metadata changed while stale state was being removed",
            "canonical_already_running",
          );
        }
      }
    }
    // Resolve both tmux selectors before any state read. Registry discovery,
    // explicit-session validation, catalog reads and later mutations must all
    // observe one daemon-generation authority rather than whichever server a
    // caller's ambient TMUX/PATH happens to select.
    // Before that, so a bundled tmux that passed its check is not checked again.
    const productVersion = resolveDaemonProductVersion(opts.productVersion);
    saveBundledTmuxChecks(resolveRuntimeNamespace().daemonInfoDir, productVersion);
    const tmuxAuthority = resolveWorkspacePaneTmuxAuthority();
    useDaemonTmuxServer(tmuxAuthority);
    acceptProjectStarts();
    requireSupportedTmuxVersion(
      readTmuxVersion({ executable: tmuxAuthority.executablePath, environment: process.env }),
    );
    const readTeamMemberships = createClaudeTeamMembershipReader(
      join(resolveRuntimeNamespace().claudeDir, "teams"),
    );
    const catalogTmuxRunner = createPinnedWorkspaceTmuxRunner(tmuxAuthority);
    const catalogTmuxAsyncRunner = createPinnedWorkspaceTmuxAsyncRunner(tmuxAuthority);
    // The one question that the start waits for. Without an answer nothing asks
    // tmux again before the daemon listens (#1091, #1257): the server list's
    // check takes the server in later, with an owner of its own.
    const tmuxAtStart = await readTmuxAtStart(catalogTmuxRunner, catalogTmuxAsyncRunner);
    const initialTmuxProof = tmuxAtStart?.proof ?? null;
    const initialNativeServerIdentity = tmuxAtStart?.identity;
    const sessionMutationFence = createTmuxSessionMutationFence();
    const nativeGenerationTmuxRunner = sessionMutationFence.wrap(
      initialNativeServerIdentity
        ? createServerGenerationFencedTmuxRunner(tmuxAuthority, initialNativeServerIdentity)
        : catalogTmuxRunner,
    );
    const fleetFactsTmuxRunner = initialNativeServerIdentity
      ? createServerGenerationFencedTmuxAsyncRunner(tmuxAuthority, initialNativeServerIdentity)
      : createPinnedWorkspaceTmuxAsyncRunner(tmuxAuthority);
    // Where the event reader reads. It follows the daemon's own server (#1125).
    let eventsServer: Pick<BuiltTmuxServerOwner["tmux"], "runAsync"> & {
      readonly identity: BuiltTmuxServerOwner["tmux"]["identity"] | undefined;
    } = { identity: initialNativeServerIdentity, runAsync: fleetFactsTmuxRunner };
    const serverPresence = createTmuxServerPresence({ server: () => eventsServer.identity });
    /** Aborted when the daemon stops, which must not wait for a tmux that doesn't answer. */
    const sessionReads = new AbortController();
    // The daemon's own server: a predecessor killed without a stop may have
    // left control clients attached to it.
    const defaultServerOrphanWatch = createOrphanedControlClientWatch({
      selector: tmuxAuthority.socketSelector,
      serverId: null,
    });
    void defaultServerOrphanWatch.onOwnership();
    const tmuxAuthorityReplaced = createTmuxAuthorityReplacementProbe(
      tmuxAuthority,
      tmuxAtStart ? catalogTmuxRunner : null,
    );
    const registryTmuxRunner = createPinnedWorkspaceTmuxRunner(tmuxAuthority, {
      timeoutMs: WORKSPACE_REGISTRY_TMUX_TIMEOUT_MS,
    });
    if (!sessionless)
      await assertSessionAtStart(
        sessionName,
        tmuxAuthority,
        tmuxAtStart ? catalogTmuxRunner : null,
      );
    const port = opts.port ?? (await pickFreePort(bindHostname));
    validatePort(port);
    const dir = process.cwd();
    const instanceId = randomUUID();
    const startedAt = new Date().toISOString();
    // Stable across restarts, unlike the per-process nonce above; minted once
    // per daemon state home and re-minted only if its record disappears.
    const environmentId = readOrMintEnvironmentId();

    // Workspace registry: load + reconcile against live tmux sessions on
    // startup. Backwards-compat: if TMUX_IDE_SESSION is set, auto-add it as
    // a workspace so legacy single-session callers (pre-T068) keep working.
    // The registry is the source of truth for /api/project/:name lookups.
    const workspaceRegistry = getDefaultWorkspaceRegistry();
    // Without an answer from tmux every saved workspace stays.
    await workspaceRegistry.load(() =>
      tmuxAtStart
        ? readWorkspaceRegistrySessionInventory(registryTmuxRunner)
        : { status: "unavailable", detail: "tmux did not answer at the start" },
    );
    const paneSourceCredentials = new PaneSourceCredentialAuthority({
      run: (args) => nativeGenerationTmuxRunner(args),
      runAsync: (args, signal, options) => fleetFactsTmuxRunner(args, signal, options),
    });
    const sourceDiscovery = new PaneSourceDiscovery(paneSourceCredentials, () =>
      workspaceRegistry.list(),
    );
    const legacySession = process.env.TMUX_IDE_SESSION;
    if (
      legacySession &&
      !workspaceRegistry.has(legacySession) &&
      !workspaceRegistry.list().some((workspace) => workspace.sessionName === legacySession)
    ) {
      try {
        workspaceRegistry.add({
          name: legacySession,
          sessionName: legacySession,
          projectDir: dir,
        });
      } catch {
        // Already added or persistence failed; non-fatal.
      }
    }
    // Also register the explicit sessionName when the daemon is launched
    // against a specific tmux session (e.g. `node daemon.ts new-name 6060`).
    // Without this the operator has to POST /api/workspaces by hand before
    // /api/sessions / /api/project/:name return anything — which was the
    // dashboard's "terminal not connecting" symptom before this fix.
    if (
      !sessionless &&
      sessionName !== EMBEDDED_SESSION_NAME &&
      !workspaceRegistry.has(sessionName) &&
      !workspaceRegistry.list().some((workspace) => workspace.sessionName === sessionName)
    ) {
      try {
        workspaceRegistry.add({
          name: sessionName,
          sessionName,
          projectDir: dir,
        });
      } catch {
        // Already added or persistence failed; non-fatal.
      }
    }
    if (tmuxAtStart)
      await reconcilePaneSourceCredentialsAtStartup(
        paneSourceCredentials,
        workspaceRegistry.list().map((workspace) => workspace.sessionName),
      );
    const workspacePaneCreation = new WorkspacePaneCreationAuthority({
      daemonInstanceId: instanceId,
      registry: workspaceRegistry,
      tmuxAuthority,
      io: {
        runTmux: sessionTmuxRun(
          sessionMutationFence.wrapAsync(fleetFactsTmuxRunner),
          sessionReads.signal,
        ),
      },
    });
    // Agent chats as tmux panes (#893). Chats whose panes survived the last
    // daemon come back here, dormant until their next prompt.
    // The daemon's chats (#891, #893): one ChatService for the lane and the
    // chat panes. Nothing starts until a chat is created or restored.
    const chatService = new ChatService({
      root: defaultChatRoot(),
      ...(opts.chatHarnesses && { harnesses: opts.chatHarnesses }),
    });
    const chatRuntime = await startChatRuntime({
      service: chatService,
      // Without a server yet, onDefaultServerOwner below gives the chats theirs.
      ...(initialNativeServerIdentity
        ? {
            run: nativeGenerationTmuxRunner,
            serverIdentity: chatServerIdentity(initialNativeServerIdentity),
          }
        : { run: null }),
      // The same server, without blocking.
      runAsync: (args, signal) => fleetFactsTmuxRunner(args, signal),
      workspaces: workspaceRegistry,
      ...(opts.chatPlaceholderCli && { cli: opts.chatPlaceholderCli }),
      log: (message) => logger.warn("chat", message),
    });
    startedChats = chatRuntime;
    const sessionCreationServer = createSessionCreationServer(tmuxAuthority, {
      signal: sessionReads.signal,
    });
    if (initialNativeServerIdentity)
      sessionCreationServer.use({
        identity: initialNativeServerIdentity,
        runAsync: fleetFactsTmuxRunner,
      });
    let ownServerRemoved = (): boolean => false;
    // Both follow the daemon's own server; each operation stays on one (#1149).
    // Neither goes on with a server that someone took off the server list.
    const workspaceOpen = new WorkspaceOpenAuthority({
      daemonInstanceId: instanceId,
      registry: workspaceRegistry,
      tmuxAuthority,
      server: async () => {
        if (ownServerRemoved())
          throw new WorkspaceOpenError("workspace_unavailable", { reason: "tmux_server_removed" });
        return sessionCreationServer.runner();
      },
      // For a registered session a promotion only adds the ids that are missing.
      stampPanes: async (sessionName) => {
        await workspacePromotion.promote({
          expectedDaemonInstanceId: instanceId,
          operationId: randomUUID(),
          intent: { sessionId: fleetSessionIdForName(sessionName) },
        });
      },
    });
    const workspacePromotion = new WorkspacePromotionAuthority({
      daemonInstanceId: instanceId,
      registry: workspaceRegistry,
      tmuxAuthority,
      server: () => {
        if (ownServerRemoved())
          throw new WorkspacePromotionError("promotion_verification_failed", {
            reason: "authority_disposed",
          });
        const { identity, runAsync } = eventsServer;
        return { identity, runTmux: (args, options) => runAsync(args, undefined, options) };
      },
    });
    if (opts.restoreTmuxWorkspaces) {
      for (const workspace of workspaceRegistry.list()) {
        try {
          await workspacePromotion.promote({
            expectedDaemonInstanceId: instanceId,
            operationId: randomUUID(),
            intent: { sessionId: fleetSessionIdForName(workspace.sessionName) },
          });
        } catch (error) {
          // It can close while the daemon starts. Opening one admits it again.
          logger.warn("daemon-lifecycle", "a session could not be restored at startup", {
            workspace: workspace.name,
            error: error instanceof Error ? error.message.slice(0, 200) : String(error),
          });
        }
      }
    }
    const fleetLifecycle = new FleetLifecycleAuthority({
      daemonInstanceId: instanceId,
      productVersion,
      startedAt,
      registry: workspaceRegistry,
      runTmux: sessionTmuxRun(fleetFactsTmuxRunner, sessionReads.signal),
      sessionServer: () => sessionCreationServer.runner(),
      readFleet: () =>
        readAdoptedFleetAsync(workspaceRegistry, (args) =>
          catalogTmuxAsyncRunner(args, sessionReads.signal, { inventory: true }),
        ),
    });
    const appWindowMutation = new AppWindowMutationAuthority({
      daemonInstanceId: instanceId,
      registry: workspaceRegistry,
    });
    const paneTmux = createPaneTmux({
      run: createPinnedWorkspaceTmuxAsyncRunner(tmuxAuthority),
      server: initialNativeServerIdentity ?? null,
      session: () => sessionMutationFence.snapshot(),
    });
    let authoredNativeRunner: ReturnType<typeof createAuthoredNativeCommandRunner> | null = null;
    const workspaceMultiplexer = new WorkspaceMultiplexerAuthority({
      daemonInstanceId: instanceId,
      registry: workspaceRegistry,
      tmuxAuthority,
      ...(initialTmuxProof
        ? {
            io: {
              runTmux: nativeGenerationTmuxRunner,
              paneTmux,
              runAuthoredNative: async (request) => authoredNativeRunner?.(request) ?? null,
            },
          }
        : {}),
    });
    const interactionReceipts = new InteractionReceiptJournal();
    let interactionEvidence: InteractionEvidenceAuthority | null = null;
    let interactionObservation: InteractionObservationStatusStore | null = null;
    const nativeObservationRequested = nativeInteractionObservationRequested();
    let observationSelector: OwnerInteractionObservation | null = null;
    let backgroundCapture: ReturnType<typeof createBackgroundNativeCapture> | null = null;
    let ownedViewerFactory: ReturnType<typeof createOwnedViewerAdapterFactory> | null = null;
    const authoredReceiptEnricher = new AuthoredNativeReceiptEnricher({
      journal: interactionReceipts,
      publishRaw: (evidence) => interactionReceipts.appendEvidence(evidence),
      noteGap: () => observationSelector?.noteOwnedOperationUncertainty(),
      onFailure: () => observationSelector?.failOwnedOperationObservation(),
    });
    let sessionRuntimeRegistry: SessionRuntimeRegistry | null = null;
    let workspaceOpenHandoff: WorkspaceOpenHandoffCoordinator | null = null;
    let terminalInventoryRuntime: WorkspaceTerminalInventoryRuntime | null = null;
    let sessionMonitor: DaemonSessionMonitor | null = null;
    const externalInteractionObserver = new TmuxExternalInteractionObserver({
      daemonInstanceId: instanceId,
      onAvailability: (available) => {
        if (observationSelector) observationSelector.stockAvailable(available);
        else interactionObservation?.setStockAvailable(available);
      },
      onGap: (gap) => {
        terminalInventoryRuntime?.invalidate();
        if (observationSelector)
          observationSelector.stockGap(
            gap.reason === "overflow"
              ? "retention-overflow"
              : gap.reason === "hooks-replaced"
                ? "hooks-replaced"
                : "uncertain-consume",
          );
        else
          interactionObservation?.noteGap(
            gap.reason === "overflow"
              ? "retention-overflow"
              : gap.reason === "hooks-replaced"
                ? "hooks-replaced"
                : "uncertain-consume",
          );
      },
      internalReadOwnerToken: localBypassToken,
      resolveCapturedTarget: (target) => {
        const endpoint = interactionEvidence?.captureObservedEndpoint(target);
        return endpoint?.kind === "pane" ? endpoint : null;
      },
      onUnresolvedObservation: () => {
        if (observationSelector) observationSelector.stockGap("unresolved-target", 1);
        else interactionObservation?.noteGap("unresolved-target", 1);
        terminalInventoryRuntime?.invalidate();
      },
      io: { runTmux: fleetFactsTmuxRunner },
      registry: workspaceRegistry,
      tmuxAuthority,
      // A gap cannot reconstruct historical interactions. Refresh inventory
      // facts while authored operations retain their observation deadlines.
      onObserved: createTmuxInteractionObservationHandler({
        invalidateInventory: () => terminalInventoryRuntime?.invalidate(),
        consumeAuthored: (observation) =>
          sessionRuntimeRegistry?.observeTmuxInteraction({
            ...observation,
            operationId: observation.operationId!,
          }) ?? false,
        publishExternal: (observation) => {
          if (
            observationSelector
              ? !observationSelector.allowStockPublication()
              : nativeObservationRequested
          )
            return;
          if (!interactionEvidence) throw new Error("Scoped interaction evidence is unavailable");
          const draft = externalTmuxInteractionDraft(
            observation,
            observation.capturedTarget
              ? interactionEvidence.captureObservedEndpoint(observation.capturedTarget)
              : interactionEvidence.captureUnavailableEndpoint(),
          );
          interactionReceipts.publish(draft);
          broadcastInteractionReceipt(draft, instanceId);
        },
        reportPublicationFailure: (error) => {
          if (!opts.silent) console.error("[daemon] External interaction receipt failed:", error);
        },
      }),
    });
    const disposeInteractionObservation = async () => {
      authoredReceiptEnricher.dispose();
      const failures: unknown[] = [];
      try {
        await observationSelector?.dispose();
      } catch (error) {
        failures.push(error);
      }
      try {
        await externalInteractionObserver.dispose();
      } catch (error) {
        failures.push(error);
      }
      if (failures.length)
        throw new AggregateError(failures, "Interaction observer retirement failed");
    };
    let terminalAttachmentRuntime: NativeTerminalAttachmentRuntime | null = null;
    let paneStreamRuntime: PaneStreamRuntime | null = null;
    // Declared before the owners so their teardown steps can report into it.
    const stopProgress = createStopProgress();
    let localImages: LocalImageOwner | undefined;
    let serverOwners: Awaited<ReturnType<typeof createEmbeddedTmuxServerOwners>> | null = null;
    /** An embedder that never asks whether tmux was replaced restarts nothing. */
    let replacementWatched = false;
    let defaultFleetScope: TmuxServerScope | null = null;
    let defaultEditorContextRetired = false;
    const defaultDiagnosticsLifetime = new AbortController();
    const defaultSessionCreator = createNativeTmuxSessionCreator({
      generation: instanceId,
      registry: workspaceRegistry,
      run: fleetFactsTmuxRunner,
      assertOpen: () => {
        if (serverOwners?.defaultRetired) throw new Error("Default tmux owner is retired");
      },
    });
    const defaultSessionOpener = createNativeTmuxSessionOpener({
      generation: instanceId,
      registry: workspaceRegistry,
      run: fleetFactsTmuxRunner,
      assertOpen: () => {
        if (serverOwners?.defaultRetired) throw new Error("Default tmux owner is retired");
      },
    });
    let runtimeTraceWriter: ReturnType<typeof createRuntimeTraceWriter> | null = null;
    const closeRuntimeTraceStream = async (incomplete = false): Promise<void> => {
      externalInteractionObserver.setDiagnostics(null);
      setFleetFactsObserverDiagnostics(null);
      await runtimeTraceWriter?.close(incomplete);
    };
    // Plugins reach the daemon's own routes over loopback with the owner token.
    const pluginEndpoint = canonicalDaemonUrl("http", bindHostname, port);
    // Created now so its routes mount with the server; it spawns nothing until
    // start(), which runs once this generation is published.
    const pluginSupervisor =
      opts.plugins && pluginsEnabled()
        ? createDaemonPluginSupervisor({
            productVersion,
            secrets: [localBypassToken],
            endpoint: () =>
              pluginEndpoint ? { baseUrl: pluginEndpoint, ownerToken: localBypassToken } : null,
            tmux: (args) => fleetFactsTmuxRunner(args, AbortSignal.timeout(5000)),
            onCatalogChange: () =>
              broadcastResourceChanged(
                { workspaceName: null, resource: "command-catalog" },
                instanceId,
              ),
          })
        : null;
    let startedServer: Awaited<ReturnType<typeof startHttpServer>>;
    try {
      const selector = tmuxAuthority.socketSelector;
      const executeRuntimeIntent = (
        operationId: string,
        intent: SessionRuntimeSemanticIntent,
        timing?: Parameters<typeof workspaceMultiplexer.mutate>[1],
        execution?: AuthoredExecutionContext,
        authorizeBeforeEffect?: () => void,
        signal?: AbortSignal,
      ) => {
        if (intent.verb === "workspace.window.split.resize") {
          if (!sessionRuntimeRegistry) throw new Error("Session runtime unavailable");
          return executeCanonicalSplitMutation(
            {
              generation: instanceId,
              registry: sessionRuntimeRegistry,
              resolveSession: (name) => workspaceRegistry.get(name)?.sessionName ?? null,
              runNative: createGuardedNativeSplitResize({
                observation: () => observationSelector,
                runPinnedTmux: nativeGenerationTmuxRunner,
              }),
            },
            operationId,
            intent,
            authorizeBeforeEffect,
          );
        }
        if (intent.verb === "workspace.pane.read") {
          return workspaceMultiplexer.readPane(operationId, intent, execution, {
            authorize: authorizeBeforeEffect,
            signal,
          });
        }
        if (intent.verb === "workspace.pane.send") {
          return workspaceMultiplexer.sendToPane(
            { operationId, expectedDaemonInstanceId: instanceId, intent },
            execution,
            { authorize: authorizeBeforeEffect, signal },
          );
        }
        if (
          intent.verb === "workspace.window.link.select" ||
          intent.verb === "workspace.window.link.unlink" ||
          intent.verb === "workspace.pane.select"
        ) {
          return workspaceMultiplexer.mutateWindowLink(
            { operationId, expectedDaemonInstanceId: instanceId, intent },
            (session, action) => {
              if (!sessionRuntimeRegistry) throw new Error("Session runtime unavailable");
              return sessionRuntimeRegistry.executeWindowLinkAction(session, action);
            },
            timing,
          );
        }
        if (intent.verb === "workspace.pane.resize") {
          return workspaceMultiplexer.mutateResize(
            { operationId, expectedDaemonInstanceId: instanceId, intent },
            (session) => {
              if (!sessionRuntimeRegistry) throw new Error("Session runtime unavailable");
              return sessionRuntimeRegistry.paneResizeTransport(session);
            },
          );
        }
        return workspaceMultiplexer.mutate(
          { operationId, expectedDaemonInstanceId: instanceId, intent },
          timing,
          { authorize: authorizeBeforeEffect, signal },
        );
      };
      const runtimeTracePath = process.env.TMUX_IDE_SESSION_RUNTIME_TRACE_LOG;
      runtimeTraceWriter = runtimeTracePath
        ? createRuntimeTraceWriter(
            createWriteStream(runtimeTracePath, { flags: "a", highWaterMark: 64 * 1024 }),
            { processId: `daemon:${process.pid}`, daemonInstanceId: instanceId },
          )
        : null;
      let windowOwnershipDiagnostic:
        | ((phase: string, details?: Record<string, unknown>) => void)
        | undefined;
      const runtimeObservability = runtimeTracePath
        ? createSessionRuntimeObservability({
            // The JSONL stream is the qualifying record. Keep only a small
            // in-memory diagnostic tail so a sustained terminal flood cannot
            // retain tens of thousands of frozen span objects or induce GC
            // pauses on the daemon's input/output event loop.
            capacity: 1_024,
            onSpan: (span) => {
              runtimeTraceWriter?.append(() => ({
                version: 1,
                type: "performance.stage",
                ...span,
              }));
            },
          })
        : undefined;
      if (runtimeTracePath) {
        const publishObserverDiagnostic = (event: object): void => {
          runtimeTraceWriter?.append(() => ({
            version: 1,
            type: "performance.daemon-observer",
            ...event,
            generation: instanceId,
          }));
        };
        const diagnostics = {
          nowMicros: () => Math.floor(performance.now() * 1_000),
          createTraceId: randomUUID,
          publish: publishObserverDiagnostic,
        };
        externalInteractionObserver.setDiagnostics(diagnostics);
        setFleetFactsObserverDiagnostics(diagnostics);
        windowOwnershipDiagnostic = (phase, details = {}) =>
          publishObserverDiagnostic({
            operation: "window-ownership",
            phase,
            atMicros: Math.floor(performance.now() * 1_000),
            ...details,
          });
      }
      const nativeSurfaces =
        process.platform === "darwin" ? new NativeSurfaceProviderRegistry(instanceId) : undefined;
      sessionRuntimeRegistry = new SessionRuntimeRegistry({
        generation: instanceId,
        // An idle client that met the 503 re-reads when the inventory is trusted again.
        onInventoryRecovered: (session) => broadcastTerminalsChanged(session),
        ...(runtimeObservability ? { observability: runtimeObservability } : {}),
        semanticMutations: {
          captureInteractionContext: (intent) => {
            if (!interactionEvidence) throw new Error("Scoped interaction evidence is unavailable");
            return {
              destination:
                ("semanticPaneId" in intent &&
                  interactionEvidence.captureAuthoredEndpoint(
                    intent.workspaceName,
                    intent.semanticPaneId,
                  )) ||
                interactionEvidence.captureUnavailableEndpoint(),
              source: null,
            };
          },
          validateInteractionContext: (context) => {
            if (
              context.destination.kind !== "pane" ||
              !interactionEvidence?.isCurrent(context.destination)
            )
              throw new Error("Interaction target lifetime is no longer current");
          },
          resolveSession: (workspaceName) =>
            workspaceRegistry.get(workspaceName)?.sessionName ?? null,
          findSessionKeys: (signal) => readSessionKeys(fleetFactsTmuxRunner, signal),
          execute: executeRuntimeIntent,
          traceAuthority: { generation: instanceId, incarnation: null },
          publishReceipt: (receipt) =>
            publishOwnerInteractionReceipt(interactionReceipts, receipt, (draft) =>
              broadcastInteractionReceipt(draft, instanceId),
            ),
          publishResourceChange: (change) => broadcastResourceChanged(change, instanceId),
        },
        mirror: {
          // #764 diagnostics (draft only): the window-ownership guard.
          ...(windowOwnershipDiagnostic
            ? { onWindowOwnershipDiagnostic: windowOwnershipDiagnostic }
            : {}),
          onNativeClientPresence: (session, present) =>
            nativeSurfaces?.demand.presence(session, present),
          splitLayoutEpoch: () => observationSelector?.nativeServerEpoch ?? null,
          splitLayoutPrepare: createNativeSplitReadiness({
            observation: () => observationSelector ?? null,
            runPinnedTmux: nativeGenerationTmuxRunner,
          }),
          splitLayoutCapability: createNativeSplitCapabilityProbe({
            observation: () => observationSelector ?? null,
            runPinnedTmux: nativeGenerationTmuxRunner,
          }),
          splitLayoutStock: createStockSplitProbe({
            runPinnedTmux: nativeGenerationTmuxRunner,
          }),
          createOwnedViewerAdapter: () => ownedViewerFactory?.(),
          nativeServerIdentity: initialNativeServerIdentity,
          executable: tmuxAuthority.executablePath,
          resolveSocketPath: createTmuxSocketPath(tmuxAuthority),
          internalReadHookEmission: (runtimePaneId, marker) =>
            externalInteractionObserver.internalReadHookEmission(runtimePaneId, marker),
          ...(selector.kind === "path" ? { socketPath: selector.path } : {}),
          ...(selector.kind === "name" && selector.name !== "default"
            ? { socketName: selector.name }
            : {}),
        },
      });
      workspaceOpenHandoff = new WorkspaceOpenHandoffCoordinator({
        daemonInstanceId: instanceId,
        openProject: (request) => workspaceOpen.open(request),
        adoptLiveSession: (request) => workspacePromotion.promote(request),
        prewarmPrevious: async (workspaceName) => {
          const record = workspaceRegistry.get(workspaceName);
          if (record) await sessionRuntimeRegistry!.prewarmSession(record.sessionName);
        },
        prepareRuntime: async (workspaceName, preferredPaneId) => {
          const record = workspaceRegistry.get(workspaceName);
          if (!record)
            throw new Error(
              `Prepared workspace ${workspaceName} is absent from the durable catalog.`,
            );
          await sessionRuntimeRegistry!.prewarmSession(record.sessionName);
          const consumer = sessionRuntimeRegistry!.connect(
            record.sessionName,
            "workspace-open-prepare",
            `workspace-open-${randomUUID()}`,
          );
          try {
            const layout = await consumer.describe();
            if (layout.degraded || layout.panes.length === 0) {
              throw new Error(
                `Prepared workspace ${workspaceName} has no coherent semantic layout.`,
              );
            }
            const semanticPaneId =
              layout.panes.find((pane) => pane.semanticPaneId === preferredPaneId)
                ?.semanticPaneId ??
              layout.panes.find((pane) => pane.active)?.semanticPaneId ??
              layout.panes[0]!.semanticPaneId;
            const seed = await new Promise<{
              revision: number;
              stateHash: string;
            }>((resolve, reject) => {
              const timeout = setTimeout(
                () => reject(new Error("Timed out awaiting first coherent terminal seed.")),
                5_000,
              );
              void consumer
                .subscribeReplica(semanticPaneId, (update) => {
                  if (update.type !== "terminal.seed") return;
                  clearTimeout(timeout);
                  resolve({ revision: update.revision, stateHash: update.stateHash });
                })
                .catch((error: unknown) => {
                  clearTimeout(timeout);
                  reject(error);
                });
            });
            return {
              semanticPaneId,
              paneCount: layout.panes.length,
              terminalRevision: seed.revision,
              terminalStateHash: seed.stateHash,
            };
          } finally {
            await consumer.close();
          }
        },
      });
      const terminalRuntimeOptions = {
        registry: workspaceRegistry,
        sessionRuntimeRegistry,
        tmuxAuthority: {
          executablePath: tmuxAuthority.executablePath,
          nativeServerIdentity: initialNativeServerIdentity,
          socketSelector: tmuxAuthority.socketSelector,
          trustedCwd: dir,
          socketFence: createTmuxSocketFence(tmuxAuthority, tmuxAuthority.executablePath, {
            TERM: "xterm-256color",
          }),
        },
        cleanUpViews: tmuxAtStart !== null,
        agentStatusProbeFactory: ({ run }) =>
          createTmuxAgentStatusProbe({
            run,
            readTeamMemberships,
            captureNative: (pane, signal) =>
              backgroundCapture?.(
                {
                  paneId: pane.runtimePaneId,
                  nativeIdentity: pane.nativeIdentity ?? null,
                  mode: "agent-status",
                },
                signal,
              ) ?? Promise.resolve(null),
          }),
        nativeServerEpoch: () => observationSelector?.nativeServerEpoch ?? null,
        resolveInteractionEndpoint: (workspaceName, semanticPaneId) =>
          interactionEvidence?.captureAuthoredEndpoint(workspaceName, semanticPaneId) ?? null,
        onInventory: async (snapshot, signal) => {
          workspaceMultiplexer.adoptPaneInventory(snapshot.panes);
          interactionEvidence?.adoptInventory(snapshot.panes);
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
        onSessionInventory: async (sessionName, snapshot, signal) => {
          workspaceMultiplexer.adoptSessionPaneInventory(sessionName, snapshot?.panes ?? []);
          interactionEvidence?.adoptSessionInventory(sessionName, snapshot?.panes ?? []);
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
        ...(runtimeObservability ? { observability: runtimeObservability } : {}),
      } satisfies ConstructorParameters<typeof WorkspaceTerminalInventoryRuntime>[0];
      terminalInventoryRuntime = new WorkspaceTerminalInventoryRuntime(terminalRuntimeOptions);
      // Reconcile only cryptographically marked legacy view sessions before
      // publishing this daemon generation. This neutral cleanup does not
      // construct PTYs, attachment leases, or admission.
      // If tmux stops answering here, the server is left to the server list's
      // check. That builds an owner, which does this cleanup again.
      let serverReady = tmuxAtStart !== null;
      const leaveForLater = (step: string) => (error: unknown) => {
        serverReady = false;
        logger.warn("tmux-server-owners", "the daemon starts without its tmux server", {
          step,
          error: error instanceof Error ? error.message : String(error),
        });
      };
      await terminalInventoryRuntime.whenReady().catch(leaveForLater("view-cleanup"));
      // The background service keeps the crash snapshot for its default server
      // when no chrome updater does (#783). An app-embedded daemon does not: it
      // lives only as long as its window. The timer ends with this generation.
      const snapshotInventory = terminalInventoryRuntime;
      startDaemonCrashSnapshot(
        daemonCrashSnapshotStart(
          opts,
          (args) => fleetFactsTmuxRunner(args),
          () => snapshotInventory.lifecycleState() === "disposed",
        ),
      );
      // An updater that outlived an update of tmux-ide still behaves as before it.
      if (serverReady) {
        try {
          replaceOtherUpdater(nativeGenerationTmuxRunner, getCurrentVersion());
        } catch {
          // The server went away: nothing to replace.
        }
      }
      const getTerminalAttachmentRuntime = (): NativeTerminalAttachmentRuntime => {
        // Its cleanup at the start failed: another one, or no terminal opens any more.
        if (terminalAttachmentRuntime?.lifecycleState() === "failed") {
          void terminalAttachmentRuntime.dispose().catch(() => undefined);
          terminalAttachmentRuntime = null;
        }
        if (terminalAttachmentRuntime) return terminalAttachmentRuntime;
        terminalAttachmentRuntime = createNativeTerminalAttachmentRuntime({
          daemonInstanceId: instanceId,
          webSocketUrl: terminalAttachmentWebSocketUrl(bindHostname, port),
          ...terminalRuntimeOptions,
          inventoryRuntime: terminalInventoryRuntime!,
        });
        void terminalAttachmentRuntime.whenReady().catch(() => undefined);
        return terminalAttachmentRuntime;
      };
      const peekTerminalAttachmentRuntime = (): NativeTerminalAttachmentRuntime | null =>
        terminalAttachmentRuntime;
      // The held canonical claim has already proven and hardened this private root.
      // Local images are optional: unavailable storage retains inline graphics.
      if (process.platform !== "win32") {
        const root = dirname(getCanonicalDaemonInfoPath());
        try {
          if (existingCanonical.status === "valid") {
            await cleanupLocalImageOwner({
              root,
              owner: {
                generation: existingCanonical.info.instanceId,
                pid: existingCanonical.info.pid,
                startedAt: existingCanonical.info.startedAt,
              },
              proveDead: () => isCanonicalDaemonRecordOwnerProvenDead(existingCanonical),
            });
          }
          localImages = await LocalImageOwner.create({
            root,
            generation: instanceId,
            pid: process.pid,
            startedAt,
          });
        } catch {
          localImages = undefined;
        }
      }
      paneStreamRuntime = createPaneStreamRuntime({
        nativeSurfaces,
        localImages,
        daemonInstanceId: instanceId,
        webSocketUrl: paneStreamWebSocketUrl(bindHostname, port),
        sessionRuntimeRegistry,
        semanticPaneCatalog: terminalInventoryRuntime.semanticPaneCatalog,
        ...(runtimeObservability ? { observability: runtimeObservability } : {}),
      });
      const orderedMultiplexerBackend = createSessionRuntimeMultiplexerBackend({
        registry: sessionRuntimeRegistry,
        resolveSession: (workspaceName) =>
          workspaceRegistry.get(workspaceName)?.sessionName ?? null,
        resolvePaneSourceBinding: (credential, resolvedSession, claimedSource) => {
          const grant = paneSourceCredentials.resolveBinding(
            credential,
            resolvedSession,
            claimedSource,
          );
          return grant && interactionEvidence
            ? interactionEvidence.captureSourceBinding(grant)
            : null;
        },
        resolvePaneSourceCredential: (credential, resolvedSession, claimedSource) =>
          paneSourceCredentials.resolve(credential, resolvedSession, claimedSource),
      });
      const actionBackend = {
        mutate: withSessionNames(
          orderedMultiplexerBackend.mutate,
          createSessionNameReader(
            workspaceRegistry,
            fleetFactsTmuxRunner,
            defaultServerOrphanWatch.onTrouble,
          ),
        ),
      };
      if (serverReady)
        await externalInteractionObserver.start().catch(leaveForLater("interaction-observer"));
      serverOwners = await createEmbeddedTmuxServerOwners({
        trackTeardown: stopProgress.track,
        // The background sweep, not a client's request, now notices a server
        // that came back or was replaced; subscribed clients must hear of it.
        onServersChanged: () => {
          reconcileFleetServerObservers();
          broadcastResourceChanged({ workspaceName: null, resource: "fleet-catalog" }, instanceId);
          broadcastResourceChanged(
            { workspaceName: null, resource: "workspace-catalog" },
            instanceId,
          );
        },
        replacementWatched: () => replacementWatched,
        onSweep: () => {
          if (sessionCreationServer.ownGone()) chatRuntime?.serverEnded();
        },
        onDefaultServerOwner: ({ tmux, workspaceRegistry: discovered }) => {
          eventsServer = tmux;
          // A client can be waiting for its answer.
          requestFleetFactsRead();
          sessionCreationServer.use(tmux);
          chatRuntime?.useServer({
            identity: chatServerIdentity(tmux.identity),
            run: tmux.run,
            runAsync: (args, signal) => tmux.runAsync(args, signal),
            workspaces: { get: (name) => discovered.get(name) ?? workspaceRegistry.get(name) },
          });
        },
        localImages,
        environmentId,
        onDefaultScope: async (scope) => {
          defaultFleetScope = scope;
          interactionEvidence = new InteractionEvidenceAuthority(environmentId, scope);
          interactionObservation = new InteractionObservationStatusStore(environmentId, scope);
          observationSelector = new OwnerInteractionObservation({
            environmentId,
            serverScope: scope,
            tmuxAuthority,
            nativeServerIdentity: initialNativeServerIdentity,
            enabled: nativeObservationRequested,
            status: interactionObservation,
            onOwnedPlanComplete: (proof) => {
              sessionRuntimeRegistry?.observeOwnedNativePlan(proof);
            },
            publishOwnedEvidence: (decision) => authoredReceiptEnricher.consume(decision),
            publishEvidence: (evidence) => {
              interactionReceipts.appendEvidence(evidence);
            },
          });
          ownedViewerFactory = createOwnedViewerAdapterFactory({
            environmentId,
            serverScope: scope,
            observation: observationSelector,
            status: interactionObservation,
          });
          backgroundCapture = createBackgroundNativeCapture({
            environmentId,
            serverScope: scope,
            observation: () => observationSelector,
            runPinnedTmux: fleetFactsTmuxRunner,
          });
          authoredNativeRunner = createAuthoredNativeCommandRunner({
            environmentId,
            serverScope: scope,
            sessionGuard: () => sessionMutationFence.snapshot(),
            observation: () => observationSelector,
            tmux: paneTmux,
          });
          observationSelector.stockAvailable(externalInteractionObserver.available);
          if (nativeObservationRequested) interactionObservation.noteGap("uncertain-consume");
          await observationSelector.start();
          await terminalInventoryRuntime!.discoverTerminalInventory();
        },
        defaultAuthority: tmuxAuthority,
        defaultGeneration: instanceId,
        expectedDefaultProofDigest: serverReady ? initialTmuxProof!.digest : null,
        stateDirectory: resolveRuntimeNamespace().runtimeDir,
        webSocketBaseUrl: canonicalDaemonUrl("ws", bindHostname, port),
        defaultOwner: {
          readFleetFacts: (signal?: AbortSignal) =>
            fleetFactsTmuxRunner(FLEET_FACTS_TMUX_ARGS, signal, { inventory: true }),
          readServerVersion: async (signal?: AbortSignal) => {
            const assertCurrent = () => {
              if (
                defaultEditorContextRetired ||
                serverOwners?.defaultRetired ||
                !initialNativeServerIdentity
              )
                throw new Error("Default tmux diagnostics owner is unavailable");
            };
            assertCurrent();
            const combined = AbortSignal.any([
              defaultDiagnosticsLifetime.signal,
              ...(signal ? [signal] : []),
            ]);
            combined.throwIfAborted();
            const output = await fleetFactsTmuxRunner(
              ["display-message", "-p", "#{version}"],
              combined,
            );
            combined.throwIfAborted();
            assertCurrent();
            return TmuxServerVersionSchemaZ.parse(output.trim());
          },
          get interactionObservation() {
            return interactionObservation;
          },
          get interactionEvidence() {
            return interactionEvidence;
          },
          submitAutomationIntent: (operationId, intent, authority) =>
            sessionRuntimeRegistry!.submitAutomationIntent(operationId, intent, authority),
          resolveInteractionSource: (credential, workspaceName, claimedSemanticPaneId) => {
            const session = workspaceRegistry.get(workspaceName)?.sessionName;
            if (!session || !interactionEvidence) return null;
            const grant = paneSourceCredentials.resolveBinding(
              credential,
              session,
              claimedSemanticPaneId,
            );
            return grant ? interactionEvidence.captureSourceBinding(grant) : null;
          },
          interactionReceipts,
          resolveNativeSurfaceContext: createNativeSurfaceContextResolver({
            generation: instanceId,
            registry: workspaceRegistry,
            catalog: createNativeTmuxServerCatalog(
              workspaceRegistry,
              fleetFactsTmuxRunner,
              undefined,
              defaultServerOrphanWatch.onTrouble,
            ),
            inventory: terminalInventoryRuntime,
            run: (args, signal) => fleetFactsTmuxRunner(args, signal),
            assertOpen: () => {
              if (
                defaultEditorContextRetired ||
                serverOwners?.defaultRetired ||
                !initialNativeServerIdentity ||
                terminalInventoryRuntime?.lifecycleState() !== "ready"
              )
                throw new Error("Default native surface context owner is unavailable");
            },
          }),
          resolvePaneEditorContext: createPaneEditorContextResolver({
            generation: instanceId,
            registry: workspaceRegistry,
            catalog: createNativeTmuxServerCatalog(
              workspaceRegistry,
              fleetFactsTmuxRunner,
              undefined,
              defaultServerOrphanWatch.onTrouble,
            ),
            inventory: terminalInventoryRuntime,
            assertOpen: () => {
              if (
                defaultEditorContextRetired ||
                serverOwners?.defaultRetired ||
                !initialNativeServerIdentity ||
                terminalInventoryRuntime?.lifecycleState() !== "ready"
              )
                throw new Error("Default tmux editor context owner is unavailable");
            },
          }),
          nativeBrowser: createNativeBrowserResolver({
            generation: instanceId,
            run: fleetFactsTmuxRunner,
            registry: workspaceRegistry,
            catalog: createNativeTmuxServerCatalog(
              workspaceRegistry,
              fleetFactsTmuxRunner,
              undefined,
              defaultServerOrphanWatch.onTrouble,
            ),
            inventory: terminalInventoryRuntime,
            assertOpen: () => {
              if (
                defaultEditorContextRetired ||
                serverOwners?.defaultRetired ||
                !initialNativeServerIdentity ||
                terminalInventoryRuntime?.lifecycleState() !== "ready"
              )
                throw new Error("Default native browser owner is unavailable");
            },
          }),
          paneReader: createPaneReaderResolver({
            generation: instanceId,
            run: fleetFactsTmuxRunner,
            registry: workspaceRegistry,
            catalog: createNativeTmuxServerCatalog(
              workspaceRegistry,
              fleetFactsTmuxRunner,
              undefined,
              defaultServerOrphanWatch.onTrouble,
            ),
            inventory: terminalInventoryRuntime,
            assertOpen: () => {
              if (
                defaultEditorContextRetired ||
                serverOwners?.defaultRetired ||
                !initialNativeServerIdentity ||
                terminalInventoryRuntime?.lifecycleState() !== "ready"
              )
                throw new Error("Default reader owner is unavailable");
            },
          }),
          catalog: createNativeTmuxServerCatalog(
            workspaceRegistry,
            fleetFactsTmuxRunner,
            undefined,
            defaultServerOrphanWatch.onTrouble,
          ),
          readWindowSplitLayout: async (workspaceName, input) => {
            const target = WindowLinkTargetSchemaZ.parse(input);
            const sessions = await createNativeTmuxServerCatalog(
              workspaceRegistry,
              fleetFactsTmuxRunner,
              undefined,
              defaultServerOrphanWatch.onTrouble,
            )();
            const sessionName = workspaceRegistry.get(workspaceName)?.sessionName;
            if (
              !sessionName ||
              !sessions.some(
                (row) =>
                  row.sessionName === sessionName && row.liveSessionId === target.liveSessionId,
              )
            )
              throw new WindowSplitLayoutUnavailable();
            if (!sessionRuntimeRegistry) throw new WindowSplitLayoutUnavailable();
            return sessionRuntimeRegistry.readWindowSplitLayout(sessionName, target);
          },
          openAgent: async (liveSessionId, observed) => {
            const target = observedAgentSchema.parse(observed);
            await createNativeTmuxServerCatalog(
              workspaceRegistry,
              fleetFactsTmuxRunner,
              undefined,
              defaultServerOrphanWatch.onTrouble,
            )();
            try {
              return await defaultSessionOpener.openAgent(liveSessionId, target);
            } finally {
              terminalInventoryRuntime!.invalidate();
            }
          },
          openSession: async (liveSessionId) => {
            await createNativeTmuxServerCatalog(
              workspaceRegistry,
              fleetFactsTmuxRunner,
              undefined,
              defaultServerOrphanWatch.onTrouble,
            )();
            const result = await defaultSessionOpener.openSession(liveSessionId);
            terminalInventoryRuntime!.invalidate();
            return result;
          },
          workspaceRegistry,
          multiplexerBackend: actionBackend,
          createSession: defaultSessionCreator.createSession,
          createSessionPane: async (liveSessionId, request) => {
            const selectedSession = workspaceRegistry.get(
              request.intent.workspaceName,
            )?.sessionName;
            if (!selectedSession) throw new Error("Selected workspace is unavailable");
            const result = await sessionMutationFence.execute({
              liveSessionId,
              sessionName: selectedSession,
              run: fleetFactsTmuxRunner,
              mutate: () => workspacePaneCreation.create(request),
            });
            terminalInventoryRuntime!.invalidate();
            return result;
          },
          mutateSession: async (liveSessionId, request, authenticatedHostClientId) => {
            const selectedSession = workspaceRegistry.get(
              request.intent.workspaceName,
            )?.sessionName;
            if (!selectedSession) throw new Error("Selected workspace is unavailable");
            return sessionMutationFence.execute({
              liveSessionId,
              sessionName: selectedSession,
              run: fleetFactsTmuxRunner,
              mutate: () =>
                orderedMultiplexerBackend.mutate(
                  request,
                  authenticatedHostClientId,
                  undefined,
                  true,
                ),
            });
          },
          sessionRuntimeRegistry,
          terminalInventoryRuntime,
          paneStreamRuntime,
          dispose: async (retirement?: TmuxServerOwnerRetirement) => {
            defaultEditorContextRetired = true;
            defaultDiagnosticsLifetime.abort();
            sessionMonitor?.stop();
            paneSourceCredentials.dispose();
            // Named steps: a hung stop then reports which of these never settled (#839).
            const step = <T>(name: string, work: () => T | Promise<T>): Promise<T> =>
              stopProgress.track(`default-owner:${name}`, work);
            const transportResults = await Promise.allSettled([
              step("terminal-attachments", () => terminalAttachmentRuntime?.dispose()),
              step("pane-streams", () =>
                paneStreamRuntime!.dispose(paneStreamCloseForRetirement(retirement)),
              ),
            ]);
            // Opening and promoting go on with the daemon's next server.
            const daemonStays = retirementKeepsGeneration(retirement);
            const authorityResults = await Promise.allSettled([
              step("terminal-inventory", () => terminalInventoryRuntime!.dispose()),
              step("pane-creation", () => workspacePaneCreation.dispose()),
              step("workspace-open", () => (daemonStays ? undefined : workspaceOpen.dispose())),
              step("workspace-open-handoff", () => workspaceOpenHandoff?.dispose()),
              step("session-backends", () =>
                Promise.all([
                  daemonStays ? undefined : workspacePromotion.dispose(),
                  defaultSessionOpener.dispose(),
                  defaultSessionCreator.dispose(),
                ]).then(() => {}),
              ),
              step("app-window-mutation", () => appWindowMutation.dispose()),
              step("multiplexer", () => workspaceMultiplexer.dispose()),
              step("interaction-observation", () => disposeInteractionObservation()),
            ]);
            try {
              await step("session-runtimes", () => sessionRuntimeRegistry!.dispose());
            } finally {
              interactionReceipts.dispose();
              interactionEvidence?.dispose();
              interactionEvidence = null;
              interactionObservation?.dispose();
              interactionObservation = null;
            }
            const failures = [...transportResults, ...authorityResults].flatMap((result) =>
              result.status === "rejected" ? [result.reason] : [],
            );
            if (failures.length)
              throw new AggregateError(failures, "Default tmux owner retirement failed");
          },
        },
      });
      setFleetFactsTmuxRunner(
        (args, signal) => eventsServer.runAsync(args, signal, { inventory: true }),
        {
          server: () => eventsServer.identity,
        },
      );
      const pushOwners = serverOwners.owners;
      const pushServerOwners = serverOwners;
      ownServerRemoved = () => pushServerOwners.defaultRemoved;
      setFleetPushSource({
        owners: pushOwners,
        resolveSessionFavicon: createSessionFaviconResolver(),
        defaultScope: () =>
          defaultFleetScope &&
          !pushServerOwners.defaultRetired &&
          pushServerOwners.isDefaultCurrent()
            ? defaultFleetScope
            : null,
      });
      const catalogLiveSessions = createSharedRead(() =>
        readLiveSessionSummariesOf(
          (args) => catalogTmuxAsyncRunner(args, sessionReads.signal),
          serverPresence.absent,
        ),
      );
      const readSessions = createSharedRead(() =>
        readSessionsOf(
          (args) => eventsServer.runAsync(args, sessionReads.signal, { inventory: true }),
          serverPresence.absent,
        ),
      );
      startedServer = await startHttpServer({
        serverOwners,
        pluginBackend: pluginSupervisor,
        devices: opts.devices,
        inspectHttp: opts.inspectHttp,
        sessionName,
        requestedPort: port,
        bindHostname,
        dir,
        localBypassToken,
        silent: opts.silent,
        readProjectAuth: !sessionless,
        daemonIdentity: { productVersion, instanceId, startedAt, environmentId },
        tmuxServerProof: createDaemonTmuxServerProof({
          authority: tmuxAuthority,
          server: () => eventsServer,
          ended: serverPresence.absent,
        }),
        workspacePaneCreationBackend: workspacePaneCreation,
        chatService,
        ...(chatRuntime && { chatPaneBackend: chatRuntime }),
        workspaceOpenBackend: workspaceOpen,
        workspaceOpenHandoffBackend: workspaceOpenHandoff,
        fleetLifecycleBackend: fleetLifecycle,
        workspacePromotionBackend: workspacePromotion,
        appWindowMutationBackend: appWindowMutation,
        workspaceMultiplexerBackend: actionBackend,
        workspaceRegistry,
        terminalInventoryRuntime,
        getTerminalAttachmentRuntime,
        peekTerminalAttachmentRuntime,
        paneStreamRuntime,
        catalogLiveSessions,
        readSessions,
        catalogFleet: async () => {
          const endpoint = (sessionName: string, pane: FleetSessionFacts["panes"][number]) =>
            pane.semanticPaneId
              ? (interactionEvidence?.captureInventoryEndpoint(
                  sessionName,
                  pane.runtimePaneId,
                  pane.semanticPaneId,
                ) ?? null)
              : null;
          const epoch = () => observationSelector?.nativeServerEpoch ?? null;
          // Same pinned server generation either way. Outside a session
          // mutation the read must not block the event loop: every concurrent
          // catalog request queued behind its spawnSync (#709). Inside one,
          // keep the fenced synchronous runner the mutation relies on.
          const fleet = await readCatalogFleet(
            workspaceRegistry,
            {
              fence: sessionMutationFence,
              fencedSync: (args) => nativeGenerationTmuxRunner(args, { inventory: true }),
              generationFencedAsync: (args) =>
                fleetFactsTmuxRunner(args, undefined, { inventory: true }),
            },
            endpoint,
            epoch,
          );
          if (!fleet) return null;
          const names = await readTeamMemberships(
            fleet.flatMap((session) =>
              session.panes.map((pane) => ({
                runtimePaneId: pane.runtimePaneId,
                pid: pane.incarnation,
              })),
            ),
          );
          return fleet.map((session) => ({
            ...session,
            panes: session.panes.map((pane) => {
              const name = names.get(pane.runtimePaneId);
              return name
                ? { ...pane, teamMemberName: name.name, team: pane.team ?? name.team }
                : pane;
            }),
          }));
        },
        fleetPreviewCapture: createFleetPreviewCapture(fleetFactsTmuxRunner, {
          serverEpoch: () => observationSelector?.nativeServerEpoch ?? null,
          capture: (request, signal) =>
            backgroundCapture?.(request, signal) ?? Promise.resolve(null),
        }),
        sessionRuntimeRegistry,
      });
    } catch (error) {
      await serverOwners?.dispose();
      setFleetFactsTmuxRunner(null);
      setFleetPushSource(null);
      await Promise.allSettled([
        Promise.resolve().then(() => terminalAttachmentRuntime?.dispose()),
        Promise.resolve().then(() => terminalInventoryRuntime?.dispose()),
        paneStreamRuntime?.dispose() ?? Promise.resolve(),
        workspacePaneCreation.dispose(),
        chatRuntime?.dispose() ?? Promise.resolve(),
        workspaceOpen.dispose(),
        Promise.resolve().then(() => workspaceOpenHandoff?.dispose()),
        Promise.all([
          workspacePromotion.dispose(),
          defaultSessionOpener.dispose(),
          defaultSessionCreator.dispose(),
        ]).then(() => {}),
        appWindowMutation.dispose(),
        workspaceMultiplexer.dispose(),
        disposeInteractionObservation(),
        closeRuntimeTraceStream(true),
      ]);
      // The pane-stream coordinator may still hold runtime consumers while it
      // drains. Preserve the normal shutdown order on startup rollback too:
      // transports first, then the one session/control authority.
      await Promise.allSettled([
        sessionRuntimeRegistry?.dispose() ?? Promise.resolve(),
        localImages?.dispose() ?? Promise.resolve(),
      ]);
      throw error;
    }
    const {
      server,
      sockets,
      closeClients,
      closeWsServers,
      terminalAttachmentBoundary,
      paneStreamBoundary,
    } = startedServer;
    const retirePaneStreamTransport = async (
      close?: PaneStreamShutdownClose,
    ): Promise<readonly unknown[]> => {
      const transportResults = await Promise.allSettled([
        Promise.resolve().then(() => paneStreamRuntime!.dispose(close)),
        Promise.resolve().then(() => paneStreamBoundary.close()),
      ]);
      const runtimeResults = await Promise.allSettled([
        Promise.resolve().then(() => sessionRuntimeRegistry!.dispose()),
      ]);
      return [...transportResults, ...runtimeResults].flatMap((result) =>
        result.status === "rejected" ? [result.reason] : [],
      );
    };
    const abortStartedServer = async (): Promise<void> => {
      sessionReads.abort();
      await pluginSupervisor?.stop().catch(() => {});
      await serverOwners?.dispose();
      await chatRuntime?.dispose().catch(() => {});
      setFleetFactsTmuxRunner(null);
      setFleetPushSource(null);
      const terminalFailures = [
        ...(await retireTerminalAttachmentTransport(
          terminalAttachmentRuntime,
          terminalAttachmentBoundary,
        )),
        ...(await retirePaneStreamTransport()),
      ];
      await localImages?.dispose();
      terminalInventoryRuntime.dispose();
      const paneDisposal = Promise.resolve().then(() => workspacePaneCreation.dispose());
      const workspaceOpenDisposal = Promise.resolve().then(() => workspaceOpen.dispose());
      const workspaceOpenHandoffDisposal = Promise.resolve().then(() =>
        workspaceOpenHandoff?.dispose(),
      );
      const workspacePromotionDisposal = Promise.resolve().then(() =>
        Promise.all([
          workspacePromotion.dispose(),
          defaultSessionOpener.dispose(),
          defaultSessionCreator.dispose(),
        ]).then(() => {}),
      );
      const appWindowMutationDisposal = Promise.resolve().then(() => appWindowMutation.dispose());
      const workspaceMultiplexerDisposal = Promise.resolve().then(() =>
        workspaceMultiplexer.dispose(),
      );
      const externalInteractionDisposal = Promise.resolve().then(() =>
        disposeInteractionObservation(),
      );
      const closePromise = Promise.resolve()
        .then(() => waitForServerClose(server))
        .catch(() => undefined);
      await Promise.allSettled([
        paneDisposal,
        workspaceOpenDisposal,
        workspaceOpenHandoffDisposal,
        workspacePromotionDisposal,
        appWindowMutationDisposal,
        workspaceMultiplexerDisposal,
        externalInteractionDisposal,
        closeRuntimeTraceStream(true),
        Promise.resolve().then(() => closeClients()),
        ...[...sockets].map((socket) => Promise.resolve().then(() => socket.destroy())),
        Promise.race([closePromise, delay(100)]),
        Promise.resolve().then(() => closeWsServers()),
      ]);
      if (terminalFailures.length > 0 && !opts.silent) {
        console.error("[daemon] Direct terminal startup rollback reported cleanup failures.");
      }
    };
    // Provenance (launcher, supervisor, actual stdout/stderr destination) is
    // derived from this process, never from file-name conventions, so a later
    // `daemon info` reads the truth from the record. Capture never throws;
    // whatever it could not determine is reported as a warning.
    const provenance = captureDaemonProvenance({
      launcher: opts.launcher ?? "embedded",
      ...(opts.supervisionId ? { supervisionId: opts.supervisionId } : {}),
    });
    if (provenance.warnings?.length && !opts.silent) {
      for (const warning of provenance.warnings) {
        console.warn(`[daemon] log provenance degraded: ${warning}`);
      }
    }
    // Every structured record now carries this generation's identity, and the
    // local bypass token is redacted wherever it might appear.
    setLogIdentity({ instanceId, version: productVersion });
    registerLogSecret(localBypassToken);
    try {
      writeCanonicalDaemonInfo(
        {
          ...(opts.supervisionId ? { supervisionId: opts.supervisionId } : {}),
          pid: process.pid,
          port,
          protocolVersion: DAEMON_WIRE_PROTOCOL_VERSION,
          productVersion,
          instanceId,
          startedAt,
          environmentId,
          bindHostname,
          authToken: localBypassToken,
          tmuxServerProofVersion: 1,
          provenance,
        },
        claim,
      );
      const published = inspectCanonicalDaemonInfo();
      if (
        published.status !== "valid" ||
        published.info.instanceId !== instanceId ||
        published.info.pid !== process.pid ||
        published.info.port !== port
      ) {
        throw new DaemonStartupError(
          "Canonical daemon publication does not belong to the started server",
          "canonical_publication_lost",
        );
      }
    } catch (error) {
      await abortStartedServer();
      throw error;
    }

    // Plugins load after publication, in the background: a slow or broken
    // plugin never delays or fails daemon startup.
    void pluginSupervisor?.start().catch((error: unknown) => {
      console.warn(`[daemon] plugins failed to start: ${(error as Error).message}`);
    });

    let stopped = false;
    let stopping: Promise<void> | null = null;
    // Idempotent: the normal stop and a deadline-forced exit may both reach it.
    const releaseCanonicalPublication = (): void => {
      try {
        clearCanonicalDaemonInfoIfOwned(instanceId, claim);
      } finally {
        releaseCanonicalDaemonClaim(claim);
      }
    };
    let stopSelf: (() => void) | null = null;
    const activeProjectStops = new Map<string, { stop: () => void }>();

    // Track active projects so the session-control surface can open/close
    // them. Orchestration moved out of tmux-ide (agent coordination lives in
    // sfora.ai), so activation is now bookkeeping only.
    const activateProjectOnDaemon = async (
      projectName: string,
      _options: ProjectActivationOptions = {},
    ): Promise<{ stop: () => Promise<void> }> => {
      if (!activeProjectStops.has(projectName)) {
        activeProjectStops.set(projectName, { stop: () => undefined });
      }
      return {
        stop: async () => {
          const current = activeProjectStops.get(projectName);
          if (!current) return;
          activeProjectStops.delete(projectName);
          current.stop();
        },
      };
    };

    setActivationBackend({
      activateProject: async (name, options) => {
        await activateProjectOnDaemon(name, options);
      },
      deactivateProject: async (name) => {
        const stop = activeProjectStops.get(name);
        if (!stop) return;
        activeProjectStops.delete(name);
        stop.stop();
      },
    });

    const monitorTarget = (name: string, signal: AbortSignal) =>
      exactTargetAsync((args) => fleetFactsTmuxRunner(args, signal), name);
    sessionMonitor = sessionless
      ? null
      : new DaemonSessionMonitor({
          sessionName,
          backend: {
            inspectSession: async (candidate, signal) => {
              try {
                await fleetFactsTmuxRunner(
                  ["has-session", "-t", await monitorTarget(candidate, signal)],
                  signal,
                );
                return "yes";
              } catch (error) {
                if (signal.aborted) return "unknown";
                return classifySessionInspectionError(error, serverPresence.absent);
              }
            },
            listCredentialSessions: () =>
              workspaceRegistry.list().map((workspace) => workspace.sessionName),
            reconcileCredentials: async (workspaceSession, signal) => {
              try {
                await paneSourceCredentials.reconcileSessionAsync(workspaceSession, signal);
              } catch (error) {
                // Registry/session races are idempotent; transport/resource
                // failures must escape so this state is retried next cycle.
                if (!isConfirmedMissingTmuxTarget(error)) throw error;
              }
            },
            hasClients: async (signal) => {
              try {
                return (await fleetFactsTmuxRunner(["list-clients"], signal)).length > 0;
              } catch {
                return null;
              }
            },
            listPanes: async (candidate, signal) => {
              try {
                const raw = await fleetFactsTmuxRunner(
                  [
                    "list-panes",
                    "-t",
                    await monitorTarget(candidate, signal),
                    "-F",
                    "#{pane_id}\t#{pane_pid}\t#{pane_current_command}\t#{pane_title}\t#{@ide_role}\t#{@ide_type}\t#{@ide_name}",
                  ],
                  signal,
                );
                return parseDaemonMonitorPanes(raw);
              } catch {
                return null;
              }
            },
            readPortProcessFacts: async (signal) => {
              try {
                return await readPortProcessFactsAsync(signal);
              } catch {
                return null;
              }
            },
            setPaneOption: async (paneId, option, value, signal) => {
              try {
                await fleetFactsTmuxRunner(["set-option", "-pt", paneId, option, value], signal);
              } catch (error) {
                if (!isConfirmedMissingTmuxTarget(error)) throw error;
              }
            },
            setPaneTitle: async (paneId, title, signal) => {
              try {
                await fleetFactsTmuxRunner(["select-pane", "-t", paneId, "-T", title], signal);
              } catch (error) {
                if (!isConfirmedMissingTmuxTarget(error)) throw error;
              }
            },
            refreshClients: async (signal) => {
              try {
                await fleetFactsTmuxRunner(["refresh-client", "-S"], signal);
              } catch (error) {
                if (!isConfirmedMissingTmuxTarget(error)) throw error;
              }
            },
            onSessionGone: () => stopSelf?.(),
          },
        });
    sessionMonitor?.start();

    const apiBaseUrl = canonicalDaemonUrl("http", bindHostname, port);
    const wsUrl = canonicalDaemonUrl("ws", bindHostname, port, "/ws/events");

    const handle: EmbeddedDaemonHandle = {
      ownTmuxServerGone: () => sessionCreationServer.ownGone(),
      tmuxAuthorityReplaced: async () => {
        replacementWatched = true;
        // Retired for good, unless its server only ended: then the next one restarts.
        const retired = () => serverOwners?.defaultRetired && !serverOwners.newServerRestarts();
        if (retired()) return false;
        const replaced = await tmuxAuthorityReplaced();
        // A native server replacement cannot restart unrelated server owners.
        // Legacy default-only callers retain the established restart adapter.
        if (replaced && serverOwners && (serverOwners.owners.list().length > 1 || retired())) {
          await serverOwners.owners.refresh();
          return false;
        }
        return replaced;
      },
      instanceId,
      pid: process.pid,
      port,
      apiBaseUrl,
      wsUrl,
      localBypassToken,
      compatibilityTerminalAttachmentRuntimeConstructed: () => terminalAttachmentRuntime !== null,
      stopDiagnostics: () => stopProgress.snapshot(),
      abandon: () => releaseCanonicalPublication(),
      stop: async ({ gracefulMs = DEFAULT_GRACEFUL_MS, restarting = false } = {}) => {
        if (stopping) return stopping;
        if (stopped) return;
        stopping = (async () => {
          const failures: unknown[] = [];
          const capture = async (
            stage: string,
            operation: () => void | Promise<void>,
          ): Promise<void> => {
            try {
              await stopProgress.run(stage, operation);
            } catch (error) {
              failures.push(error);
            }
          };
          try {
            stopped = true;
            stopProgress.begin();
            sessionReads.abort();
            await capture("project-starts", stopProjectStarts);
            await capture("plugins", () => pluginSupervisor?.stop());
            await capture("activation-backend", () => setActivationBackend(null));
            await capture("session-monitor", () => sessionMonitor?.stop());
            paneSourceCredentials.dispose();
            // A generation restarting in place tells its streams to reconnect
            // now; only a real shutdown says "daemon-shutdown" (#840).
            await capture("tmux-server-owners", () =>
              serverOwners?.dispose(restarting ? "generation-restart" : "shutdown"),
            );
            // The daemon's, not the default owner's: chats outlive that owner
            // when the daemon started before tmux.
            await capture("chats", () => chatRuntime?.dispose());

            // Retire direct-ticket admission, live PTYs, and the direct upgrade
            // listener before touching the legacy WS or HTTP surfaces.
            await capture("terminal-attachments", async () => {
              failures.push(
                ...(await retireTerminalAttachmentTransport(
                  terminalAttachmentRuntime,
                  terminalAttachmentBoundary,
                )),
              );
            });
            await capture("pane-streams", async () => {
              failures.push(
                ...(await retirePaneStreamTransport(
                  restarting ? PANE_STREAM_DAEMON_RESTARTING_CLOSE : undefined,
                )),
              );
            });
            await capture("local-images", () => localImages?.dispose());
            await capture("terminal-inventory", () => terminalInventoryRuntime.dispose());
            await capture("pane-creation", () => workspacePaneCreation.dispose());
            await capture("workspace-open", () => workspaceOpen.dispose());
            await capture("workspace-open-handoff", () => workspaceOpenHandoff?.dispose());
            await capture("session-backends", () =>
              Promise.all([
                workspacePromotion.dispose(),
                defaultSessionOpener.dispose(),
                defaultSessionCreator.dispose(),
              ]).then(() => {}),
            );
            await capture("app-window-mutation", () => appWindowMutation.dispose());
            await capture("workspace-multiplexer", () => workspaceMultiplexer.dispose());
            await capture("interaction-observation", () => disposeInteractionObservation());

            let closePromise: Promise<void>;
            try {
              closePromise = waitForServerClose(server);
            } catch (error) {
              failures.push(error);
              closePromise = Promise.resolve();
            }
            await capture("http-clients", () => closeClients());
            for (const stop of activeProjectStops.values()) {
              await capture("active-projects", () => stop.stop());
            }
            activeProjectStops.clear();
            await capture("http-close-grace", () =>
              Promise.race([closePromise, delay(gracefulMs)]),
            );
            for (const socket of sockets) {
              await capture("http-sockets", () => {
                socket.destroy();
              });
            }
            await capture("http-close-final", () => Promise.race([closePromise, delay(100)]));
            await capture("ws-servers", () => closeWsServers());
            await capture("ws-event-observation", () => shutdownWsEventObservation());
            await capture("fleet-facts-runner", () => setFleetFactsTmuxRunner(null));
            await capture("fleet-push-source", () => setFleetPushSource(null));
            await capture("runtime-trace", () => closeRuntimeTraceStream());
            await capture("shutdown-backend", () => setDaemonShutdownBackend(null));
            await capture("restart-backend", () => setDaemonRestartBackend(null));

            if (failures.length > 0) {
              const cause =
                failures.length === 1
                  ? failures[0]
                  : new AggregateError(failures, "Daemon resources reported shutdown failures");
              throw new DaemonShutdownError("Daemon shutdown failed", { cause: cause as Error });
            }
          } finally {
            const progress = stopProgress.finish();
            // A quick clean stop is routine (debug); a restart, a slow stop or a
            // failing one is what the next investigation needs (info).
            const notable = restarting || failures.length > 0 || progress.elapsedMs >= 1_000;
            logger[notable ? "info" : "debug"]("daemon-lifecycle", "generation stopped", {
              generationInstanceId: instanceId,
              port,
              stopMs: progress.elapsedMs,
              failures: failures.length,
              slowestStages: [...progress.completed]
                .sort((left, right) => right.ms - left.ms)
                .slice(0, 5),
            });
            releaseCanonicalPublication();
          }
        })();
        return stopping;
      },
      activateProject: activateProjectOnDaemon,
    };
    setDaemonShutdownBackend(async () => {
      await handle.stop({ gracefulMs: 500 });
    }, instanceId);
    setDaemonRestartBackend(
      opts.requestRestart
        ? async () => {
            // Let the accepted action response leave the listener before retiring it.
            await delay(50);
            await opts.requestRestart!({ kind: "runtime", port });
          }
        : null,
      instanceId,
    );
    stopSelf = () => void handle.stop();
    void sessionMonitor?.runOnce();

    return handle;
  } catch (error) {
    // Its socket would keep the next start in this process without chats.
    await startedChats?.dispose().catch(() => undefined);
    releaseCanonicalDaemonClaim(claim);
    throw error;
  }
}
