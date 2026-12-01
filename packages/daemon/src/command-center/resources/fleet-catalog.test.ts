import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ChatId } from "@tmux-ide/contracts";
import { bindChatPane, unbindChatPane } from "../../terminal/protocol/chat-option.ts";
import {
  FLEET_MAX_PANES_PER_SESSION,
  FLEET_MAX_SESSIONS,
  FLEET_MAX_TOTAL_AGENTS,
  FleetCatalogResourceV1SchemaZ,
  type DaemonInstanceIdentity,
} from "@tmux-ide/contracts";
import { fleetCatalogRevisionForFacts, projectFleetCatalog } from "./fleet-catalog.ts";
import { readAdoptedFleet, type FleetPaneFacts, type FleetSessionFacts } from "../discovery.ts";
import { manualPaneTeamStamp } from "../../terminal/attachments/manual-pane-team.ts";

const DAEMON: DaemonInstanceIdentity = {
  protocolVersion: 1,
  productVersion: "2.8.0",
  instanceId: "3f1c9a2e-6d4b-4a1c-8e2f-0a1b2c3d4e5f",
  startedAt: "2026-07-22T00:00:00.000Z",
};

const NOW_SEC = 1_800_000_000;
const SESSION_ID = /^session\.[A-Za-z0-9_-]{16,64}$/u;
const AGENT_ID = /^agent\.[A-Za-z0-9_-]{16,64}$/u;

function pane(overrides: Partial<FleetPaneFacts> = {}): FleetPaneFacts {
  return {
    runtimePaneId: "%1",
    semanticPaneId: null,
    incarnation: 42_000,
    active: true,
    currentCommand: "zsh",
    currentPath: "/home/dev/project",
    agentStateRaw: null,
    agentStatusTextRaw: null,
    agentDisplayNameRaw: null,
    agentHintRaw: null,
    ...overrides,
  };
}

function session(overrides: Partial<FleetSessionFacts> = {}): FleetSessionFacts {
  return {
    name: "alpha",
    appCreated: false,
    cwd: "/home/dev/project",
    panes: [],
    ...overrides,
  };
}

describe("projectFleetCatalog", () => {
  it("carries only supplied authoritative pane endpoints, with explicit null for unknowns", () => {
    const endpoint = {
      kind: "pane" as const,
      environmentId: DAEMON.instanceId,
      serverScope: { serverId: `tmux-server.${"a".repeat(32)}`, generation: DAEMON.instanceId },
      workspaceName: "alpha",
      semanticPaneId: "pane.alpha",
      paneLifetimeId: DAEMON.instanceId,
    };
    const resource = projectFleetCatalog(
      [session({ panes: [pane({ currentCommand: "claude", interactionEndpoint: endpoint })] })],
      DAEMON,
      NOW_SEC,
    );
    expect(
      FleetCatalogResourceV1SchemaZ.parse(resource).sessions[0]!.agents[0]!.interactionEndpoint,
    ).toEqual(endpoint);
    const unknown = projectFleetCatalog(
      [session({ panes: [pane({ currentCommand: "claude" })] })],
      DAEMON,
      NOW_SEC,
    );
    expect(unknown.sessions[0]!.agents[0]!.interactionEndpoint).toBeNull();
  });

  it("is a valid, stamped, path-free resource", () => {
    const resource = projectFleetCatalog(
      [
        session({
          panes: [pane({ agentStateRaw: `working:${NOW_SEC}`, currentCommand: "claude" })],
        }),
      ],
      DAEMON,
      NOW_SEC,
    );
    expect(FleetCatalogResourceV1SchemaZ.safeParse(resource).success).toBe(true);
    expect(resource.version).toBe(1);
    expect(resource.daemon).toEqual(DAEMON);
    const wire = JSON.stringify(resource);
    // No pane id, absolute path, or raw tmux id crosses the wire.
    expect(wire).not.toContain("%1");
    expect(wire).not.toContain("/home/dev/project");
  });

  it("mints opaque ids and a basename-only project label", () => {
    const resource = projectFleetCatalog(
      [
        session({
          name: "alpha",
          cwd: "/Users/dev/work/my-project",
          panes: [pane({ agentStateRaw: `working:${NOW_SEC}`, currentCommand: "claude" })],
        }),
      ],
      DAEMON,
      NOW_SEC,
    );
    const [entry] = resource.sessions;
    expect(entry!.sessionId).toMatch(SESSION_ID);
    expect(entry!.projectLabel).toBe("my-project");
    expect(entry!.agents[0]!.agentId).toMatch(AGENT_ID);
  });

  it("passes appCreated through for registry-backed and adopted-only sessions", () => {
    const resource = projectFleetCatalog(
      [
        session({ name: "registered", appCreated: true }),
        session({ name: "adopted-only", appCreated: false }),
      ],
      DAEMON,
      NOW_SEC,
    );
    expect(resource.sessions.map((s) => [s.label, s.appCreated])).toEqual([
      ["registered", true],
      ["adopted-only", false],
    ]);
  });

  it("resolves a fresh authority stamp to its ground-truth status", () => {
    const resource = projectFleetCatalog(
      [
        session({
          panes: [
            pane({
              currentCommand: "node",
              agentStateRaw: `working:${NOW_SEC}`,
              agentDisplayNameRaw: "Backend agent",
            }),
          ],
        }),
      ],
      DAEMON,
      NOW_SEC,
    );
    const agent = resource.sessions[0]!.agents[0]!;
    expect(agent.activity).toBe("running");
    expect(agent.statusSource).toBe("authority");
    expect(agent.attention).toBe(false);
    expect(agent.name).toBe("Backend agent");
    expect(agent.harness).toBe("custom");
  });

  it("routes a blocked stamp to attention", () => {
    const resource = projectFleetCatalog(
      [
        session({
          panes: [pane({ currentCommand: "codex", agentStateRaw: `blocked:${NOW_SEC}` })],
        }),
      ],
      DAEMON,
      NOW_SEC,
    );
    const agent = resource.sessions[0]!.agents[0]!;
    expect(agent.activity).toBe("waiting");
    expect(agent.attention).toBe(true);
    expect(agent.harness).toBe("codex");
  });

  it("uses a durable hint when the immediate process name is version-shaped", () => {
    const resource = projectFleetCatalog(
      [
        session({
          panes: [
            pane({
              currentCommand: "2.1.219",
              agentStateRaw: `idle:${NOW_SEC}`,
              agentHintRaw: "claude",
            }),
          ],
        }),
      ],
      DAEMON,
      NOW_SEC,
    );

    expect(resource.sessions[0]!.agents[0]!.harness).toBe("claude-code");
  });

  it("settles a stale stamp and an unstamped agent pane to unknown WITHOUT scraping", () => {
    const resource = projectFleetCatalog(
      [
        session({
          name: "s",
          panes: [
            pane({
              runtimePaneId: "%1",
              currentCommand: "claude",
              agentStateRaw: `working:${NOW_SEC - 3600}`,
            }),
            pane({ runtimePaneId: "%2", currentCommand: "claude", agentStateRaw: null }),
          ],
        }),
      ],
      DAEMON,
      NOW_SEC,
    );
    const agents = resource.sessions[0]!.agents;
    expect(agents).toHaveLength(2);
    for (const agent of agents) {
      expect(agent.activity).toBe("disconnected");
      expect(agent.statusSource).toBe("unknown");
    }
  });

  it("excludes non-agent panes but still counts them", () => {
    const resource = projectFleetCatalog(
      [
        session({
          panes: [
            pane({ runtimePaneId: "%1", currentCommand: "zsh" }),
            pane({
              runtimePaneId: "%2",
              currentCommand: "claude",
              agentStateRaw: `working:${NOW_SEC}`,
            }),
          ],
        }),
      ],
      DAEMON,
      NOW_SEC,
    );
    expect(resource.sessions[0]!.paneCount).toBe(2);
    expect(resource.sessions[0]!.agents).toHaveLength(1);
  });

  it("sanitizes hostile session names and display names to control-free labels", () => {
    const resource = projectFleetCatalog(
      [
        session({
          name: "danger\u0007\u001b[31m",
          cwd: "/tmp/proj\u0007ect",
          panes: [
            pane({
              currentCommand: "claude",
              agentStateRaw: `working:${NOW_SEC}`,
              agentDisplayNameRaw: "evil\u001b[2Jname\u0007",
            }),
          ],
        }),
      ],
      DAEMON,
      NOW_SEC,
    );
    expect(FleetCatalogResourceV1SchemaZ.safeParse(resource).success).toBe(true);
    const entry = resource.sessions[0]!;
    const controlFree = (value: string): boolean =>
      [...value].every((ch) => ch.charCodeAt(0) >= 32 && ch.charCodeAt(0) !== 127);
    expect(controlFree(entry.label)).toBe(true);
    expect(controlFree(entry.projectLabel)).toBe(true);
    expect(entry.projectLabel).not.toContain("/");
    expect(controlFree(entry.agents[0]!.name)).toBe(true);
  });

  it("trims an oversized fleet to the session cap", () => {
    const sessions = Array.from({ length: FLEET_MAX_SESSIONS + 10 }, (_, i) =>
      session({ name: `s${i}` }),
    );
    const resource = projectFleetCatalog(sessions, DAEMON, NOW_SEC);
    expect(resource.sessions).toHaveLength(FLEET_MAX_SESSIONS);
    expect(FleetCatalogResourceV1SchemaZ.safeParse(resource).success).toBe(true);
  });

  it("clamps paneCount to its cap", () => {
    const many = Array.from({ length: FLEET_MAX_PANES_PER_SESSION + 50 }, (_, i) =>
      pane({ runtimePaneId: `%${i}`, currentCommand: "zsh" }),
    );
    const resource = projectFleetCatalog([session({ name: "huge", panes: many })], DAEMON, NOW_SEC);
    expect(resource.sessions[0]!.paneCount).toBe(FLEET_MAX_PANES_PER_SESSION);
    expect(FleetCatalogResourceV1SchemaZ.safeParse(resource).success).toBe(true);
  });

  it("holds the total-agent cap across sessions", () => {
    const agentPanes = Array.from({ length: 64 }, (_, i) =>
      pane({
        runtimePaneId: `%${i}`,
        currentCommand: "claude",
        agentStateRaw: `working:${NOW_SEC}`,
      }),
    );
    const sessions = Array.from({ length: 6 }, (_, i) =>
      session({ name: `s${i}`, panes: agentPanes }),
    );
    const resource = projectFleetCatalog(sessions, DAEMON, NOW_SEC);
    const total = resource.sessions.reduce((sum, s) => sum + s.agents.length, 0);
    expect(total).toBe(FLEET_MAX_TOTAL_AGENTS);
    expect(FleetCatalogResourceV1SchemaZ.safeParse(resource).success).toBe(true);
  });

  it("revisions ignore enumeration order but fence pane reincarnation", () => {
    const first = session({
      name: "alpha",
      panes: [
        pane({ runtimePaneId: "%2", semanticPaneId: "pane.two", incarnation: 20 }),
        pane({ runtimePaneId: "%1", semanticPaneId: "pane.one", incarnation: 10 }),
      ],
    });
    const second = session({
      name: "beta",
      panes: [pane({ runtimePaneId: "%3", semanticPaneId: null, incarnation: 30 })],
    });
    expect(fleetCatalogRevisionForFacts([first, second])).toBe(
      fleetCatalogRevisionForFacts([second, { ...first, panes: [...first.panes].reverse() }]),
    );
    expect(
      fleetCatalogRevisionForFacts([
        { ...first, panes: [{ ...first.panes[0]!, incarnation: 21 }, first.panes[1]!] },
        second,
      ]),
    ).not.toBe(fleetCatalogRevisionForFacts([first, second]));
  });

  it("degrades an empty fleet to a valid empty resource", () => {
    const resource = projectFleetCatalog([], DAEMON, NOW_SEC);
    expect(resource.sessions).toEqual([]);
    expect(FleetCatalogResourceV1SchemaZ.safeParse(resource).success).toBe(true);
  });
});

it("keeps teammate names and explicit aliases aligned with pane presentation", () => {
  const facts = pane({ currentCommand: "claude", title: "Architect", name: "claude" });
  const catalog = (p: FleetPaneFacts) =>
    projectFleetCatalog([session({ panes: [p] })], DAEMON, NOW_SEC).sessions[0]!.agents[0]!;
  expect(catalog(facts).name).toBe("Architect");
  const alias = catalog({
    ...facts,
    name: "Lead reviewer",
    nameSource: "manual",
    agentStateRaw: `working:${NOW_SEC}`,
    agentDisplayNameRaw: "Other",
  });
  expect(alias.name).toBe("Lead reviewer");
  expect(alias.agentId).toBe(catalog(facts).agentId);
});

it("uses the same team name for unopened sessions, including wrapped Claude executables", () => {
  const facts = [
    session({
      panes: [pane({ currentCommand: "2.1.285", title: "Working", teamMemberName: "researcher" })],
    }),
  ];
  const resource = projectFleetCatalog(facts, DAEMON, NOW_SEC);
  expect(resource.sessions[0]!.agents[0]!.name).toBe("researcher");
  expect(resource.sessions[0]!.agents[0]!.harness).toBe("claude-code");
});

it("includes explicitly grouped support terminals without inventing a Claude harness", () => {
  const team = { id: "team.1234567890123456", name: "Release crew", source: "manual" as const };
  const result = projectFleetCatalog([session({ panes: [pane({ team })] })], DAEMON, NOW_SEC);
  expect(result.sessions[0]!.agents[0]).toMatchObject({ team, harness: "custom" });
  expect(FleetCatalogResourceV1SchemaZ.safeParse(result).success).toBe(true);
});

describe("chat panes (#892)", () => {
  beforeEach(() => bindChatPane("chat_abc" as ChatId, process.pid));
  afterEach(() => unbindChatPane("chat_abc" as ChatId));
  const SEP = "|tmux-ide-fleet-field-v1|";
  const SENTINEL = "tmux-ide-fleet-v1";
  const optionFor = (pid: number, harness = "claude-code") =>
    JSON.stringify({ version: 1, pid, chatId: "chat_abc", harness });
  // tmux `qa` escapes the option as one argument.
  const quoted = (value: string) => `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
  const paneLine = (paneId: string, pid: number, chat: string | null, name = "", team = "") =>
    [
      "alpha",
      paneId,
      "",
      String(pid),
      "1",
      "node",
      "/work/alpha",
      `working:${NOW_SEC}`,
      "",
      "",
      "",
      "",
      quoted("tmux-ide chat"),
      quoted(name),
      "",
      team,
      ...(chat === null ? [] : [chat]),
      SENTINEL,
    ].join(SEP);
  const asked: string[][] = [];
  const fleet = (panes: string[]) =>
    readAdoptedFleet({ list: () => [] }, (args) => {
      asked.push(args);
      return args[0] === "list-sessions" ? "alpha\t1\n" : panes.join("\n");
    })!;

  it("reads @tmux_ide_chat in the fleet's pane list, after the team field", () => {
    fleet([]);
    const format = asked.find((args) => args[0] === "list-panes")!.at(-1)!;
    expect(format.split(SEP).slice(-3)).toEqual([
      "#{@tmux_ide_team}",
      "#{qa:@tmux_ide_chat}",
      SENTINEL,
    ]);
  });

  it("gives a live chat pane its badge, tied to the pane's own process", () => {
    const dead = 2 ** 31 - 2;
    const sessions = fleet([
      paneLine("%1", process.pid, quoted(optionFor(process.pid))),
      paneLine("%2", process.pid, quoted(optionFor(process.pid + 1))),
      paneLine("%3", dead, quoted(optionFor(dead))),
      paneLine("%4", process.pid, quoted(optionFor(process.pid, "codex"))),
      paneLine("%5", process.pid, ""),
      // An older reply without the field still lists the pane.
      paneLine("%6", process.pid, null),
    ]);
    expect(sessions[0]!.panes.map((p) => [p.runtimePaneId, p.chat ?? null])).toEqual([
      ["%1", { chatId: "chat_abc", harness: "claude-code" }],
      ["%2", null],
      ["%3", null],
      ["%4", null],
      ["%5", null],
      ["%6", null],
    ]);
  });

  it("ties the option to the line's own pane pid, not to the pid the option names", () => {
    // A chat bound to a live placeholder in another pane: this pane copies its
    // option, but its own #{pane_pid} is a different process.
    const foreign = process.ppid;
    bindChatPane("chat_foreign" as ChatId, foreign);
    try {
      const copied = JSON.stringify({
        version: 1,
        pid: foreign,
        chatId: "chat_foreign",
        harness: "claude-code",
      });
      const sessions = fleet([
        paneLine("%1", process.pid, quoted(copied)),
        paneLine("%2", foreign, quoted(copied)),
      ]);
      expect(sessions[0]!.panes.map((p) => [p.runtimePaneId, p.chat ?? null])).toEqual([
        ["%1", null],
        ["%2", { chatId: "chat_foreign", harness: "claude-code" }],
      ]);
    } finally {
      unbindChatPane("chat_foreign" as ChatId);
    }
  });

  it("still reads the team stamp before the chat field", () => {
    const team = manualPaneTeamStamp("Chat crew", process.pid);
    const sessions = fleet([
      paneLine("%1", process.pid, quoted(optionFor(process.pid)), "", team),
      paneLine("%2", process.pid, null, "", team),
    ]);
    expect(sessions[0]!.panes.map((p) => [p.team?.name, p.chat?.harness ?? null])).toEqual([
      ["Chat crew", "claude-code"],
      ["Chat crew", null],
    ]);
  });

  it("projects a chat pane's harness from its badge, not from its node command or name", () => {
    const sessions = fleet([
      paneLine("%1", process.pid, quoted(optionFor(process.pid)), "Session"),
      paneLine("%2", process.pid, quoted(optionFor(process.pid, "custom")), "claude"),
      // Without a badge, the name decides as it does today.
      paneLine("%3", process.pid, null, "claude"),
    ]);
    const agents = projectFleetCatalog(sessions, DAEMON, NOW_SEC).sessions[0]!.agents;
    expect(agents.map((agent) => agent.harness)).toEqual(["claude-code", "custom", "claude-code"]);
  });
});
