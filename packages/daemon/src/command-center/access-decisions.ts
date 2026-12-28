import type {
  ActionName,
  ChatCommandType,
  ChatLaneClientFrame,
  DaemonEventClientFrame,
  DaemonEventServerFrame,
  PaneStreamClientFrame,
} from "@tmux-ide/contracts";
import type { DeviceRights } from "./device-access.ts";

/**
 * What a paired device may do, named one by one.
 *
 * `read`: Full and Read-only devices. `full`: only Full devices. `host-only`:
 * no device, only this Mac's owner. The owner is never looked up here.
 *
 * Read-only starts from nothing. Anything not in these tables is refused to
 * every device while running, and `access-decisions.test.ts` finds each
 * route, action, socket and frame by itself and fails for one without a line.
 *
 * Before writing `read`, check what the answer can show and whether the
 * request changes anything, also for other viewers.
 */
export type AccessDecision = "read" | "full" | "host-only";

export function decisionAllows(
  decision: AccessDecision | undefined,
  rights: DeviceRights,
): boolean {
  if (decision === "read") return true;
  return decision === "full" && rights === "full";
}

const SERVER = "/api/v1/tmux-servers/:serverId/:generation";

/**
 * Keyed by method and route pattern as registered with Hono. `by-action`: the
 * route itself allows nothing; {@link ACTION_ACCESS} decides on the name.
 */
export const ROUTE_ACCESS: Readonly<Record<string, AccessDecision | "by-action">> = {
  // Who and how this daemon is.
  "GET /healthz": "read",
  "GET /health": "read",
  "GET /identity": "read",
  "GET /api/daemon/health": "read",
  "POST /api/v2/capabilities": "read",

  // Sessions, agents, catalogs.
  "GET /api/v1/tmux-servers": "read",
  [`GET ${SERVER}/sessions`]: "read",
  [`GET ${SERVER}/inventory/:workspaceName`]: "read",
  [`GET ${SERVER}/catalog`]: "read",
  [`GET ${SERVER}/application-shell/:workspaceName`]: "read",
  [`POST ${SERVER}/split-layout/:workspaceName`]: "read",
  "GET /api/sessions": "read",
  "GET /api/resources/workspace-catalog": "read",
  "GET /api/resources/fleet-catalog": "read",
  "GET /api/project/:name": "read",
  "GET /api/project/:name/panes": "read",
  "GET /api/project/:name/terminal-runtime-inventory": "read",
  "GET /api/project/:name/application-shell": "read",
  "GET /api/project/:name/missions": "read",

  // Changes and diffs.
  "GET /api/project/:name/changes": "read",
  "GET /api/project/:name/change-diff": "read",

  // Events.
  [`GET ${SERVER}/interaction-events`]: "read",
  [`GET ${SERVER}/session-events/:workspaceName`]: "read",
  "GET /api/project/:name/events": "read",
  "GET /api/project/:name/stream": "read",
  "GET /api/events": "read",

  // Terminals: watching, scrollback, the reader and previews. They can show
  // secrets, as the screen can. The issue routes refuse a Read-only device
  // any stream that isn't read-only itself.
  [`POST ${SERVER}/pane-streams/issue`]: "read",
  "POST /api/v2/terminal/pane-streams/issue": "read",
  [`POST ${SERVER}/history-anchor`]: "read",
  [`GET ${SERVER}/native-backing/:workspaceName/:pane`]: "read",
  "GET /api/project/:name/terminal-native-backing/:pane": "read",
  [`POST ${SERVER}/reader`]: "read",
  [`POST ${SERVER}/reader/asset`]: "read",
  "GET /api/resources/fleet-preview": "read",
  "POST /api/resources/fleet-preview": "read",

  // Changing sessions. `open` and `attach` register the session on the host.
  "POST /api/v2/action/:name": "by-action",
  [`POST ${SERVER}/sessions/create`]: "full",
  [`POST ${SERVER}/sessions/:liveSessionId/open`]: "full",
  [`POST ${SERVER}/sessions/:liveSessionId/open-agent`]: "full",
  [`POST ${SERVER}/sessions/:liveSessionId/attach`]: "full",
  [`POST ${SERVER}/panes/create`]: "full",
  [`POST ${SERVER}/mutations`]: "full",
  "POST /api/v1/terminal/attachments/issue": "full",
  "POST /api/project/:name/terminals": "full",
  "POST /api/project/:name/terminals/:id/rename": "full",
  "DELETE /api/project/:name/terminals/:id": "full",
  "POST /api/project/:name/inject": "full",
  "POST /api/project/:name/send": "full",
  "POST /api/project/:name/restart": "full",
  "POST /api/project/:name/launch": "full",
  "POST /api/project/:name/stop": "full",
  "GET /api/v1/automation/panes": "full",
  "POST /api/v1/automation/reserve": "full",
  "POST /api/v1/automation/execute": "full",
  "GET /api/v1/automation/operations/:generation/:operationId": "full",

  // One route that both reads and navigates.
  [`POST ${SERVER}/native-browser`]: "full",

  // Files, folders on disk and what programs were started with.
  "GET /api/project/:name/files": "full",
  "GET /api/project/:name/file-preview": "full",
  [`POST ${SERVER}/pane-editor-context`]: "full",
  [`POST ${SERVER}/native-surface-context`]: "full",
  "GET /api/project/:name/terminals": "full",
  "GET /api/widget/:name/spawn": "full",
  "GET /api/widget-assets/:assetId": "full",
  "POST /api/v2/uploads": "full",

  // Settings of the host: registries, configuration, plugins.
  "POST /api/v1/tmux-servers": "full",
  "DELETE /api/v1/tmux-servers/:serverId": "full",
  "GET /api/workspaces": "full",
  "POST /api/workspaces": "full",
  "GET /api/workspaces/:name": "full",
  "DELETE /api/workspaces/:name": "full",
  "GET /api/projects": "full",
  "POST /api/projects": "full",
  "GET /api/projects/templates": "full",
  "DELETE /api/projects/:name": "full",
  "POST /api/projects/:name/probe": "full",
  "POST /api/projects/init": "full",
  "POST /api/projects/onboard": "full",
  "GET /api/project/:name/config": "full",
  "POST /api/project/:name/config": "full",
  "GET /api/resources/saved-machines": "full",
  "POST /api/resources/saved-machines": "full",
  "PATCH /api/resources/saved-machines": "full",
  "GET /api/resources/saved-machines/watch": "full",
  "GET /api/resources/fleet-client-state": "full",
  "POST /api/resources/fleet-client-state": "full",
  "GET /api/v2/plugins": "full",
  "POST /api/v2/plugins/reload": "full",
  "POST /api/v2/lua/run": "full",
  "GET /api/resources/command-catalog": "full",
  "POST /api/v2/commands/invoke": "full",
  "POST /api/v2/commands/param-options": "full",

  // Logs and diagnostics.
  "GET /api/logs/:channel": "full",
  "GET /api/diagnostics": "full",
  [`GET ${SERVER}/diagnostics`]: "full",
  "GET /api/resources/workspace-admission": "full",
  "GET /api/resources/startup-readiness": "full",

  // Sent by `tmux-ide config` on this Mac, which changed the file itself.
  "POST /api/project/:name/config-changed": "host-only",

  // Signing in to a project's own access. A device has its own way in.
  "POST /api/auth/challenge": "host-only",
  "POST /api/auth/verify": "host-only",
  "POST /api/auth/token": "host-only",
};

/** `POST /api/v2/action/:name`. Every action changes something, so none is `read`. */
export const ACTION_ACCESS: Readonly<Record<ActionName, Exclude<AccessDecision, "read">>> = {
  "project.openTerminal": "full",
  "project.launch": "full",
  "project.stop": "full",
  "project.restart": "full",
  "project.activate": "full",
  "terminal.respawn": "full",
  "terminal.stop": "full",
  "config.set": "full",
  "config.addPane": "full",
  "config.removePane": "full",
  "config.addRow": "full",
  "config.enableTeam": "full",
  "config.disableTeam": "full",
  // Who may reach this Mac is decided on this Mac.
  "app.setRemoteAccess": "host-only",
  "daemon.shutdown": "full",
  "daemon.restart": "full",
  "workspace.pane.create": "full",
  "workspace.chat.create": "full",
  "workspace.session.create": "full",
  "fleet.agent.mutate": "full",
  "fleet.agent.provision": "full",
  "workspace.open": "full",
  "workspace.open.prepare": "full",
  "workspace.open.commit": "full",
  "workspace.open.cancel": "full",
  "workspace.promote": "full",
  "workspace.app-window.mutate": "full",
  "workspace.window.link.select": "full",
  "workspace.window.link.unlink": "full",
  "workspace.window.split": "full",
  "workspace.window.kill": "full",
  "workspace.pane.kill": "full",
  "workspace.session.kill": "full",
  "workspace.rename": "full",
  "workspace.pane.zoom.toggle": "full",
  "workspace.pane.select": "full",
  "workspace.pane.send": "full",
  "workspace.pane.swap": "full",
  "workspace.pane.resize": "full",
};

/** The WebSocket upgrades. `server/upgrade-routes.ts` is the only way to add one. */
export const SOCKET_ACCESS = {
  "daemon-events": "read",
  "pane-stream": "read",
  chat: "read",
  pty: "full",
  "terminal-attachment": "full",
  "remote-bridge": "full",
  "port-forward": "full",
  // A helper process of this Mac that draws into its app's windows.
  "native-surface-provider": "host-only",
} as const satisfies Readonly<Record<string, AccessDecision>>;
export type SocketRoute = keyof typeof SOCKET_ACCESS;

/**
 * What the client of a pane stream sends. `full` needs an interactive stream,
 * which a Read-only device never gets, so no frame asks who is there.
 */
export const PANE_STREAM_FRAME_ACCESS: Readonly<
  Record<PaneStreamClientFrame["type"], AccessDecision>
> = {
  input: "full",
  "semantic-intent": "full",
  viewport: "full",
  "terminal-cell-pixels": "full",
  // Answered "rejected", as for a stream that lost the race.
  "authority-request": "full",
  "authority-release": "read",
  // About this client only: a device can't name another client (`device-access.ts`).
  presence: "read",
  activity: "read",
  consumed: "read",
  "clock-probe": "read",
  "terminal-delivery-ack": "read",
  "terminal-delivery-nack": "read",
  "terminal-delivery-history-request": "read",
  "terminal-delivery-visibility": "read",
  "terminal-projection-receipt": "read",
  "terminal-projection-materialize": "read",
  "terminal-graphics-request": "read",
  "terminal-graphics-local-release": "read",
  // Memory shared between processes of one Mac, so never with a device.
  "terminal-surface-watch": "host-only",
  "terminal-surface-receiver": "host-only",
  "terminal-surface-retired": "host-only",
  "terminal-surface-fallback": "host-only",
};

/** What the client of the chat lane sends. */
export const CHAT_FRAME_ACCESS: Readonly<
  Record<Exclude<ChatLaneClientFrame["type"], "command">, AccessDecision>
> = { hello: "read", subscribe: "read", unsubscribe: "read" };
export const CHAT_COMMAND_ACCESS: Readonly<Record<ChatCommandType, AccessDecision>> = {
  prompt: "full",
  cancel: "full",
  // Allowing an agent's request can run a command.
  answer: "full",
  setMode: "full",
  forceStop: "full",
  close: "full",
  resume: "full",
};

/** What the client of `/ws/events` sends. */
export const EVENT_CLIENT_FRAME_ACCESS: Readonly<
  Record<DaemonEventClientFrame["type"], AccessDecision>
> = { subscribe: "read", unsubscribe: "read", ping: "read" };

/** What `/ws/events` sends. A device doesn't get a frame it may not read. */
export const EVENT_FRAME_ACCESS: Readonly<Record<DaemonEventServerFrame["type"], AccessDecision>> =
  {
    hello: "read",
    snapshot: "read",
    pong: "read",
    "protocol.error": "read",
    "sessions.changed": "read",
    "projects.changed": "read",
    "terminals.changed": "read",
    "fleet.changed": "read",
    "fleet.catalog": "read",
    "agents.changed": "read",
    "agent-status.changed": "read",
    "agent.turn-completed": "read",
    "resource.changed": "read",
    "resource.observed": "read",
    "resource.interests-ack": "read",
    "snapshot-required": "read",
    "interaction.receipt": "read",
    "workspace.promotion-completed": "read",
    "workspace.removed": "read",
    // The session's name; not what changed.
    "config.changed": "read",
    // The registry's own record, with the paths of the configuration files.
    "workspace.added": "full",
    // The result of any action, so also of `config.*`.
    "action.complete": "full",
    // What a project's setup command prints.
    "init.output": "full",
    "init.error": "full",
    "machines.registry": "full",
  };
