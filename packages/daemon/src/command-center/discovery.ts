import { exactTarget } from "@tmux-ide/tmux-bridge/session-target";
import { serverNotRunning } from "../lib/tmux-server-presence.ts";
import { readManualPaneTeam } from "../terminal/attachments/manual-pane-team.ts";
import type { ChatPaneBadge, PaneTeamMembership } from "@tmux-ide/contracts";
import { parseChatOption } from "../terminal/protocol/chat-option.ts";
import { decodeTmuxArgument } from "../terminal/protocol/session-descriptor-discovery.ts";
import type { NativePaneIdentity } from "@tmux-ide/contracts";
import { nativePaneIdentity } from "../lib/native-pane-identity.ts";
import type { InteractionPaneEndpoint } from "@tmux-ide/contracts";
import { liveSessionIdForNativeIdentity } from "../lib/live-session-identity.ts";
import { runtimeTmuxArgs, runtimeTmuxEnvironment } from "../lib/runtime-namespace.ts";
import { execFileSync } from "node:child_process";
import { basename } from "node:path";
import type { PaneInfo } from "@tmux-ide/contracts";
import type { DeviceGrant } from "./device-access.ts";
import { getDefaultWorkspaceRegistry } from "../lib/workspace-registry.ts";
import { ADOPTED_OPTION } from "../lib/chrome-front-door.ts";

export interface SessionInfo {
  name: string;
  dir: string;
  panes: DiscoveredPaneInfo[];
}

/** Live pane metadata enriched with the durable tmux-ide identity stamp. */
export interface DiscoveredPaneInfo extends PaneInfo {
  semanticPaneId: string | null;
}

export interface SessionOverview {
  name: string;
  dir: string;
}

export interface ProjectDetail {
  session: string;
  dir: string;
  panes: PaneInfo[];
}

type TmuxRunner = (args: string[]) => string;

/**
 * Linux never refuses a connection to a frozen tmux whose queue is full: the
 * client waits, and this runner blocks. Without a limit that would be for good.
 */
const PLAIN_TMUX_LIMIT_MS = 5_000;

let _tmuxRunner: TmuxRunner = (args) =>
  execFileSync("tmux", ["-u", ...runtimeTmuxArgs(args)], {
    env: runtimeTmuxEnvironment(),
    encoding: "utf-8",
    maxBuffer: 1024 * 1024,
    timeout: PLAIN_TMUX_LIMIT_MS,
    killSignal: "SIGKILL",
    // Keep stderr on the error: it is how a caller tells "no server running"
    // from a server it could not reach. Nothing is printed either way.
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();

export function _setTmuxRunner(fn: TmuxRunner): () => void {
  const prev = _tmuxRunner;
  _tmuxRunner = fn;
  return () => {
    _tmuxRunner = prev;
  };
}

/** Reads from the session named exactly `session`, or nothing. */
function tmuxSilentIn(session: string, args: (target: string) => string[]): string {
  try {
    return _tmuxRunner(args(exactTarget(_tmuxRunner, session)));
  } catch {
    return "";
  }
}

export interface LiveSessionSummary {
  readonly liveSessionId: `live-session.${string}`;
  readonly sessionName: string;
  readonly paneCount: number;
}

/**
 * Enumerate observed tmux truth without consulting the workspace registry.
 *
 * The V2 workspace catalog deliberately separates durable workspace intent
 * from live tmux sessions. Reusing {@link shownSessions} here would erase
 * every ordinary, not-yet-promoted tmux session as soon as the registry has
 * loaded, making the configless app unable to discover its own front door.
 * Production passes the daemon-generation-pinned runner; the default keeps
 * the small command-center test seam backwards compatible.
 */
export function discoverLiveSessionSummaries(
  runTmux: TmuxRunner = _tmuxRunner,
): LiveSessionSummary[] {
  return readLiveSessionSummaries(runTmux) ?? [];
}

/**
 * {@link discoverLiveSessionSummaries}, but null when tmux could not be asked:
 * an unreadable socket, a timeout, a client that would not start. Only a server
 * that is not running has no sessions. An empty list for the other failures
 * tells the user their sessions are gone while they are still running (#753).
 */
export function readLiveSessionSummaries(
  runTmux: TmuxRunner = _tmuxRunner,
): LiveSessionSummary[] | null {
  let raw: string;
  try {
    raw = runTmux(LIVE_SESSIONS_ARGS);
  } catch (error) {
    return serverNotRunning(error) ? [] : null;
  }
  return parseLiveSessionSummaries(raw);
}

/**
 * The same for a server that the caller knows. There are no sessions only when
 * both agree: `serverAbsent`, because a frozen server can refuse with the words
 * of a missing one, and tmux's words, because another server can be on the
 * socket of one that is gone.
 */
export async function readLiveSessionSummariesOf(
  runTmux: (args: string[]) => Promise<string>,
  serverAbsent: (error: unknown) => Promise<boolean>,
): Promise<LiveSessionSummary[] | null> {
  let raw: string;
  try {
    raw = await runTmux(LIVE_SESSIONS_ARGS);
  } catch (error) {
    return serverNotRunning(error) && (await serverAbsent(error)) ? [] : null;
  }
  return parseLiveSessionSummaries(raw);
}

const LIVE_SESSIONS_ARGS = [
  "list-panes",
  "-a",
  "-F",
  "#{pid}\t#{session_id}\t#{session_created}\t#{session_name}",
];

function parseLiveSessionSummaries(raw: string): LiveSessionSummary[] {
  if (!raw) return [];
  const sessions = new Map<string, LiveSessionSummary>();
  for (const line of raw.split("\n")) {
    const [serverPid = "", sessionId = "", sessionCreated = "", sessionName = ""] =
      line.split("\t");
    if (!/^\d+$/u.test(serverPid) || !/^\$\d+$/u.test(sessionId) || !/^\d+$/u.test(sessionCreated))
      continue;
    if (!sessionName || !isVisibleFleetSession(sessionName)) continue;
    const identity = liveSessionIdForNativeIdentity(serverPid, sessionId, sessionCreated);
    const previous = sessions.get(identity);
    sessions.set(identity, {
      liveSessionId: identity,
      sessionName,
      paneCount: (previous?.paneCount ?? 0) + 1,
    });
  }
  return [...sessions.values()];
}

const AGENT_STATE_LINE = /^([^\t]+)\t(%[0-9]+)\t([^\t]*)\t(.*)$/u;

/** One pane's agent-discovery reading: authority, identity, and foreground command. */
export interface AgentPaneStateReading {
  /** Raw `@agent_state` stamp (`"<state>:<epoch>"`, empty when unset). */
  readonly state: string;
  /** Durable `@tmux_ide_pane_id` stamp, or null when unset. Never a runtime `%id`. */
  readonly paneStamp: string | null;
  /** tmux's current foreground command; changes when a new pane finishes exec'ing its agent. */
  readonly command?: string;
}

/**
 * Read the ground-truth `@agent_state` option of every pane on the tmux
 * server, grouped by session name, alongside each pane's durable
 * `@tmux_ide_pane_id` stamp (the turn-completed receipt's correlation key).
 * Runs through the same injectable tmux runner as the rest of discovery, so
 * tests stay hermetic and a failing `tmux` call degrades to an empty read
 * (`null`) rather than throwing.
 *
 * Returns `null` when the underlying `list-panes` fails so callers can tell a
 * transient tmux hiccup apart from a genuinely empty server — the agent-status
 * watcher relies on that distinction to avoid emitting spurious invalidations.
 */
export function readAgentStatesBySession(): Map<string, Map<string, AgentPaneStateReading>> | null {
  let raw: string;
  try {
    raw = _tmuxRunner([
      "list-panes",
      "-a",
      "-F",
      "#{session_name}\t#{pane_id}\t#{@tmux_ide_pane_id}\t#{@agent_state}",
    ]);
  } catch {
    return null;
  }
  const bySession = new Map<string, Map<string, AgentPaneStateReading>>();
  if (!raw) return bySession;
  for (const line of raw.split("\n")) {
    const match = AGENT_STATE_LINE.exec(line);
    if (!match) continue;
    const sessionName = match[1]!;
    const paneId = match[2]!;
    const paneStamp = match[3]!;
    const state = match[4]!;
    let panes = bySession.get(sessionName);
    if (!panes) {
      panes = new Map<string, AgentPaneStateReading>();
      bySession.set(sessionName, panes);
    }
    panes.set(paneId, { state, paneStamp: paneStamp.length > 0 ? paneStamp : null });
  }
  return bySession;
}

export function getSessionCwd(session: string): string {
  return tmuxSilentIn(session, (target) => [
    "display-message",
    "-t",
    target,
    "-p",
    "#{pane_current_path}",
  ]);
}

/**
 * Whether a session belongs in the visible fleet. Mirrors the cockpit's
 * `isListableSession`: `_`-prefixed sessions are internal plumbing (the chrome
 * updater, the app host) and `zz-`-prefixed sessions are development scratch —
 * both are filtered so the fleet catalog never lists infrastructure.
 */
export function isVisibleFleetSession(name: string): boolean {
  return !name.startsWith("_") && !name.startsWith("zz-");
}

/**
 * Read the visible, adopted tmux session names (those stamped with
 * {@link ADOPTED_OPTION}). Runs through the injectable tmux runner, so tests
 * stay hermetic. Returns `null` when the underlying `list-sessions` call fails
 * (e.g. no server) so a caller — the fleet-composition watcher — can hold its
 * baseline across a transient hiccup instead of reporting the whole fleet gone.
 */
export function readAdoptedSessionNames(runTmux: TmuxRunner = _tmuxRunner): string[] | null {
  let raw: string;
  try {
    raw = runTmux(ADOPTED_SESSIONS_ARGS);
  } catch {
    return null;
  }
  return parseAdoptedSessionNames(raw);
}

const ADOPTED_SESSIONS_ARGS = ["list-sessions", "-F", `#{session_name}\t#{${ADOPTED_OPTION}}`];

function parseAdoptedSessionNames(raw: string): string[] {
  const names: string[] = [];
  for (const line of raw.split("\n")) {
    if (!line) continue;
    const separator = line.indexOf("\t");
    if (separator < 0) continue;
    const name = line.slice(0, separator);
    const flag = line.slice(separator + 1);
    if (name && flag === "1" && isVisibleFleetSession(name)) names.push(name);
  }
  return names;
}

/** One live pane, with the raw agent-authority options gathered for the fleet. */
export interface FleetPaneFacts {
  readonly team?: PaneTeamMembership;
  readonly title?: string;
  readonly name?: string | null;
  readonly nameSource?: string | null;
  readonly nativeIdentity?: NativePaneIdentity | null;
  readonly nativePaneBirthId?: string | null;
  readonly interactionEndpoint?: Extract<InteractionPaneEndpoint, { kind: "pane" }> | null;
  readonly runtimePaneId: string;
  /** Durable semantic pane stamp owned by tmux-ide, when one has been assigned. */
  readonly semanticPaneId: string | null;
  /** tmux pane process id; fences runtime id reuse and pane reincarnation. */
  readonly incarnation: number;
  readonly active: boolean;
  readonly currentCommand: string;
  readonly currentPath: string;
  readonly agentStateRaw: string | null;
  readonly agentStatusTextRaw: string | null;
  readonly agentDisplayNameRaw: string | null;
  readonly teamMemberName?: string;
  /** Durable `@agent_hint` agent identity, or null when the pane has none. */
  readonly agentHintRaw: string | null;
  /** #892: a live chat pane's `@tmux_ide_chat` badge, tied to the pane's pid. */
  readonly chat?: ChatPaneBadge | null;
}

/** One adopted session in the fleet, with its live panes. */
export interface FleetSessionFacts {
  readonly name: string;
  /** True when the workspace registry backs this session (the app created it). */
  readonly appCreated: boolean;
  /** Session working directory (a full path; the projector emits only its basename). */
  readonly cwd: string;
  readonly panes: readonly FleetPaneFacts[];
}

// Distinctive multi-char field/line delimiters — collision-resistant against
// arbitrary pane paths and user-controlled `@agent_status_text` values, matching
// the agent-status probe idiom. A value carrying a newline splits into a line
// without the trailing sentinel, which the parser drops (that pane degrades to
// "no facts") rather than corrupting a neighbour.
const FLEET_FIELD_SEPARATOR = "|tmux-ide-fleet-field-v1|";
const FLEET_LINE_SENTINEL = "tmux-ide-fleet-v1";
const FLEET_PANE_FORMAT = [
  "#{session_name}",
  "#{pane_id}",
  "#{@tmux_ide_pane_id}",
  "#{pane_pid}",
  "#{pane_active}",
  "#{pane_current_command}",
  "#{pane_current_path}",
  "#{@agent_state}",
  "#{@agent_status_text}",
  "#{@agent_display_name}",
  "#{@agent_hint}",
  "#{pane_birth_id}",
  "#{qa:pane_title}",
  "#{qa:@ide_name}",
  "#{qa:@tmux_ide_name_source}",
  "#{@tmux_ide_team}",
  "#{qa:@tmux_ide_chat}",
  FLEET_LINE_SENTINEL,
].join(FLEET_FIELD_SEPARATOR);

function emptyToNull(value: string): string | null {
  return value.length === 0 ? null : value;
}

/**
 * Enumerate the visible, adopted fleet — every adopted tmux session (registry-
 * backed OR adopted-only) and the live panes inside it, with each pane's raw
 * `@agent_state` / `@agent_status_text` / `@agent_display_name` authority
 * options gathered in ONE batched `list-panes -a` call. All IO runs through the
 * injectable tmux runner (hermetic tests). Returns `null` when either read
 * fails: sessions without their panes would say that every agent is gone.
 */
export function readAdoptedFleet(
  registry: { list(): { sessionName: string }[] } = getDefaultWorkspaceRegistry(),
  runTmux: TmuxRunner = _tmuxRunner,
  resolveInteractionEndpoint?: (
    sessionName: string,
    pane: FleetPaneFacts,
  ) => Extract<InteractionPaneEndpoint, { kind: "pane" }> | null,
  nativeServerEpoch?: () => string | null,
): FleetSessionFacts[] | null {
  const nativeEpoch = nativeServerEpoch?.() ?? null;
  const adopted = readAdoptedSessionNames(runTmux);
  if (adopted === null) return null;
  if (adopted.length === 0) return [];
  let panesRaw: string;
  try {
    panesRaw = runTmux(FLEET_PANES_ARGS);
  } catch {
    return null;
  }
  return assembleAdoptedFleet(
    adopted,
    panesRaw,
    registry,
    nativeEpoch,
    resolveInteractionEndpoint,
    nativeServerEpoch,
  );
}

/**
 * {@link readAdoptedFleet} over an asynchronous tmux runner: the same two reads
 * in the same order, without blocking the event loop while tmux answers (#709).
 */
export async function readAdoptedFleetAsync(
  registry: { list(): { sessionName: string }[] },
  runTmux: (args: string[]) => Promise<string>,
  resolveInteractionEndpoint?: (
    sessionName: string,
    pane: FleetPaneFacts,
  ) => Extract<InteractionPaneEndpoint, { kind: "pane" }> | null,
  nativeServerEpoch?: () => string | null,
): Promise<FleetSessionFacts[] | null> {
  const nativeEpoch = nativeServerEpoch?.() ?? null;
  let sessionsRaw: string;
  try {
    sessionsRaw = await runTmux(ADOPTED_SESSIONS_ARGS);
  } catch {
    return null;
  }
  const adopted = parseAdoptedSessionNames(sessionsRaw);
  if (adopted.length === 0) return [];
  let panesRaw: string;
  try {
    panesRaw = await runTmux(FLEET_PANES_ARGS);
  } catch {
    return null;
  }
  return assembleAdoptedFleet(
    adopted,
    panesRaw,
    registry,
    nativeEpoch,
    resolveInteractionEndpoint,
    nativeServerEpoch,
  );
}

const FLEET_PANES_ARGS = ["list-panes", "-a", "-F", FLEET_PANE_FORMAT];

function assembleAdoptedFleet(
  adopted: string[],
  panesRaw: string,
  registry: { list(): { sessionName: string }[] },
  nativeEpoch: string | null,
  resolveInteractionEndpoint?: (
    sessionName: string,
    pane: FleetPaneFacts,
  ) => Extract<InteractionPaneEndpoint, { kind: "pane" }> | null,
  nativeServerEpoch?: () => string | null,
): FleetSessionFacts[] {
  const adoptedSet = new Set(adopted);
  const appCreatedSessions = new Set(registry.list().map((workspace) => workspace.sessionName));
  const panesBySession = new Map<string, FleetPaneFacts[]>();
  for (const line of panesRaw.split("\n")) {
    if (!line) continue;
    const fields = line.split(FLEET_FIELD_SEPARATOR);
    // session, pane, semantic pane, incarnation pid, active, command, path, state,
    // statusText, displayName, hint, birth ID, quoted title/name/source, team,
    // quoted chat, sentinel
    if (![16, 17, 18].includes(fields.length) || fields.at(-1) !== FLEET_LINE_SENTINEL) continue;
    const sessionName = fields[0]!;
    if (!adoptedSet.has(sessionName)) continue;
    const runtimePaneId = fields[1]!;
    if (!/^%[0-9]+$/u.test(runtimePaneId)) continue;
    const incarnation = Number.parseInt(fields[3]!, 10);
    if (!Number.isSafeInteger(incarnation) || incarnation < 1) continue;
    let panes = panesBySession.get(sessionName);
    if (!panes) {
      panes = [];
      panesBySession.set(sessionName, panes);
    }
    panes.push({
      team: fields.length >= 17 ? readManualPaneTeam(fields[15], incarnation) : undefined,
      chat:
        fields.length === 18 ? parseChatOption(decodeTmuxArgument(fields[16]!), fields[3]!) : null,
      nameSource: emptyToNull(decodeTmuxArgument(fields[14]!)),
      title: decodeTmuxArgument(fields[12]!),
      name: emptyToNull(decodeTmuxArgument(fields[13]!)),
      runtimePaneId,
      semanticPaneId: emptyToNull(fields[2]!),
      incarnation,
      active: fields[4] === "1",
      currentCommand: fields[5]!,
      currentPath: fields[6]!,
      agentStateRaw: emptyToNull(fields[7]!),
      agentStatusTextRaw: emptyToNull(fields[8]!),
      agentDisplayNameRaw: emptyToNull(fields[9]!),
      agentHintRaw: emptyToNull(fields[10]!),
      nativePaneBirthId: fields[11]!,
    });
  }

  return adopted.map((name) => {
    const panes = panesBySession.get(name) ?? [];
    const active = panes.find((pane) => pane.active) ?? panes[0];
    return {
      name,
      appCreated: appCreatedSessions.has(name),
      cwd: active?.currentPath ?? "",
      panes: panes.map((pane) => ({
        ...pane,
        interactionEndpoint: resolveInteractionEndpoint?.(name, pane) ?? null,
        nativeIdentity: nativePaneIdentity(
          nativeEpoch === nativeServerEpoch?.() ? nativeEpoch : null,
          pane.nativePaneBirthId,
        ),
      })),
    };
  });
}

// The panes of every session in one answer. `qa` quotes what a person or a
// program chose, so a tab or a new line in it can't be taken for the format's.
// Each runner of this asks with `-u`, or a tab can come out as "_" (#1271).
const SESSION_FIELD_SEPARATOR = "\t";
const SESSION_FIELDS = [
  "#{qa:session_name}",
  "#{window_active}",
  "#{pane_id}",
  "#{pane_index}",
  "#{qa:pane_title}",
  "#{qa:pane_current_command}",
  "#{pane_width}",
  "#{pane_height}",
  "#{pane_active}",
  "#{qa:@ide_role}",
  "#{qa:@ide_name}",
  "#{qa:@ide_type}",
  "#{qa:@tmux_ide_pane_id}",
  "#{qa:pane_current_path}",
] as const;
export const SESSIONS_ARGS: readonly string[] = [
  "list-panes",
  "-a",
  "-F",
  SESSION_FIELDS.join(SESSION_FIELD_SEPARATOR),
];

/** Every session with the panes of its current window; null when tmux could not be asked. */
export type SessionsReader = () => Promise<SessionInfo[] | null>;

/**
 * Every session of a server that the caller knows, with the panes of its
 * current window, in one call that doesn't block. Null when tmux could not be
 * asked (#753); for `serverAbsent` see {@link readLiveSessionSummariesOf}.
 * Which of them a client sees is for {@link shownSessions}.
 */
export async function readSessionsOf(
  runTmux: (args: readonly string[]) => Promise<string>,
  serverAbsent: (error: unknown) => Promise<boolean>,
): Promise<SessionInfo[] | null> {
  let raw: string;
  try {
    raw = await runTmux(SESSIONS_ARGS);
  } catch (error) {
    return serverNotRunning(error) && (await serverAbsent(error)) ? [] : null;
  }
  return parseSessions(raw);
}

/** For a host that knows no server: {@link readSessionsOf} the one that a plain `tmux` reaches. */
export const readSessions: SessionsReader = () =>
  readSessionsOf(
    async (args) => _tmuxRunner([...args]),
    async () => true,
  );

function parseSessions(raw: string): SessionInfo[] {
  const sessions = new Map<string, SessionInfo>();
  for (const line of raw.split("\n")) {
    const fields = line.split(SESSION_FIELD_SEPARATOR);
    if (fields.length !== SESSION_FIELDS.length) continue;
    const [name, windowActive, id, index, title, currentCommand, width, height] = fields.map(
      decodeTmuxArgument,
    ) as [string, string, string, string, string, string, string, string];
    const [active, role, paneName, type, semanticPaneId, path] = fields
      .slice(8)
      .map(decodeTmuxArgument) as [string, string, string, string, string, string];
    if (windowActive !== "1" || !/^%[0-9]+$/u.test(id)) continue;
    let session = sessions.get(name);
    if (!session) sessions.set(name, (session = { name, dir: "", panes: [] }));
    if (active === "1") session.dir = path;
    session.panes.push({
      id,
      index: parseInt(index, 10),
      title,
      currentCommand,
      width: parseInt(width, 10),
      height: parseInt(height, 10),
      active: active === "1",
      role: (role || null) as PaneInfo["role"],
      name: paneName || null,
      type: type || null,
      semanticPaneId: semanticPaneId || null,
    });
  }
  return [...sessions.values()];
}

/**
 * The sessions a client sees. Once the workspace registry is loaded (after the
 * daemon's start) those are the registered ones; before that (unit tests that
 * bypass the daemon) every session with a folder.
 */
export function shownSessions(sessions: readonly SessionInfo[]): SessionInfo[] {
  const registry = getDefaultWorkspaceRegistry();
  const registered = registry._isLoaded()
    ? new Set(registry.list().map(({ sessionName }) => sessionName))
    : null;
  return sessions.filter(({ name, dir }) => dir && (registered?.has(name) ?? true));
}

/** A Read-only device learns what a folder is called, not where it is on this host. */
function folderShownTo(device: DeviceGrant | null, dir: string): string {
  return device?.rights === "read-only" ? basename(dir) : dir;
}

/** `device` is who gets the answer; null is the owner. */
export function buildOverviews(
  sessions: SessionInfo[],
  device: DeviceGrant | null,
): SessionOverview[] {
  return sessions.map((s) => ({ name: s.name, dir: folderShownTo(device, s.dir) }));
}

/** `device` is who gets the answer; null is the owner. */
export function buildProjectDetail(info: SessionInfo, device: DeviceGrant | null): ProjectDetail {
  return {
    session: info.name,
    dir: folderShownTo(device, info.dir),
    // Keep the historical project-detail response stable. The semantic stamp
    // is consumed by typed resources such as application-shell, not leaked by
    // adding an incidental field to this older endpoint.
    panes: info.panes.map(({ semanticPaneId: _semanticPaneId, ...pane }) => pane),
  };
}
