/**
 * PURE — the plan for moving a tmux server onto tmux-ide's own tmux (#766):
 * snapshot coverage, the agent and program lists, the text shown before the
 * question, and the confirmation rule. The io lives in ./run.ts.
 */
import { paneResumeCommand } from "../restore.ts";
import type { FleetSnapshot } from "../tui/chrome/snapshot.ts";
import { parseAuthority } from "../tui/detect/classify.ts";
import { isListableSession } from "../tui/team/sessions.ts";
import { layoutGeometry } from "./layout.ts";
import { UPDATER_SESSION } from "../lib/chrome-front-door.ts";
import type { ServerFeatures } from "../lib/tmux-server-features.ts";

/** The server to move, pinned by socket path and by pid plus start time. */
export interface ServerIdentity {
  /** The machine's hostname, as the user knows it. */
  host: string;
  socketPath: string;
  pid: number;
  /** `#{start_time}`; with pid it tells this server from a later one on the same socket. */
  startTime: number;
  /** `#{version}` of the running server. */
  version: string;
  /** The binary the server runs, or "" when it can't be read. */
  executable: string;
  features: ServerFeatures;
}

/** `list-panes -a` lines: `session \t window_index \t pane_index`. */
export const COVERAGE_PANE_FORMAT = "#{session_name}\t#{window_index}\t#{pane_index}";

export interface CoverageResult {
  ok: boolean;
  problems: string[];
  /** Sessions that end and are not restored (`_…`, `zz-…`), minus the updater's own. */
  notRestored: string[];
}

function parseListing(listing: readonly string[]) {
  const sessions = new Map<string, Map<number, number[]>>();
  const notRestored = new Set<string>();
  for (const line of listing) {
    if (!line) continue;
    const [session = "", window = "", pane = ""] = line.split("\t");
    if (!session) continue;
    if (!isListableSession(session)) {
      if (session !== UPDATER_SESSION) notRestored.add(session);
      continue;
    }
    let windows = sessions.get(session);
    if (!windows) sessions.set(session, (windows = new Map()));
    const panes = windows.get(Number(window)) ?? [];
    panes.push(Number(pane));
    windows.set(Number(window), panes);
  }
  return { sessions, notRestored: [...notRestored].sort() };
}

/**
 * Does the snapshot hold every listable session, window and pane the live
 * server lists, with a layout per window and a folder per pane? Nothing may be
 * killed unless this is ok against a listing taken after the file was read back.
 */
export function coverage(snapshot: FleetSnapshot, listing: readonly string[]): CoverageResult {
  const live = parseListing(listing);
  const problems: string[] = [];
  if (live.sessions.size === 0 && live.notRestored.length === 0)
    problems.push("the server lists no sessions");
  const saved = new Map(snapshot.sessions.map((session) => [session.name, session]));
  for (const [name, windows] of live.sessions) {
    const session = saved.get(name);
    if (!session) {
      problems.push(`session ${name} is not in the snapshot`);
      continue;
    }
    const savedWindows = new Map(session.windows.map((window) => [window.index, window]));
    for (const [index, panes] of windows) {
      const window = savedWindows.get(index);
      if (!window) {
        problems.push(`window ${name}:${index} is not in the snapshot`);
        continue;
      }
      if (window.panes.length !== panes.length)
        problems.push(
          `window ${name}:${index} has ${panes.length} panes, the snapshot has ${window.panes.length}`,
        );
    }
    for (const window of session.windows)
      if (!windows.has(window.index))
        problems.push(`window ${name}:${window.index} closed after the snapshot`);
  }
  for (const session of snapshot.sessions) {
    if (!live.sessions.has(session.name)) {
      problems.push(`session ${session.name} ended after the snapshot`);
      continue;
    }
    for (const window of session.windows) {
      if (!window.layout)
        problems.push(`window ${session.name}:${window.index} has no layout in the snapshot`);
      for (const pane of window.panes)
        if (!pane.cwd)
          problems.push(
            `pane ${session.name}:${window.index}.${pane.index} has no folder in the snapshot`,
          );
    }
  }
  return { ok: problems.length === 0, problems, notRestored: live.notRestored };
}

/**
 * After restore: the same sessions, with the same pane count per window in
 * order. Window indexes may differ (base-index), so they are not compared.
 */
export function sameShape(snapshot: FleetSnapshot, listing: readonly string[]): string[] {
  const live = parseListing(listing).sessions;
  const problems: string[] = [];
  for (const session of snapshot.sessions) {
    const windows = live.get(session.name);
    if (!windows) {
      problems.push(`session ${session.name} did not come back`);
      continue;
    }
    const got = [...windows.entries()].sort(([a], [b]) => a - b).map(([, panes]) => panes.length);
    const want = session.windows.map((window) => window.panes.length);
    if (got.join("+") !== want.join("+"))
      problems.push(
        `session ${session.name} came back with ${got.join("+")} panes, the snapshot has ${want.join("+")}`,
      );
  }
  return problems;
}

/** `list-panes -a` lines of a trial restore; the first two fields are {@link COVERAGE_PANE_FORMAT}'s. */
export const REHEARSAL_PANE_FORMAT = `${COVERAGE_PANE_FORMAT}\t#{window_layout}`;

/** PURE: what a trial restore of the snapshot misses: sessions, windows, panes or a layout. */
export function rehearsalProblems(snapshot: FleetSnapshot, listing: readonly string[]): string[] {
  const shape = sameShape(snapshot, listing);
  if (shape.length) return shape;
  const layouts = new Map<string, Map<number, string>>();
  for (const line of listing) {
    const [session = "", window = "", , layout = ""] = line.split("\t");
    const windows = layouts.get(session) ?? new Map<number, string>();
    layouts.set(session, windows.set(Number(window), layout));
  }
  return snapshot.sessions.flatMap((session) => {
    const got = [...(layouts.get(session.name) ?? [])].sort(([a], [b]) => a - b);
    return session.windows.flatMap((window, at) =>
      layoutGeometry(got[at]?.[1] ?? "") === layoutGeometry(window.layout)
        ? []
        : [`window ${session.name}:${window.index} gets another layout`],
    );
  });
}

export type AgentTurnState = "working" | "blocked" | "idle" | "done" | "unknown";

/**
 * An `idle` or `done` report older than this reads as `unknown`: the agent may
 * have started a turn its hooks never reported. (`working` and `blocked` go
 * stale after 10 minutes, in classify.ts.)
 */
export const IDLE_STALE_SECONDS = 60 * 60;

/** PURE: the agent's turn state from its `@agent_state` report, conservatively. */
export function agentTurnState(raw: string | null, nowSec: number): AgentTurnState {
  const state = parseAuthority(raw ?? undefined, nowSec);
  if (!state) return "unknown";
  if (state === "idle" || state === "done") {
    const epoch = Number(raw!.slice(raw!.lastIndexOf(":") + 1));
    if (nowSec - epoch > IDLE_STALE_SECONDS) return "unknown";
  }
  return state;
}

/** A pane of a session that ends and is not restored (`_…`, `zz-…`). */
export interface EndingPane {
  target: string;
  cwd: string;
  agent: string | null;
  command: string | null;
}

export interface PlannedAgent {
  target: string;
  agent: string;
  cwd: string;
  state: AgentTurnState;
  /** Restore will run the agent's resume command for this pane. */
  resumes: boolean;
}

export interface UpgradePlan {
  server: ServerIdentity;
  bundled: { executable: string; version: string };
  snapshotPath: string;
  savedAt: string;
  sessions: { name: string; windows: number; panes: number }[];
  paneCount: number;
  agents: PlannedAgent[];
  /** Agents working, blocked on a question, or with no fresh state report. */
  midTurn: number;
  /**
   * Programs that are neither a shell nor a known agent. They stop, and
   * tmux-ide can't tell whether one is an agent, so `--yes` alone refuses.
   */
  programs: { target: string; command: string }[];
  /** Agents and programs in sessions that end and are not restored. */
  ending: EndingPane[];
  notRestored: string[];
  resumeAgents: boolean;
}

export function buildUpgradePlan(input: {
  server: ServerIdentity;
  bundled: { executable: string; version: string };
  snapshot: FleetSnapshot;
  snapshotPath: string;
  notRestored: string[];
  /** Panes of not-restored sessions that run an agent or a program. */
  ending?: EndingPane[];
  /** The pane this command runs in, if any: the caller's own consent covers it. */
  selfPane?: string | null;
  resumeAgents: boolean;
  nowSec: number;
}): UpgradePlan {
  const agents: PlannedAgent[] = [];
  const programs: UpgradePlan["programs"] = [];
  const groups = new Set<string>();
  let paneCount = 0;
  const sessions = input.snapshot.sessions.map((session) => {
    let panes = 0;
    // Sessions of one group show the same panes: list what runs there once.
    const shown = session.group !== undefined && groups.has(session.group);
    if (session.group !== undefined) groups.add(session.group);
    for (const window of session.windows)
      for (const pane of window.panes) {
        panes++;
        if (shown) continue;
        const target = `${session.name}:${window.index}.${pane.index}`;
        if (pane.agent) {
          agents.push({
            target,
            agent: pane.agent,
            cwd: pane.cwd,
            state: agentTurnState(pane.agentState, input.nowSec),
            resumes: paneResumeCommand(pane, { resumeAgents: input.resumeAgents }) !== null,
          });
        } else if (pane.command && target !== input.selfPane)
          programs.push({ target, command: pane.command });
      }
    if (!shown) paneCount += panes;
    return { name: session.name, windows: session.windows.length, panes };
  });
  return {
    server: input.server,
    bundled: input.bundled,
    snapshotPath: input.snapshotPath,
    savedAt: input.snapshot.savedAt,
    sessions,
    paneCount,
    agents,
    midTurn: agents.filter(
      (agent) => agent.target !== input.selfPane && !["idle", "done"].includes(agent.state),
    ).length,
    programs,
    ending: (input.ending ?? []).filter((pane) => pane.agent || pane.command),
    notRestored: input.notRestored,
    resumeAgents: input.resumeAgents,
  };
}

/**
 * PURE: what `now` would end that the user did not agree to in `agreed`: other
 * sessions, windows, panes, agents or programs, or an agent that began a turn.
 * An agent that finished its turn, or changed conversation, needs no new
 * question: the newer snapshot has it.
 */
export function newSince(agreed: UpgradePlan, now: UpgradePlan, selfPane: string | null): string[] {
  const other = <T>(before: readonly T[], after: readonly T[], text: (item: T) => string) => {
    const known = new Set(before.map(text));
    const left = new Set(after.map(text));
    return [
      ...[...left].filter((line) => !known.has(line)),
      ...[...known].filter((line) => !left.has(line)).map((line) => `no longer ${line}`),
    ];
  };
  const busy = (plan: UpgradePlan) =>
    new Set(
      plan.agents
        .filter(({ target, state }) => target !== selfPane && !["idle", "done"].includes(state))
        .map(({ target }) => target),
    );
  const wasBusy = busy(agreed);
  return [
    ...other(agreed.sessions, now.sessions, ({ name, windows, panes }) =>
      [`session ${name} with ${plural(windows, "window")}`, plural(panes, "pane")].join(", "),
    ),
    ...other(
      agreed.agents,
      now.agents,
      ({ target, agent, resumes }) =>
        `${agent} in ${target}${resumes ? "" : ", without a saved conversation"}`,
    ),
    ...other(agreed.programs, now.programs, ({ target, command }) => `${command} in ${target}`),
    ...other(
      agreed.ending,
      now.ending,
      ({ target, agent, command }) => `${agent ?? command} in ${target}`,
    ),
    ...other(agreed.notRestored, now.notRestored, (name) => `session ${name}, not restored`),
    ...[...busy(now)]
      .filter((target) => !wasBusy.has(target))
      .map((target) => `the agent in ${target} may be mid-turn now`),
  ];
}

/** PURE: whether tmux version `a` is older than `b` (3.7c < 3.8 < 3.8a). */
export function isOlderTmux(a: string, b: string): boolean {
  const parse = (version: string) => /^(\d+)\.(\d+)([a-z]?)/u.exec(version);
  const [left, right] = [parse(a), parse(b)];
  if (!left || !right) return false;
  const byNumber = Number(left[1]) - Number(right[1]) || Number(left[2]) - Number(right[2]);
  return byNumber ? byNumber < 0 : left[3]! < right[3]!;
}

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

const FEATURE_NAMES: Record<ServerFeatures, string> = {
  full: "tmux-ide's tmux",
  stock: "stock tmux",
  older: "an older tmux-ide tmux",
  partial: "a tmux with only some tmux-ide commands",
  unknown: "tmux",
};

/** The text shown before the question. Its first line names the machine and the server. */
export function renderPlan(plan: UpgradePlan): string {
  const { server } = plan;
  const lines = [
    `This ends ${plural(plan.sessions.length, "session")} and ${plural(plan.agents.length, "agent")} on ${server.host} (${server.socketPath}).`,
    `The server runs ${FEATURE_NAMES[server.features]} ${server.version}${server.executable ? ` (${server.executable})` : ""}.`,
    `tmux-ide's own tmux (${plan.bundled.version}) has every feature. Moving restarts the server.`,
    ...(isOlderTmux(plan.bundled.version, server.version)
      ? [
          `${plan.bundled.version} is an older version than ${server.version}: settings in your tmux config that only ${server.version} knows stop working.`,
        ]
      : []),
    "",
    "These sessions close and come back:",
    ...plan.sessions.map(
      (session) =>
        `  ${session.name}  ${plural(session.windows, "window")}, ${plural(session.panes, "pane")}`,
    ),
    "",
    "Comes back: windows, split layouts, each pane's folder, pane titles.",
    "Does not come back: running programs, scrollback, shell variables,",
    "aliases you set by hand, background jobs. Save open files first.",
  ];
  if (plan.programs.length) {
    lines.push("", "These programs stop (tmux-ide can't tell whether one is an agent):");
    for (const program of plan.programs) lines.push(`  ${program.target}  ${program.command}`);
  }
  if (plan.agents.length) {
    lines.push("", `Agents (${plan.agents.length}):`);
    for (const agent of plan.agents) {
      const outcome = agent.resumes
        ? "resumes its conversation"
        : plan.resumeAgents
          ? "ends; no saved conversation id"
          : "ends (--no-resume-agents)";
      lines.push(`  ${agent.target}  ${agent.agent}  ${agent.state}  ${agent.cwd}  ${outcome}`);
    }
    if (plan.midTurn)
      lines.push(
        plan.midTurn === 1
          ? "1 agent is mid-turn. Its current turn will be lost."
          : `${plan.midTurn} agents may be mid-turn. Their current turns will be lost.`,
      );
  }
  if (plan.notRestored.length)
    lines.push("", `Also ends, not restored: ${plan.notRestored.join(", ")}`);
  for (const pane of plan.ending)
    lines.push(
      `  ${pane.target}  ${pane.agent ?? pane.command}  ${pane.cwd}  ends and does not come back`,
    );
  lines.push("", `Snapshot saved: ${plan.snapshotPath}`);
  return lines.join("\n");
}

export type Confirmation =
  | { kind: "ask" }
  | { kind: "preview" }
  | { kind: "proceed" }
  | { kind: "refuse"; reason: string };

/** What `--yes` alone may not end. */
export interface AtRisk {
  /** Agents mid-turn, or with no fresh state report. */
  midTurn: number;
  /** Programs that may be agents tmux-ide can't recognise. */
  programs: number;
  /** Agents or programs in sessions that are not restored. */
  ending: number;
}

export function atRisk(plan: UpgradePlan): AtRisk {
  return { midTurn: plan.midTurn, programs: plan.programs.length, ending: plan.ending.length };
}

/**
 * The default answer is always No. `--yes` alone never ends an agent that may
 * be mid-turn, a program that may be an agent, or anything that won't come back.
 */
export function confirmation(input: {
  yes: boolean;
  endRunningAgents: boolean;
  json: boolean;
  dryRun: boolean;
  risk: AtRisk;
}): Confirmation {
  if (input.dryRun || (input.json && !input.yes)) return { kind: "preview" };
  if (!input.yes) return { kind: "ask" };
  const { midTurn, programs, ending } = input.risk;
  if ((midTurn > 0 || programs > 0 || ending > 0) && !input.endRunningAgents) {
    const parts = [
      ...(midTurn ? [`${plural(midTurn, "agent")} may be mid-turn`] : []),
      ...(programs
        ? [`${plural(programs, "program")} may be ${programs === 1 ? "an agent" : "agents"}`]
        : []),
      ...(ending
        ? [`${plural(ending, "pane")} in sessions that are not restored run something`]
        : []),
    ];
    return {
      kind: "refuse",
      reason: `${parts.join("; ")}. Pass --yes --end-running-agents to end them, or wait until they are idle. Nothing was stopped.`,
    };
  }
  return { kind: "proceed" };
}
