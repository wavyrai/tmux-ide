/**
 * `tmux-ide restore` — rebuild the fleet from the last snapshot.
 *
 * The chrome updater continuously writes `~/.tmux-ide/snapshot.json`
 * ({@link ./tui/chrome/snapshot.ts}); when the tmux server dies for real, this
 * rebuilds every session it recorded — windows, split layouts, per-pane cwds,
 * and titles — and re-adopts the sessions that were adopted.
 *
 * Safety first: an already-live session is NEVER clobbered (it's skipped; the
 * exceptions a restore can prove are its own are in ./restore-marks.ts), and
 * recorded pane commands are NOT auto-run unless `--run-commands` is passed —
 * a restored agent pane is a plain shell in the right directory with its title
 * restored.
 *
 * `--resume-agents` (or `{ "restore": { "resumeAgents": true } }` in
 * `~/.tmux-ide/config.json`) layers native agent-resume on top: a rebuilt
 * agent pane that carries a recorded `@agent_session_id` relaunches with its
 * kind's VERIFIED resume invocation (`claude --resume <id>`, `codex resume
 * <id>`, … — {@link AGENT_RESUME_COMMANDS}), reviving the actual conversation
 * rather than opening a fresh shell. See {@link paneResumeCommand} for the
 * exact decision table.
 *
 * {@link buildRestorePlan} + {@link paneResumeCommand} + {@link restorePrefs}
 * are PURE (unit-tested); {@link restore} is the thin io wrapper that reads the
 * snapshot + registry + live tmux + config, then executes the plan.
 */
import { accessSync, constants, mkdirSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { TmuxError, withTmuxLimit } from "@tmux-ide/tmux-bridge";
import { exactTarget } from "@tmux-ide/tmux-bridge/session-target";
import { appConfigPath, loadAppConfig, parseAppConfig } from "./lib/app-config.ts";
import { IdeError } from "./lib/errors.ts";
import { listProjects } from "./lib/project-registry.ts";
import { adoptMarkArgv, sessionTarget } from "./lib/chrome-front-door.ts";
import { watchForAppArgv } from "./lib/chrome-updater-owner.ts";
import { adoptSession } from "./tui/chrome/statusline.ts";
import { startUpdaterIfNeeded } from "./tui/chrome/updater.ts";
import { textLayout } from "./tmux-upgrade/layout.ts";
import {
  createMarked,
  endUnfinished,
  incompleteAdvice,
  joinedWindows,
  markSession,
  otherProblem,
  otherSession,
  othersAdvice,
  quoted,
  retryCommand,
  savedSessions,
  snapshotToken,
  wasAttached,
  type FinalMark,
  type OtherSession,
} from "./restore-marks.ts";
import {
  endHoldSession,
  hasSessions,
  onServer,
  restoreOnServer,
  restoreWithoutConfig,
  type WithoutConfig,
} from "./restore-server.ts";
import { COVERAGE_PANE_FORMAT, sameShape } from "./restore-shape.ts";
import {
  afterChange,
  changeForRestore,
  readForRestore,
  restoreStopped,
  TMUX_ANSWER_MS,
  unlessStopped,
} from "./restore-tmux-read.ts";
import { ordinaryTargetSocket, resolveTmuxExecutable } from "./lib/tmux-client-execution.ts";
import {
  readSnapshot,
  type FleetSnapshot,
  type PaneSnapshot,
  type SessionSnapshot,
  type WindowSnapshot,
} from "./tui/chrome/snapshot.ts";

// ---------------------------------------------------------------------------
// Pure plan
// ---------------------------------------------------------------------------

/**
 * One restore action per snapshot session:
 *  - `skip`    — a live session already owns the name; never clobber it.
 *  - `launch`  — the session maps to a registry project with a project config;
 *                the config is the source of truth, so relaunch it instead of
 *                a raw rebuild.
 *  - `rebuild` — raw reconstruction from the snapshot (windows/panes/layout).
 */
export type RestoreAction =
  | { kind: "skip"; session: string }
  | { kind: "launch"; session: string; dir: string }
  | { kind: "rebuild"; session: SessionSnapshot };

export interface RestorePlan {
  actions: RestoreAction[];
  /** Total panes across `rebuild` actions (what restore directly creates). */
  paneCount: number;
}

/**
 * PURE — decide what to do with each snapshot session.
 *
 * Sessions are processed in snapshot order. A name that's already live is
 * skipped. Otherwise, when `ideProjects` maps the name to a directory (a
 * registry project whose dir has a project config), we prefer relaunching from
 * that config; failing that, we raw-rebuild from the recorded windows/panes.
 */
export function buildRestorePlan(
  snapshot: FleetSnapshot,
  liveSessionNames: Iterable<string>,
  ideProjects: Map<string, string> = new Map(),
): RestorePlan {
  const live = new Set(liveSessionNames);
  const actions: RestoreAction[] = [];
  let paneCount = 0;
  for (const session of snapshot.sessions) {
    if (live.has(session.name)) {
      actions.push({ kind: "skip", session: session.name });
      continue;
    }
    const dir = ideProjects.get(session.name);
    if (dir) {
      actions.push({ kind: "launch", session: session.name, dir });
      continue;
    }
    actions.push({ kind: "rebuild", session });
    for (const window of session.windows) paneCount += window.panes.length;
  }
  return { actions, paneCount };
}

// ---------------------------------------------------------------------------
// Pure — agent resume decision
// ---------------------------------------------------------------------------

/** A session id is trusted only if it's uuid-ish (`[A-Za-z0-9_-]` — underscore
 *  covers opencode's `ses_…` ids) — nothing shell-active. */
const SAFE_SESSION_ID = /^[A-Za-z0-9_-]+$/;

/**
 * The native session-resume invocation per agent kind (M24.1 — the table was
 * claude-only until then). ONLY VERIFIED entries ship; each spelling's source:
 *  - `claude --resume <id>`: the shipped integration (its hooks record the id).
 *  - `codex resume <id>`: `codex resume --help` — "Usage: codex resume
 *    [OPTIONS] [SESSION_ID]  … Session id (UUID) or session name".
 *  - `opencode --session <id>`: `opencode --help` — "-s, --session  session id
 *    to continue".
 *  - `cursor-agent --resume <id>`: `cursor-agent --help` — "--resume [chatId]
 *    Select a session to resume".
 *  - `copilot --resume=<id>`: GitHub Copilot CLI command reference —
 *    "--resume[=VALUE]  Resume a previous interactive session … Optionally
 *    specify a session ID" (the `=` form, since the value is optional).
 * Unverified (no entry): gemini, aider, goose, amp — no confirmed native
 * per-session resume invocation at the time of writing.
 *
 * How `@agent_session_id` gets recorded per kind (M25.3):
 *  - claude — the hooks integration (`integration install claude`).
 *  - opencode — the plugin integration (`integration install opencode`).
 *  - codex, cursor — automatic: the chrome updater probes the agent's own
 *    on-disk session state ({@link ./tui/detect/session-id.ts}).
 *  - copilot — no automatic capture (skipped with evidence — see the
 *    session-id module header); fires only for panes whose agent self-reported
 *    the id per the agent contract
 *    (`tmux set-option -p @agent_session_id <id>`), which any kind may do.
 */
export const AGENT_RESUME_COMMANDS: Record<string, (id: string) => string> = {
  claude: (id) => `claude --resume ${id}`,
  codex: (id) => `codex resume ${id}`,
  opencode: (id) => `opencode --session ${id}`,
  cursor: (id) => `cursor-agent --resume ${id}`,
  copilot: (id) => `copilot --resume=${id}`,
};

/**
 * PURE — the command to relaunch a pane so its agent conversation is revived,
 * or `null` for "no resume — leave it a plain shell (or replay `command`)".
 *
 * Decision table (only fires when `resumeAgents` is on):
 *  - a kind in {@link AGENT_RESUME_COMMANDS} + a recorded `@agent_session_id` →
 *    that kind's resume invocation. The id is uuid-ish, but we don't trust the
 *    snapshot: unless it matches {@link SAFE_SESSION_ID} we bail to `null`
 *    rather than risk feeding shell metacharacters into send-keys.
 *  - a known kind with NO session id → `null`. A "continue most recent" flag
 *    would be too magical here (it resumes the cwd's most-recent conversation,
 *    which may belong to a different pane); a fresh shell is the safe default.
 *  - any other agent → `null`. No VERIFIED resume story.
 *  - `resumeAgents` off → always `null`.
 */
export function paneResumeCommand(
  pane: PaneSnapshot,
  opts: { resumeAgents: boolean },
): string | null {
  if (!opts.resumeAgents) return null;
  const resume = pane.agent ? AGENT_RESUME_COMMANDS[pane.agent] : undefined;
  if (!resume) return null;
  const id = pane.agentSessionId;
  if (!id || !SAFE_SESSION_ID.test(id)) return null;
  return resume(id);
}

/** PURE — how many of a session's panes would resume under `resumeAgents`. */
export function countResumableAgents(session: SessionSnapshot, resumeAgents: boolean): number {
  let n = 0;
  for (const window of session.windows) {
    for (const pane of window.panes) {
      if (paneResumeCommand(pane, { resumeAgents })) n++;
    }
  }
  return n;
}

// ---------------------------------------------------------------------------
// Pure — restore preferences (~/.tmux-ide/config.json)
// ---------------------------------------------------------------------------

/** Restore behaviour toggles (minimal, pre-M14). */
export interface RestorePrefs {
  resumeAgents: boolean;
}

/** Default: don't resume agents unless asked (flag or config). */
export const DEFAULT_RESTORE_PREFS: RestorePrefs = { resumeAgents: false };

/**
 * PURE — read `{ restore: { resumeAgents } }` out of a parsed config, falling
 * back to {@link DEFAULT_RESTORE_PREFS} for anything missing or mistyped.
 * Delegates to the shared {@link parseAppConfig} so restore parsing can't drift
 * from the rest of the config.
 */
export function restorePrefs(parsedConfig: unknown): RestorePrefs {
  return parseAppConfig(parsedConfig).restore;
}

/** Absolute path to the shared config (honors `TMUX_IDE_CONFIG`). */
export function restoreConfigPath(): string {
  return appConfigPath();
}

/** io — resolve restore prefs from the shared app config; missing/invalid → defaults. */
export function readRestorePrefs(): RestorePrefs {
  return loadAppConfig().restore;
}

// ---------------------------------------------------------------------------
// io — execute a rebuild action against live tmux
// ---------------------------------------------------------------------------

function tmuxCapture(args: string[]): string {
  return changeForRestore(args).trim();
}

/** Options for one raw rebuild (see {@link rebuildSession}). */
interface RebuildOptions {
  /** Replay each pane's recorded command (`--run-commands`). */
  runCommands: boolean;
  /** Relaunch resumable agent panes as `claude --resume <id>` (`--resume-agents`). */
  resumeAgents: boolean;
  /** Conversations opened so far: a window linked into two sessions is listed twice. */
  opened: Set<string>;
  /** Of the snapshot: every session made from it carries it, see ./restore-marks.ts. */
  token: string;
}

/** What one raw rebuild did. A problem names a window and what it misses. */
interface Rebuilt {
  resumed: string[];
  problems: string[];
  /** Each types the command of one pane, after `typing`. */
  starts: ((typing: () => void) => void)[];
}

/** The first line tmux printed, which the bridge keeps on the error's cause. */
function reason(error: unknown): string {
  const { cause, message } = error as { cause?: { stderr?: unknown }; message?: string };
  return String(cause?.stderr || message || error)
    .trim()
    .split("\n")[0]!;
}

/**
 * Raw-rebuild one session from its snapshot: create the session + its first
 * window, add the remaining windows, split each window's panes (with their
 * cwds), apply the recorded layout, restore titles and set the active window.
 * The commands of the panes per {@link RebuildOptions} come back in `starts`: until
 * one of them runs, no pane runs anything, and the session can be built again.
 *
 * Throws only when the session itself can't be created. After that, a step that
 * fails is reported as a problem and the rest is still built (#1138).
 */
function rebuildSession(session: SessionSnapshot, opts: RebuildOptions): Rebuilt {
  const rebuilt: Rebuilt = { resumed: [], problems: [], starts: [] };
  const windows = session.windows;
  if (windows.length === 0) {
    const create = ["new-session", "-d", "-s", session.name, "-c", session.cwd];
    changeForRestore(createMarked(create, session.name, opts.token));
    return rebuilt;
  }

  let activeId: string | null = null;
  windows.forEach((window, w) => {
    const windowCwd = window.panes[0]?.cwd || session.cwd;
    const open = ["-d", "-P", "-F", "#{window_id}"];
    let windowId: string;
    try {
      // First window comes from new-session; the rest are added detached.
      windowId = tmuxCapture(
        w === 0
          ? createMarked(
              ["new-session", ...open, "-s", session.name, "-c", windowCwd],
              session.name,
              opts.token,
            )
          : [
              "new-window",
              ...open,
              "-t",
              exactTarget(readForRestore, session.name),
              "-c",
              windowCwd,
            ],
      );
    } catch (error) {
      if (w === 0) throw error;
      unlessStopped(error);
      rebuilt.problems.push(`window ${session.name}:${window.index} is missing (${reason(error)})`);
      return;
    }
    if (window.active) activeId = windowId;
    rebuilt.starts.push(...rebuildWindow(session, window, windowId, windowCwd, opts, rebuilt));
  });

  // By id: the new indexes can differ from the snapshot's (base-index, gaps).
  if (activeId) {
    try {
      changeForRestore(["select-window", "-t", activeId]);
    } catch (error) {
      unlessStopped(error);
      rebuilt.problems.push(`session ${session.name} shows another window (${reason(error)})`);
    }
  }
  return rebuilt;
}

/** A session of a group that is there already, and how its windows ended. */
interface Leader {
  name: string;
  mark: FinalMark;
}

/** A session that shares the windows of `leader`, which is there already. */
function joinGroup(session: SessionSnapshot, leader: Leader, token: string): Rebuilt {
  const rebuilt: Rebuilt = { resumed: [], problems: [], starts: [] };
  const create = [
    "new-session",
    "-d",
    "-s",
    session.name,
    "-t",
    exactTarget(readForRestore, leader.name),
  ];
  // `partial`: no command was typed in these windows, so the group can go as a whole.
  const first = leader.mark === "partial" ? "" : (`joined-${leader.mark}` as const);
  changeForRestore(createMarked(create, session.name, token, first));
  showActive(session, rebuilt);
  return rebuilt;
}

/** Selects the window that a session of a group showed. */
function showActive(session: SessionSnapshot, rebuilt: Rebuilt): void {
  try {
    // By place: the numbers can differ from the snapshot's (base-index, gaps).
    const target = exactTarget(readForRestore, session.name);
    const ids = tmuxCapture(["list-windows", "-t", target, "-F", "#{window_id}"]);
    const active = ids.split("\n")[session.windows.findIndex((window) => window.active)];
    if (active) changeForRestore(["select-window", "-t", `${target}${active}`]);
  } catch (error) {
    unlessStopped(error);
    rebuilt.problems.push(`session ${session.name} shows another window (${reason(error)})`);
  }
}

/**
 * Panes, layout, name and titles of one window that has its first pane. Returns
 * what starts the commands of its panes.
 *
 * Per pane, at most ONE command is ever sent: an agent-resume command (when
 * eligible under {@link paneResumeCommand}) takes precedence and, if it fires,
 * suppresses the `--run-commands` replay for that pane.
 */
function rebuildWindow(
  session: SessionSnapshot,
  window: WindowSnapshot,
  windowId: string,
  windowCwd: string,
  { runCommands, resumeAgents, opened }: RebuildOptions,
  { resumed, problems }: Rebuilt,
): Rebuilt["starts"] {
  const label = `window ${session.name}:${window.index}`;
  const attempt = (what: string, step: () => void) => {
    try {
      step();
    } catch (error) {
      unlessStopped(error);
      problems.push(`${label} ${what} (${reason(error)})`);
    }
  };

  const paneIds: string[] = [];
  attempt("misses panes", () => {
    // The window opens with one pane (snapshot pane 0). Create the rest; the
    // layout below fixes geometry, so split direction is irrelevant.
    paneIds.push(tmuxCapture(["display-message", "-p", "-t", windowId, "#{pane_id}"]));
    for (let p = 1; p < window.panes.length; p++)
      paneIds.push(splitAfter(paneIds[p - 1]!, windowId, window.panes[p]!.cwd || windowCwd));
  });
  if (window.layout) attempt("lost its layout", () => selectLayout(windowId, window.layout));
  if (window.name)
    attempt("lost its name", () =>
      changeForRestore(["rename-window", "-t", windowId, "--", window.name]),
    );

  // Restore per-pane titles (and optionally replay commands). Titles are
  // paired by creation order, which matches the snapshot's index order.
  return window.panes.flatMap((pane, p) => {
    const paneId = paneIds[p];
    if (!paneId) return [];
    attempt(`lost a title or an agent in pane ${pane.index}`, () => {
      if (pane.title) changeForRestore(["select-pane", "-t", paneId, "-T", pane.title]);
      // Re-stamp agent identity so the next snapshot keeps it and 0037's
      // agent-resume can find the conversation to revive.
      if (pane.agentSessionId) {
        changeForRestore([
          "set-option",
          "-p",
          "-t",
          paneId,
          "@agent_session_id",
          pane.agentSessionId,
        ]);
      }
      if (pane.agent) {
        changeForRestore(["set-option", "-p", "-t", paneId, "@agent_hint", pane.agent]);
      }
    });
    // Resume the agent conversation if eligible; that takes precedence over
    // the recorded-command replay so a pane is never sent two commands.
    const resumeCmd = paneResumeCommand(pane, { resumeAgents });
    if (resumeCmd && opened.has(resumeCmd)) return [];
    if (resumeCmd) opened.add(resumeCmd);
    const command = resumeCmd ?? (runCommands ? pane.command : null);
    if (!command) return [];
    const cwd = pane.cwd || windowCwd;
    return (typing) =>
      attempt(`did not start ${command} in pane ${pane.index}`, () => {
        // tmux opened the pane in the home folder instead: no place for this command.
        if (!canEnter(cwd)) throw new Error(`its folder ${cwd} can't be opened`);
        typing();
        changeForRestore(["send-keys", "-t", paneId, "-l", "--", command]);
        changeForRestore(["send-keys", "-t", paneId, "Enter"]);
        if (resumeCmd) resumed.push(pane.title || paneId);
      });
  });
}

/** Whether a program can start in this folder. */
function canEnter(folder: string): boolean {
  try {
    accessSync(folder, constants.X_OK);
    return statSync(folder).isDirectory();
  } catch {
    return false;
  }
}

/** Splits below `paneId`; when that pane got too small, evens the window out first. */
function splitAfter(paneId: string, windowId: string, cwd: string): string {
  const args = ["split-window", "-d", "-P", "-F", "#{pane_id}", "-t", paneId, "-c", cwd];
  try {
    return tmuxCapture(args);
  } catch (error) {
    unlessStopped(error);
    changeForRestore(["select-layout", "-t", windowId, "tiled"]);
    return tmuxCapture(args);
  }
}

/** Applies a recorded layout, in the older text form when this tmux can't read it. */
function selectLayout(windowId: string, layout: string): void {
  try {
    changeForRestore(["select-layout", "-t", windowId, layout]);
  } catch (error) {
    unlessStopped(error);
    const text = textLayout(layout);
    if (!text) {
      if (!layout.startsWith("{")) throw error;
      throw new Error("a newer tmux wrote it, and this one can't show the same", { cause: error });
    }
    changeForRestore(["select-layout", "-t", windowId, text]);
  }
}

// ---------------------------------------------------------------------------
// io — the command
// ---------------------------------------------------------------------------

/** Registry sessions whose dir has a project config → name -> dir (the launch path). */
function ideBackedProjects(): Map<string, string> {
  const map = new Map<string, string>();
  try {
    for (const project of listProjects()) {
      const hasProjectConfig =
        project.configKind === "workspace" ||
        project.configKind === "legacy" ||
        project.hasWorkspaceConfig ||
        project.hasIdeYml;
      if (hasProjectConfig && project.dir) map.set(project.name, project.dir);
    }
  } catch {
    // no registry → nothing prefers a launch; everything raw-rebuilds
  }
  return map;
}

const liveSessions = (): string[] =>
  readForRestore(["list-sessions", "-F", "#{session_name}"]).split("\n").filter(Boolean);

export interface RestoreOptions {
  json?: boolean;
  dryRun?: boolean;
  runCommands?: boolean;
  /** Relaunch resumable agent panes (`--resume-agents`); ORed with config default. */
  resumeAgents?: boolean;
  /** Read this snapshot file instead of `~/.tmux-ide/snapshot.json` (`--from`). */
  from?: string;
  /** Rebuild every session from the snapshot, never from its workspace config. */
  snapshotOnly?: boolean;
  /** OR `resumeAgents` with the config default (default true). The upgrade passes false. */
  resumeFromConfig?: boolean;
  /** Runs before each session; what it throws ends the restore. */
  checkpoint?: () => Promise<void>;
  /** Restore on this server, not the one an ordinary tmux command reaches; implies `snapshotOnly`. */
  socket?: string;
  /**
   * The server must end up with the saved sessions: report other sessions that
   * have their names. Else those are skipped.
   */
  finish?: boolean;
}

/** What one restore run did. A session that is missing or incomplete is in `failed`. */
export interface RestoreOutcome {
  snapshot: FleetSnapshot;
  plan: RestorePlan;
  restored: string[];
  launched: string[];
  resumed: ResumedSession[];
  failed: string[];
  /** With `finish`: names that another session has. They are in `failed` too. */
  others: OtherSession[];
  /** Names where an earlier restore stopped while it typed the commands. In `failed` too. */
  halfTyped: string[];
  /** What is missing or incomplete, one line each. */
  problems: string[];
  resumeAgents: boolean;
}

/** One rebuilt session's resumed agent panes (for the report). */
interface ResumedSession {
  session: string;
  panes: string[];
}

/**
 * Rebuild the fleet from the last snapshot. Missing snapshot → friendly exit 1.
 * `dryRun` prints the plan without touching tmux; `runCommands` opts into
 * replaying recorded pane commands (off by default for safety); `resumeAgents`
 * (flag ORed with the `~/.tmux-ide/config.json` default) revives agent
 * conversations via `claude --resume <id>`.
 */
export async function restore(options: RestoreOptions = {}): Promise<void> {
  let begun = false;
  try {
    await restoreAndReport(options, () => (begun = !options.dryRun));
  } catch (error) {
    if (error instanceof IdeError && error.code === "TMUX_UNKNOWN")
      error.message = begun
        ? [
            "Some sessions may already be back.",
            error.message,
            "When tmux answers again, run the same command again. It finishes the sessions that restore left half built, makes none twice, and types no command twice.",
          ].join("\n")
        : [
            "Your sessions may all still be there. Nothing was changed.",
            error.message,
            ...(timedOut(error) ? ["Run this again when tmux answers."] : []),
          ].join("\n");
    throw error;
  }
}

const timedOut = ({ cause }: IdeError) =>
  cause instanceof TmuxError && cause.code === "TMUX_TIMEOUT";

/** `begin` runs once it is known what runs, before anything changes. */
async function restoreAndReport(options: RestoreOptions, begin: () => void): Promise<void> {
  const { json = false, dryRun = false, socket } = options;
  const { outcome, note } = socket
    ? await pinned(socket, async () => {
        const kept = await restoreKeeping(options, begin);
        if (!dryRun) {
          if (hasSessions()) endHoldSession();
          compareWithSnapshot(kept.outcome);
        }
        return kept;
      })
    : await restoreKeeping(options, begin);
  reportPlan(outcome.plan, outcome.snapshot, { ...outcome, json, dryRun });
  if (note) console.error(note);
  if (!outcome.failed.length) return;
  const advice = socket ? await pinned(socket, async () => repairAdvice(outcome, options)) : [];
  throw new IdeError(
    [`could not fully rebuild ${outcome.failed.join(", ")}`, ...advice].join("\n"),
    { code: "RESTORE_FAILED", exitCode: 1 },
  );
}

/** Adds what the server lacks now to `failed` and `problems`. */
function compareWithSnapshot(outcome: RestoreOutcome): void {
  const { snapshot, failed, others } = outcome;
  const live = savedSessions(snapshot);
  // A session that never ended may have changed since: it is the newer one.
  const sessions = snapshot.sessions.filter(
    ({ name }) =>
      !others.some((other) => other.name === name) && live.get(name)?.state !== "original",
  );
  // No server: everything is missing.
  const listing = readForRestore(["list-panes", "-a", "-F", COVERAGE_PANE_FORMAT])
    .trim()
    .split("\n");
  for (const session of sessions) {
    const [problem] = sameShape({ ...snapshot, sessions: [session] }, listing);
    if (!problem) continue;
    outcome.problems.push(problem);
    if (!failed.includes(session.name)) failed.push(session.name);
    outcome.restored = outcome.restored.filter((name) => name !== session.name);
  }
}

/** What to run for the sessions a restore on a chosen server could not bring back. */
function repairAdvice(
  { failed, others, halfTyped, snapshot }: RestoreOutcome,
  { from, socket = "", resumeAgents = false }: RestoreOptions,
): string[] {
  const target = {
    client: resolveTmuxExecutable(),
    socketPath: socket,
    retry: retryCommand(from, socket, resumeAgents),
  };
  const live = savedSessions(snapshot);
  const incomplete = failed.filter(
    (name) => !others.some((other) => other.name === name) && live.has(name),
  );
  return [
    ...(incomplete.length ? [incompleteAdvice(incomplete, target, halfTyped)] : []),
    ...(others.length ? [othersAdvice(others, target)] : []),
  ];
}

/** Runs `work` on this server with tmux-ide's own client, also after a reboot took the folder. */
function pinned<T>(socket: string, work: () => Promise<T>): Promise<T> {
  mkdirSync(dirname(socket), { recursive: true, mode: 0o700 });
  return onServer(resolveTmuxExecutable(), socket, work);
}

/** Restores; when the new server kept nothing, once more without the user's tmux config. */
async function restoreKeeping(options: RestoreOptions, begin: () => void): Promise<WithoutConfig> {
  const startsServer = !hasSessions() && !options.dryRun;
  begin();
  const fleet = () => restoreFleet(options);
  const snapshot = readSnapshot(options.from);
  // `restoreFleet` says what is wrong with the snapshot.
  if (!startsServer || !snapshot?.sessions.length) return { outcome: await fleet(), note: null };
  // Pinned: an ordinary client turns to the PATH's tmux once a server answered,
  // and would start that one after a config ended the first.
  const socket =
    options.socket ?? (process.env.TMUX?.split(",")[0] || ordinaryTargetSocket(process.env)!);
  return pinned(socket, async () => {
    const outcome = await restoreOnServer(snapshot, fleet, { userConfig: true });
    return hasSessions() ? { outcome, note: null } : restoreWithoutConfig(snapshot, fleet);
  });
}

/**
 * Rebuild the fleet without printing. One session failing to rebuild does not
 * stop the rest; it is listed in `failed`.
 */
export async function restoreFleet({
  json = false,
  dryRun = false,
  runCommands = false,
  resumeAgents = false,
  from,
  socket,
  // A project's own launch can't be sent to a chosen server.
  snapshotOnly = Boolean(socket),
  resumeFromConfig = true,
  checkpoint,
  finish = Boolean(socket),
}: RestoreOptions = {}): Promise<RestoreOutcome> {
  const snapshot = readSnapshot(from);
  if (!snapshot) {
    throw new IdeError(
      from
        ? `no readable snapshot at ${from}`
        : "no snapshot yet — the updater writes one every ~30s while any session is adopted",
      { code: "NO_SNAPSHOT", exitCode: 1 },
    );
  }

  // The flag forces resume on; config makes it the default. No negative flag.
  const resume = resumeAgents || (resumeFromConfig && readRestorePrefs().resumeAgents);
  // Also what an earlier run left when tmux stopped answering, or it was killed.
  const ended = await endUnfinished(snapshot, { finish, dryRun });
  const plan = buildRestorePlan(
    snapshot,
    // With `dryRun` they are still there. Else a name can be taken again by now.
    dryRun ? liveSessions().filter((name) => !ended.includes(name)) : liveSessions(),
    snapshotOnly ? new Map() : ideBackedProjects(),
  );
  const outcome: RestoreOutcome = {
    snapshot,
    plan,
    restored: [],
    launched: [],
    resumed: [],
    failed: [],
    others: [],
    halfTyped: [],
    problems: [],
    resumeAgents: resume,
  };
  if (dryRun) return outcome;

  const recordResumed = (session: string, panes: string[]) => {
    if (panes.length) outcome.resumed.push({ session, panes });
  };
  // The first session of each group that is there; the others share its windows.
  const leaders = new Map<string, Leader>();
  const lead = ({ name, group }: SessionSnapshot, mark: FinalMark) => {
    if (group && !leaders.has(group)) leaders.set(group, { name, mark });
  };
  const token = snapshotToken(snapshot);
  const isOther = (name: string) => {
    outcome.failed.push(name);
    const other = otherSession(name, snapshot);
    if (other) outcome.others.push(other);
    outcome.problems.push(otherProblem(name));
  };
  // The last steps of a session that joined finished windows. Where one fails, the
  // session keeps its first mark, and the next restore tries again.
  const finishJoined = (session: SessionSnapshot, windows: "done" | "kept", problems: string[]) => {
    if (session.adopted) safeAdopt(session);
    markSession(session.name, token, problems.length ? `joined-${windows}` : windows);
  };
  const live = savedSessions(snapshot);
  for (const action of plan.actions) {
    if (action.kind !== "skip") continue;
    const there = live.get(action.session);
    let state = there?.state;
    if (there && state === "joined") {
      const session = snapshot.sessions.find((s) => s.name === action.session)!;
      const rebuilt: Rebuilt = { resumed: [], problems: [], starts: [] };
      // Not under a person who looks at it, or chose a window.
      if (!wasAttached(there.id)) showActive(session, rebuilt);
      finishJoined(session, joinedWindows(there), rebuilt.problems);
      if (rebuilt.problems.length) outcome.failed.push(session.name);
      outcome.problems.push(...rebuilt.problems);
      state = joinedWindows(there) === "kept" ? "kept" : "restored";
    }
    if (finish && state === "other") {
      isOther(action.session);
      continue;
    }
    if (state === "unfinished" || (finish && (state === "partial" || state === "kept"))) {
      outcome.failed.push(action.session);
      outcome.problems.push(`session ${action.session} is only partly rebuilt`);
    }
    if (state === "started") {
      outcome.failed.push(action.session);
      outcome.problems.push(
        `session ${action.session} is back, but an earlier restore stopped while it typed the commands: see in its panes which ones ran`,
      );
      outcome.halfTyped.push(action.session);
      // Said once: what is left is up to the person.
      markSession(action.session, token, "done");
    }
    const mark = state === "partial" || state === "kept" ? state : "done";
    lead(
      snapshot.sessions.find((s) => s.name === action.session)!,
      state === "unfinished" ? "partial" : mark,
    );
  }
  const opened = new Set<string>();
  const rebuild = (session: SessionSnapshot) => {
    let rebuilt: Rebuilt;
    const leader = session.group && leaders.get(session.group);
    try {
      rebuilt = leader
        ? joinGroup(session, leader, token)
        : rebuildSession(session, { runCommands, resumeAgents: resume, opened, token });
    } catch (error) {
      unlessStopped(error);
      // Started since the plan was made, for example by a plugin of the config.
      if (finish && savedSessions(snapshot).get(session.name)?.state === "other")
        return isOther(session.name);
      outcome.failed.push(session.name);
      outcome.problems.push(`session ${session.name} is missing (${reason(error)})`);
      return;
    }
    if (leader && leader.mark !== "partial") {
      finishJoined(session, leader.mark, rebuilt.problems);
      outcome.problems.push(...rebuilt.problems);
      (rebuilt.problems.length ? outcome.failed : outcome.restored).push(session.name);
      return;
    }
    // Before the commands: when this stops, the session can still be built again.
    if (session.adopted) safeAdopt(session);
    let typed = false;
    for (const start of rebuilt.starts)
      start(() => {
        if (!typed) markSession(session.name, token, "started");
        typed = true;
      });
    recordResumed(session.name, rebuilt.resumed);
    const incomplete = typed ? "kept" : "partial";
    // One that joined a group has the windows of the others, with what they miss.
    const mark = leader ? leader.mark : rebuilt.problems.length ? incomplete : "done";
    markSession(session.name, token, mark);
    lead(session, mark);
    outcome.problems.push(...rebuilt.problems);
    (rebuilt.problems.length ? outcome.failed : outcome.restored).push(session.name);
  };
  for (const action of plan.actions) {
    await checkpoint?.();
    if (action.kind === "skip") continue;
    if (action.kind === "launch") {
      const ok = await launchProject(action, json);
      if (ok) {
        const snap = snapshot.sessions.find((s) => s.name === action.session);
        if (snap?.app) safeWatchForApp(snap.name);
        outcome.launched.push(action.session);
      } else {
        // Launch failed — fall back to a raw rebuild from the snapshot so the
        // session still comes back.
        const snap = snapshot.sessions.find((s) => s.name === action.session);
        if (snap) rebuild(snap);
      }
      continue;
    }
    rebuild(action.session);
  }
  return outcome;
}

/**
 * Watch a restored session again, with the status bar only if it had one.
 * Never let a chrome failure abort restore.
 */
function safeAdopt(session: SessionSnapshot): void {
  try {
    // Watched before it is drawn in: so `adopt` can tell that the app has it.
    if (session.chrome === false || session.app)
      changeForRestore(adoptMarkArgv(sessionTarget(readForRestore, session.name)));
    // These have their own calls of tmux.
    withTmuxLimit(TMUX_ANSWER_MS, () =>
      session.chrome === false ? startUpdaterIfNeeded() : void adoptSession(session.name),
    );
  } catch (error) {
    unlessStopped(afterChange(error));
    // chrome is optional — the session is already rebuilt
  }
}

/**
 * Relaunch a project from its resolved workspace/project config. Returns
 * false on any failure so the caller can fall back to a raw rebuild, except when
 * tmux stopped answering. Launch's own stdout is swallowed in `--json` mode so
 * the report stays parseable.
 */
async function launchProject(
  { dir, session }: { dir: string; session: string },
  json: boolean,
): Promise<boolean> {
  const restoreLog = console.log;
  if (json) console.log = () => {};
  try {
    const { launch } = await import("./launch.ts");
    await withTmuxLimit(TMUX_ANSWER_MS, () => launch(dir, { attach: false }));
    return true;
  } catch (error) {
    let known = afterChange(error);
    let why = restoreStopped(known) ? known.message.split("\n")[0] : "";
    if (!why)
      try {
        // The words of a frozen tmux can be those of one that doesn't run.
        readForRestore(["list-sessions"]);
      } catch (unclear) {
        known = unclear;
        why = (unclear as Error).message;
      }
    // Launch doesn't mark what it makes, so a later restore can't tell that it is half built.
    if (restoreStopped(known))
      known.message = `${why}\nThe next restore leaves ${session} as it is, because its project's config builds it. If it misses windows or panes, run this first: tmux-ide stop ${quoted(session)}`;
    unlessStopped(known);
    return false;
  } finally {
    console.log = restoreLog;
  }
}

/**
 * Label a relaunched session as the app's. Its config may name the session
 * otherwise by now, and then there is none to label: restore goes on.
 */
function safeWatchForApp(name: string): void {
  try {
    changeForRestore(watchForAppArgv(sessionTarget(readForRestore, name)));
  } catch (error) {
    unlessStopped(error);
    // the label only matters to a later `unadopt`
  }
}

interface ReportContext {
  json: boolean;
  dryRun: boolean;
  restored: string[];
  launched: string[];
  /** Per-session resumed agent panes (empty on dry-run — see `resumeAgents`). */
  resumed: ResumedSession[];
  /** Whether resume is on (drives the dry-run `(would resume N agents)` note). */
  resumeAgents: boolean;
  /** Sessions that are missing or incomplete, and what each misses. */
  failed: string[];
  problems: string[];
}

function reportPlan(
  plan: RestorePlan,
  snapshot: FleetSnapshot,
  { json, dryRun, restored, launched, resumed, resumeAgents, failed, problems }: ReportContext,
): void {
  const skipped = plan.actions
    .filter((a) => a.kind === "skip" && !failed.includes(a.session))
    .map((a) => (a as { session: string }).session);
  const willLaunch = plan.actions.filter((a) => a.kind === "launch").map((a) => a.session);
  const willRebuild = plan.actions.filter((a) => a.kind === "rebuild").map((a) => a.session.name);
  const resumedPanes = resumed.reduce((n, r) => n + r.panes.length, 0);

  if (json) {
    console.log(
      JSON.stringify(
        {
          dryRun,
          savedAt: snapshot.savedAt,
          skipped,
          launched: dryRun ? willLaunch : launched,
          restored: dryRun ? willRebuild : restored,
          panes: plan.paneCount,
          resumeAgents,
          resumedPanes,
          resumed,
          failed,
          problems,
        },
        null,
        2,
      ),
    );
    return;
  }

  if (dryRun) {
    console.log(`Restore plan (snapshot from ${snapshot.savedAt}):`);
    for (const action of plan.actions) {
      if (action.kind === "skip") {
        console.log(`  skip     ${action.session} (already running)`);
      } else if (action.kind === "launch") {
        console.log(`  launch   ${action.session} (project config at ${action.dir})`);
      } else {
        const w = action.session.windows.length;
        const p = action.session.windows.reduce((n, win) => n + win.panes.length, 0);
        const wouldResume = countResumableAgents(action.session, resumeAgents);
        const resumeNote = wouldResume
          ? `, would resume ${wouldResume} agent${wouldResume === 1 ? "" : "s"}`
          : "";
        console.log(
          `  rebuild  ${action.session.name} (${w} window${w === 1 ? "" : "s"}, ${p} pane${p === 1 ? "" : "s"}${resumeNote})`,
        );
      }
    }
    return;
  }

  const resumedBySession = new Map(resumed.map((r) => [r.session, r.panes.length]));
  const resumeSuffix = (name: string) => {
    const n = resumedBySession.get(name) ?? 0;
    return n ? ` (resumed ${n} agent${n === 1 ? "" : "s"})` : "";
  };
  const parts: string[] = [];
  if (restored.length)
    parts.push(`rebuilt ${restored.map((s) => `${s}${resumeSuffix(s)}`).join(", ")}`);
  if (launched.length) parts.push(`launched ${launched.join(", ")}`);
  if (skipped.length) parts.push(`skipped ${skipped.join(", ")} (already running)`);
  if (failed.length) parts.push(`could not fully rebuild ${failed.join(", ")}`);
  // Name the snapshot's age: an old snapshot brings back an old fleet (#766).
  console.log(`Snapshot saved ${snapshot.savedAt}.`);
  console.log(parts.length ? `Restored: ${parts.join("; ")}` : "Nothing to restore.");
  for (const problem of problems) console.log(`  ${problem}`);
}
