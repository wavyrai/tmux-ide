import { describe, expect, it } from "vitest";
import type { FleetSnapshot } from "../tui/chrome/snapshot.ts";
import { IdeError } from "../lib/errors.ts";
import type { ServerFeatures } from "../lib/tmux-server-features.ts";
import { retryCommand } from "../restore-marks.ts";
import type { EndingPane } from "./plan.ts";
import {
  NO_ANSWER,
  finishUpgrade,
  upgradeServer,
  type RestoreCounts,
  type ServerFacts,
  type UpgradeIo,
  type UpgradeOptions,
  type WorkerState,
} from "./run.ts";

const NOW = 1_800_000_000;
const SOCKET = "/tmp/tmux-1000/default";
const BUNDLED = "/opt/tmux-ide/tmux";
const STOCK = "/opt/homebrew/bin/tmux";

function snapshot(agentState: string | null = `idle:${NOW}`): FleetSnapshot {
  return {
    version: 1,
    savedAt: "2026-11-10T09:00:00.000Z",
    sessions: [
      {
        name: "api",
        cwd: "/work/api",
        adopted: true,
        windows: [
          {
            index: 0,
            name: "code",
            active: true,
            layout: "abcd,80x24,0,0{40x24,0,0,1,39x24,41,0,2}",
            panes: [
              {
                index: 0,
                cwd: "/work/api",
                command: null,
                agent: "claude",
                agentSessionId: "abc-123",
                agentState,
                title: "claude",
              },
              {
                index: 1,
                cwd: "/work/api",
                command: null,
                agent: null,
                agentSessionId: null,
                agentState: null,
                title: "zsh",
              },
            ],
          },
        ],
      },
    ],
  };
}

const LISTING = ["api\t0\t0", "api\t0\t1"];

interface Fake {
  io: UpgradeIo;
  calls: string[];
  printed: string[];
  /** What had been printed when the kill ran. */
  printedAtKill: string[];
  set(patch: Partial<FakeState>): void;
}

interface FakeState {
  features: ServerFeatures[];
  bundled: { executable: string; version: string } | null;
  configured: string | undefined;
  scratch: ServerFeatures;
  listings: string[][];
  snapshots: FleetSnapshot[];
  saveFails: boolean;
  loadReturnsNull: boolean;
  inside: boolean;
  answer: boolean;
  killFails: boolean;
  gone: boolean;
  ended: boolean;
  restoreFailsWith: string | null;
  /** identify() answers from this queue first, then the default server. */
  identities: (ServerFacts | null)[];
  ending: EndingPane[];
  self: string | null;
  /** What the trial runs miss, one entry per run. */
  rehearsals: string[][];
  /** What restore() answers, one entry per call; then everything came back. */
  restores: RestoreCounts[];
  /** What the running server's settings would do to a new one. */
  faults: string[];
  /** The worker never writes a result. */
  workerSilent: boolean;
}

const DEFAULT_FACTS: ServerFacts = {
  socketPath: SOCKET,
  pid: 4242,
  startTime: 1_700_000_000,
  version: "3.5a",
  executable: STOCK,
};

function fake(): Fake {
  const calls: string[] = [];
  const ended: boolean[] = [];
  const printed: string[] = [];
  const state: FakeState = {
    features: ["stock", "full"],
    bundled: { executable: BUNDLED, version: "3.7c" },
    configured: undefined,
    scratch: "full",
    listings: [LISTING, LISTING, LISTING],
    snapshots: [snapshot()],
    saveFails: false,
    loadReturnsNull: false,
    inside: false,
    answer: true,
    killFails: false,
    gone: true,
    ended: true,
    restoreFailsWith: null,
    identities: [],
    ending: [],
    self: null,
    workerSilent: false,
    rehearsals: [],
    restores: [],
    faults: [],
  };
  let work: WorkerState | null = null;
  const printedAtKill: string[] = [];
  let saved: FleetSnapshot | null = null;
  // Between the kill and a restore that starts a server, nothing answers.
  let down = false;
  const io: UpgradeIo = {
    host: () => "spark-04ad",
    bundled: () => state.bundled,
    configuredBinary: () => state.configured,
    identify: (client) => {
      calls.push(`identify ${client}`);
      return state.identities.length ? state.identities.shift()! : DEFAULT_FACTS;
    },
    endingPanes: () => state.ending,
    shellWork: () => new Map(),
    ownPane: () => state.self,
    features: (client, socket) => {
      calls.push(`features ${client} ${socket}`);
      return state.features.shift() ?? "unknown";
    },
    scratchFeatures: async (client) => {
      calls.push(`scratch ${client}`);
      return state.scratch;
    },
    configFaults: () => state.faults,
    lock: (socket) => {
      calls.push(`lock ${socket}`);
      return {
        share: (pid) => void calls.push(`share ${pid}`),
        release: () => void calls.push("release"),
      };
    },
    listPanes: (client, socket) => {
      calls.push(`list ${client} ${socket}`);
      if (down) throw new Error("no server running");
      return state.listings.shift() ?? LISTING;
    },
    collect: (client, socket) => {
      calls.push(`collect ${client} ${socket}`);
      return state.snapshots.length > 1 ? state.snapshots.shift()! : state.snapshots[0]!;
    },
    saveSnapshot: (value) => {
      calls.push("save");
      if (state.saveFails) throw new Error("EACCES: permission denied");
      saved = value;
      return "/home/u/.tmux-ide/upgrades/t/snapshot.json";
    },
    loadSnapshot: (path) => {
      calls.push(`load ${path}`);
      return state.loadReturnsNull ? null : saved;
    },
    insideTarget: () => state.inside,
    confirm: async () => {
      calls.push("confirm");
      return state.answer;
    },
    startWorker: (state_) => {
      calls.push(`worker ${state_.snapshotPath}`);
      work = state_;
      return { log: "/home/u/.tmux-ide/upgrades/t/log", resultPath: "/r.json", pid: 1 };
    },
    // The worker runs in-process here: the same steps the detached one runs.
    waitForWorker: async () => (state.workerSilent ? null : finishUpgrade(io, work!)),
    kill: (client, server) => {
      calls.push(`kill ${client} ${server.pid}`);
      printedAtKill.push(...printed);
      if (state.killFails) throw new Error("kill refused");
      down = true;
    },
    serverGone: () => {
      calls.push("gone?");
      return state.gone;
    },
    processEnded: () => state.ended,
    rehearse: async ({ client }) => {
      calls.push(`rehearse ${client}`);
      return state.rehearsals.shift() ?? [];
    },
    restore: async ({ client, socket, snapshotPath, resumeAgents, userConfig, serverEnded }) => {
      ended.push(serverEnded);
      calls.push(
        `restore ${client} ${socket} ${snapshotPath} resume=${resumeAgents}${userConfig ? "" : " without config"}`,
      );
      if (state.restoreFailsWith && client === BUNDLED) throw new Error(state.restoreFailsWith);
      down = false;
      return state.restores.shift() ?? { restored: ["api"], failed: [], problems: [] };
    },
    print: (text) => {
      printed.push(text);
    },
    nowSec: () => NOW,
  };
  return { io, ended, calls, printed, printedAtKill, set: (patch) => Object.assign(state, patch) };
}

const ASK: UpgradeOptions = {
  yes: false,
  endRunningAgents: false,
  json: false,
  dryRun: false,
  resumeAgents: true,
};
const YES: UpgradeOptions = { ...ASK, yes: true };

const killed = (calls: string[]) => calls.some((call) => call.startsWith("kill"));

describe("upgradeServer", () => {
  it("stops at once when the server already has every feature", async () => {
    const f = fake();
    f.set({ features: ["full"] });
    const result = await upgradeServer(f.io, YES);
    expect(result.status).toBe("already-full");
    expect(f.calls.some((call) => call.startsWith("collect"))).toBe(false);
    expect(killed(f.calls)).toBe(false);
  });

  it("refuses without a bundled tmux, or when TMUX_IDE_TMUX_BIN names another binary", async () => {
    const none = fake();
    none.set({ bundled: null });
    await expect(upgradeServer(none.io, YES)).rejects.toThrow(/bundled tmux/);
    expect(killed(none.calls)).toBe(false);
    const other = fake();
    other.set({ configured: STOCK });
    await expect(upgradeServer(other.io, YES)).rejects.toThrow(/TMUX_IDE_TMUX_BIN/);
    expect(killed(other.calls)).toBe(false);
  });

  it("refuses when a scratch server from the bundle is not full", async () => {
    const f = fake();
    f.set({ scratch: "partial" });
    await expect(upgradeServer(f.io, YES)).rejects.toThrow(/scratch server/);
    expect(killed(f.calls)).toBe(false);
  });

  it("kills nothing when the snapshot can't be written or read back", async () => {
    const write = fake();
    write.set({ saveFails: true });
    await expect(upgradeServer(write.io, YES)).rejects.toThrow(/Nothing was stopped/);
    expect(killed(write.calls)).toBe(false);
    const read = fake();
    read.set({ loadReturnsNull: true });
    await expect(upgradeServer(read.io, YES)).rejects.toThrow(/could not be read back/);
    expect(killed(read.calls)).toBe(false);
  });

  it("kills nothing when the snapshot misses a session", async () => {
    const f = fake();
    f.set({ listings: [[...LISTING, "web\t0\t0"]] });
    await expect(upgradeServer(f.io, YES)).rejects.toThrow(/session web is not in the snapshot/);
    expect(killed(f.calls)).toBe(false);
  });

  it("previews under --dry-run without asking or killing", async () => {
    const f = fake();
    const result = await upgradeServer(f.io, { ...YES, dryRun: true });
    expect(result.status).toBe("preview");
    expect(result.plan?.server.host).toBe("spark-04ad");
    expect(f.calls).not.toContain("confirm");
    expect(killed(f.calls)).toBe(false);
  });

  it("does nothing when the user answers No", async () => {
    const f = fake();
    f.set({ answer: false });
    const result = await upgradeServer(f.io, ASK);
    expect(result.status).toBe("declined");
    expect(f.printed[0]).toMatch(
      /^This ends 1 session and 1 agent on spark-04ad \(\/tmp\/tmux-1000\/default\)\./,
    );
    expect(killed(f.calls)).toBe(false);
  });

  it("refuses --yes alone while an agent is mid-turn", async () => {
    const f = fake();
    f.set({ snapshots: [snapshot(`working:${NOW}`)] });
    const result = await upgradeServer(f.io, YES);
    expect(result.status).toBe("refused");
    expect(result.message).toMatch(/--end-running-agents/);
    expect(killed(f.calls)).toBe(false);
    const g = fake();
    g.set({ snapshots: [snapshot(`working:${NOW}`)] });
    expect((await upgradeServer(g.io, { ...YES, endRunningAgents: true })).status).toBe("upgraded");
  });

  it("snapshots, checks again, kills the exact server, restores on the bundle and verifies", async () => {
    const f = fake();
    const result = await upgradeServer(f.io, ASK);
    expect(result.status).toBe("upgraded");
    expect(f.calls).toEqual([
      `identify ${BUNDLED}`,
      `features ${BUNDLED} ${SOCKET}`,
      `scratch ${BUNDLED}`,
      `lock ${SOCKET}`,
      `collect ${BUNDLED} ${SOCKET}`,
      "save",
      "load /home/u/.tmux-ide/upgrades/t/snapshot.json",
      `list ${BUNDLED} ${SOCKET}`,
      `rehearse ${BUNDLED}`,
      "confirm",
      // What runs now is what is restored, not what ran before the question.
      `collect ${BUNDLED} ${SOCKET}`,
      "save",
      "load /home/u/.tmux-ide/upgrades/t/snapshot.json",
      `list ${BUNDLED} ${SOCKET}`,
      "worker /home/u/.tmux-ide/upgrades/t/snapshot.json",
      "share 1",
      // The worker: the same server, a trial run, the snapshot still covers it, then the kill.
      `identify ${BUNDLED}`,
      `rehearse ${BUNDLED}`,
      "load /home/u/.tmux-ide/upgrades/t/snapshot.json",
      `list ${BUNDLED} ${SOCKET}`,
      `kill ${BUNDLED} 4242`,
      "gone?",
      `restore ${BUNDLED} ${SOCKET} /home/u/.tmux-ide/upgrades/t/snapshot.json resume=true`,
      `list ${BUNDLED} ${SOCKET}`,
      `features ${BUNDLED} ${SOCKET}`,
      "release",
    ]);
    expect(f.printed.at(-1)).toMatch(/bundled tmux: full features/);
  });

  it("takes a new snapshot and asks again when the server changed after the prompt", async () => {
    const f = fake();
    const grown = snapshot();
    grown.sessions.push({
      name: "web",
      cwd: "/work/web",
      adopted: false,
      windows: [
        {
          index: 0,
          name: "zsh",
          active: true,
          layout: "aa,80x24,0,0,9",
          panes: [{ ...grown.sessions[0]!.windows[0]!.panes[1]! }],
        },
      ],
    });
    const after = [...LISTING, "web\t0\t0"];
    f.set({
      snapshots: [snapshot(), grown],
      listings: [LISTING, after, after, after, after, after],
      restores: [{ restored: ["api", "web"], failed: [], problems: [] }],
    });
    const result = await upgradeServer(f.io, ASK);
    expect(result.status).toBe("upgraded");
    expect(f.calls.filter((call) => call === "confirm")).toHaveLength(2);
    // Before each question, and after the answer that held.
    expect(f.calls.filter((call) => call === "save")).toHaveLength(3);
    expect(f.printed.join("\n")).toMatch(
      /changed since the snapshot: session web with 1 window, 1 pane\./,
    );
  });

  it("stops before restore when the kill fails or the server stays", async () => {
    const f = fake();
    f.set({ killFails: true });
    const result = await upgradeServer(f.io, YES);
    expect(result.status).toBe("failed");
    expect(result.message).toMatch(/still running/);
    expect(f.calls.some((call) => call.startsWith("restore"))).toBe(false);
    const g = fake();
    g.set({ gone: false });
    expect((await upgradeServer(g.io, YES)).status).toBe("failed");
    expect(g.calls.some((call) => call.startsWith("restore"))).toBe(false);
  });

  it("falls back to the old binary when the bundled server won't start", async () => {
    const f = fake();
    f.set({ restoreFailsWith: "server exited unexpectedly" });
    const result = await upgradeServer(f.io, YES);
    expect(result.status).toBe("failed");
    expect(result.message).toMatch(/restored on \/opt\/homebrew\/bin\/tmux instead/);
    expect(f.calls.filter((call) => call.startsWith("restore"))).toEqual([
      `restore ${BUNDLED} ${SOCKET} /home/u/.tmux-ide/upgrades/t/snapshot.json resume=true`,
      `restore ${BUNDLED} ${SOCKET} /home/u/.tmux-ide/upgrades/t/snapshot.json resume=true without config`,
      `restore ${STOCK} ${SOCKET} /home/u/.tmux-ide/upgrades/t/snapshot.json resume=true`,
    ]);
    // Nothing is left to retry: a restore skips the sessions that are back.
    expect(result.message).toMatch(/^Every session is back\./);
  });

  it("goes ahead on --yes alone when no pane runs an agent", async () => {
    const f = fake();
    const plain = snapshot();
    const shell = plain.sessions[0]!.windows[0]!.panes[1]!;
    plain.sessions[0]!.windows[0]!.panes = [{ ...shell, index: 0 }, shell];
    f.set({ snapshots: [plain] });
    const result = await upgradeServer(f.io, YES);
    expect(result.status).toBe("upgraded");
    expect(result.plan?.agents).toEqual([]);
  });

  it("counts an agent with no fresh state report as mid-turn", async () => {
    const f = fake();
    f.set({ snapshots: [snapshot(null)] });
    const result = await upgradeServer(f.io, YES);
    expect(result.status).toBe("refused");
    expect(killed(f.calls)).toBe(false);
  });

  it("keeps the snapshot and prints the retry when neither tmux can restore", async () => {
    const f = fake();
    f.set({ restoreFailsWith: "server exited unexpectedly" });
    f.io.restore = async ({ client }) => {
      f.calls.push(`restore ${client}`);
      throw new Error(`${client} failed`);
    };
    const result = await upgradeServer(f.io, YES);
    expect(result.status).toBe("failed");
    expect(f.calls.filter((call) => call.startsWith("restore"))).toEqual([
      `restore ${BUNDLED}`,
      `restore ${BUNDLED}`,
      `restore ${STOCK}`,
      `restore ${STOCK}`,
    ]);
    expect(result.message).toMatch(/No session came back/);
    expect(result.message).toMatch(
      /tmux-ide restore --from \/home\/u\/.tmux-ide\/upgrades\/t\/snapshot.json --socket-path \/tmp\/tmux-1000\/default --resume-agents/,
    );
  });

  it("reports a session that failed to rebuild and keeps the rest", async () => {
    const f = fake();
    f.set({
      restores: [
        {
          restored: [],
          failed: ["api"],
          problems: ["window api:0 misses panes (no space for new pane)"],
        },
      ],
    });
    const result = await upgradeServer(f.io, YES);
    expect(result.status).toBe("failed");
    expect(result.message).toMatch(/window api:0 misses panes/);
    expect(result.message).toMatch(/restore --from/);
  });

  it("hands the kill to a detached worker when run inside the target server", async () => {
    const f = fake();
    f.set({ inside: true });
    const result = await upgradeServer(f.io, YES);
    expect(result.status).toBe("handed-off");
    expect(f.calls).toContain("worker /home/u/.tmux-ide/upgrades/t/snapshot.json");
    expect(killed(f.calls)).toBe(false);
    expect(result.message).toMatch(/\/home\/u\/.tmux-ide\/upgrades\/t\/log/);
  });
});

const RETRY =
  "tmux-ide restore --from /home/u/.tmux-ide/upgrades/t/snapshot.json --socket-path /tmp/tmux-1000/default --resume-agents";

describe("before and after the kill", () => {
  it("prints the snapshot and the restore line before anything ends, with --yes and --json", async () => {
    for (const options of [YES, { ...YES, json: true }]) {
      const f = fake();
      expect((await upgradeServer(f.io, options)).status).toBe("upgraded");
      expect(f.printedAtKill.join("\n")).toContain(
        "Snapshot saved: /home/u/.tmux-ide/upgrades/t/snapshot.json",
      );
      expect(f.printedAtKill.join("\n")).toContain(RETRY);
    }
  });

  it("reports failure with the log and the restore line when the worker never reports", async () => {
    const f = fake();
    f.set({ workerSilent: true });
    const result = await upgradeServer(f.io, YES);
    expect(result.status).toBe("failed");
    expect(result.message).toContain("/home/u/.tmux-ide/upgrades/t/log");
    expect(result.message).toContain(RETRY);
  });

  it("the worker refuses a server with the same pid but another start time", async () => {
    const f = fake();
    f.set({ identities: [DEFAULT_FACTS, { ...DEFAULT_FACTS, startTime: 1_700_000_001 }] });
    const result = await upgradeServer(f.io, YES);
    expect(result.status).toBe("failed");
    expect(result.message).toMatch(/changed since the prompt/);
    expect(killed(f.calls)).toBe(false);
  });

  it("stops with the restore line when the same server still answers after the kill", async () => {
    const f = fake();
    f.set({ gone: false });
    const result = await upgradeServer(f.io, YES);
    expect(result.status).toBe("failed");
    expect(result.message).toContain(RETRY);
    expect(f.calls.some((call) => call.startsWith("restore"))).toBe(false);
  });

  it("restores into another server that took the socket after the kill", async () => {
    const f = fake();
    // prompt, worker check, then after the kill: a new server on the socket.
    f.set({
      gone: false,
      identities: [
        DEFAULT_FACTS,
        DEFAULT_FACTS,
        { ...DEFAULT_FACTS, pid: 5151, startTime: 1_800_000_000 },
      ],
    });
    const result = await upgradeServer(f.io, YES);
    expect(f.calls.some((call) => call.startsWith("restore"))).toBe(true);
    expect(result.status).toBe("upgraded");
    expect(f.printed.join("\n")).toMatch(/Another server \(pid 5151\)/);
  });

  it("does not call a partial or unreadable new server full", async () => {
    for (const after of ["partial", "unknown", "stock"] as const) {
      const f = fake();
      f.set({ features: ["stock", after] });
      const result = await upgradeServer(f.io, YES);
      expect(result.status).toBe("failed");
      expect(result.message).toContain(`reports "${after}", not full features`);
      expect(result.message).toContain(RETRY);
    }
  });

  it("refuses --yes alone when a not-restored session runs an agent or a program", async () => {
    const f = fake();
    f.set({
      ending: [{ target: "zz-scratch:0.0", cwd: "/w", agent: "claude", command: "claude" }],
    });
    const result = await upgradeServer(f.io, YES);
    expect(result.status).toBe("refused");
    expect(result.message).toMatch(/sessions that are not restored/);
    expect(killed(f.calls)).toBe(false);
  });
});

describe("guards the reviewer's mutants found unprotected", () => {
  it("upgrades a server whose features can't be read, rather than calling it full", async () => {
    const f = fake();
    f.set({ features: ["unknown", "full"] });
    expect((await upgradeServer(f.io, YES)).status).toBe("upgraded");
  });

  it("fails when the restored server's shape differs from the snapshot", async () => {
    const f = fake();
    f.set({ listings: [LISTING, LISTING, LISTING, ["api\t0\t0"]] });
    const result = await upgradeServer(f.io, YES);
    expect(result.status).toBe("failed");
    expect(result.message).toMatch(/session api came back with 1 panes, the snapshot has 2/);
  });

  it("gives up after three snapshots when the server keeps changing", async () => {
    const f = fake();
    const other = snapshot();
    other.sessions[0]!.windows[0]!.panes[1]!.command = "vim";
    f.set({ snapshots: [snapshot(), other, snapshot(), other, snapshot()] });
    await expect(upgradeServer(f.io, ASK)).rejects.toThrow(/keeps changing/);
    expect(f.calls.filter((call) => call === "save")).toHaveLength(4);
    expect(killed(f.calls)).toBe(false);
  });
});

describe("run from an agent's own pane", () => {
  it("does not count the calling pane as an agent mid-turn", async () => {
    const working = snapshot(`working:${NOW}`);
    const f = fake();
    f.set({ snapshots: [working], self: "api:0.0" });
    expect((await upgradeServer(f.io, YES)).status).toBe("upgraded");
    const g = fake();
    g.set({ snapshots: [working], self: "api:0.1" });
    expect((await upgradeServer(g.io, YES)).status).toBe("refused");
  });
});

describe("finishUpgrade", () => {
  it("tells restore that the old server ended only when its process is gone too", async () => {
    for (const [gone, ended] of [
      [true, true],
      [true, false],
      [false, true],
    ] as const) {
      const f = fake();
      // When not gone, another server answers on the socket.
      const kill = f.io.kill;
      f.io.kill = (client, server) => {
        kill(client, server);
        const now = {
          socketPath: SOCKET,
          pid: 9999,
          startTime: 1,
          version: "3.5a",
          executable: STOCK,
        };
        if (!gone) f.io.identify = () => now;
      };
      f.set({ gone, ended });
      await upgradeServer(f.io, YES);
      expect(f.ended.length).toBeGreaterThan(0);
      expect(new Set(f.ended)).toEqual(new Set([gone && ended]));
    }
  });

  it("re-checks the server's identity and coverage before the worker kills it", async () => {
    const f = fake();
    f.set({ features: ["full"] });
    const server = {
      host: "spark-04ad",
      socketPath: SOCKET,
      pid: 4242,
      startTime: 1_700_000_000,
      version: "3.5a",
      executable: STOCK,
      features: "stock" as const,
    };
    f.io.loadSnapshot = () => snapshot();
    const result = await finishUpgrade(f.io, {
      server,
      client: BUNDLED,
      snapshotPath: "/s.json",
      resumeAgents: false,
    });
    expect(result.status).toBe("upgraded");
    expect(f.calls.slice(0, 4)).toEqual([
      `identify ${BUNDLED}`,
      `rehearse ${BUNDLED}`,
      `list ${BUNDLED} ${SOCKET}`,
      `kill ${BUNDLED} 4242`,
    ]);
  });

  it("refuses when the server was replaced since the prompt", async () => {
    const f = fake();
    f.io.identify = () => ({
      socketPath: SOCKET,
      pid: 9999,
      startTime: 1,
      version: "3.5a",
      executable: STOCK,
    });
    f.io.loadSnapshot = () => snapshot();
    const result = await finishUpgrade(f.io, {
      server: {
        host: "h",
        socketPath: SOCKET,
        pid: 4242,
        startTime: 1_700_000_000,
        version: "3.5a",
        executable: STOCK,
        features: "stock",
      },
      client: BUNDLED,
      snapshotPath: "/s.json",
      resumeAgents: false,
    });
    expect(result.status).toBe("failed");
    expect(killed(f.calls)).toBe(false);
  });
});

describe("a tmux that gives no answer (#1271)", () => {
  const silent = () => {
    throw new IdeError("tmux x did not answer within 10 s.", { code: NO_ANSWER, exitCode: 1 });
  };
  const restored = (calls: string[]) => calls.some((call) => call.startsWith("restore"));
  const SAFE = `changes nothing while tmux doesn't answer: ${RETRY}`;

  it("stops nothing when it can't read the server before the question", async () => {
    for (const read of ["identify", "listPanes", "collect", "endingPanes", "shellWork"] as const) {
      const f = fake();
      f.io[read] = silent;
      await expect(upgradeServer(f.io, YES), read).rejects.toMatchObject({
        code: NO_ANSWER,
        message: "tmux x did not answer within 10 s. Nothing was stopped.",
      });
      expect(killed(f.calls)).toBe(false);
    }
  });

  it("stops nothing when it can't read the server right before the end", async () => {
    const f = fake();
    const { startWorker } = f.io;
    f.io.startWorker = (work) => {
      f.io.identify = silent;
      return startWorker(work);
    };
    expect(await upgradeServer(f.io, YES)).toMatchObject({
      status: "failed",
      message: "tmux x did not answer within 10 s. Nothing was stopped.",
    });
    expect(killed(f.calls)).toBe(false);
  });

  it.each(["kill", "serverGone"] as const)(
    "says that nobody knows whether the server ended, and restores nothing: %s",
    async (step) => {
      const f = fake();
      f.set({ ended: false });
      f.io[step] = silent;
      const result = await upgradeServer(f.io, YES);
      expect(result.status).toBe("failed");
      expect(result.message).toMatch(
        /Nobody knows whether the old server ended\. It can still end/u,
      );
      expect(result.message).not.toMatch(/still running/u);
      expect(result.message.endsWith(SAFE)).toBe(true);
      expect(restored(f.calls)).toBe(false);
    },
  );

  it("goes on when the server's process ended after all", async () => {
    const f = fake();
    f.io.kill = silent;
    expect((await upgradeServer(f.io, YES)).status).toBe("upgraded");
    expect(f.ended).toEqual([true]);
  });

  it("restores nothing when the server ended and something silent has its socket", async () => {
    const f = fake();
    f.io.serverGone = silent;
    const result = await upgradeServer(f.io, YES);
    expect(result.message).toMatch(
      /The old server ended, but nobody knows what runs on its socket/u,
    );
    expect(result.message.endsWith(SAFE)).toBe(true);
    expect(restored(f.calls)).toBe(false);
  });

  it("restores when the server ended between two looks", async () => {
    const f = fake();
    f.set({ gone: false, identities: [DEFAULT_FACTS, DEFAULT_FACTS, null] });
    expect((await upgradeServer(f.io, YES)).status).toBe("upgraded");
    expect(f.ended).toEqual([true]);
  });

  it("doesn't try again when restore stopped at a step without an answer", async () => {
    const f = fake();
    let tries = 0;
    f.io.restore = async () => {
      tries += 1;
      return silent();
    };
    const result = await upgradeServer(f.io, YES);
    expect(tries).toBe(1);
    expect(result.message).toMatch(/Nobody knows which of your sessions are back/u);
    expect(result.message.endsWith(SAFE)).toBe(true);
  });

  it("doesn't say that no session came back when it can't read the new server", async () => {
    const f = fake();
    const { restore } = f.io;
    let tries = 0;
    f.io.restore = async (input) => {
      tries += 1;
      f.io.listPanes = silent;
      return restore(input);
    };
    const result = await upgradeServer(f.io, YES);
    expect(result.status).toBe("failed");
    expect(result.message).toMatch(/Nobody knows which of your sessions are back/u);
    expect(result.message).not.toMatch(/No session came back|did not come back/u);
    // Everything can be back, and another try could start a second server.
    expect(tries).toBe(1);
    expect(result.message.endsWith(SAFE)).toBe(true);
  });
});

describe("the trial run (#1138)", () => {
  const LOST = "window api:0 lost its layout (invalid layout)";

  it("refuses before it asks when the new tmux can't rebuild the snapshot", async () => {
    for (const options of [ASK, YES, { ...ASK, dryRun: true }]) {
      const f = fake();
      f.set({ rehearsals: [[LOST]] });
      await expect(upgradeServer(f.io, options)).rejects.toThrow(
        /could not rebuild everything: window api:0 lost its layout .*keeps running.*Nothing was stopped/,
      );
      expect(f.calls).not.toContain("confirm");
      expect(killed(f.calls)).toBe(false);
    }
  });

  it("tries again right before the kill, and stops nothing when that fails", async () => {
    const f = fake();
    f.set({ rehearsals: [[], [LOST]] });
    const result = await upgradeServer(f.io, YES);
    expect(result).toMatchObject({ status: "failed" });
    expect(result.message).toMatch(/Nothing was stopped/);
    expect(killed(f.calls)).toBe(false);
  });

  it("rebuilds once more when a session did not come back", async () => {
    const f = fake();
    f.set({
      restores: [
        { restored: [], failed: ["api"], problems: ["session api is missing (lost server)"] },
      ],
      // Plan, before the worker, before the kill; then after each restore.
      listings: [LISTING, LISTING, LISTING, [], LISTING],
    });
    const result = await upgradeServer(f.io, YES);
    expect(result).toMatchObject({ status: "upgraded", restored: ["api"], failed: [] });
    expect(f.calls.filter((call) => call.startsWith("restore"))).toHaveLength(2);
  });

  it("names what an incomplete session misses, and that it has to end before a retry", async () => {
    const f = fake();
    f.set({ restores: [{ restored: [], failed: ["api"], problems: [LOST] }] });
    const result = await upgradeServer(f.io, YES);
    expect(result).toMatchObject({ status: "failed", failed: ["api"] });
    expect(result.message).toMatch(/window api:0 lost its layout/);
    expect(result.message).toMatch(/To rebuild api from the snapshot, end it first/);
    expect(f.calls.filter((call) => call.startsWith("restore"))).toHaveLength(1);
  });
});

describe("a session that is not the saved one (#1138)", () => {
  it("fails, and prints a line that renames it and restores", async () => {
    const f = fake();
    const api = "session api on this server is not the saved one";
    const other = { name: "api", id: "$3", startTime: "1700000000", freeName: "api-2" };
    f.set({ restores: [{ restored: [], failed: ["api"], others: [other], problems: [api] }] });
    const result = await upgradeServer(f.io, YES);
    expect(result).toMatchObject({ status: "failed", restored: [], failed: ["api"] });
    expect(result.message).toContain(api);
    expect(result.message).toContain("bring the saved api back and keep api as api-2, run: ");
    expect(result.message).toContain(`run: ${BUNDLED} -S ${SOCKET} if-shell -F `);
    expect(result.message).toContain("; tmux-ide restore --from ");
    expect(result.message).not.toMatch(/end it first/u);
  });

  it("tells the io that the server ends now, before it ends", async () => {
    const f = fake();
    f.io.beforeKill = () => void f.calls.push("before kill");
    await upgradeServer(f.io, YES);
    const kill = f.calls.findIndex((call) => call.startsWith("kill"));
    expect(f.calls[kill - 1]).toBe("before kill");
  });
});

describe("between the question and the kill (#1138)", () => {
  const agent = (snap: FleetSnapshot) => snap.sessions[0]!.windows[0]!.panes[0]!;

  it("restores the conversation an agent switched to while the question was open", async () => {
    const f = fake();
    const switched = snapshot(`done:${NOW}`);
    agent(switched).agentSessionId = "def-456";
    f.set({ snapshots: [snapshot(), switched] });
    let restored: FleetSnapshot | null = null;
    const { restore } = f.io;
    f.io.restore = (input) => {
      restored = f.io.loadSnapshot(input.snapshotPath);
      return restore(input);
    };
    expect((await upgradeServer(f.io, ASK)).status).toBe("upgraded");
    expect(agent(restored!).agentSessionId).toBe("def-456");
    expect(f.calls.filter((call) => call === "confirm")).toHaveLength(1);
  });

  it("asks again when an agent began a turn, or a program started", async () => {
    const vim = snapshot();
    vim.sessions[0]!.windows[0]!.panes[1]!.command = "vim";
    for (const [changed, text] of [
      [snapshot(`working:${NOW}`), /the agent in api:0\.0 may be mid-turn now/],
      [vim, /vim in api:0\.1/],
    ] as const) {
      const f = fake();
      f.set({ snapshots: [snapshot(), changed] });
      expect((await upgradeServer(f.io, ASK)).status).toBe("upgraded");
      expect(f.calls.filter((call) => call === "confirm")).toHaveLength(2);
      expect(f.printed.join("\n")).toMatch(text);
    }
  });

  it("refuses --yes alone when an agent began a turn during the trial run", async () => {
    const f = fake();
    f.set({ snapshots: [snapshot(), snapshot(`working:${NOW}`)] });
    expect((await upgradeServer(f.io, YES)).status).toBe("refused");
    expect(killed(f.calls)).toBe(false);
    const g = fake();
    g.set({ snapshots: [snapshot(), snapshot(`working:${NOW}`)] });
    const forced = await upgradeServer(g.io, { ...YES, endRunningAgents: true });
    expect(forced.status).toBe("upgraded");
  });

  it("locks the server for the whole upgrade, but not for a preview", async () => {
    const f = fake();
    f.set({ answer: false });
    await upgradeServer(f.io, ASK);
    expect(f.calls.at(-1)).toBe("release");
    const g = fake();
    await upgradeServer(g.io, { ...ASK, dryRun: true });
    expect(g.calls).not.toContain(`lock ${SOCKET}`);
  });
});

describe("a tmux config that ends every session (#1138)", () => {
  it("refuses when the running server shows it", async () => {
    for (const options of [ASK, YES, { ...ASK, dryRun: true }]) {
      const f = fake();
      f.set({ faults: ["destroy-unattached is on"] });
      await expect(upgradeServer(f.io, options)).rejects.toThrow(
        /destroy-unattached is on.*try again\. Nothing was stopped\./,
      );
      expect(killed(f.calls)).toBe(false);
    }
  });

  it("restores without the config after two rebuilds kept nothing, and says so", async () => {
    const f = fake();
    const lost = { restored: ["api"], failed: [], problems: [] };
    const note = "Your tmux config is not loaded, because …";
    f.set({
      restores: [lost, lost, { ...lost, note }],
      listings: [LISTING, LISTING, LISTING, [], [], LISTING],
    });
    const result = await upgradeServer(f.io, YES);
    expect(
      f.calls
        .filter((call) => call.startsWith("restore"))
        .map((call) => call.endsWith("without config")),
    ).toEqual([false, false, true]);
    expect(result).toMatchObject({ status: "failed", restored: ["api"], failed: [] });
    expect(result.message).toBe(`Every session is back. ${note}`);
  });
});

it("quotes the paths of the restore line for a shell", () => {
  expect(retryCommand("/Users/a b/s.json", "/tmp/it's", false)).toBe(
    "tmux-ide restore --from '/Users/a b/s.json' --socket-path '/tmp/it'\\''s'",
  );
});
