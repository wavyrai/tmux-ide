import {
  PORT_FORWARD_PATH,
  PORT_FORWARD_VERSION,
  CHAT_CONTRACT_VERSION,
  CHAT_LANE_FEATURES,
  CHAT_LANE_PATH,
  REMOTE_BRIDGE_FEATURES,
  REMOTE_BRIDGE_PATH,
  REMOTE_BRIDGE_VERSION,
  PANE_STREAM_MANY_PANE_CAPABILITY_VERSION,
  TERMINAL_SURFACE_CAPABILITY_VERSION,
  UPLOAD_MAX_BYTES,
  UPLOADS_PATH,
  UPLOADS_VERSION,
  type ActionName,
} from "@tmux-ide/contracts";
import { mountAutomationRoutes } from "./automation.ts";
import { mountTmuxServerRoutes } from "./tmux-servers.ts";
import { streamBoundedLogs } from "./log-stream.ts";
import { mountWorkspaceAdmissionRoute } from "./resources/workspace-admission-route.ts";
import { mountFleetPreviewRoute } from "./resources/fleet-preview-route.ts";
import { mountSavedMachineRoute } from "./resources/saved-machine-route.ts";
import { mountUploadRoute } from "./upload-route.ts";
import { mountFleetClientStateRoute } from "./resources/fleet-client-state-route.ts";
import { existsSync, readdirSync } from "node:fs";
import { basename } from "node:path";
import { Hono, type Context, type MiddlewareHandler } from "hono";
import { streamSSE } from "hono/streaming";
import { cors } from "hono/cors";
import {
  discoverSessions,
  readSessions,
  readLiveSessionSummaries,
  buildOverviews,
  buildProjectDetail,
  type FleetSessionFacts,
  type SessionOverview,
} from "./discovery.ts";
import {
  listSessionPanes,
  sendCommand,
  sendEnterToPane,
  sendLiteralToPane,
  sendText,
  getPaneBusyStatus,
  paneNoInputMessage,
} from "../widgets/lib/pane-comms.ts";
import { resolvePane } from "../send.ts";
import { getSessionState, killSession, stopSessionMonitor } from "@tmux-ide/tmux-bridge";
import { IdeError } from "../lib/errors.ts";
import {
  alreadyStarting,
  projectIsStarting,
  runProjectCommand,
  stopProjectStart,
} from "../lib/project-start.ts";
import { writeConfig } from "../lib/yaml-io.ts";
import { resolveConfig } from "../lib/resolved-config.ts";
import { resolveProjectConfigContext } from "../lib/config-context.ts";
import { templatesDir } from "../lib/templates-dir.ts";
import { IdeConfigSchema } from "../schemas/ide-config.ts";
import { getLogBuffer, subscribeLogs, type LogEntry } from "../lib/log.ts";
import { zValidator } from "@hono/zod-validator";
import { z } from "zod";
import { isSemanticMultiplexerActionName } from "./actions/semantic-multiplexer-actions.ts";
import {
  getDefaultWorkspaceRegistry,
  WorkspaceAlreadyExistsError,
  WorkspaceNotFoundError,
} from "../lib/workspace-registry.ts";
import {
  AddWorkspaceRequestSchemaZ,
  APPLICATION_SHELL_RESOURCE_V1_VERSION,
  APPLICATION_SHELL_RESOURCE_V2_VERSION,
  APPLICATION_SHELL_RESOURCE_V3_VERSION,
  WORKSPACE_CATALOG_RESOURCE_VERSION,
  WORKSPACE_CATALOG_RESOURCE_V2_VERSION,
  WORKSPACE_CATALOG_RESOURCE_V3_VERSION,
  projectWorkspaceCatalogV2,
  projectWorkspaceCatalogV3,
  DAEMON_WIRE_PROTOCOL_VERSION,
  DaemonInstanceIdentitySchemaZ,
  type ApplicationShellResourceV1,
  type ApplicationShellResourceV2,
  type ApplicationShellResourceV3,
  type AppWindowDocumentV1,
  type DesktopMissionWorkspaceResource,
  type WorkspaceCatalogResourceV1,
  type WorkspaceCatalogResourceV2,
  type WorkspaceCatalogResourceV3,
  TERMINAL_RUNTIME_INVENTORY_RESOURCE_VERSION,
  type DaemonPanesResponse,
  type DaemonProjectResponse,
  type DaemonProjectsResponse,
  type DaemonProjectTemplatesResponse,
  type DaemonRegisteredProjectResponse,
  type DaemonSessionsResponse,
  type DaemonWorkspaceResponse,
  type DaemonWorkspacesResponse,
} from "@tmux-ide/contracts";
import { sendCommandSchema } from "./schemas.ts";
import {
  createScriptTerminalId,
  terminalCreateRequestSchema,
  terminalRenameRequestSchema,
  type Terminal,
  type TerminalListResponse,
  type TerminalRuntime,
} from "@tmux-ide/contracts";
import {
  deleteTerminal as deleteTerminalRecord,
  loadTerminals,
  renameTerminal as renameTerminalRecord,
  upsertTerminal as upsertTerminalRecord,
} from "../lib/terminals-store.ts";
import { defaultPtyBridgeRegistry } from "../server/ws-route.ts";
import { broadcastConfigChanged, broadcastTerminalsChanged } from "./ws-events.ts";
import { withWorkspaceConfigLock } from "../lib/workspace-config-lock.ts";
import { AuthService } from "../lib/auth/auth-service.ts";
import { authMiddleware } from "../lib/auth/middleware.ts";
import type { AuthConfig } from "../lib/auth/types.ts";
import { broadcastInitOutput, broadcastInitError } from "./ws-events.ts";
import { createActionDispatcher, markActionOwnerAuthorized } from "./actions/dispatcher.ts";
import { PANE_SOURCE_CREDENTIAL_HEADER } from "../lib/pane-source-credentials.ts";
import {
  listProjects,
  getProject,
  registerProject,
  unregisterProject,
  refreshProject,
  ProjectAlreadyRegisteredError,
  ProjectDirNotFoundError,
  ProjectNotFoundError,
} from "../lib/project-registry.ts";
import {
  runInit,
  ProjectInitFailedError,
  ProjectInitTimeoutError,
} from "../lib/project-init-runner.ts";
import {
  RegisterProjectRequestSchemaZ,
  InitProjectRequestSchemaZ,
  type ProjectTemplate,
} from "../schemas/registry.ts";
import { OnboardProjectRequestSchemaZ } from "../schemas/inspect.ts";
import { SandboxViolationError, assertInsideSandbox } from "../lib/filesystem-browser.ts";
import { inspectProject, InspectDirNotFoundError } from "../lib/project-inspect.ts";
import {
  composeIdeYmlConfig,
  assertNoExistingIdeYml,
  OnboardConflictError,
  OnboardInvalidInputError,
} from "../lib/project-onboard.ts";
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, resolve as pathResolve } from "node:path";
import { randomUUID } from "node:crypto";
import {
  classifyBrowserRequest,
  rawHeaderValues,
  secretMatches,
  type BrowserRequestVerdict,
} from "./browser-origin-policy.ts";
import {
  projectDeprecatedStandaloneApplicationShellResourceV1,
  projectApplicationShellResource,
  projectApplicationShellResourceV3,
  type ApplicationShellSessionFacts,
  type ApplicationShellWorkspaceDockSummary,
} from "./resources/application-shell.ts";
import { terminalRuntimeInventoryEnvelope } from "./resources/terminal-runtime-inventory.ts";
import { currentResourceRevision } from "./ws-events.ts";
import { fleetSessionIdForName } from "./resources/fleet-catalog.ts";
import { FilesAuthority } from "./resources/workspace-files-authority.ts";
import { ChangesAuthority } from "./resources/workspace-changes-authority.ts";
import { loadApplicationShellAppWindows } from "../lib/application-shell-app-windows.ts";
import { daemonActionCommandRegistry } from "./actions/command-definitions.ts";
import { mountPluginRoutes, type PluginRouteBackend } from "./plugin-routes.ts";
import { mountCommandCatalogRoutes, type CommandCatalogBackend } from "./command-catalog-routes.ts";
import { MissionRepository, type MissionRepositorySnapshot } from "../lib/mission-repository.ts";
import { projectDesktopMissionWorkspace } from "./resources/desktop-missions.ts";
import {
  mountTerminalAttachmentIssueRoute,
  type TerminalAttachmentIssueBackend,
} from "./terminal-attachment-issue.ts";
import { mountPaneStreamIssueRoute, type PaneStreamIssueBackend } from "./pane-stream-issue.ts";
import { mountWorkspaceResourceRoutes } from "./resources/workspace-resource-routes.ts";
import { mountFleetResourceRoute } from "./resources/fleet-resource-route.ts";
import { mountWorkspaceMissionsRoute } from "./resources/workspace-missions-route.ts";
import { actionRefusedForDevice, admitDeviceRequests, refuseDevice } from "./admit-devices.ts";
import type { DeviceGrant } from "./device-access.ts";
import {
  deviceOf,
  ownerAuthorityGate,
  principalOf,
  requireOwnerAuthority,
} from "./owner-authority.ts";
import { ownerKeepAlive } from "./owner-keep-alive.ts";
import { mountDiagnosticsRoute } from "./diagnostics.ts";
import {
  mountStartupReadinessRoute,
  type StartupReadinessAttachmentAuthority,
} from "./resources/startup-readiness-route.ts";
import { readWidgetAsset } from "../lib/widget-asset-store.ts";
export interface CreateAppOptions {
  tmuxServerOwners?: import("../lib/tmux-server-owners.ts").TmuxServerOwners<
    import("../lib/tmux-server-owner.ts").NativeTmuxServerOwner
  >;
  /** Fresh, credential-free proof of this owner's pinned tmux server. */
  tmuxServerProof?: () => Promise<import("../lib/tmux-server-proof.ts").TmuxServerProof | null>;
  authService?: AuthService;
  authConfig?: AuthConfig;
  /** The listener's address and the credentials it accepts. */
  remoteAccess?: {
    bindHostname?: string;
    /** Opens `/api/*`, but not the routes that need `ownerToken`. */
    localBypassToken?: string | null;
    /** Owner capability: opens `/api/*` and the owner-only routes. */
    ownerToken?: string | null;
  };
  /** Paired devices this daemon admits; without it, only its owner. */
  devices?: import("./device-access.ts").DeviceAccess;
  daemonIdentity?: {
    productVersion: string;
    instanceId: string;
    startedAt: string;
    /** Stable per-daemon-home identity; absent for pre-environment callers. */
    environmentId?: string;
  };
  workspacePaneCreationBackend?: import("./actions/handlers/workspace-pane-create.ts").WorkspacePaneCreationBackend;
  /** The daemon's chat panes (#893); absent where the daemon runs no chats. */
  chatPaneBackend?: import("./actions/handlers/workspace-chat-create.ts").ChatPaneBackend;
  workspaceOpenBackend?: import("./actions/handlers/workspace-open.ts").WorkspaceOpenBackend;
  workspaceOpenHandoffBackend?: import("./actions/handlers/workspace-open.ts").WorkspaceOpenHandoffBackend;
  fleetLifecycleBackend?: import("./actions/handlers/fleet-lifecycle.ts").FleetLifecycleBackend;
  workspacePromotionBackend?: import("./actions/handlers/workspace-promote.ts").WorkspacePromotionBackend;
  appWindowMutationBackend?: import("./actions/handlers/app-window-mutate.ts").AppWindowMutationBackend;
  workspaceMultiplexerBackend?: import("./actions/handlers/workspace-multiplexer.ts").WorkspaceMultiplexerBackend;
  workspaceRegistry?: import("../lib/workspace-registry.ts").WorkspaceRegistry;
  /** The canonical daemon's plugin supervisor; absent in other daemons. */
  pluginBackend?: (PluginRouteBackend & CommandCatalogBackend) | null;
  terminalAttachmentIssueBackend?: TerminalAttachmentIssueBackend | null;
  /** Catalog + startup-barrier facts for the startup readiness ladder. */
  startupReadinessAttachmentBackend?: StartupReadinessAttachmentAuthority | null;
  paneStreamIssueBackend?: PaneStreamIssueBackend | null;
  /** Current authenticated provider availability, never inferred from platform or PID. */
  nativeSurfaceProviderAvailable?: () => boolean;
  nativeSurfaceProviderSupported?: () => boolean;
  /** True while `/api/v2/bridge` is attached to this daemon's HTTP server. */
  remoteBridgeAvailable?: () => boolean;
  /** True while `/api/v2/port` is attached and switched on. */
  portForwardAvailable?: () => boolean;
  /**
   * Mounts `POST /api/v2/uploads` (#900). Absent: no upload route. `dir`
   * defaults to `<stateHome>/uploads`.
   */
  uploads?: { readonly dir?: string };
  /** True while `/api/v2/chat`, the chat lane (#892), is attached to this daemon's HTTP server. */
  chatLaneAvailable?: () => boolean;
  applicationShellInventoryBackend?: {
    discoverApplicationShellSession(
      requestedSessionName: string,
    ): Promise<ApplicationShellSessionFacts | null>;
    discoverTerminalRuntimeSession?(
      requestedSessionName: string,
      signal?: AbortSignal,
    ): Promise<
      | import("../terminal/attachments/native-runtime.ts").NativeTerminalRuntimeSessionSnapshot
      | null
    >;
    recordTerminalRuntimeResourceMark?(
      operation: "terminal-resource-handler-admitted" | "terminal-resource-response-projection",
    ): void;
  } | null;
  /**
   * Injectable live tmux projection for catalog tests and alternate hosts.
   * Null when tmux could not be asked; an empty list only for no sessions.
   */
  catalogLiveSessions?: () =>
    | readonly {
        readonly liveSessionId: `live-session.${string}`;
        readonly sessionName: string;
        readonly paneCount: number;
      }[]
    | null;
  /** Injectable daemon-generation-pinned adopted fleet projection. */
  catalogFleet?: () => FleetSessionFacts[] | null | Promise<FleetSessionFacts[] | null>;
  fleetPreviewCapture?: (
    liveSessionId: string,
    signal?: AbortSignal,
  ) => string | null | Promise<string | null>;
  applicationShellAppWindowBackend?: {
    load(
      projectDir: string,
      terminalSourceIds: readonly string[],
      focusedTerminalSourceId: string | null,
    ): Promise<AppWindowDocumentV1>;
  } | null;
  applicationShellMissionBackend?: {
    load(projectDir: string): Promise<DesktopMissionWorkspaceResource>;
    /**
     * The raw mission snapshot for daemon-side agent-graph correlation. Optional
     * and best-effort: it still carries attempt terminal/session targets, so it
     * is consumed only to derive durable window ids and never crosses the wire.
     */
    loadSnapshot?(projectDir: string): Promise<MissionRepositorySnapshot | null>;
  } | null;
}

const defaultApplicationShellAppWindowBackend = {
  async load(
    projectDir: string,
    terminalSourceIds: readonly string[],
    focusedTerminalSourceId: string | null,
  ): Promise<AppWindowDocumentV1> {
    return loadApplicationShellAppWindows(projectDir, terminalSourceIds, focusedTerminalSourceId);
  },
};

const defaultApplicationShellMissionBackend = {
  async load(projectDir: string): Promise<DesktopMissionWorkspaceResource> {
    const repository = await MissionRepository.open(projectDir);
    return projectDesktopMissionWorkspace(repository.snapshot());
  },
  async loadSnapshot(projectDir: string): Promise<MissionRepositorySnapshot | null> {
    const repository = await MissionRepository.open(projectDir);
    return repository.snapshot();
  },
};

let projectStreamConnections = 0;

function bearerToken(authHeader: string | undefined): string | null {
  if (!authHeader?.startsWith("Bearer ")) return null;
  return authHeader.slice("Bearer ".length);
}

/**
 * Bounded Files/Changes counts for the V3 dock badges. Best-effort: a failed
 * listing or non-repository maps to a zero count so the shell read never fails
 * on a workspace surface that has its own honest unavailable state.
 */
function workspaceDockSummary(
  projectDir: string,
  workspaceName: string,
): ApplicationShellWorkspaceDockSummary {
  const safeCount = (read: () => number | null): number => {
    try {
      return read() ?? 0;
    } catch {
      return 0;
    }
  };
  return {
    fileCount: safeCount(() => new FilesAuthority(projectDir, workspaceName).rootEntryCount()),
    changeCount: safeCount(() => new ChangesAuthority(projectDir, workspaceName).changeCount()),
  };
}

type NodeBindings = { incoming?: import("node:http").IncomingMessage } | undefined;

/**
 * The browser verdict for a Hono request. A request built in-process (tests)
 * carries no Node socket; its Host header, or its URL's host, is checked.
 */
function browserVerdict(c: Context, bindHostname: string | null): BrowserRequestVerdict {
  const headerValues = (name: string): string[] => {
    const value = c.req.raw.headers.get(name);
    return value === null ? [] : [value];
  };
  const incoming = (c.env as NodeBindings)?.incoming;
  if (incoming) {
    const hosts = rawHeaderValues(incoming, "host");
    if (hosts.length > 1) return "foreign";
    return classifyBrowserRequest({
      origins: rawHeaderValues(incoming, "origin"),
      fetchSites: rawHeaderValues(incoming, "sec-fetch-site"),
      host: hosts[0],
      localPort: incoming.socket.localPort ?? null,
      bindHostname,
      allowAppOrigins: true,
    });
  }
  return classifyBrowserRequest({
    origins: headerValues("origin"),
    fetchSites: headerValues("sec-fetch-site"),
    host: c.req.raw.headers.get("host") ?? new URL(c.req.url).host,
    localPort: null,
    bindHostname,
    allowAppOrigins: true,
  });
}

/**
 * A page in the user's browser can send requests to a loopback daemon, so a
 * browser request from any origin other than the daemon's own is refused,
 * whatever credential it carries. Mounted on every `/api` route.
 */
function refuseForeignBrowser(bindHostname: string | null): MiddlewareHandler {
  return async (c, next) => {
    if (browserVerdict(c, bindHostname) === "foreign") {
      return c.json({ error: "Cross-site requests are refused" }, 403);
    }
    return next();
  };
}

/**
 * `/api/*` bearer gate: one of the daemon's credentials, loopback included.
 * Any local account can reach loopback, so the bind is not a credential.
 */
function requireAuth(credentials: readonly string[]): MiddlewareHandler {
  return async (c, next) => {
    // Only an app built with no credential at all (unit tests, embedders) is
    // open; both shipped entry points always configure one.
    if (credentials.length === 0 || principalOf(c)) return next();
    // Only the Authorization header: a token in the URL leaks into logs,
    // history and Referer, so `?token=` is never read.
    const suppliedToken = bearerToken(c.req.header("Authorization"));
    if (credentials.some((credential) => secretMatches(suppliedToken, credential))) {
      return next();
    }
    return c.json({ error: "A daemon credential is required" }, 401);
  };
}

/**
 * Every action that changes a user's tmux world, and what each one demands.
 *
 * `owner-and-operation-id` is the full m44 discipline: owner authority plus a
 * stable operation id, so a retried request replays rather than repeats. The
 * multiplexer verbs join it because they destroy things — a `kill-pane`
 * delivered twice must not take a second pane with it.
 *
 * `owner` is the same authority gate without the idempotency requirement. The
 * `project.*` lifecycle actions sit here rather than in the list above: they
 * predate the operation-id envelope and are reached by the CLI, which has no
 * host to mint one, so demanding an id would break `tmux-ide stop` rather than
 * secure it. What they must not keep doing is bypassing the owner check
 * entirely — `project.stop` kills a tmux session, and it was open to any caller
 * that could reach the port. For GUI use `workspace.session.kill` supersedes
 * it: same effect, owner-gated, idempotent, and it answers with a verified
 * result instead of a boolean.
 *
 * The `terminal.*`, `config.*` and `app.setRemoteAccess` actions and the two
 * window-link ones sit under `owner` for the same reason: the CLI and plugins
 * send no id. No action is a read, so every one is here.
 */
const GATED_ACTIONS: Readonly<Record<ActionName, "owner" | "owner-and-operation-id">> = {
  "workspace.pane.create": "owner-and-operation-id",
  "workspace.session.create": "owner-and-operation-id",
  "workspace.chat.create": "owner-and-operation-id",
  "fleet.agent.mutate": "owner-and-operation-id",
  "fleet.agent.provision": "owner-and-operation-id",
  "workspace.open": "owner-and-operation-id",
  "workspace.open.prepare": "owner-and-operation-id",
  "workspace.open.commit": "owner-and-operation-id",
  "workspace.open.cancel": "owner-and-operation-id",
  "workspace.promote": "owner-and-operation-id",
  "workspace.app-window.mutate": "owner-and-operation-id",
  "workspace.window.split": "owner-and-operation-id",
  "workspace.window.kill": "owner-and-operation-id",
  "workspace.pane.kill": "owner-and-operation-id",
  "workspace.session.kill": "owner-and-operation-id",
  "workspace.rename": "owner-and-operation-id",
  "workspace.pane.zoom.toggle": "owner-and-operation-id",
  "workspace.pane.select": "owner-and-operation-id",
  "workspace.pane.send": "owner-and-operation-id",
  "workspace.pane.swap": "owner-and-operation-id",
  "workspace.pane.resize": "owner-and-operation-id",
  "project.launch": "owner",
  "project.stop": "owner",
  "project.restart": "owner",
  "project.activate": "owner",
  "project.openTerminal": "owner",
  "terminal.respawn": "owner",
  "terminal.stop": "owner",
  "config.set": "owner",
  "config.addPane": "owner",
  "config.removePane": "owner",
  "config.addRow": "owner",
  "config.enableTeam": "owner",
  "config.disableTeam": "owner",
  "app.setRemoteAccess": "owner",
  "workspace.window.link.select": "owner",
  "workspace.window.link.unlink": "owner",
  "daemon.shutdown": "owner",
  "daemon.restart": "owner",
};

function requireHostCapability(ownerToken: string | null): MiddlewareHandler {
  const gate = ownerAuthorityGate(ownerToken, {
    whenOwnerless: "unavailable",
    unavailableMessage: "Host mutation capability is unavailable",
    mismatchMessage: "Host mutation capability required",
  });
  return async (c, next) => {
    const actionName = c.req.param("name");
    if (actionRefusedForDevice(c, actionName)) return refuseDevice();
    // An unknown name goes on to the dispatcher, which says it doesn't know it.
    const requirement =
      actionName && Object.hasOwn(GATED_ACTIONS, actionName)
        ? GATED_ACTIONS[actionName as ActionName]
        : undefined;
    if (!requirement) return next();
    const semanticPrincipal =
      isSemanticMultiplexerActionName(actionName ?? "") &&
      (c.req.header("X-Tmux-Ide-Host-Client-Id") !== undefined ||
        c.req.header(PANE_SOURCE_CREDENTIAL_HEADER) !== undefined);
    if (!semanticPrincipal) {
      const denied = gate(c);
      if (denied) return denied;
      markActionOwnerAuthorized(c);
    }
    if (
      requirement === "owner-and-operation-id" &&
      !z.uuid().safeParse(c.req.header("X-Tmux-Ide-Operation-Id")).success
    ) {
      return c.json({ error: "A stable host operation id is required" }, 400);
    }
    return next();
  };
}

// Owner-only. Capability negotiation is how the host learns this generation's
// identity, so without the credential there is nothing to negotiate.
const requireOwnerCapability = (ownerToken: string | null): MiddlewareHandler =>
  requireOwnerAuthority(ownerToken, {
    whenOwnerless: "unavailable",
    unavailableMessage: "Host capability discovery is unavailable",
    mismatchMessage: "Host capability discovery requires owner authority",
  });

/** The credentials `/api/*` accepts, on any bind: the local bypass and owner tokens. */
function apiCredentials(options: CreateAppOptions): readonly string[] {
  // An empty credential stays in the list: it keeps the gate closed, and
  // secretMatches never matches it.
  return [
    options.remoteAccess?.localBypassToken ?? null,
    options.remoteAccess?.ownerToken ?? null,
  ].filter((credential): credential is string => credential !== null);
}

const sseMetrics = {
  connections: 0,
  messagesSent: 0,
};

const compatibilityMetrics = {
  applicationShellV1Requests: 0,
};

export function getCompatibilityMetrics(): { applicationShellV1Requests: number } {
  return { ...compatibilityMetrics };
}

export function getSseMetrics(): { connections: number; messagesSent: number } {
  return { ...sseMetrics };
}

/**
 * Resolve a BottomPanel Output-tab channel id to a `LogEntry` predicate.
 * Channels are simple component-prefix filters over the single in-process
 * structured logger. Returns `null` for unknown channels (handler emits
 * 404). Add new channels here when adding new log components.
 */
function matchLogChannel(channel: string): ((entry: LogEntry) => boolean) | null {
  switch (channel) {
    case "daemon":
      return () => true;
    case "hq":
      return (entry) => entry.component.startsWith("hq") || entry.component.startsWith("remote");
    case "watchdog":
      return (entry) => entry.component.startsWith("watchdog");
    case "plugins":
      return (entry) => entry.component.startsWith("plugin.");
    default:
      return null;
  }
}

function freezePayload<T>(payload: T): T {
  if (payload && typeof payload === "object") {
    for (const value of Object.values(payload as Record<string, unknown>)) {
      freezePayload(value);
    }
    Object.freeze(payload);
  }
  return payload;
}

type DiscoveredSession = ReturnType<typeof discoverSessions>[number];

function buildProjectStreamSnapshot(session: DiscoveredSession, device: DeviceGrant | null) {
  return {
    project: buildProjectDetail(session, device),
  };
}

/**
 * Resolve a user-supplied directory to a canonical absolute path and verify
 * it lives inside the filesystem-browser sandbox. Used by `/api/filesystem/
 * inspect` and `/api/projects/onboard` so unregistered directories get the
 * same protection as the directory browser. Returns either the canonical
 * path or a structured error suitable for `c.json`.
 *
 * Tilde-expansion mirrors `/api/filesystem/browse`: `~` and `~/sub` map to
 * `homedir()`. The sandbox roots are owned by `assertInsideSandbox`.
 */
type SandboxResolveOk = { canonical: string };
type SandboxResolveErr = {
  error: "invalid-path" | "not-found" | "outside-sandbox";
  message: string;
  status: 400 | 403 | 404;
};
function sandboxResolveDir(rawDir: string): SandboxResolveOk | SandboxResolveErr {
  const trimmed = rawDir.trim();
  if (!trimmed) return { error: "invalid-path", message: "Path must not be empty", status: 400 };
  if (trimmed.includes("\0")) {
    return { error: "invalid-path", message: "Path contains a null byte", status: 400 };
  }
  const home =
    process.env.TMUX_IDE_HOME_OVERRIDE && process.env.TMUX_IDE_HOME_OVERRIDE.trim().length > 0
      ? process.env.TMUX_IDE_HOME_OVERRIDE
      : homedir();
  let candidate = trimmed;
  if (candidate === "~") {
    candidate = home;
  } else if (candidate.startsWith("~/")) {
    candidate = `${home.replace(/\/+$/, "")}/${candidate.slice(2)}`;
  }
  if (!isAbsolute(candidate)) {
    return { error: "invalid-path", message: "Path must be absolute", status: 400 };
  }
  const resolved = pathResolve(candidate);
  let canonical: string;
  try {
    canonical = realpathSync(resolved);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return {
        error: "not-found",
        message: `Path "${resolved}" does not exist`,
        status: 404,
      };
    }
    throw err;
  }
  try {
    assertInsideSandbox(canonical, home);
  } catch (err) {
    if (err instanceof SandboxViolationError) {
      return { error: "outside-sandbox", message: err.message, status: 403 };
    }
    throw err;
  }
  return { canonical };
}

export function createApp(options: CreateAppOptions = {}): Hono {
  /**
   * The running session a /api/project/:name route acts on. "unavailable" when
   * tmux could not be asked: the session may well still run, so the routes
   * answer 503 tmux-unavailable, not 404 (#753).
   */
  const lookupSession = (name: string): DiscoveredSession | "not-found" | "unavailable" => {
    const sessions = readSessions();
    if (sessions === null) return "unavailable";
    return sessions.find((session) => session.name === name) ?? "not-found";
  };
  const sessionMissing = (c: Context, missing: "not-found" | "unavailable") =>
    missing === "unavailable"
      ? c.json({ error: "Tmux session discovery is unavailable", code: "tmux-unavailable" }, 503)
      : c.json({ error: "Session not found" }, 404);
  const authConfig: AuthConfig = options.authConfig ?? { method: "none", token_expiry: 86400 };
  const authService = options.authService ?? new AuthService();
  const daemonIdentity = options.daemonIdentity ?? {
    productVersion: "0.0.0",
    instanceId: randomUUID(),
    startedAt: new Date().toISOString(),
  };
  const daemonInstanceIdentity = DaemonInstanceIdentitySchemaZ.parse({
    protocolVersion: DAEMON_WIRE_PROTOCOL_VERSION,
    ...daemonIdentity,
  });
  const healthBootedAt = Date.now();

  const app = new Hono();

  // CORS is granted to the daemon's own origin only. The daemon serves no
  // page, and a wildcard would let any page read the API's answers.
  const corsBindHostname = options.remoteAccess?.bindHostname ?? "127.0.0.1";
  app.use(
    "/*",
    cors({
      origin: (origin, c) => (browserVerdict(c, corsBindHostname) === "own-origin" ? origin : null),
    }),
  );
  // Who sent this, before anything that asks. A device stops here if its
  // rights don't name the route.
  app.use(
    "/*",
    admitDeviceRequests(options.remoteAccess?.ownerToken ?? null, options.devices ?? null),
  );
  // An owner connection stays open while idle for longer than Node's 5 s.
  app.use("/*", ownerKeepAlive(options.remoteAccess?.ownerToken ?? null));
  // A page in the user's browser can reach a loopback daemon: every /api
  // request from another origin is refused here, before any route, including
  // the owner-gated routes mounted ahead of the bearer gate below.
  app.use("/api/*", refuseForeignBrowser(corsBindHostname));

  if (options.tmuxServerOwners) {
    mountAutomationRoutes(app, {
      ownerToken: options.remoteAccess?.ownerToken ?? null,
      owners: options.tmuxServerOwners,
    });
    mountTmuxServerRoutes(app, {
      ownerToken: options.remoteAccess?.ownerToken ?? null,
      owners: options.tmuxServerOwners,
    });
  }

  // Owner-only reads use the same early routing boundary as issuance below:
  // project credentials neither authorize nor block the owner bearer.
  mountDiagnosticsRoute(app, {
    daemon: daemonInstanceIdentity,
    ownerToken: options.remoteAccess?.ownerToken ?? null,
  });

  // This exact route carries its own owner-only bearer and correlation gate.
  // Mount it before project auth so a valid host capability is neither
  // rejected nor confused with a project's user credential.
  mountTerminalAttachmentIssueRoute(app, {
    daemonInstanceId: daemonIdentity.instanceId,
    ownerToken: options.remoteAccess?.ownerToken ?? null,
    workspaceRegistry: options.workspaceRegistry ?? getDefaultWorkspaceRegistry(),
    backend: options.terminalAttachmentIssueBackend ?? null,
  });
  mountPaneStreamIssueRoute(app, {
    daemonInstanceId: daemonIdentity.instanceId,
    ownerToken: options.remoteAccess?.ownerToken ?? null,
    workspaceRegistry: options.workspaceRegistry ?? getDefaultWorkspaceRegistry(),
    backend: options.paneStreamIssueBackend ?? null,
  });

  // Bearer gate. Every request needs the local bypass or owner token. The
  // routes mounted above it (automation, tmux servers, diagnostics, the
  // terminal-attachment and pane-stream issue routes) skip this gate and carry their own owner gate instead; the
  // browser-origin refusal above covers them too.
  app.use("/api/*", requireAuth(apiCredentials(options)));

  // Auth middleware — passes through when method is "none"
  const projectAuth = authMiddleware(authService, authConfig);
  app.use("/*", (c, next) => (deviceOf(c) ? next() : projectAuth(c, next)));

  // Global error handler
  app.onError((err, c) => {
    console.error("[command-center]", err.message);
    // The message can hold a path or a command line.
    if (deviceOf(c)?.rights === "read-only") return c.json({ error: "The request failed" }, 500);
    return c.json({ error: err.message }, 500);
  });

  // Owner bearer only, checked by the route itself behind the shared gate.
  const uploads = options.uploads
    ? mountUploadRoute(app, {
        ownerToken: options.remoteAccess?.ownerToken ?? null,
        ...(options.uploads.dir !== undefined && { dir: options.uploads.dir }),
      })
    : null;
  mountSavedMachineRoute(app, {
    daemon: daemonInstanceIdentity,
    ownerToken: options.remoteAccess?.ownerToken ?? null,
  });
  mountFleetPreviewRoute(app, {
    daemon: daemonInstanceIdentity,
    ownerToken: options.remoteAccess?.ownerToken ?? null,
    capture: options.fleetPreviewCapture,
  });
  mountFleetClientStateRoute(app, {
    daemon: daemonInstanceIdentity,
    ownerToken: options.remoteAccess?.ownerToken ?? null,
  });
  mountPluginRoutes(app, {
    ownerToken: options.remoteAccess?.ownerToken ?? null,
    backend: options.pluginBackend ?? null,
  });
  mountCommandCatalogRoutes(app, {
    ownerToken: options.remoteAccess?.ownerToken ?? null,
    builtins: () => daemonActionCommandRegistry.descriptors(),
    backend: options.pluginBackend ?? null,
  });

  // --- Auth routes (always available, bypassed by middleware) ---

  app.post("/api/auth/challenge", async (c) => {
    const body = await c.req.json();
    const userId = body.userId ?? authService.getCurrentUser();
    const challenge = authService.createChallenge(userId);
    return c.json(challenge);
  });

  app.post("/api/auth/verify", async (c) => {
    const body = await c.req.json();
    const result = await authService.authenticateWithSSHKey({
      publicKey: body.publicKey,
      signature: body.signature,
      challengeId: body.challengeId,
    });
    if (!result.success) {
      return c.json({ error: result.error }, 401);
    }
    return c.json({ token: result.token, userId: result.userId });
  });

  app.post("/api/auth/token", async (c) => {
    if (authConfig.method !== "none") {
      return c.json({ error: "Direct token generation requires auth method 'none'" }, 403);
    }
    const body = await c.req.json();
    const userId = body.userId ?? authService.getCurrentUser();
    const token = authService.generateToken(userId);
    return c.json({ token, userId });
  });

  // --- v2 action dispatcher (single typed entry-point for state-changing
  //     project / terminal operations — see src/command-center/actions/) ---

  app.post(
    "/api/v2/capabilities",
    requireOwnerCapability(options.remoteAccess?.ownerToken ?? null),
    async (c) => {
      let body: unknown;
      try {
        body = await c.req.json();
      } catch {
        return c.json({ error: "Invalid capability request" }, 400);
      }
      if (!z.object({}).strict().safeParse(body).success) {
        return c.json({ error: "Invalid capability request" }, 400);
      }
      const appWindowCommandRegistered = daemonActionCommandRegistry
        .descriptors()
        .some(({ id }) => id === "workspace.app-window.mutate");
      return c.json({
        status: "ok" as const,
        daemon: daemonInstanceIdentity,
        capabilities: {
          ...(c.req.query("nativeSurfaces") === "1"
            ? {
                nativeSurfaces: {
                  supported:
                    !!options.paneStreamIssueBackend &&
                    options.nativeSurfaceProviderSupported?.() === true,
                  available:
                    options.paneStreamIssueBackend !== undefined &&
                    options.paneStreamIssueBackend !== null &&
                    options.nativeSurfaceProviderAvailable?.() === true,
                  protocolVersion: TERMINAL_SURFACE_CAPABILITY_VERSION,
                },
              }
            : {}),
          // Capability 126 (#975): many-pane states. An app offers 126 and sends
          // `stream.manyPane` only to a daemon that advertises it; older apps never ask.
          ...(c.req.query("manyPane") === "1" && options.paneStreamIssueBackend
            ? {
                manyPane: {
                  supported: true as const,
                  protocolVersion: PANE_STREAM_MANY_PANE_CAPABILITY_VERSION,
                },
              }
            : {}),
          // Opt-in keeps the response compatible with older strict host schemas.
          ...(c.req.query("windowViewport") === "1"
            ? {
                semanticWindowViewport: options.paneStreamIssueBackend
                  ? {
                      available: false as const,
                      reason: "Window fitting is awaiting isolated sizing qualification.",
                    }
                  : {
                      available: false as const,
                      reason: "This daemon has no pane-stream backend.",
                    },
              }
            : {}),
          // Feature detection for the chat lane (#892); older apps never ask.
          ...(c.req.query("chatLane") === "1" && options.chatLaneAvailable?.() === true
            ? {
                chatLane: {
                  version: CHAT_CONTRACT_VERSION,
                  path: CHAT_LANE_PATH,
                  features: [...CHAT_LANE_FEATURES],
                },
              }
            : {}),
          // Feature detection for the per-machine bridge; older apps never ask.
          ...(c.req.query("remoteBridge") === "1" && options.remoteBridgeAvailable?.() === true
            ? {
                remoteBridge: {
                  version: REMOTE_BRIDGE_VERSION,
                  path: REMOTE_BRIDGE_PATH,
                  features: [...REMOTE_BRIDGE_FEATURES],
                },
              }
            : {}),
          // Feature detection for dev-server port forwarding (#899); older apps never ask.
          ...(c.req.query("portForward") === "1" && options.portForwardAvailable?.() === true
            ? { portForward: { version: PORT_FORWARD_VERSION, path: PORT_FORWARD_PATH } }
            : {}),
          // An older daemon refuses a session rename while another window works in it.
          ...(c.req.query("sessionRename") === "1"
            ? { sessionRename: { version: 1 as const, whileOpen: true as const } }
            : {}),
          // Feature detection for uploads (#900); older apps never ask.
          ...(c.req.query("uploads") === "1" && uploads?.available() === true
            ? {
                uploads: {
                  version: UPLOADS_VERSION,
                  path: UPLOADS_PATH,
                  maxBytes: UPLOAD_MAX_BYTES,
                },
              }
            : {}),
          appWindowMutation:
            appWindowCommandRegistered && options.appWindowMutationBackend !== undefined
              ? { available: true as const }
              : {
                  available: false as const,
                  reason: "This daemon generation has no AppWindow mutation backend.",
                },
        },
      });
    },
  );

  app.post(
    "/api/v2/action/:name",
    requireHostCapability(options.remoteAccess?.ownerToken ?? null),
    createActionDispatcher({
      daemonInstanceId: daemonIdentity.instanceId,
      workspacePaneCreationBackend: options.workspacePaneCreationBackend,
      chatPaneBackend: options.chatPaneBackend,
      workspaceOpenBackend: options.workspaceOpenBackend,
      workspaceOpenHandoffBackend: options.workspaceOpenHandoffBackend,
      fleetLifecycleBackend: options.fleetLifecycleBackend,
      workspacePromotionBackend: options.workspacePromotionBackend,
      appWindowMutationBackend: options.appWindowMutationBackend,
      workspaceMultiplexerBackend: options.workspaceMultiplexerBackend,
    }),
  );

  app.get("/api/widget/:name/spawn", async (c) => {
    const { resolveWidgetSpawn, WIDGET_TYPES } = await import("../widgets/resolve.ts");
    const name = c.req.param("name");
    if (!WIDGET_TYPES.includes(name)) {
      return c.json({ error: `unknown widget: ${name}`, available: WIDGET_TYPES }, 404);
    }
    const session = c.req.query("session");
    const dir = c.req.query("dir");
    if (!session || !dir) {
      return c.json({ error: "session and dir query params are required" }, 400);
    }
    const target = c.req.query("target") ?? null;
    const themeRaw = c.req.query("theme");
    let theme: unknown = null;
    if (themeRaw) {
      try {
        theme = JSON.parse(themeRaw);
      } catch {
        return c.json({ error: "theme must be valid JSON" }, 400);
      }
    }
    try {
      const spec = resolveWidgetSpawn(name, {
        session,
        dir,
        target,
        theme: theme as never,
      });
      return c.json(spec);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 500);
    }
  });

  // Pane widgets publish only content-addressed, media-validated bytes into the
  // private tmux-ide state home. This route can therefore serve an opaque id
  // without becoming a general-purpose filesystem reader.
  app.get("/api/widget-assets/:assetId", (c) => {
    const asset = readWidgetAsset(c.req.param("assetId"));
    if (!asset) return c.json({ error: "widget asset not found" }, 404);
    return c.json({
      assetId: asset.assetId,
      media: asset.media,
      name: asset.name,
      data: asset.bytes.toString("base64"),
    });
  });

  // T067: /healthz — minimal liveness probe used by daemon-client.
  // Intentionally NOT under /api so it bypasses the auth middleware on
  // every consumer. Returns ok + productVersion + uptime (ms since boot).
  app.get("/healthz", (c) => {
    return c.json({
      ok: true,
      protocolVersion: DAEMON_WIRE_PROTOCOL_VERSION,
      productVersion: daemonIdentity.productVersion,
      uptimeMs: Date.now() - healthBootedAt,
    });
  });

  // Credential-free endpoint binding. A desktop host reads the nonce from the
  // owner-only canonical record, probes this endpoint, and compares before it
  // sends its credential.
  // Coalesce concurrent probes, but never reuse a completed server proof.
  let pendingTmuxProof: Promise<
    import("../lib/tmux-server-proof.ts").TmuxServerProof | null
  > | null = null;
  app.get("/identity", async (c) => {
    const wantsTmuxProof = c.req.query("tmuxServerProof") === "1";
    let tmuxServerProof = null;
    if (wantsTmuxProof && options.tmuxServerProof) {
      pendingTmuxProof ??= Promise.resolve()
        .then(options.tmuxServerProof)
        .catch(() => null)
        .finally(() => {
          pendingTmuxProof = null;
        });
      tmuxServerProof = await pendingTmuxProof;
    }
    return c.json({
      ok: true,
      pid: process.pid,
      ...(wantsTmuxProof && options.tmuxServerProof ? { tmuxServerProof } : {}),
      protocolVersion: DAEMON_WIRE_PROTOCOL_VERSION,
      productVersion: daemonIdentity.productVersion,
      instanceId: daemonIdentity.instanceId,
      startedAt: daemonIdentity.startedAt,
      ...(daemonIdentity.environmentId !== undefined
        ? { environmentId: daemonIdentity.environmentId }
        : {}),
    });
  });

  app.get("/api/sessions", (c) => {
    const sessions = readSessions();
    // An empty list would tell the TUI the sessions are gone while they run (#753).
    if (sessions === null)
      return c.json(
        { error: "Tmux session discovery is unavailable", code: "tmux-unavailable" },
        503,
      );
    const overviews = buildOverviews(sessions, deviceOf(c));
    return c.json({ sessions: overviews } satisfies DaemonSessionsResponse);
  });

  // ---------------------------------------------------------------------
  // /api/workspaces — registry-backed CRUD. The registry is the source of
  // truth for which projects the daemon serves. WS frames `workspace.added`
  // and `workspace.removed` are emitted by the registry's emitter, picked
  // up by ws-events' ensureWorkspaceRegistryListener and fanned to clients.
  // ---------------------------------------------------------------------

  app.get("/api/workspaces", (c) => {
    const registry = getDefaultWorkspaceRegistry();
    return c.json({ workspaces: registry.list() } satisfies DaemonWorkspacesResponse);
  });

  // OWNER POLICY: not owner-gated, deliberately. This is the path-free index
  // the host reads BEFORE it can address any owner-gated resource, and the
  // production broker fetches it with no Authorization header
  // (`daemon-resource-broker.ts` `#requestJson`, whose `authorize` argument
  // defaults to false and is passed `true` only for the fleet catalog and the
  // workspace resources). It is path-free by construction — `{workspaceName,
  // sessionName}` pairs and nothing else, asserted in `workspaces.test.ts` —
  // and it still sits behind the `/api/*` bearer gate.
  // Gating it on the owner bearer would break every desktop workspace read
  // without withholding a single fact the owner-gated routes do not already
  // protect. V2 live rows carry the daemon-minted opaque Fleet session id;
  // additive V3 also carries the tmux-incarnation identity used by long-lived
  // Home selection without changing V2 for existing clients.
  app.get("/api/resources/workspace-catalog", (c) => {
    const registry = getDefaultWorkspaceRegistry();
    const requestedCatalogVersion = c.req.query("version");
    if (
      requestedCatalogVersion === String(WORKSPACE_CATALOG_RESOURCE_V2_VERSION) ||
      requestedCatalogVersion === String(WORKSPACE_CATALOG_RESOURCE_V3_VERSION)
    ) {
      const workspaceIntents = registry.list().map(({ name, sessionName }) => ({
        workspaceName: name,
        sessionName,
        source: "workspace" as const,
      }));
      const knownWorkspaceNames = new Set(
        workspaceIntents.map(({ workspaceName }) => workspaceName),
      );
      const projectIntents = listProjects().flatMap((project) =>
        knownWorkspaceNames.has(project.name)
          ? []
          : [
              {
                workspaceName: project.name,
                sessionName: project.name,
                source: "project" as const,
              },
            ],
      );
      const observedSessions = options.catalogLiveSessions
        ? options.catalogLiveSessions()
        : readLiveSessionSummaries();
      // As for the fleet catalog: an unreachable tmux must not replace the
      // client's last known sessions with a successful empty list (#753).
      if (observedSessions === null)
        return c.json(
          { error: "Tmux session discovery is unavailable", code: "tmux-unavailable" },
          503,
        );
      const liveSessions = observedSessions.map(({ sessionName, paneCount }) => ({
        sessionName,
        fleetSessionId: fleetSessionIdForName(sessionName),
        paneCount,
      }));
      if (requestedCatalogVersion === String(WORKSPACE_CATALOG_RESOURCE_V3_VERSION)) {
        return c.json(
          projectWorkspaceCatalogV3(
            daemonInstanceIdentity,
            [...workspaceIntents, ...projectIntents],
            observedSessions.map(({ liveSessionId, sessionName, paneCount }) => ({
              liveSessionId,
              sessionName,
              fleetSessionId: fleetSessionIdForName(sessionName),
              paneCount,
            })),
          ) satisfies WorkspaceCatalogResourceV3,
        );
      }
      return c.json(
        projectWorkspaceCatalogV2(
          daemonInstanceIdentity,
          [...workspaceIntents, ...projectIntents],
          liveSessions,
        ) satisfies WorkspaceCatalogResourceV2,
      );
    }
    return c.json({
      version: WORKSPACE_CATALOG_RESOURCE_VERSION,
      daemon: daemonInstanceIdentity,
      workspaces: registry
        .list()
        .map(({ name, sessionName }) => ({ workspaceName: name, sessionName })),
    } satisfies WorkspaceCatalogResourceV1);
  });

  app.get("/api/workspaces/:name", (c) => {
    const name = c.req.param("name");
    const registry = getDefaultWorkspaceRegistry();
    const workspace = registry.get(name);
    if (!workspace) return c.json({ error: "Workspace not found" }, 404);
    return c.json({ workspace } satisfies DaemonWorkspaceResponse);
  });

  app.post("/api/workspaces", zValidator("json", AddWorkspaceRequestSchemaZ), async (c) => {
    const body = c.req.valid("json");
    const registry = getDefaultWorkspaceRegistry();
    const name = body.name ?? basename(body.projectDir);
    if (!name || name.length === 0) {
      return c.json({ error: "Cannot derive workspace name from projectDir" }, 400);
    }
    const facts = await resolveProjectConfigContext(body.projectDir);
    try {
      const workspace = registry.add({
        name,
        sessionName: body.sessionName,
        projectDir: body.projectDir,
        ideConfigPath: body.ideConfigPath ?? facts.ideConfigPath,
        configKind: body.configKind ?? facts.configKind,
        configPath: body.configPath ?? facts.configPath,
        hasWorkspaceConfig: body.hasWorkspaceConfig ?? facts.hasWorkspaceConfig,
      });
      return c.json({ workspace } satisfies DaemonWorkspaceResponse, 201);
    } catch (err) {
      if (err instanceof WorkspaceAlreadyExistsError) {
        return c.json({ error: err.message, code: err.code }, 409);
      }
      throw err;
    }
  });

  // GET /api/chat/providers — discovery (claude-code / codex binaries on
  // PATH). Distinct from `/api/providers`, which serves the redacted
  // user-configured `ProviderInstanceSummary` set (T079).
  app.delete("/api/workspaces/:name", (c) => {
    const name = c.req.param("name");
    const registry = getDefaultWorkspaceRegistry();
    try {
      registry.remove(name);
      return c.body(null, 204);
    } catch (err) {
      if (err instanceof WorkspaceNotFoundError) {
        return c.json({ error: err.message, code: err.code }, 404);
      }
      throw err;
    }
  });

  app.get("/api/project/:name", (c) => {
    const name = c.req.param("name");
    const session = lookupSession(name);
    if (typeof session === "string") return sessionMissing(c, session);
    const detail = buildProjectDetail(session, deviceOf(c));
    return c.json({ ...detail } satisfies DaemonProjectResponse);
  });

  const terminalRuntimeInventoryOwnerGate = ownerAuthorityGate(
    options.remoteAccess?.ownerToken ?? null,
    {
      whenOwnerless: "unavailable",
      unavailableMessage: "Terminal runtime inventory capability is unavailable",
      mismatchMessage: "Terminal runtime inventory requires owner authority",
    },
  );
  app.get("/api/project/:name/terminal-runtime-inventory", async (c) => {
    const denied = terminalRuntimeInventoryOwnerGate(c);
    if (denied) return denied;
    if (
      (c.req.query("version") ?? String(TERMINAL_RUNTIME_INVENTORY_RESOURCE_VERSION)) !==
      String(TERMINAL_RUNTIME_INVENTORY_RESOURCE_VERSION)
    ) {
      return c.json({ error: "Unsupported terminal-runtime inventory resource version" }, 400);
    }
    const backend = options.applicationShellInventoryBackend;
    if (!backend?.discoverTerminalRuntimeSession) {
      return c.json({ error: "Terminal runtime inventory unavailable" }, 503);
    }
    try {
      backend.recordTerminalRuntimeResourceMark?.("terminal-resource-handler-admitted");
    } catch {
      // Diagnostics never own the authenticated request lifecycle.
    }
    const requestedSessionName = c.req.param("name");
    let session: Awaited<ReturnType<NonNullable<typeof backend.discoverTerminalRuntimeSession>>>;
    try {
      session = await backend.discoverTerminalRuntimeSession(
        requestedSessionName,
        c.req.raw.signal,
      );
    } catch {
      return c.json({ error: "Terminal runtime inventory unavailable" }, 503);
    }
    if (!session) return c.json({ error: "Session not found" }, 404);
    const projection = terminalRuntimeInventoryEnvelope(
      daemonInstanceIdentity,
      session,
      currentResourceRevision(session.workspaceName, "terminal-runtime-inventory"),
    );
    try {
      backend.recordTerminalRuntimeResourceMark?.("terminal-resource-response-projection");
    } catch {
      // Diagnostics never own response projection.
    }
    return c.json(projection);
  });

  app.get("/api/project/:name/application-shell", async (c) => {
    const name = c.req.param("name");
    // The unversioned compatibility default used to mean V1. Every current
    // product host requests V3 (with an Electron V2 fallback), so the default
    // now follows the current contract. Explicit V1 remains for external peers
    // during a measured deprecation window.
    const requestedVersion =
      c.req.query("version") ?? String(APPLICATION_SHELL_RESOURCE_V3_VERSION);
    const markV1Compatibility = (): void => {
      compatibilityMetrics.applicationShellV1Requests += 1;
      c.header("Deprecation", "true");
      c.header("Sunset", "Mon, 01 Feb 2027 00:00:00 GMT");
      c.header(
        "Link",
        `</api/project/${encodeURIComponent(name)}/application-shell?version=3>; rel="successor-version"`,
      );
      c.header("X-Tmux-Ide-Compatibility", "application-shell-v1");
    };
    if (
      requestedVersion !== String(APPLICATION_SHELL_RESOURCE_V1_VERSION) &&
      requestedVersion !== String(APPLICATION_SHELL_RESOURCE_V2_VERSION) &&
      requestedVersion !== String(APPLICATION_SHELL_RESOURCE_V3_VERSION)
    ) {
      return c.json({ error: "Unsupported application-shell resource version" }, 400);
    }
    if (
      requestedVersion === String(APPLICATION_SHELL_RESOURCE_V2_VERSION) ||
      requestedVersion === String(APPLICATION_SHELL_RESOURCE_V3_VERSION)
    ) {
      const backend = options.applicationShellInventoryBackend;
      if (!backend) return c.json({ error: "Session discovery unavailable" }, 503);
      let session: ApplicationShellSessionFacts | null;
      try {
        session = await backend.discoverApplicationShellSession(name);
      } catch {
        return c.json({ error: "Session discovery unavailable" }, 503);
      }
      if (!session) return c.json({ error: "Session not found" }, 404);
      const resource = projectApplicationShellResource(session);
      if (requestedVersion === String(APPLICATION_SHELL_RESOURCE_V3_VERSION)) {
        const appWindowBackend =
          options.applicationShellAppWindowBackend === undefined
            ? defaultApplicationShellAppWindowBackend
            : options.applicationShellAppWindowBackend;
        if (!appWindowBackend) return c.json({ error: "App window state unavailable" }, 503);
        let appWindows: AppWindowDocumentV1;
        try {
          appWindows = await appWindowBackend.load(
            session.dir,
            resource.terminalInventory.resources.map(({ id }) => id),
            resource.terminalInventory.activeResourceId,
          );
        } catch {
          return c.json({ error: "App window state unavailable" }, 503);
        }
        return c.json({
          version: APPLICATION_SHELL_RESOURCE_V3_VERSION,
          daemon: daemonInstanceIdentity,
          resource: projectApplicationShellResourceV3(
            session,
            appWindows,
            undefined,
            workspaceDockSummary(session.dir, name),
          ),
        } satisfies ApplicationShellResourceV3);
      }
      return c.json({
        version: APPLICATION_SHELL_RESOURCE_V2_VERSION,
        daemon: daemonInstanceIdentity,
        resource,
      } satisfies ApplicationShellResourceV2);
    }

    const backend = options.applicationShellInventoryBackend;
    if (!backend) {
      if (requestedVersion === String(APPLICATION_SHELL_RESOURCE_V1_VERSION)) {
        const standaloneSession = lookupSession(name);
        if (typeof standaloneSession === "string") return sessionMissing(c, standaloneSession);
        markV1Compatibility();
        return c.json({
          version: APPLICATION_SHELL_RESOURCE_V1_VERSION,
          daemon: daemonInstanceIdentity,
          resource: projectDeprecatedStandaloneApplicationShellResourceV1(standaloneSession),
        } satisfies ApplicationShellResourceV1);
      }
      return c.json({ error: "Session discovery unavailable" }, 503);
    }

    let session: ApplicationShellSessionFacts | null;
    try {
      session = await backend.discoverApplicationShellSession(name);
    } catch {
      return c.json({ error: "Session discovery unavailable" }, 503);
    }
    if (!session) return c.json({ error: "Session not found" }, 404);
    const resource = projectApplicationShellResource(session);
    const legacyResource = {
      project: resource.project,
      workspace: resource.workspace,
      dock: resource.dock,
      focus: resource.focus,
      connection: resource.connection,
    };
    markV1Compatibility();
    return c.json({
      version: APPLICATION_SHELL_RESOURCE_V1_VERSION,
      daemon: daemonInstanceIdentity,
      resource: legacyResource,
    } satisfies ApplicationShellResourceV1);
  });

  // Owner-only, generation-stamped native Files and Changes read resources.
  // The route param is a semantic workspace name resolved through the private
  // workspace registry; renderer-supplied ids never decode to a path.
  mountWorkspaceResourceRoutes(app, {
    daemon: daemonInstanceIdentity,
    ownerToken: options.remoteAccess?.ownerToken ?? null,
    registry: options.workspaceRegistry ?? getDefaultWorkspaceRegistry(),
  });

  // Missions/Activity is intentionally lazy: the terminal-first V3 shell
  // never opens mission history or assembles a graph. Only an interested,
  // owner-authenticated consumer pays for this projection.
  mountWorkspaceMissionsRoute(app, {
    daemon: daemonInstanceIdentity,
    ownerToken: options.remoteAccess?.ownerToken ?? null,
    registry: options.workspaceRegistry ?? getDefaultWorkspaceRegistry(),
    inventoryBackend: options.applicationShellInventoryBackend ?? null,
    appWindowBackend:
      options.applicationShellAppWindowBackend === undefined
        ? defaultApplicationShellAppWindowBackend
        : options.applicationShellAppWindowBackend,
    missionBackend:
      options.applicationShellMissionBackend === undefined
        ? defaultApplicationShellMissionBackend
        : options.applicationShellMissionBackend,
  });

  // Owner-only, generation-stamped fleet catalog: every ADOPTED tmux session
  // (registry-backed and adopted-only) with its authority-stamped agents. It
  // enumerates independently of the registry-gated session discovery so the
  // app can SEE sessions it never created; the resource is path-free.
  // OWNER POLICY: owner-only, 503 when this generation holds no credential.
  mountFleetResourceRoute(app, {
    daemon: daemonInstanceIdentity,
    ownerToken: options.remoteAccess?.ownerToken ?? null,
    registry: options.workspaceRegistry ?? getDefaultWorkspaceRegistry(),
    readFleet: options.catalogFleet,
  });

  // The startup readiness ladder: the ordered, typed answer to "what is this
  // daemon still missing?", computed from real state on every request.
  // OWNER POLICY: owner-only when a credential exists; ownerless SERVES the
  // ladder, whose `credential-held` rung is that answer. See the route header.
  mountWorkspaceAdmissionRoute(app, {
    daemon: daemonInstanceIdentity,
    ownerToken: options.remoteAccess?.ownerToken ?? null,
    promotion: options.workspacePromotionBackend,
    open: options.workspaceOpenBackend,
  });

  mountStartupReadinessRoute(app, {
    daemon: daemonInstanceIdentity,
    ownerToken: options.remoteAccess?.ownerToken ?? null,
    registry: options.workspaceRegistry ?? getDefaultWorkspaceRegistry(),
    attachmentRuntime: options.startupReadinessAttachmentBackend ?? null,
  });

  app.get("/api/project/:name/panes", (c) => {
    const name = c.req.param("name");
    let panes: ReturnType<typeof listSessionPanes>;
    try {
      panes = listSessionPanes(name);
    } catch {
      // A missing session, or a tmux that could not be asked (#753).
      const session = lookupSession(name);
      return sessionMissing(c, typeof session === "string" ? session : "not-found");
    }
    if (panes.length === 0) {
      // Verify the session actually exists before returning empty
      const session = lookupSession(name);
      if (typeof session === "string") return sessionMissing(c, session);
    }
    return c.json({
      panes: panes.map((p) => ({
        id: p.id,
        index: p.index,
        title: p.title,
        currentCommand: p.currentCommand,
        width: p.width,
        height: p.height,
        active: p.active,
        role: p.role,
        name: p.name,
        type: p.type,
      })),
    } satisfies DaemonPanesResponse);
  });

  app.get("/api/project/:name/terminals", async (c) => {
    const name = c.req.param("name");
    const session = lookupSession(name);
    if (typeof session === "string") return sessionMissing(c, session);
    const records = loadTerminals(session.dir);
    const terminals = records.map((t) => {
      const bridge = defaultPtyBridgeRegistry.peek(t.id) as
        | (Parameters<typeof defaultPtyBridgeRegistry.peek>[0] extends never ? never : null)
        | (Record<string, unknown> & {
            running?: boolean;
            cols?: number | null;
            rows?: number | null;
            getReplayBuffer?: () => Buffer;
          })
        | null;
      let runtime: TerminalRuntime = { running: false };
      if (bridge) {
        const cols = typeof bridge.cols === "number" ? bridge.cols : undefined;
        const rows = typeof bridge.rows === "number" ? bridge.rows : undefined;
        const replay =
          typeof bridge.getReplayBuffer === "function"
            ? bridge.getReplayBuffer().byteLength
            : undefined;
        runtime = {
          running: bridge.running !== false,
          ...(cols !== undefined ? { cols } : {}),
          ...(rows !== undefined ? { rows } : {}),
          ...(replay !== undefined ? { replayBytes: replay } : {}),
        };
      }
      return { ...t, runtime };
    });
    return c.json({ terminals } satisfies TerminalListResponse);
  });

  app.post(
    "/api/project/:name/terminals",
    zValidator("json", terminalCreateRequestSchema),
    async (c) => {
      const name = c.req.param("name");
      const session = lookupSession(name);
      if (typeof session === "string") return sessionMissing(c, session);
      const body = c.req.valid("json");
      // Pick the id: explicit > deterministic (when script provided) >
      // UUID. The script-derived id collapse is the load-bearing bit
      // for "two callers asking for the same run-script tab share a
      // bridge + scrollback".
      let id = body.id;
      let scripted = false;
      const kind = body.kind ?? "shell";
      if (!id && body.script) {
        id = await createScriptTerminalId({
          projectId: name,
          scopeId: body.scopeId,
          kind,
          script: body.script,
        });
        scripted = true;
      }
      if (!id) id = randomUUID();
      try {
        const upsertInput: Parameters<typeof upsertTerminalRecord>[1] = {
          id,
          projectId: name,
          scopeId: body.scopeId,
          name: body.name,
          kind,
        };
        if (scripted) upsertInput.scripted = true;
        const record = upsertTerminalRecord(session.dir, upsertInput);
        broadcastTerminalsChanged(name);
        return c.json({ ok: true, terminal: record satisfies Terminal });
      } catch (err) {
        return c.json({ error: (err as Error).message }, 400);
      }
    },
  );

  app.post(
    "/api/project/:name/terminals/:id/rename",
    zValidator("json", terminalRenameRequestSchema),
    async (c) => {
      const name = c.req.param("name");
      const id = c.req.param("id");
      const session = lookupSession(name);
      if (typeof session === "string") return sessionMissing(c, session);
      try {
        const record = renameTerminalRecord(session.dir, id, c.req.valid("json").name);
        if (!record) return c.json({ error: "Terminal not found" }, 404);
        broadcastTerminalsChanged(name);
        return c.json({ ok: true, terminal: record satisfies Terminal });
      } catch (err) {
        return c.json({ error: (err as Error).message }, 400);
      }
    },
  );

  app.delete("/api/project/:name/terminals/:id", async (c) => {
    const name = c.req.param("name");
    const id = c.req.param("id");
    const session = lookupSession(name);
    if (typeof session === "string") return sessionMissing(c, session);
    const removedRecord = deleteTerminalRecord(session.dir, id);
    // Kill the live bridge too — keep store + registry consistent.
    const killed = defaultPtyBridgeRegistry.delete(id);
    if (!removedRecord && !killed) {
      return c.json({ error: "Terminal not found" }, 404);
    }
    broadcastTerminalsChanged(name);
    return c.json({ ok: true });
  });

  // --- Project event/stream endpoints ---
  // The orchestrator/task event feed moved out of tmux-ide (now in sfora.ai),
  // so these surfaces only carry the live pane/project snapshot.

  app.get("/api/project/:name/events", (c) => {
    const name = c.req.param("name");
    const session = lookupSession(name);
    if (typeof session === "string") return sessionMissing(c, session);
    return c.json({ events: [] });
  });

  app.get("/api/project/:name/stream", (c) => {
    const name = c.req.param("name");
    const session = lookupSession(name);
    if (typeof session === "string") return sessionMissing(c, session);

    const device = deviceOf(c);
    return streamSSE(c, async (stream) => {
      projectStreamConnections += 1;
      sseMetrics.connections = projectStreamConnections;
      let closed = false;
      let previousSnapshotHash = "";
      let lastPing = Date.now();

      function writeSse(event: string, payload: unknown): void {
        sseMetrics.messagesSent += 1;
        void stream.writeSSE({ event, data: JSON.stringify(freezePayload(payload)) });
      }

      function writeChanges(currentSession: DiscoveredSession): void {
        const snapshot = buildProjectStreamSnapshot(currentSession, device);
        const snapshotHash = JSON.stringify(snapshot);
        if (snapshotHash !== previousSnapshotHash) {
          writeSse("snapshot", snapshot);
          previousSnapshotHash = snapshotHash;
        }
      }

      try {
        stream.onAbort(() => {
          closed = true;
        });
        writeChanges(session);
        while (!closed) {
          await stream.sleep(250);
          const current = lookupSession(name);
          if (current === "not-found") break;
          // tmux could not be asked: the session may still run; ask again (#753).
          if (current !== "unavailable") writeChanges(current);
          const now = Date.now();
          if (now - lastPing >= 25_000) {
            writeSse("ping", { at: new Date().toISOString() });
            lastPing = now;
          }
        }
      } finally {
        projectStreamConnections = Math.max(0, projectStreamConnections - 1);
        sseMetrics.connections = projectStreamConnections;
      }
    });
  });

  app.post("/api/project/:name/inject", async (c) => {
    const name = c.req.param("name");
    const session = lookupSession(name);
    if (typeof session === "string") return sessionMissing(c, session);

    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: "Invalid JSON body" }, 400);
    }

    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return c.json({ error: "Invalid request body" }, 400);
    }

    const text = (body as { text?: unknown }).text;
    const paneId = (body as { paneId?: unknown }).paneId;
    const sendEnter = (body as { sendEnter?: unknown }).sendEnter;

    if (typeof text !== "string" || text.trim().length === 0) {
      return c.json({ error: "text must be a non-empty string" }, 400);
    }
    if (paneId !== undefined && (typeof paneId !== "string" || !/^%\d+$/.test(paneId))) {
      return c.json({ error: "paneId must match /^%\\d+$/" }, 400);
    }
    if (sendEnter !== undefined && typeof sendEnter !== "boolean") {
      return c.json({ error: "sendEnter must be a boolean" }, 400);
    }

    const panes = listSessionPanes(name);
    const pane = paneId
      ? panes.find((candidate) => candidate.id === paneId)
      : panes.find((p) => p.active);
    if (!pane) {
      return c.json({ error: "Pane not found" }, 404);
    }

    const noInput = paneNoInputMessage(pane.id);
    if (noInput) return c.json({ error: noInput }, 409);
    sendLiteralToPane(name, pane.id, text);
    if (sendEnter) sendEnterToPane(name, pane.id);

    return c.json({ ok: true });
  });

  // Send message to a pane by name/title/role/ID
  app.post("/api/project/:name/send", zValidator("json", sendCommandSchema), async (c) => {
    const name = c.req.param("name");
    const session = lookupSession(name);
    if (typeof session === "string") return sessionMissing(c, session);

    const { target, message, noEnter } = c.req.valid("json");

    const panes = listSessionPanes(name);
    const pane = resolvePane(panes, target);
    if (!pane) {
      const available = panes.map((p) => ({
        id: p.id,
        title: p.title,
        name: p.name,
        role: p.role,
      }));
      return c.json({ error: "Pane not found", target, available }, 404);
    }

    const noInput = paneNoInputMessage(pane.id);
    if (noInput) return c.json({ error: noInput }, 409);
    const busyStatus = getPaneBusyStatus(name, pane.id);

    // Collapse multiline for agent panes
    const prepared = busyStatus === "agent" ? message.replace(/\n+/g, " ").trim() : message;

    if (noEnter) {
      sendText(name, pane.id, prepared);
    } else {
      sendCommand(name, pane.id, prepared);
    }

    return c.json({
      ok: true,
      session: name,
      target: {
        paneId: pane.id,
        name: pane.name,
        title: pane.title,
        role: pane.role,
      },
      busyStatus,
    });
  });

  // GET /api/project/:name/config — read parsed workspace config. Used by
  // the v2 Config editor to hydrate the form.
  app.get("/api/project/:name/config", async (c) => {
    const name = c.req.param("name");
    const session = lookupSession(name);
    if (typeof session === "string") return sessionMissing(c, session);
    try {
      const resolved = await resolveConfig(session.dir);
      if (!resolved.launchConfig || !resolved.path) {
        return c.json({ error: "Config not found" }, 404);
      }
      return c.json({
        ok: true,
        config: resolved.launchConfig,
        configPath: resolved.path,
        configKind: resolved.kind,
        hasWorkspaceConfig: resolved.kind === "workspace",
        hasIdeYml: resolved.resolution.legacyConfigPath !== null,
        ideConfigPath: resolved.resolution.legacyConfigPath,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return c.json({ error: "Failed to read workspace config", detail: message }, 500);
    }
  });

  // POST /api/project/:name/config — accept a full IdeConfig payload, validate
  // against IdeConfigSchema, and write to workspace.yml. Returns the persisted
  // config so the client can re-hydrate without a follow-up GET.
  app.post("/api/project/:name/config", async (c) => {
    const name = c.req.param("name");
    const session = lookupSession(name);
    if (typeof session === "string") return sessionMissing(c, session);
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: "Invalid JSON body" }, 400);
    }
    const parsed = IdeConfigSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: "Invalid config", details: parsed.error.issues }, 400);
    }
    try {
      const context = await resolveProjectConfigContext(session.dir);
      const dir = context.configWriteRoot;
      const configPath = await withWorkspaceConfigLock(dir, () => writeConfig(dir, parsed.data));
      const resolved = await resolveConfig(session.dir);
      return c.json({
        ok: true,
        config: parsed.data,
        configPath,
        configKind: resolved.kind,
        hasWorkspaceConfig: resolved.kind === "workspace",
        hasIdeYml: resolved.resolution.legacyConfigPath !== null,
        ideConfigPath: resolved.resolution.legacyConfigPath,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return c.json({ error: "Failed to write workspace config", detail: message }, 500);
    }
  });

  // `tmux-ide config` changed the file itself; this only tells the open apps.
  app.post("/api/project/:name/config-changed", (c) => {
    broadcastConfigChanged(c.req.param("name"));
    return c.json({ ok: true });
  });

  const startStatus = (error: unknown) =>
    error instanceof IdeError && error.code === "PROJECT_STARTING" ? 409 : 500;

  app.post("/api/project/:name/restart", async (c) => {
    const name = c.req.param("name");
    if (projectIsStarting(name)) return c.json({ error: alreadyStarting(name) }, 409);
    const session = lookupSession(name);
    if (typeof session === "string") return sessionMissing(c, session);
    try {
      await runProjectCommand(session.dir, "restart");
      return c.json({ ok: true, session: name, status: "restarted" });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return c.json({ error: "Restart failed", detail: message }, startStatus(err));
    }
  });

  app.post("/api/project/:name/launch", async (c) => {
    const name = c.req.param("name");
    if (projectIsStarting(name)) return c.json({ error: alreadyStarting(name) }, 409);
    const session = lookupSession(name);
    if (typeof session === "string") return sessionMissing(c, session);

    // Check if already running
    const state = getSessionState(name);
    if (state.running) {
      return c.json({ ok: true, session: name, status: "already_running" });
    }

    try {
      await runProjectCommand(session.dir, "launch");
      return c.json({ ok: true, session: name, status: "launched" });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      return c.json({ error: "Launch failed", detail: message }, startStatus(err));
    }
  });

  // Stop a tmux-ide session
  app.post("/api/project/:name/stop", async (c) => {
    const name = c.req.param("name");
    const prevented = await stopProjectStart(name);
    if (prevented && !getSessionState(name).running)
      return c.json({ ok: true, session: name, status: "stopped" });
    const session = lookupSession(name);
    if (typeof session === "string") return sessionMissing(c, session);

    const state = getSessionState(name);
    if (!state.running) {
      return c.json({ ok: true, session: name, status: "not_running" });
    }

    stopSessionMonitor(name);
    const result = killSession(name);
    if (result.stopped) {
      return c.json({ ok: true, session: name, status: "stopped" });
    }
    return c.json({ error: "Stop failed", reason: result.reason }, 500);
  });

  // SSE endpoint — cursor-based event streaming with orchestrator state
  app.get("/api/events", (c) => {
    const device = deviceOf(c);
    return streamSSE(c, async (stream) => {
      let prevOverviews: SessionOverview[] = [];

      const poll = () => {
        const sessions = readSessions();
        // tmux could not be asked: the sessions may well still run. Diffing an
        // empty list would announce every one as removed, then added (#753).
        // Keep the last answer and wait for the next poll.
        if (sessions === null) return;
        const overviews = buildOverviews(sessions, device);

        const prevNames = new Set(prevOverviews.map((s) => s.name));
        const currNames = new Set(overviews.map((s) => s.name));

        for (const overview of overviews) {
          if (!prevNames.has(overview.name)) {
            stream.writeSSE({ event: "session_added", data: JSON.stringify(overview) });
          }
        }

        for (const prev of prevOverviews) {
          if (!currNames.has(prev.name)) {
            stream.writeSSE({
              event: "session_removed",
              data: JSON.stringify({ name: prev.name }),
            });
          }
        }

        prevOverviews = overviews;
      };

      poll();
      while (true) {
        await stream.sleep(2000);
        poll();
      }
    });
  });

  // ---------------------------------------------------------------------
  // GET /api/logs/:channel — SSE stream of structured logger entries.
  //
  // Channels are filtered views over the single in-process logger:
  //   - "daemon"   → no component filter (all entries)
  //   - "hq"       → component starts with "hq" or "remote"
  //   - "watchdog" → component starts with "watchdog"
  // The bounded stream drops old backfill with an explicit gap marker; slow
  // live readers are disconnected and can reseed on reconnect.
  // The dashboard BottomPanel Output tab opens one EventSource per
  // selected channel. Backfill from the in-memory ring buffer is sent
  // first as `event: "backfill"` followed by a `bookmark` event so the
  // client can render history immediately; new entries arrive as
  // `event: "entry"` data.
  // ---------------------------------------------------------------------
  app.get("/api/logs/:channel", (c) => {
    const channel = c.req.param("channel");
    const match = matchLogChannel(channel);
    if (!match) {
      return c.json({ error: `Unknown log channel: ${channel}` }, 404);
    }
    return streamSSE(c, (stream) =>
      streamBoundedLogs(stream, {
        backfill: getLogBuffer,
        subscribe: subscribeLogs,
        match,
      }),
    );
  });

  app.get("/health", (c) => {
    return c.json({
      ok: true,
      protocolVersion: DAEMON_WIRE_PROTOCOL_VERSION,
      uptime: Math.round(process.uptime()),
      productVersion: daemonIdentity.productVersion,
    });
  });

  // --- Project registry ---

  app.get("/api/projects", (c) => {
    return c.json({ projects: listProjects() } satisfies DaemonProjectsResponse);
  });

  app.get("/api/projects/templates", (c) => {
    return c.json({ templates: listAvailableTemplates() } satisfies DaemonProjectTemplatesResponse);
  });

  app.post("/api/projects", async (c) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: "Invalid JSON body" }, 400);
    }
    const parsed = RegisterProjectRequestSchemaZ.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: "Invalid request", details: parsed.error.issues }, 400);
    }
    try {
      const project = await registerProject({
        dir: parsed.data.dir,
        name: parsed.data.name,
        persistence: parsed.data.persistence,
      });
      return c.json({ project } satisfies DaemonRegisteredProjectResponse, 201);
    } catch (err) {
      if (err instanceof ProjectDirNotFoundError) {
        return c.json({ error: err.message, code: err.code }, 400);
      }
      if (err instanceof ProjectAlreadyRegisteredError) {
        return c.json({ error: err.message, code: err.code, suggestion: err.suggestion }, 409);
      }
      throw err;
    }
  });

  app.delete("/api/projects/:name", (c) => {
    const name = c.req.param("name");
    try {
      unregisterProject(name);
      return c.json({ ok: true });
    } catch (err) {
      if (err instanceof ProjectNotFoundError) {
        return c.json({ error: err.message, code: err.code }, 404);
      }
      throw err;
    }
  });

  app.post("/api/projects/:name/probe", async (c) => {
    const name = c.req.param("name");
    if (!getProject(name)) {
      return c.json({ error: `Project "${name}" not found in registry`, code: "NOT_FOUND" }, 404);
    }
    try {
      const project = await refreshProject(name);
      return c.json({ project } satisfies DaemonRegisteredProjectResponse);
    } catch (err) {
      if (err instanceof ProjectNotFoundError) {
        return c.json({ error: err.message, code: err.code }, 404);
      }
      throw err;
    }
  });

  app.post("/api/projects/init", async (c) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: "Invalid JSON body" }, 400);
    }
    const parsed = InitProjectRequestSchemaZ.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: "Invalid request", details: parsed.error.issues }, 400);
    }
    if (!existsSync(parsed.data.dir)) {
      return c.json({ error: `Directory "${parsed.data.dir}" does not exist` }, 400);
    }

    const jobId = randomUUID();
    const command = process.env.TMUX_IDE_INIT_COMMAND ?? "tmux-ide";

    // Fire-and-forget — runs in the background and streams chunks via WS.
    void (async () => {
      try {
        await runInit({
          cwd: parsed.data.dir,
          template: parsed.data.template,
          command,
          onChunk: (chunk) => {
            broadcastInitOutput(jobId, chunk);
          },
        });
        // Mark stream complete
        broadcastInitOutput(jobId, "", true);

        // Probe + register the freshly-init'd project so it shows up in
        // the registry — also broadcasts `projects.changed`.
        try {
          await registerProject({ dir: parsed.data.dir });
        } catch (err) {
          // Already-registered is benign here; report anything else.
          if (
            !(err instanceof ProjectAlreadyRegisteredError) &&
            !(err instanceof ProjectDirNotFoundError)
          ) {
            broadcastInitError(jobId, (err as Error).message);
          }
        }
      } catch (err) {
        if (err instanceof ProjectInitTimeoutError) {
          broadcastInitError(jobId, err.message);
        } else if (err instanceof ProjectInitFailedError) {
          broadcastInitError(jobId, err.message);
        } else {
          broadcastInitError(jobId, (err as Error).message);
        }
      }
    })();

    return c.json({ jobId }, 202);
  });

  // -------------------------------------------------------------------------
  // POST /api/projects/onboard   — generate workspace.yml + register the project.
  // -------------------------------------------------------------------------

  app.post("/api/projects/onboard", async (c) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: "Invalid JSON body" }, 400);
    }
    const parsed = OnboardProjectRequestSchemaZ.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: "Invalid request", details: parsed.error.issues }, 400);
    }
    const sandboxResult = sandboxResolveDir(parsed.data.dir);
    if ("error" in sandboxResult) {
      return c.json(
        { error: sandboxResult.error, message: sandboxResult.message },
        sandboxResult.status,
      );
    }

    const dir = sandboxResult.canonical;
    let inspect;
    try {
      inspect = await inspectProject(dir);
    } catch (err) {
      if (err instanceof InspectDirNotFoundError) {
        return c.json({ error: "not-found", message: err.message }, 404);
      }
      throw err;
    }

    // Never overwrite an existing workspace or legacy config.
    try {
      await assertNoExistingIdeYml(dir);
    } catch (err) {
      if (err instanceof OnboardConflictError) {
        return c.json({ error: err.message, code: err.code }, 409);
      }
      throw err;
    }

    // Compose the config from inputs (defaults to inspect.name).
    const finalName = parsed.data.name?.trim() || inspect.name;
    let config;
    try {
      config = composeIdeYmlConfig({
        name: finalName,
        agents: parsed.data.agents,
        agentNames: parsed.data.agentNames,
        devCommand: parsed.data.devCommand ?? null,
        testCommand: parsed.data.testCommand ?? null,
        lintCommand: parsed.data.lintCommand ?? null,
      });
    } catch (err) {
      if (err instanceof OnboardInvalidInputError) {
        return c.json({ error: err.message, code: err.code }, 400);
      }
      throw err;
    }

    writeConfig(dir, config);

    // Now register — this also broadcasts `projects.changed`.
    try {
      const project = await registerProject({ dir, name: finalName });
      return c.json({ project } satisfies DaemonRegisteredProjectResponse, 201);
    } catch (err) {
      if (err instanceof ProjectAlreadyRegisteredError) {
        return c.json({ error: err.message, code: err.code, suggestion: err.suggestion }, 409);
      }
      if (err instanceof ProjectDirNotFoundError) {
        return c.json({ error: err.message, code: err.code }, 400);
      }
      throw err;
    }
  });

  return app;
}

/**
 * Discover bundled templates by reading `templates/*.yml`. Hardcoded
 * descriptions for the canonical set; unknown templates surface with a
 * generic label so we don't break if templates are added without updating
 * this map.
 */
function listAvailableTemplates(): ProjectTemplate[] {
  const dir = templatesDir();
  if (!existsSync(dir)) return [];
  const labels: Record<string, { label: string; description: string }> = {
    default: { label: "Default", description: "Single Claude pane + dev/shell row" },
    nextjs: {
      label: "Next.js",
      description: "Two Claude panes + Next.js dev server + shell",
    },
    vite: { label: "Vite", description: "Vite dev server + Claude + shell" },
    convex: {
      label: "Convex",
      description: "Convex dev + Next.js + Claude pane",
    },
    python: { label: "Python", description: "Python project with Claude + tests" },
    go: { label: "Go", description: "Go project with Claude + tests + shell" },
    "agent-team": {
      label: "Agent Team",
      description: "Lead + teammate Claude panes for coordinated multi-agent work",
    },
    "agent-team-nextjs": {
      label: "Agent Team — Next.js",
      description: "Agent team layout tuned for a Next.js app",
    },
    "agent-team-monorepo": {
      label: "Agent Team — Monorepo",
      description: "Agent team layout for monorepos with multiple apps",
    },
    missions: {
      label: "Missions",
      description: "Mission-driven layout with planner, validator, and researcher",
    },
  };
  const entries = readdirSync(dir).filter((f) => f.endsWith(".yml"));
  return entries
    .map((file) => {
      const id = file.replace(/\.yml$/, "");
      const meta = labels[id];
      return {
        id,
        label: meta?.label ?? id,
        description: meta?.description ?? `Template: ${id}`,
      };
    })
    .sort((a, b) => a.id.localeCompare(b.id));
}
