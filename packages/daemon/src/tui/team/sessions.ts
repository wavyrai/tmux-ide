import { changeTmuxHere, listTmuxHere } from "../../lib/tmux-here.ts";
/**
 * Data layer for the team TUI.
 *
 * Enumerates every live tmux session and rolls each one up to an agent
 * status. Detection is TWO-LAYER: a fresh `@agent_state` pane option —
 * written by a lifecycle-hook integration (`tmux-ide integration install
 * claude`) or any self-reporting agent — is AUTHORITATIVE; only panes
 * without authority fall back to snapshot scraping (pick a manifest by the
 * pane command, capture, classify, fold through the persistent
 * `StatusTracker` so the cross-tick `done` surfaces). Pane statuses roll up
 * to a single session status.
 */
import { classifyInstant, type AgentStatus, type StatusTracker } from "../detect/classify.ts";
import { agentDisplayMetadata, resolveAgentStatus } from "../detect/agent-resolution.ts";
import type { AgentManifest, ManifestConfidence } from "../detect/manifest.ts";
import { readProcessTable, resolveAgentCommand } from "../detect/process-tree.ts";
import { readPaneSnapshot } from "../detect/snapshot.ts";

export interface TeamSession {
  name: string;
  /** `session_id`, for example `$3`. {@link listTeamSessions} always has it. */
  id?: string;
  attached: boolean;
  windows: number;
  panes: number;
  status: AgentStatus;
  /**
   * Per-window (tmux tab) rollup: one entry per window the session owns, in
   * ascending window-index order. The `windows` count above stays for compat;
   * this is the richer breakdown the switcher/cockpit navigate.
   */
  windowList: TeamWindow[];
  /**
   * Per-pane agent detail — one entry for every pane the two-layer detection
   * classifies as an agent (a manifest resolved and it isn't the `shell`
   * catch-all). A FLAT list across the session's windows; each entry carries
   * its own `windowIndex`, so a consumer that wants a per-window view groups by
   * it. ADDITIVE: the rollup fields above (`status`, `windowList`, `panes`) are
   * unchanged — this only SURFACES per-pane truth the rollup already computes.
   * Optional so pre-existing constructors stay valid; {@link listTeamSessions}
   * always populates it (possibly empty).
   */
  agents?: PaneAgentEntry[];
}

/**
 * Per-pane agent detail surfaced alongside a session's rollup. Emitted only for
 * panes that resolve to a real agent (a manifest, excluding the `shell`
 * catch-all). Everything here is already computed during the status rollup —
 * this record just keeps it instead of discarding it.
 */
export interface PaneAgentEntry {
  /** tmux pane id, e.g. `%5`. */
  paneId: string;
  /** `window_index` of the window (tab) this pane lives in. */
  windowIndex: number;
  /** Owning session name (repeated per entry so a flattened list stays keyed). */
  session: string;
  /** The resolved agent kind — the manifest id (`claude`, `codex`, …). */
  kind: string;
  /** Final per-pane status (authority when fresh, else scraped/tracked). */
  state: AgentStatus;
  /** The manifest's evidence confidence (`conservative` when the manifest omits it). */
  confidence: ManifestConfidence;
  /**
   * The authority state's epoch stamp when the AUTHORITY layer provided the
   * state (`@agent_state` = `"<state>:<epoch>"`); null for a scraped/tracked
   * pane, which has no authoritative timestamp.
   */
  since: number | null;
  /** `pane_title`. */
  title: string;
  /** `pane_current_command` — the pane's immediate process (often node/bun/sh). */
  command: string;
  /** `pane_current_path` — the pane's working directory. */
  dir: string;
  /**
   * Self-reported one-liner (`@agent_status_text`, sanitized + clamped to 32
   * chars) — what the agent says it is doing ("refactoring auth"). ADDITIVE and
   * present only while the pane's `@agent_state` stamp is FRESH (the metadata
   * follows the same authority-staleness rules; stale/absent authority drops it).
   */
  statusText?: string;
  /**
   * Self-reported display name (`@agent_display_name`, sanitized) — label
   * precedence over `kind` in the sidebar/chips. Same freshness gate as
   * {@link statusText}. ADDITIVE.
   */
  displayName?: string;
}

/**
 * Build a {@link PaneAgentEntry} from a classified pane — PURE. Returns null
 * for a NON-agent pane (no manifest resolved, or the `shell` catch-all), which
 * gets no entry. `since` is threaded from the caller (the authority epoch when
 * the authority layer supplied the state, else null). No tmux/`ps` access —
 * every input is already resolved by the rollup.
 */
export function buildAgentEntry(input: {
  sessionName: string;
  pane: Pick<PaneRecord, "id" | "windowIndex" | "title" | "cmd" | "dir">;
  manifest: AgentManifest | undefined;
  state: AgentStatus;
  since: number | null;
  /** Already-sanitized display metadata (undefined when absent/stale). */
  statusText?: string;
  displayName?: string;
}): PaneAgentEntry | null {
  const { manifest, pane } = input;
  if (!manifest || manifest.id === "shell") return null;
  return {
    paneId: pane.id,
    windowIndex: pane.windowIndex,
    session: input.sessionName,
    kind: manifest.id,
    state: input.state,
    confidence: manifest.confidence ?? "conservative",
    since: input.since,
    title: pane.title,
    command: pane.cmd,
    dir: pane.dir,
    ...(input.statusText !== undefined ? { statusText: input.statusText } : {}),
    ...(input.displayName !== undefined ? { displayName: input.displayName } : {}),
  };
}

/**
 * PURE — the display metadata a pane's agent entry surfaces: the sanitized
 * `@agent_status_text` / `@agent_display_name` options, gated on the SAME
 * authority-freshness verdict as the state itself. `authorityFresh` is
 * `parseAuthority(...) !== null` — when the pane's `@agent_state` stamp is
 * absent or stale (a dead hook mid-turn), the metadata is dropped with it
 * rather than lying alongside a scraped state.
 */
export function agentMetadataFor(
  pane: Pick<PaneRecord, "statusTextRaw" | "displayNameRaw">,
  authorityFresh: boolean,
): { statusText?: string; displayName?: string } {
  return agentDisplayMetadata(pane.statusTextRaw, pane.displayNameRaw, authorityFresh);
}

/**
 * A single tmux window (tab) within a session, with its panes' statuses rolled
 * up to one status (highest severity wins, like a session rollup).
 */
export interface TeamWindow {
  /** `window_index` — tmux's own index (may be non-contiguous). */
  index: number;
  /** `window_name`. */
  name: string;
  /** Whether this is the session's active (foreground) window. */
  active: boolean;
  /** How many panes the window owns. */
  panes: number;
  /** Rolled-up status of the window's panes. */
  status: AgentStatus;
}

/**
 * A single pane's resolved detail, handed to {@link ListTeamSessionsOpts.onPane}
 * as each pane is classified. `agent` is the resolved agent id, or `null` for a
 * non-agent pane (no manifest, or the `shell` catch-all — those get no chip).
 * `status` is the final status (authority when fresh, else scraped/tracked).
 */
export interface PaneDetail {
  sessionName: string;
  paneId: string;
  agent: string | null;
  status: AgentStatus;
  /** `window_index` of the pane's window — the notification path suppresses
   *  toasts window-granularly, so the transition must know its window. */
  windowIndex: number;
  /** `pane_pid` — root of the pane's process tree (session-id capture probes from it). */
  pid: number;
  /** `pane_current_path` — the pane's working directory. */
  dir: string;
  /** Existing `@agent_session_id` stamp, or null (capture only fills empty ones). */
  sessionId: string | null;
}

interface PaneRecord {
  /** tmux pane id, e.g. `%5`. */
  id: string;
  /** `pane_pid` — the pane's immediate process, root of its process tree. */
  pid: number;
  /** `pane_current_command`. */
  cmd: string;
  /** `pane_title`. */
  title: string;
  /** `pane_current_path` — the pane's working directory. */
  dir: string;
  /** Raw `@agent_state` pane option (authority layer), if set. */
  authority: string;
  /** Raw `@agent_hint` pane option — forces a manifest when set. */
  hint: string;
  /** Raw `@agent_session_id` pane option — the agent's own session id, if recorded. */
  sessionId: string;
  /** Raw `@agent_status_text` pane option — sanitized by {@link agentMetadataFor}. */
  statusTextRaw: string;
  /** Raw `@agent_display_name` pane option — sanitized by {@link agentMetadataFor}. */
  displayNameRaw: string;
  /** `window_index` — the window (tab) this pane lives in. */
  windowIndex: number;
  /** `window_name`. */
  windowName: string;
  /** `window_active` — whether this pane's window is the session's active one. */
  windowActive: boolean;
  /** `@tmux_ide_sidebar` — set on the app's own nav-column pane. Such panes are
   *  chrome, not agents, so they're excluded from the status rollup entirely. */
  sidebar: boolean;
}

/** The pane option that marks the app's sidebar (nav-column) pane. */
export const SIDEBAR_PANE_OPTION = "@tmux_ide_sidebar";

/**
 * PURE — drop the app's own sidebar panes from a session's pane list. The
 * sidebar is chrome (it renders the fleet nav column), so it must never fold
 * into the session's agent-status rollup, pane count, or window breakdown.
 */
export function excludeSidebarPanes<T extends { sidebar: boolean }>(panes: T[]): T[] {
  return panes.filter((pane) => !pane.sidebar);
}

/** Severity order — highest present status wins in a rollup. */
const SEVERITY: AgentStatus[] = ["blocked", "working", "done", "idle", "unknown"];

/**
 * Whether a session should appear in the switcher. `_`-prefixed sessions are
 * internal plumbing (the `_tmux-ide-chrome` updater, the `_tmux-ide-app` host)
 * and `zz-`-prefixed sessions are development scratch sessions — both are
 * filtered out so the cockpit never lists — or navigates into — infrastructure.
 */
export function isListableSession(name: string): boolean {
  return !name.startsWith("_") && !name.startsWith("zz-");
}

/** Options for {@link listTeamSessions}. */
export interface ListTeamSessionsOpts {
  /** For a command that prints the list, see {@link listTmuxHere}. */
  anyTmux?: boolean;
  /**
   * Name of the currently-attached/viewed session, if any — its panes are
   * marked seen (acknowledging any pending `done`).
   */
  viewed?: string;
  /**
   * Per-pane sink, invoked once per pane with its resolved agent + final
   * status as it's classified. Lets a caller (the chrome updater) recover the
   * per-pane truth the rollup throws away, WITHOUT a second scan. When absent,
   * the extra manifest resolution for authority panes is skipped — existing
   * callers see zero behavior change.
   */
  onPane?: (pane: PaneDetail) => void;
}

/** Raw shells are not agents and never need a periodic screen scrape. */
export function agentManifestNeedsSnapshot(manifest: AgentManifest | undefined): boolean {
  return manifest !== undefined && manifest.id !== "shell";
}

/**
 * List every live tmux session with a rolled-up agent status. Throws when tmux
 * doesn't say which there are: keep the last list then (#1244).
 *
 * @param tracker Persistent status tracker threaded across refreshes so the
 *   cross-tick `done` state can be inferred.
 * @param opts See {@link ListTeamSessionsOpts}.
 */
export function listTeamSessions(
  tracker: StatusTracker,
  opts: ListTeamSessionsOpts = {},
): TeamSession[] {
  const raw = listTmuxHere(
    [
      "list-sessions",
      "-F",
      "#{session_name}\t#{session_attached}\t#{session_windows}\t#{session_id}",
    ],
    opts,
  ).trim();
  if (!raw) return [];

  const panesBySession = collectPanes(opts);
  // One `ps` read per call — a single ~10-20ms syscall shared across every
  // fallback pane, so the manifest lookup can walk each pane's process tree
  // instead of matching on the (usually generic) pane_current_command.
  const processTable = readProcessTable();

  return raw
    .split("\n")
    .filter(Boolean)
    .filter((line) => isListableSession(line.split("\t")[0] ?? ""))
    .map((line) => {
      const [name = "", attached = "", windows = "0", id] = line.split("\t");
      // Sidebar panes are chrome, not agents — drop them before any rollup so
      // they never pollute the session status, pane count, or window list.
      const panes = excludeSidebarPanes(panesBySession.get(name) ?? []);
      const seen = opts.viewed === name;

      const nowSec = Math.floor(Date.now() / 1000);
      const agents: PaneAgentEntry[] = [];
      const statuses = panes.map((pane) => {
        // The agent kind is needed for BOTH the chip (onPane) and the per-pane
        // agent entry, so the manifest is resolved for every pane. It's cheap —
        // the process table is already loaded, and authority panes take NO
        // capture-pane round-trip.
        const manifest: AgentManifest | undefined = resolveAgentCommand(
          pane.cmd,
          pane.pid,
          processTable,
          { hint: pane.hint },
        ).manifest;
        // AUTHORITY first (the ONE shared decision): a fresh hook-reported state
        // outranks scraping. The scrape callback — process-tree manifest +
        // capture, folded through the tracker so cross-tick `done` surfaces — is
        // invoked only when authority is absent/stale, so authority panes take no
        // capture round-trip.
        const resolution = resolveAgentStatus({
          authorityRaw: pane.authority,
          nowSec,
          scrape: () => {
            const snapshotManifest = agentManifestNeedsSnapshot(manifest) ? manifest : undefined;
            const instant = snapshotManifest
              ? classifyInstant(
                  { ...readPaneSnapshot(pane.id), title: pane.title },
                  snapshotManifest,
                )
              : manifest?.id === "shell"
                ? "idle"
                : "unknown";
            return tracker.update(pane.id, instant, { seen });
          },
        });
        let status: AgentStatus = resolution.status;
        const since: number | null = resolution.since;
        if (resolution.source === "authority" && status === "done" && seen) {
          // Viewing acknowledges a finished agent — persist the ack so the pane
          // doesn't flip back to done on the next tick.
          ackDone(pane.id, nowSec);
          status = "idle";
        }
        // The `shell` catch-all isn't a real agent — a raw shell pane gets no
        // chip (agent null → empty chip → border falls back to the pane title).
        opts.onPane?.({
          sessionName: name,
          paneId: pane.id,
          agent: manifest && manifest.id !== "shell" ? manifest.id : null,
          status,
          windowIndex: pane.windowIndex,
          pid: pane.pid,
          dir: pane.dir,
          sessionId: pane.sessionId.length > 0 ? pane.sessionId : null,
        });
        // Surface per-pane agent detail (same resolved manifest/status — nothing
        // re-derived). Non-agent panes yield null and are skipped. Display
        // metadata (@agent_status_text/@agent_display_name) is gated on the SAME
        // freshness verdict as the authority state — stale/absent stamp drops it.
        const entry = buildAgentEntry({
          sessionName: name,
          pane,
          manifest,
          state: status,
          since,
          ...agentMetadataFor(pane, resolution.source === "authority"),
        });
        if (entry) agents.push(entry);
        return status;
      });

      return {
        name,
        id,
        attached: attached === "1",
        windows: Number(windows) || 0,
        panes: panes.length,
        status: rollupStatus(statuses),
        // `panes` and `statuses` are parallel (statuses = panes.map(...)), so
        // the pure rollup can group each pane's window with its resolved status.
        windowList: rollupWindows(panes, statuses),
        agents,
      };
    });
}

/** One `list-panes -a` call, grouped by session — avoids N tmux calls. */
function collectPanes(opts: ListTeamSessionsOpts): Map<string, PaneRecord[]> {
  const raw = listTmuxHere(
    [
      "list-panes",
      "-a",
      "-F",
      // Window fields + pane_current_path sit before pane_title so the (tab-safe)
      // title stays the trailing catch-all — window names/paths don't contain tabs
      // in practice. pane_current_path rides this SAME list-panes call (no extra
      // tmux round-trip) so per-pane agent entries can carry a working dir.
      // @agent_status_text/@agent_display_name ride the same caveat: the contract
      // (skill/SKILL.md) says plain text; a stamped tab would shift this one
      // pane's fields (sanitizeAgentText strips control chars AFTER the split).
      `#{session_name}\t#{pane_id}\t#{pane_pid}\t#{pane_current_command}\t#{@agent_state}\t#{@agent_hint}\t#{@agent_session_id}\t#{@agent_status_text}\t#{@agent_display_name}\t#{${SIDEBAR_PANE_OPTION}}\t#{window_index}\t#{window_name}\t#{window_active}\t#{pane_current_path}\t#{pane_title}`,
    ],
    opts,
  ).trim();
  const bySession = new Map<string, PaneRecord[]>();
  for (const line of raw.split("\n").filter(Boolean)) {
    const [
      session = "",
      id = "",
      pid = "",
      cmd = "",
      authority = "",
      hint = "",
      sessionId = "",
      statusTextRaw = "",
      displayNameRaw = "",
      sidebar = "",
      windowIndex = "0",
      windowName = "",
      windowActive = "0",
      dir = "",
      ...titleParts
    ] = line.split("\t");
    if (!session) continue;
    const list = bySession.get(session) ?? [];
    list.push({
      id,
      pid: Number(pid) || 0,
      cmd,
      authority,
      hint,
      sessionId,
      statusTextRaw,
      displayNameRaw,
      sidebar: sidebar === "1",
      windowIndex: Number(windowIndex) || 0,
      windowName,
      windowActive: windowActive === "1",
      dir,
      title: titleParts.join("\t"),
    });
    bySession.set(session, list);
  }
  return bySession;
}

/**
 * Acknowledge an authority-reported `done` for a viewed pane by rewriting its
 * option to idle — otherwise the stamped "done" would resurface every tick.
 */
function ackDone(paneId: string, nowSec: number): void {
  try {
    changeTmuxHere(["set-option", "-p", "-t", paneId, "@agent_state", `idle:${nowSec}`]);
  } catch {
    // The pane closed meanwhile, or the next look does it.
  }
}

/**
 * Roll a session's per-pane statuses up to a single status. The highest
 * present severity wins (blocked > working > done > idle > unknown), so
 * `unknown` only surfaces when nothing else is present. An empty session
 * (no panes) rolls up to `"idle"`.
 */
export function rollupStatus(statuses: AgentStatus[]): AgentStatus {
  if (statuses.length === 0) return "idle";
  const present = new Set(statuses);
  for (const status of SEVERITY) {
    if (present.has(status)) return status;
  }
  return "unknown";
}

/** The window fields {@link rollupWindows} needs from each pane — PaneRecord fits. */
export interface WindowPaneInput {
  windowIndex: number;
  windowName: string;
  windowActive: boolean;
}

/**
 * Group a session's panes into per-window rollups — PURE.
 *
 * `panes[i]` and `statuses[i]` are parallel (one status per pane). Panes are
 * bucketed by `windowIndex`; each window's panes roll up to a single status via
 * {@link rollupStatus}, its `name` taken from the first pane seen and `active`
 * true if ANY of its panes report `window_active`. Windows come back in
 * ascending index order. An empty pane list yields an empty window list.
 */
export function rollupWindows(panes: WindowPaneInput[], statuses: AgentStatus[]): TeamWindow[] {
  const byIndex = new Map<number, { name: string; active: boolean; statuses: AgentStatus[] }>();
  panes.forEach((pane, i) => {
    let entry = byIndex.get(pane.windowIndex);
    if (!entry) {
      entry = { name: pane.windowName, active: false, statuses: [] };
      byIndex.set(pane.windowIndex, entry);
    }
    if (pane.windowActive) entry.active = true;
    const status = statuses[i];
    if (status) entry.statuses.push(status);
  });
  return [...byIndex.entries()]
    .sort(([a], [b]) => a - b)
    .map(([index, entry]) => ({
      index,
      name: entry.name,
      active: entry.active,
      panes: entry.statuses.length,
      status: rollupStatus(entry.statuses),
    }));
}
