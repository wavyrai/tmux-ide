import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DaemonEventServerFrameSchemaZ,
  type DaemonEventServerFrame,
  type SavedMachineRegistry,
  type TmuxServerDescriptor,
  type TmuxServerScope,
} from "@tmux-ide/contracts";
import {
  _detachProjectRegistryListenerForTests,
  _pollFleetFactsObserverForTests,
  _pollServerFleetObserversForTests,
  _resetFleetPushForTests,
  _resetResourceEventJournalForTests,
  _setFleetCatalogPushCoalesceMsForTests,
  _setFleetFactsReadersForTests,
  _setSavedMachinesForTests,
  _stopFleetFactsObserverForTests,
  broadcastResourceChanged,
  handleWsEventsConnection,
  reconcileFleetServerObservers,
  setFleetPushSource,
} from "../../command-center/ws-events.ts";
import { _setTmuxRunner } from "../../command-center/discovery.ts";
import { FLEET_FACTS_POLL_MS } from "../../command-center/daemon-fleet-facts-observer.ts";
import {
  faviconDigest,
  negotiatePush,
  type FleetPushOwner,
  type FleetPushSource,
} from "../../command-center/fleet-push.ts";
import type { AgentStateReading } from "../../command-center/agent-status-watch.ts";

const daemonIdentity = {
  protocolVersion: 1,
  productVersion: "2.9.31",
  instanceId: "9bcf33b0-c837-4a94-b5e8-c0977f54464f",
  startedAt: "2026-12-15T00:00:00.000Z",
} as const;

const DEFAULT: TmuxServerScope = {
  serverId: `tmux-server.${"a".repeat(32)}`,
  generation: daemonIdentity.instanceId,
};
const SECOND: TmuxServerScope = {
  serverId: `tmux-server.${"b".repeat(32)}`,
  generation: "5d7b2c1e-0f3a-4b6c-8d9e-1a2b3c4d5e6f",
};

class ProtocolWebSocket extends EventEmitter {
  readyState = 1;
  readonly sent: string[] = [];
  send(data: string): void {
    this.sent.push(data);
  }
  receive(data: string): void {
    this.emit("message", data, false);
  }
  disconnect(): void {
    this.readyState = 3;
    this.emit("close");
  }
}

function frames(socket: ProtocolWebSocket): DaemonEventServerFrame[] {
  return socket.sent.map((value) => DaemonEventServerFrameSchemaZ.parse(JSON.parse(value)));
}

function ofType<T extends DaemonEventServerFrame["type"]>(socket: ProtocolWebSocket, type: T) {
  return frames(socket).filter(
    (frame): frame is Extract<DaemonEventServerFrame, { type: T }> => frame.type === type,
  );
}

const settle = async (rounds = 8) => {
  for (let i = 0; i < rounds; i++) await new Promise<void>((resolve) => setImmediate(resolve));
};
const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function liveId(seed: string): `live-session.${string}` {
  return `live-session.${seed.repeat(20).slice(0, 20)}`;
}

interface FakeSession {
  readonly sessionName: string;
  readonly liveSessionId: `live-session.${string}`;
  readonly paneCount?: number;
  readonly sessionPath?: string;
}

function fakeOwner(
  sessions: () => readonly FakeSession[],
  options: {
    readonly facts?: () => string;
    readonly shell?: (sessionName: string) => unknown;
  } = {},
): FleetPushOwner {
  return {
    catalog: async () =>
      sessions().map((session) => ({
        liveSessionId: session.liveSessionId,
        sessionName: session.sessionName,
        paneCount: session.paneCount ?? 1,
        windowCount: 1,
        largestWindowPaneCount: session.paneCount ?? 1,
        lastActivity: 1_765_000_000,
        sessionPath: session.sessionPath ?? `/private/${session.sessionName}`,
      })),
    workspaceRegistry: {
      list: () =>
        sessions().map((session) => ({
          name: session.sessionName,
          sessionName: session.sessionName,
        })),
      get: (name: string) => {
        const session = sessions().find((candidate) => candidate.sessionName === name);
        return session ? { name, sessionName: session.sessionName } : undefined;
      },
    },
    terminalInventoryRuntime: {
      discoverApplicationShellSession: async (sessionName: string) =>
        options.shell?.(sessionName) ?? null,
    },
    readFleetFacts: async () => options.facts?.() ?? "",
  } as unknown as FleetPushOwner;
}

function fakeSource(
  servers: () => readonly TmuxServerDescriptor[],
  owners: ReadonlyMap<string, FleetPushOwner>,
  options: {
    readonly favicon?: (
      path: string,
    ) => Promise<{ mime: "image/png"; data: string; size: number } | null>;
    readonly observe?: () => Promise<readonly TmuxServerDescriptor[]>;
    readonly defaultScope?: TmuxServerScope | null;
  } = {},
): FleetPushSource {
  const current = (scope: TmuxServerScope) => {
    const owner = owners.get(scope.serverId);
    const listed = servers().find((server) => server.serverId === scope.serverId);
    if (!owner || listed?.generation !== scope.generation) throw new Error("stale-generation");
    return owner;
  };
  return {
    owners: {
      observe: options.observe ?? (async () => servers()),
      list: servers,
      current,
      withOwner: async (scope, work) => work(current(scope)),
    },
    resolveSessionFavicon: options.favicon ?? (async () => null),
    defaultScope: () => (options.defaultScope === undefined ? DEFAULT : options.defaultScope),
  };
}

const online = (scope: TmuxServerScope, label: string): TmuxServerDescriptor => ({
  ...scope,
  label,
  state: "online",
});

function connect(
  push?: Parameters<typeof handleWsEventsConnection>[2] extends infer O
    ? O extends { push?: infer P }
      ? P
      : never
    : never,
) {
  const socket = new ProtocolWebSocket();
  opened.push(socket);
  handleWsEventsConnection(socket, daemonIdentity, {
    mode: "semantic",
    ownerAuthorized: true,
    ...(push ? { push } : {}),
  });
  return socket;
}

async function subscribeFleet(socket: ProtocolWebSocket): Promise<void> {
  socket.receive(
    JSON.stringify({
      type: "subscribe",
      sessions: [],
      interests: [{ resource: "fleet-catalog", workspaceName: null }],
      legacyEvents: false,
      interestRevision: 1,
    }),
  );
  await settle();
}

function changeCatalog(): number {
  return broadcastResourceChanged(
    { workspaceName: null, resource: "fleet-catalog" },
    daemonIdentity.instanceId,
  ).sequence;
}

let restoreTmux: (() => void) | null = null;
// A failed test never reaches its disconnects; close every socket after it.
const opened: ProtocolWebSocket[] = [];

// Readers that touch no tmux. Without them a fleet-catalog subscription's
// observer reads through the default readers on its first tick (500 ms), and
// with no private server configured those name the default server (#997).
let inertReads = 0;
const inertFleetFactsReaders = () => {
  inertReads = 0;
  _setFleetFactsReadersForTests({
    readSessions: async () => {
      inertReads++;
      return { sessions: [], adopted: [] };
    },
    readAgents: async () => new Map(),
  });
};

beforeEach(() => {
  restoreTmux = _setTmuxRunner(() => "");
  _setFleetCatalogPushCoalesceMsForTests(5);
  inertFleetFactsReaders();
});

afterEach(() => {
  for (const socket of opened.splice(0)) if (socket.readyState === 1) socket.disconnect();
  _resetFleetPushForTests();
  _setFleetFactsReadersForTests(null);
  _stopFleetFactsObserverForTests();
  _detachProjectRegistryListenerForTests();
  _resetResourceEventJournalForTests();
  restoreTmux?.();
  restoreTmux = null;
});

describe("push negotiation (#979)", () => {
  it("grants the known tokens, in order, only to a semantic owner socket", () => {
    const owner = { mode: "semantic", ownerAuthorized: true } as const;
    expect(negotiatePush("machines,agents,bogus,catalog,agents", owner)).toEqual([
      "catalog",
      "agents",
      "machines",
    ]);
    expect(negotiatePush(" catalog , agents ", owner)).toEqual(["catalog", "agents"]);
    expect(negotiatePush("bogus", owner)).toEqual([]);
    expect(negotiatePush(null, owner)).toEqual([]);
    expect(negotiatePush("catalog,agents,machines", { ...owner, ownerAuthorized: false })).toEqual(
      [],
    );
    expect(negotiatePush("catalog,agents,machines", { ...owner, mode: "legacy" })).toEqual([]);
  });
});

describe("fleet.catalog push (#979)", () => {
  const sessions: FakeSession[] = [{ sessionName: "work", liveSessionId: liveId("a") }];
  const servers = () => [online(DEFAULT, "Default")];

  it("sends the whole catalog after a coalesced global change, only to granted sockets", async () => {
    const observe = vi.fn(async () => servers());
    setFleetPushSource(
      fakeSource(servers, new Map([[DEFAULT.serverId, fakeOwner(() => sessions)]]), {
        observe,
        favicon: async () => ({ mime: "image/png", data: "iVBORw0K", size: 6 }),
      }),
    );
    const granted = connect(["catalog"]);
    const plain = connect();
    const first = changeCatalog();
    changeCatalog();
    const last = changeCatalog();
    await wait(30);
    await settle();
    const pushed = ofType(granted, "fleet.catalog");
    expect(pushed).toHaveLength(1);
    expect(observe).toHaveBeenCalledTimes(1);
    expect(pushed[0]!.readStart).toBe(last);
    expect(first).toBeLessThan(last);
    expect(pushed[0]!.catalog).toEqual({
      servers: [online(DEFAULT, "Default")],
      sessions: [
        {
          server: DEFAULT,
          sessions: [
            {
              liveSessionId: liveId("a"),
              sessionName: "work",
              workspaceName: "work",
              paneCount: 1,
              windowCount: 1,
              largestWindowPaneCount: 1,
              lastActivity: 1_765_000_000,
              faviconDigest: faviconDigest({ mime: "image/png", data: "iVBORw0K" }),
            },
          ],
        },
      ],
    });
    expect(faviconDigest({ mime: "image/png", data: "iVBORw0K" })).toMatch(/^[0-9a-f]{16}$/u);
    expect(ofType(plain, "fleet.catalog")).toHaveLength(0);
    // Without the grant the frames are today's.
    expect(plain.sent.every((raw) => !raw.includes("fleet.catalog"))).toBe(true);
    granted.disconnect();
    plain.disconnect();
  });

  it("takes readStart before the read, then reads again for a change made during it", async () => {
    let release!: () => void;
    let reads = 0;
    const observe = vi.fn(async () => {
      reads += 1;
      if (reads === 1) await new Promise<void>((resolve) => (release = resolve));
      return servers();
    });
    setFleetPushSource(
      fakeSource(servers, new Map([[DEFAULT.serverId, fakeOwner(() => sessions)]]), { observe }),
    );
    const granted = connect(["catalog"]);
    const before = changeCatalog();
    await wait(20);
    expect(reads).toBe(1);
    const during = changeCatalog();
    release();
    await wait(30);
    await settle();
    const pushed = ofType(granted, "fleet.catalog");
    expect(pushed.map((frame) => frame.readStart)).toEqual([before, during]);
    granted.disconnect();
  });

  it("sends catalog: null when the frame would pass 64 KiB or the read fails", async () => {
    const many: FakeSession[] = Array.from({ length: 400 }, (_, index) => ({
      sessionName: `session-with-a-long-name-${String(index).padStart(4, "0")}`,
      liveSessionId: `live-session.${index.toString(16).padStart(20, "0")}`,
    }));
    let fail = false;
    setFleetPushSource(
      fakeSource(servers, new Map([[DEFAULT.serverId, fakeOwner(() => many)]]), {
        observe: async () => {
          if (fail) throw new Error("tmux down");
          return servers();
        },
      }),
    );
    const granted = connect(["catalog"]);
    changeCatalog();
    await wait(30);
    await settle();
    expect(ofType(granted, "fleet.catalog").at(-1)!.catalog).toBeNull();
    fail = true;
    changeCatalog();
    await wait(30);
    await settle();
    expect(ofType(granted, "fleet.catalog")).toHaveLength(2);
    expect(ofType(granted, "fleet.catalog").at(-1)!.catalog).toBeNull();
    granted.disconnect();
  });

  it("fits a catalog just under 64 KiB", async () => {
    const some: FakeSession[] = Array.from({ length: 150 }, (_, index) => ({
      sessionName: `s-${index}`,
      liveSessionId: `live-session.${index.toString(16).padStart(20, "0")}`,
    }));
    setFleetPushSource(fakeSource(servers, new Map([[DEFAULT.serverId, fakeOwner(() => some)]])));
    const granted = connect(["catalog"]);
    changeCatalog();
    await wait(30);
    await settle();
    const frame = ofType(granted, "fleet.catalog").at(-1)!;
    expect(frame.catalog?.sessions[0]?.sessions).toHaveLength(150);
    expect(Buffer.byteLength(JSON.stringify(frame))).toBeLessThanOrEqual(64 * 1024);
    granted.disconnect();
  });
});

const NOW = Math.floor(Date.now() / 1000);
function agentShell(sessionName: string, state: string) {
  return {
    name: sessionName,
    runtimeSessionId: "$4",
    dir: "/private/project",
    catalogIssue: "missing-semantic-stamp" as const,
    panes: [
      {
        runtimePaneId: "%12",
        semanticPaneId: "pane.claude",
        index: 0,
        title: "claude",
        currentCommand: "claude",
        active: true,
        windowPaneCount: 1,
        role: null,
        name: null,
        type: null,
        agentStateRaw: `${state}:${NOW}`,
        agentScrapeState: null,
      },
    ],
  };
}

function agentReading(state: string): AgentStateReading {
  return new Map([
    [
      "work",
      new Map([["%12", { paneStamp: "pane.claude", state: `${state}:1`, command: "claude" }]]),
    ],
  ]);
}

describe("agents.changed push (#979)", () => {
  const sessions: FakeSession[] = [{ sessionName: "work", liveSessionId: liveId("a") }];
  const servers = () => [online(DEFAULT, "Default")];

  it("pushes the session's agents and masks the agent-caused fleet-catalog change", async () => {
    let state = "idle";
    _setFleetFactsReadersForTests({
      readSessions: async () => ({ sessions: ["work"], adopted: [] }),
      readAgents: async () => agentReading(state),
    });
    setFleetPushSource(
      fakeSource(
        servers,
        new Map([
          [DEFAULT.serverId, fakeOwner(() => sessions, { shell: () => agentShell("work", state) })],
        ]),
      ),
    );
    const granted = connect(["agents"]);
    const plain = connect();
    await subscribeFleet(granted);
    await subscribeFleet(plain);
    granted.sent.length = 0;
    plain.sent.length = 0;
    state = "working";
    await _pollFleetFactsObserverForTests();
    await settle(20);
    const plainChange = ofType(plain, "resource.changed").find(
      (frame) => frame.resource === "fleet-catalog",
    );
    expect(plainChange).toBeDefined();
    expect(
      ofType(granted, "resource.changed").filter((frame) => frame.resource === "fleet-catalog"),
    ).toEqual([]);
    expect(ofType(granted, "resource.observed").map((frame) => frame.sequence)).toContain(
      plainChange!.sequence,
    );
    const pushed = ofType(granted, "agents.changed");
    expect(pushed).toHaveLength(1);
    expect(pushed[0]).toMatchObject({
      server: DEFAULT,
      liveSessionId: liveId("a"),
      workspaceName: "work",
    });
    expect(pushed[0]!.readStart).toBeGreaterThanOrEqual(plainChange!.sequence);
    expect(pushed[0]!.observation?.agents).toEqual([
      expect.objectContaining({
        harness: "claude-code",
        activity: "running",
        windowResourceId: null,
        nativeIdentity: null,
        interactionEndpoint: null,
      }),
    ]);
    expect(ofType(plain, "agents.changed")).toHaveLength(0);

    // Replay masks the same sequence for a granted socket.
    const replayed = connect(["agents"]);
    replayed.receive(
      JSON.stringify({
        type: "subscribe",
        sessions: [],
        interests: [{ resource: "fleet-catalog", workspaceName: null }],
        legacyEvents: false,
        afterSequence: plainChange!.sequence - 1,
      }),
    );
    await settle();
    expect(
      ofType(replayed, "resource.observed").some(
        (frame) => frame.sequence === plainChange!.sequence,
      ),
    ).toBe(true);
    expect(
      ofType(replayed, "resource.changed").some(
        (frame) => frame.sequence === plainChange!.sequence,
      ),
    ).toBe(false);
    granted.disconnect();
    plain.disconnect();
    replayed.disconnect();
  });

  it("a subscription that outlives the first observer tick reads no tmux (#997)", async () => {
    setFleetPushSource(
      fakeSource(servers, new Map([[DEFAULT.serverId, fakeOwner(() => sessions)]])),
    );
    const socket = connect(["agents"]);
    await subscribeFleet(socket);
    await wait(FLEET_FACTS_POLL_MS + 200);
    // The tick ran, and through the inert readers: the tmux guard sees nothing.
    expect(inertReads).toBeGreaterThan(0);
    socket.disconnect();
  });

  it("does not mask a fleet-catalog change that no agent caused", async () => {
    setFleetPushSource(
      fakeSource(servers, new Map([[DEFAULT.serverId, fakeOwner(() => sessions)]])),
    );
    const granted = connect(["agents"]);
    await subscribeFleet(granted);
    const sequence = changeCatalog();
    expect(ofType(granted, "resource.changed").some((frame) => frame.sequence === sequence)).toBe(
      true,
    );
    granted.disconnect();
  });

  it("sends observation: null when the shell read fails", async () => {
    let state = "idle";
    _setFleetFactsReadersForTests({
      readSessions: async () => ({ sessions: ["work"], adopted: [] }),
      readAgents: async () => agentReading(state),
    });
    setFleetPushSource(
      fakeSource(
        servers,
        new Map([
          [
            DEFAULT.serverId,
            fakeOwner(() => sessions, {
              shell: () => {
                throw new Error("tmux read failed");
              },
            }),
          ],
        ]),
      ),
    );
    const granted = connect(["agents"]);
    await subscribeFleet(granted);
    state = "working";
    await _pollFleetFactsObserverForTests();
    await settle(20);
    expect(ofType(granted, "agents.changed")).toEqual([
      expect.objectContaining({ workspaceName: "work", observation: null }),
    ]);
    granted.disconnect();
  });

  it("sends an unmasked fleet-catalog change when the session read fails", async () => {
    let state = "idle";
    let failing = false;
    _setFleetFactsReadersForTests({
      readSessions: async () => ({ sessions: ["work"], adopted: [] }),
      readAgents: async () => agentReading(state),
    });
    const owner = fakeOwner(() => sessions, { shell: () => agentShell("work", state) });
    const catalog = owner.catalog.bind(owner);
    owner.catalog = async () => {
      if (failing) throw new Error("tmux read timed out");
      return catalog();
    };
    setFleetPushSource(fakeSource(servers, new Map([[DEFAULT.serverId, owner]])));
    const granted = connect(["agents"]);
    await subscribeFleet(granted);
    granted.sent.length = 0;
    failing = true;
    state = "working";
    await _pollFleetFactsObserverForTests();
    await settle(20);
    const fleetChanges = ofType(granted, "resource.changed").filter(
      (frame) => frame.resource === "fleet-catalog",
    );
    // The app must hear something it re-reads on, not only resource.observed.
    expect(ofType(granted, "agents.changed").length + fleetChanges.length).toBeGreaterThan(0);
    expect(fleetChanges).toHaveLength(1);
    expect(ofType(granted, "resource.observed").length).toBeGreaterThan(0);
    granted.disconnect();
  });

  it("drops an agent push read across a daemon generation change", async () => {
    let state = "idle";
    let release!: () => void;
    let blocking = false;
    _setFleetFactsReadersForTests({
      readSessions: async () => ({ sessions: ["work"], adopted: [] }),
      readAgents: async () => agentReading(state),
    });
    const owner = fakeOwner(() => sessions, { shell: () => agentShell("work", state) });
    const catalog = owner.catalog.bind(owner);
    owner.catalog = async () => {
      if (blocking) await new Promise<void>((resolve) => (release = resolve));
      return catalog();
    };
    setFleetPushSource(fakeSource(servers, new Map([[DEFAULT.serverId, owner]])));
    const granted = connect(["agents"]);
    await subscribeFleet(granted);
    blocking = true;
    state = "working";
    await _pollFleetFactsObserverForTests();
    await settle();
    broadcastResourceChanged(
      { workspaceName: null, resource: "fleet-catalog" },
      "0d6e2f4a-1b3c-4d5e-8f7a-9b0c1d2e3f4a",
    );
    granted.sent.length = 0;
    blocking = false;
    release();
    await settle(20);
    expect(ofType(granted, "agents.changed")).toEqual([]);
    granted.disconnect();
  });

  it("does not mask an agent flip when the daemon's own server is not adopted", async () => {
    let state = "idle";
    _setFleetFactsReadersForTests({
      readSessions: async () => ({ sessions: ["work"], adopted: [] }),
      readAgents: async () => agentReading(state),
    });
    setFleetPushSource(
      fakeSource(servers, new Map([[DEFAULT.serverId, fakeOwner(() => sessions)]]), {
        defaultScope: null,
      }),
    );
    const granted = connect(["agents"]);
    await subscribeFleet(granted);
    granted.sent.length = 0;
    state = "working";
    await _pollFleetFactsObserverForTests();
    await settle(20);
    expect(
      ofType(granted, "resource.changed").filter((frame) => frame.resource === "fleet-catalog"),
    ).toHaveLength(1);
    expect(ofType(granted, "resource.observed")).toEqual([]);
    granted.disconnect();
  });
});

describe("machines.registry push (#979)", () => {
  const registry = (label: string): SavedMachineRegistry => ({
    version: 1,
    machines: [
      {
        id: "8e2f6a3b-4c5d-4e6f-8a7b-9c0d1e2f3a4b",
        label,
        sshTarget: "studio.local",
        enabled: true,
      },
    ],
  });

  it("sends the registry after hello and on each change, only with the grant", async () => {
    let changed: (value: SavedMachineRegistry) => void = () => undefined;
    const stop = vi.fn();
    _setSavedMachinesForTests({
      read: () => registry("Studio"),
      watch: (onChange) => {
        changed = onChange;
        return stop;
      },
    });
    const granted = connect(["machines"]);
    const plain = connect(["catalog"]);
    const kinds = frames(granted).map((frame) => frame.type);
    expect(kinds.slice(0, 2)).toEqual(["hello", "machines.registry"]);
    expect(ofType(granted, "machines.registry")[0]!.registry).toEqual(registry("Studio"));
    changed(registry("Studio"));
    expect(ofType(granted, "machines.registry")).toHaveLength(1);
    changed(registry("Workshop"));
    expect(
      ofType(granted, "machines.registry").map((frame) => frame.registry.machines[0]!.label),
    ).toEqual(["Studio", "Workshop"]);
    expect(ofType(plain, "machines.registry")).toHaveLength(0);
    granted.disconnect();
    expect(stop).toHaveBeenCalled();
    plain.disconnect();
  });
});

describe("one fleet observer per registered server (#979)", () => {
  it("emits a fleet-catalog change and agents.changed for a second server", async () => {
    let secondSessions: FakeSession[] = [{ sessionName: "same", liveSessionId: liveId("b") }];
    let agentState = "idle:1";
    let slow = false;
    const facts = () => {
      if (slow) throw Object.assign(new Error("ETIMEDOUT"), { code: "ETIMEDOUT" });
      return secondSessions
        .map((session) =>
          [
            session.sessionName,
            "0",
            String(process.pid),
            "$0",
            "100",
            "@1",
            "%1",
            "1",
            "1",
            "pane.claude",
            "window.a",
            agentState,
            "claude",
          ].join("\t"),
        )
        .join("\n");
    };
    const servers = () => [online(DEFAULT, "Default"), online(SECOND, "Second")];
    _setFleetFactsReadersForTests({
      readSessions: async () => ({ sessions: [], adopted: [] }),
      readAgents: async () => new Map(),
    });
    setFleetPushSource(
      fakeSource(
        servers,
        new Map([
          [DEFAULT.serverId, fakeOwner(() => [])],
          [
            SECOND.serverId,
            fakeOwner(() => secondSessions, {
              facts,
              shell: (name) => agentShell(name, agentState.split(":")[0]!),
            }),
          ],
        ]),
      ),
    );
    const socket = connect(["catalog", "agents"]);
    await subscribeFleet(socket);
    expect(await _pollServerFleetObserversForTests()).toEqual([SECOND]);
    socket.sent.length = 0;
    secondSessions = [...secondSessions, { sessionName: "extra", liveSessionId: liveId("c") }];
    await _pollServerFleetObserversForTests();
    await settle();
    expect(
      ofType(socket, "resource.changed").filter((frame) => frame.resource === "fleet-catalog"),
    ).toHaveLength(1);
    await wait(30);
    await settle();
    const catalog = ofType(socket, "fleet.catalog").at(-1)!.catalog!;
    expect(
      catalog.sessions
        .find((group) => group.server.serverId === SECOND.serverId)
        ?.sessions.map((row) => row.sessionName),
    ).toEqual(["same", "extra"]);
    socket.sent.length = 0;
    agentState = "working:2";
    await _pollServerFleetObserversForTests();
    await settle(20);
    expect(ofType(socket, "agents.changed")).toEqual(
      expect.arrayContaining([expect.objectContaining({ server: SECOND, workspaceName: "same" })]),
    );
    // No catalog read for an agent flip on a socket that also gets agents.
    await wait(30);
    expect(ofType(socket, "fleet.catalog")).toHaveLength(0);
    // A slow server has not lost its sessions (#1085).
    socket.sent.length = 0;
    slow = true;
    await _pollServerFleetObserversForTests();
    await settle(20);
    expect(ofType(socket, "resource.changed")).toHaveLength(0);
    socket.disconnect();
  });

  it("skips the daemon's own server and follows registration changes", async () => {
    let servers = [online(DEFAULT, "Default")];
    setFleetPushSource(
      fakeSource(
        () => servers,
        new Map([
          [DEFAULT.serverId, fakeOwner(() => [])],
          [SECOND.serverId, fakeOwner(() => [])],
        ]),
      ),
    );
    _setFleetFactsReadersForTests({
      readSessions: async () => ({ sessions: [], adopted: [] }),
      readAgents: async () => new Map(),
    });
    const socket = connect();
    await subscribeFleet(socket);
    expect(await _pollServerFleetObserversForTests()).toEqual([]);
    servers = [...servers, online(SECOND, "Second")];
    reconcileFleetServerObservers();
    expect(await _pollServerFleetObserversForTests()).toEqual([SECOND]);
    socket.disconnect();
    expect(await _pollServerFleetObserversForTests()).toEqual([]);
  });

  it("replaces an observer whose server came back with a new generation", async () => {
    let servers = [online(DEFAULT, "Default"), online(SECOND, "Second")];
    const owners = new Map([
      [DEFAULT.serverId, fakeOwner(() => [])],
      [SECOND.serverId, fakeOwner(() => [])],
    ]);
    setFleetPushSource(fakeSource(() => servers, owners));
    _setFleetFactsReadersForTests({
      readSessions: async () => ({ sessions: [], adopted: [] }),
      readAgents: async () => new Map(),
    });
    const socket = connect();
    await subscribeFleet(socket);
    expect(await _pollServerFleetObserversForTests()).toEqual([SECOND]);
    // The owners always retire a generation before the next one (offline in
    // between); this pins the pool even if both land in one reconcile.
    const replaced = { ...SECOND, generation: "7c1d2e3f-4a5b-4c6d-8e7f-9a0b1c2d3e4f" };
    servers = [online(DEFAULT, "Default"), online(replaced, "Second")];
    reconcileFleetServerObservers();
    expect(await _pollServerFleetObserversForTests()).toEqual([replaced]);
    socket.disconnect();
  });
});
