import { randomUUID } from "node:crypto";
import { liveSessionIdForNativeIdentity } from "./live-session-identity.ts";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startUpdaterArgv, watchForAppArgv } from "./chrome-updater-owner.ts";
import type { Workspace } from "@tmux-ide/contracts";
import type { FleetSessionFacts } from "../command-center/discovery.ts";
import {
  fleetAgentIdForPane,
  fleetCatalogRevisionForFacts,
  fleetSessionIdForName,
} from "../command-center/resources/fleet-catalog.ts";
import type { ChatPaneBadge } from "@tmux-ide/contracts";

import {
  FleetLifecycleAuthority,
  FleetLifecycleAuthorityError,
} from "./fleet-lifecycle-authority.ts";
import { classifyTmuxError, TmuxError } from "@tmux-ide/tmux-bridge";
import { TmuxReadStopped } from "./bounded-tmux-read.ts";
import {
  TmuxNotAnsweringError,
  TmuxSessionUnknownError,
  type SessionTmuxRun,
} from "./tmux-unanswered.ts";

const GENERATION = "3f1c9a2e-6d4b-4a1c-8e2f-0a1b2c3d4e5f";
const OPERATION = "31dbe843-d1e8-42e6-b6d3-d994d9d3f5be";
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function root(): string {
  const value = mkdtempSync(join(tmpdir(), "tmux-ide-fleet-lifecycle-"));
  roots.push(value);
  return value;
}

/** The environment of the session with this target, which the listing shows too. */
function ownRequest(listing: string, target: string): string {
  const row = listing.split("\n").find((line) => `${line.split("\t")[1]}:` === target)!;
  return `TERM=screen\nTMUX_IDE_SESSION_REQUEST=${row.split("\t")[3]}\n`;
}

const absent = (name: string) =>
  new TmuxError(`tmux session was not found: ${name}`, "SESSION_NOT_FOUND");

function rig(answer: (args: readonly string[]) => string | null = () => null) {
  const workspaces: Workspace[] = [];
  const calls: string[][] = [];
  const liveSessions = new Set<string>();
  const saved: string[] = [];
  let newest = "";
  const authority = new FleetLifecycleAuthority({
    daemonInstanceId: GENERATION,
    productVersion: "2.8.0",
    startedAt: "2026-08-13T00:00:00.000Z",
    registry: {
      list: () => [...workspaces],
      add: (input) => {
        const workspace: Workspace = {
          name: input.name,
          sessionName: input.sessionName ?? input.name,
          projectDir: input.projectDir,
          ideConfigPath: input.ideConfigPath ?? null,
          configKind: input.configKind,
          configPath: input.configPath,
          hasWorkspaceConfig: input.hasWorkspaceConfig,
          addedAt: "2026-08-13T00:00:00.000Z",
        };
        workspaces.push(workspace);
        return workspace;
      },
      renameSession: (name, sessionName) => {
        const at = workspaces.findIndex((workspace) => workspace.name === name);
        workspaces[at] = { ...workspaces[at]!, sessionName };
        return workspaces[at];
      },
      persist: (name) => {
        saved.push(name);
        return workspaces.find((workspace) => workspace.name === name)!;
      },
    },
    // This is the daemon-generation-pinned runner seam. No default-socket
    // executable exists in this test, so any ambient `tmux` call would fail.
    runTmux: async (args) => {
      calls.push([...args]);
      const said = answer(args);
      if (said !== null) return said;
      if (args[0] === "new-session") {
        const sessionFlag = args.indexOf("-s");
        const sessionName = sessionFlag < 0 ? undefined : args[sessionFlag + 1];
        if (sessionName) liveSessions.add((newest = sessionName));
        return "900\t$42\t1234567890\n";
      }
      if (args[1] === "display-message") return `${newest}\n`;
      if (args[0] === "has-session") {
        const target = args[2]?.replace(/^=(.*):$/u, "$1");
        if (!target || !liveSessions.has(target)) throw absent(target ?? "");
      }
      return "";
    },
  });
  return { authority, calls, workspaces, liveSessions, saved };
}

describe("FleetLifecycleAuthority", () => {
  it("creates and registers one canonical route through only the pinned runner", async () => {
    const cwd = root();
    const canonicalCwd = realpathSync(cwd);
    const { authority, calls, workspaces } = rig();
    const result = await authority.createSession(OPERATION, GENERATION, {
      displayName: "Review Team",
      includeLiveSessionId: true,
      cwd,
    });

    expect(result.outcome).toBe("created");
    expect(result.liveSessionId).toBe(liveSessionIdForNativeIdentity("900", "$42", "1234567890"));
    expect(result.workspaceName).toMatch(/^review-team-[0-9a-f]{20}$/u);
    expect(workspaces).toEqual([
      expect.objectContaining({
        name: result.workspaceName,
        sessionName: result.workspaceName,
        projectDir: canonicalCwd,
      }),
    ]);
    expect(calls[0]!.slice(0, 2)).toEqual(["-u", "list-sessions"]);
    expect(calls[1]).toEqual([
      "new-session",
      "-d",
      "-P",
      "-F",
      "#{pid}\t#{session_id}\t#{session_created}",
      "-e",
      "COLORTERM=truecolor",
      "-e",
      "COLORFGBG=15;0",
      "-e",
      `TMUX_IDE_SESSION_REQUEST=${OPERATION}/${result.workspaceName}`,
      "-s",
      result.workspaceName,
      "-n",
      "workspace",
      "-c",
      canonicalCwd,
      "exec env -u NO_COLOR COLORTERM=truecolor COLORFGBG='15;0' \"${SHELL:-/bin/sh}\" -l",
    ]);
    expect(calls).toContainEqual(["set-environment", "-r", "-t", "$42:", "NO_COLOR"]);
    expect(calls).toContainEqual(startUpdaterArgv());
  });

  it("replays without a second mutation and rejects conflicting operation reuse", async () => {
    const cwd = root();
    const { authority, calls } = rig();
    const input = { displayName: "Review Team", cwd };
    const first = await authority.createSession(OPERATION, GENERATION, input);
    expect(first).not.toHaveProperty("liveSessionId");
    const callCount = calls.length;
    const replay = await authority.createSession(OPERATION, GENERATION, input);
    expect(replay).toEqual({ ...first, outcome: "replayed" });
    expect(calls).toHaveLength(callCount);
    await expect(
      authority.createSession(OPERATION, GENERATION, { displayName: "Different", cwd }),
    ).rejects.toMatchObject({ code: "operation_conflict" });
  });

  describe("a request from before a restart (#1245)", () => {
    const input = { displayName: "Review Team", includeLiveSessionId: true };
    /** A daemon that knows nothing yet, on a tmux with these rows. */
    const restarted = (listing: () => string, failing?: string) => {
      const next = rig((args) => {
        if (args[1] === "list-sessions") return listing();
        if (args[1] === "show-environment") return ownRequest(listing(), args[3]!);
        if (args[0] === failing) throw new Error("tmux command failed");
        return null;
      });
      const made = () => next.calls.filter(([command]) => command === "new-session").length;
      const killed = () => next.calls.some(([command]) => command === "kill-session");
      return { ...next, made, killed };
    };
    const row = (mark: string) =>
      `900\t$7\t1234567890\t\tother\n900\t$42\t1234567890\t${mark}\tmy build\n`;

    it.each([
      ["forgotten", false],
      ["known by its old name", true],
    ])("gives the session that tmux says it made, %s, and finishes it", async (_, known) => {
      const cwd = root();
      const before = rig();
      const first = await before.authority.createSession(OPERATION, GENERATION, { ...input, cwd });
      const mark = `${OPERATION}/${first.workspaceName}`;
      const { authority, calls, workspaces, made } = restarted(() => row(mark));
      if (known) workspaces.push(...before.workspaces);
      const again = await authority.createSession(OPERATION, GENERATION, { ...input, cwd });
      expect(again).toEqual({
        ...first,
        outcome: "replayed",
        fleetSessionId: fleetSessionIdForName("my build"),
      });
      expect(made()).toBe(0);
      expect(workspaces).toEqual([
        expect.objectContaining({ name: first.workspaceName, sessionName: "my build" }),
      ]);
      expect(calls).toContainEqual(["set-environment", "-t", "$42:", "TMUX_IDE", "1"]);
    });

    it("gives it by the workspace that the daemon found meanwhile, and saves that", async () => {
      const cwd = root();
      const before = rig();
      const first = await before.authority.createSession(OPERATION, GENERATION, { ...input, cwd });
      const { authority, workspaces, saved } = restarted(() =>
        row(`${OPERATION}/${first.workspaceName}`),
      );
      const found = { ...before.workspaces[0]!, name: "my build", sessionName: "my build" };
      workspaces.push(found);
      const again = await authority.createSession(OPERATION, GENERATION, { ...input, cwd });
      expect(again.workspaceName).toBe("my build");
      expect(workspaces).toEqual([found]);
      expect(saved).toEqual(["my build"]);
    });

    it("takes no session of another request, also when the ids start the same", async () => {
      const cwd = root();
      const other = `${OPERATION.slice(0, -1)}0`;
      const { authority, made } = restarted(() => row(`${other}/review-team`));
      const again = await authority.createSession(OPERATION, GENERATION, { ...input, cwd });
      expect(again.outcome).toBe("created");
      expect(made()).toBe(1);
    });

    // #1238: tmux finished it after we stopped waiting, and somebody asks again.
    it("finishes the session that another request made for the same name and folder", async () => {
      const cwd = root();
      const asked = { ...input, cwd };
      const { workspaceName: name } = await rig().authority.createSession(
        OPERATION,
        GENERATION,
        asked,
      );
      const listing = `900\t$42\t1234567890\t${OPERATION}/${name}\t${name}\n`;
      const { authority, calls, workspaces } = rig((args) => {
        if (args[1] === "list-sessions") return listing;
        return args[1] === "show-environment" ? ownRequest(listing, args[3]!) : null;
      });
      const again = await authority.createSession(randomUUID(), GENERATION, asked);
      expect(again).toMatchObject({ outcome: "adopted", workspaceName: name });
      expect(workspaces).toMatchObject([{ name, sessionName: name }]);
      expect(calls).toContainEqual(["set-environment", "-t", "$42:", "TMUX_IDE", "1"]);
      expect(calls.some(([command]) => command === "new-session")).toBe(false);
    });

    it.each([
      ["with another name", (name: string) => [name, "my build"]],
      ["made for another workspace", (name: string) => ["other", name]],
    ])("leaves the session of another request %s alone", async (_, row) => {
      const asked = { ...input, cwd: root() };
      const { workspaceName } = await rig().authority.createSession(OPERATION, GENERATION, asked);
      const [madeFor, name] = row(workspaceName);
      const listing = `900\t$7\t1234567890\t${OPERATION}/${madeFor}\t${name}\n`;
      const { authority, calls } = rig((args) => {
        if (args[1] === "list-sessions") return listing;
        return args[1] === "show-environment" ? ownRequest(listing, args[3]!) : null;
      });
      const again = await authority.createSession(randomUUID(), GENERATION, asked);
      expect(again.outcome).toBe("created");
      expect(calls.some((args) => args.includes("$7:") && args[1] !== "show-environment")).toBe(
        false,
      );
    });

    it("takes no session that only shows tmux's global value (#1256)", async () => {
      const cwd = root();
      const { workspaceName } = await rig().authority.createSession(OPERATION, GENERATION, {
        ...input,
        cwd,
      });
      const { authority, calls } = rig((args) => {
        if (args[1] === "list-sessions") return row(`${OPERATION}/${workspaceName}`);
        return args[1] === "show-environment" ? "TERM=screen\n" : null;
      });
      const again = await authority.createSession(OPERATION, GENERATION, { ...input, cwd });
      expect(again.outcome).toBe("created");
      expect(calls.filter(([command]) => command === "new-session")).toHaveLength(1);
    });

    it("finds its session behind one that only shows the global value (#1256)", async () => {
      const cwd = root();
      const first = await rig().authority.createSession(OPERATION, GENERATION, { ...input, cwd });
      const mark = `${OPERATION}/${first.workspaceName}`;
      const listing = `900\t$7\t1234567890\t${mark}\tother\n900\t$42\t1234567890\t${mark}\tmy build\n`;
      const { authority, calls } = rig((args) => {
        if (args[1] === "list-sessions") return listing;
        if (args[1] !== "show-environment") return null;
        return args[3] === "$42:" ? ownRequest(listing, args[3]) : "TERM=screen\n";
      });
      const again = await authority.createSession(OPERATION, GENERATION, { ...input, cwd });
      expect(again).toMatchObject({
        outcome: "replayed",
        fleetSessionId: fleetSessionIdForName("my build"),
      });
      expect(calls.some(([command]) => command === "new-session")).toBe(false);
    });

    it("remembers what it gave, and says the live id only when asked", async () => {
      const cwd = root();
      const asked = { displayName: input.displayName, cwd };
      const { workspaceName } = await rig().authority.createSession(OPERATION, GENERATION, asked);
      let listing = row(`${OPERATION}/${workspaceName}`);
      const { authority, made } = restarted(() => listing);
      const again = await authority.createSession(OPERATION, GENERATION, asked);
      expect(again).not.toHaveProperty("liveSessionId");
      // The session has ended: the same request still makes no other one.
      listing = "";
      expect(await authority.createSession(OPERATION, GENERATION, asked)).toEqual(again);
      expect(made()).toBe(0);
    });

    it("refuses its id for another session", async () => {
      const { authority, made } = restarted(() => row(`${OPERATION}/other`));
      await expect(
        authority.createSession(OPERATION, GENERATION, { ...input, cwd: root() }),
      ).rejects.toMatchObject({ code: "operation_conflict" });
      expect(made()).toBe(0);
    });

    it("makes none while tmux can't say, and makes one when no tmux runs", async () => {
      const cwd = root();
      let problem = "tmux command timed out";
      const { authority, made } = restarted(() => {
        throw new Error(problem);
      });
      const ask = () => authority.createSession(OPERATION, GENERATION, { ...input, cwd });
      await expect(ask()).rejects.toThrow(problem);
      expect(made()).toBe(0);
      problem = "no server running on /tmp/none";
      expect(await ask()).toMatchObject({ outcome: "created" });
      expect(made()).toBe(1);
    });

    it("never closes it when finishing fails", async () => {
      const cwd = root();
      const { workspaceName } = await rig().authority.createSession(OPERATION, GENERATION, {
        ...input,
        cwd,
      });
      const mark = `${OPERATION}/${workspaceName}`;
      const { authority, made, killed } = restarted(() => row(mark), "set-environment");
      await expect(
        authority.createSession(OPERATION, GENERATION, { ...input, cwd }),
      ).rejects.toThrow("tmux command failed");
      expect([made(), killed()]).toEqual([0, false]);
    });
  });

  it("follows a new session that a hook gave another name (#1256)", async () => {
    const cwd = root();
    const input = { displayName: "Review Team", cwd };
    const { authority, calls, workspaces } = rig((args) =>
      args[1] === "display-message" ? "hooked\n" : null,
    );
    const made = await authority.createSession(OPERATION, GENERATION, input);
    expect(made).toMatchObject({
      outcome: "created",
      fleetSessionId: fleetSessionIdForName("hooked"),
    });
    expect(workspaces).toEqual([
      expect.objectContaining({ name: made.workspaceName, sessionName: "hooked" }),
    ]);
    const [create, ...rest] = calls.filter(([, command]) => command !== "list-sessions");
    expect(create).toContain(`TMUX_IDE_SESSION_REQUEST=${OPERATION}/${made.workspaceName}`);
    // By its id from here on, whatever its name is.
    expect(rest.filter((args) => args.includes("-t") && !args.includes("$42:"))).toEqual([]);
  });

  it("closes a new session that it can't finish, under any name", async () => {
    const { authority, calls, workspaces } = rig((args) => {
      if (args[1] === "display-message") throw new Error("tmux command failed");
      return null;
    });
    await expect(
      authority.createSession(OPERATION, GENERATION, { displayName: "Review", cwd: root() }),
    ).rejects.toThrow("tmux command failed");
    expect(calls.at(-1)).toEqual(["kill-session", "-t", "$42:"]);
    expect(workspaces).toEqual([]);
  });

  it("adopts a proven live registry route and recreates the same route when tmux is gone", async () => {
    const cwd = root();
    const { authority, calls, liveSessions } = rig();
    const input = { displayName: "Review Team", cwd };
    const created = await authority.createSession(OPERATION, GENERATION, input);
    const adopted = await authority.createSession(
      "a2ff8da4-b66e-4684-8296-86e12d0e11b7",
      GENERATION,
      input,
    );
    expect(adopted).toMatchObject({ outcome: "adopted", workspaceName: created.workspaceName });
    const beforeRecreate = calls.filter((args) => args[0] === "new-session").length;
    liveSessions.delete(created.workspaceName);
    const reopened = await authority.createSession(
      "94791d66-a6fa-40bc-8188-b79de71f238e",
      GENERATION,
      input,
    );
    expect(reopened).toMatchObject({ outcome: "created", workspaceName: created.workspaceName });
    expect(calls.filter((args) => args[0] === "new-session")).toHaveLength(beforeRecreate + 1);
  });

  it("makes no second session when tmux doesn't say whether the first is there", async () => {
    const input = { displayName: "Review Team", cwd: root() };
    let slow = false;
    const { authority, calls } = rig((args) => {
      if (slow && args[0] === "has-session") throw new TmuxReadStopped();
      return null;
    });
    await authority.createSession(OPERATION, GENERATION, input);
    slow = true;
    const again = authority.createSession(randomUUID(), GENERATION, input);
    await expect(again).rejects.toThrow("tmux does not answer, so nothing was started. ");
    expect(calls.filter((args) => args[0] === "new-session")).toHaveLength(1);
  });

  it("rejects stale generations and relative paths before tmux", async () => {
    const cwd = root();
    const { authority, calls } = rig();
    await expect(
      authority.createSession(OPERATION, "00000000-0000-4000-8000-000000000000", {
        displayName: "Review",
        cwd,
      }),
    ).rejects.toBeInstanceOf(FleetLifecycleAuthorityError);
    await expect(
      authority.createSession(OPERATION, GENERATION, { displayName: "Review", cwd: "relative" }),
    ).rejects.toMatchObject({ code: "invalid_path" });
    expect(calls).toEqual([]);
  });

  describe("a folder that can't be used (#1256)", () => {
    const input = { displayName: "Review Team", includeLiveSessionId: true };
    const restarted = (listing: () => string) =>
      rig((args) => {
        if (args[1] === "show-environment") return ownRequest(listing(), args[3]!);
        return args[1] === "list-sessions" ? listing() : null;
      });

    it("says so once tmux has no session of this request, and makes none", async () => {
      const cwd = root();
      const file = join(cwd, "file");
      writeFileSync(file, "x");
      const loop = join(cwd, "loop");
      symlinkSync(loop, loop);
      const closed = join(cwd, "closed");
      mkdirSync(join(closed, "in"), { recursive: true });
      chmodSync(closed, 0);
      const folders = [
        file,
        join(cwd, "gone"),
        join(file, "below"),
        loop,
        join(cwd, "x".repeat(300)),
      ];
      // Nothing is closed off for root.
      if (process.getuid?.() !== 0) folders.push(join(closed, "in"));
      try {
        for (const folder of folders) {
          const { authority, calls, workspaces } = rig();
          await expect(
            authority.createSession(OPERATION, GENERATION, { ...input, cwd: folder }),
          ).rejects.toMatchObject({ code: "folder_unavailable" });
          expect(calls.map((args) => args[1])).toEqual(["list-sessions"]);
          expect(workspaces).toEqual([]);
        }
      } finally {
        chmodSync(closed, 0o700);
      }
    });

    it("doesn't say so of the daemon's own folder, which nobody asked for", async () => {
      const own = vi.spyOn(process, "cwd").mockReturnValue(join(root(), "gone"));
      try {
        await expect(
          rig().authority.createSession(OPERATION, GENERATION, input),
        ).rejects.toMatchObject({ code: "ENOENT" });
      } finally {
        own.mockRestore();
      }
    });

    it("doesn't say so while tmux can't tell", async () => {
      const { authority } = restarted(() => {
        throw new Error("tmux command timed out");
      });
      const cwd = join(root(), "gone");
      await expect(
        authority.createSession(OPERATION, GENERATION, { ...input, cwd }),
      ).rejects.toThrow("tmux command timed out");
    });

    it("gives the session made there before the folder went away", async () => {
      const cwd = root();
      const first = await rig().authority.createSession(OPERATION, GENERATION, { ...input, cwd });
      rmSync(cwd, { recursive: true });
      const row = `900\t$42\t1234567890\t${OPERATION}/${first.workspaceName}\tmy build\n`;
      const { authority, calls, workspaces } = restarted(() => row);
      const ask = (displayName: string, operation = OPERATION) =>
        authority.createSession(operation, GENERATION, { ...input, displayName, cwd });
      await expect(ask("Another")).rejects.toMatchObject({ code: "operation_conflict" });
      expect(await ask(input.displayName)).toEqual({
        ...first,
        outcome: "replayed",
        fleetSessionId: fleetSessionIdForName("my build"),
      });
      expect(workspaces).toEqual([
        expect.objectContaining({ name: first.workspaceName, sessionName: "my build" }),
      ]);
      expect(calls.some(([command]) => command === "new-session")).toBe(false);
    });
  });

  it("fails closed when canonical fleet observation is unavailable", async () => {
    const cwd = root();
    const calls: string[][] = [];
    const authority = new FleetLifecycleAuthority({
      daemonInstanceId: GENERATION,
      productVersion: "2.8.0",
      startedAt: "2026-08-13T00:00:00.000Z",
      registry: { list: () => [], add: () => undefined as never },
      readFleet: async () => null,
      runTmux: async (args) => {
        calls.push([...args]);
        return "";
      },
    });

    await expect(
      authority.provisionAgent(OPERATION, GENERATION, {
        expectedCatalogRevision: fleetCatalogRevisionForFacts([]),
        command: "claude",
        harness: "claude",
        displayTitle: "Claude",
        target: { kind: "new-session", displayName: "Review", cwd },
      }),
    ).rejects.toMatchObject({ code: "fleet_unavailable" });
    // Only the question whether this agent is there already.
    expect(calls.map((args) => args[1])).toEqual(["list-panes"]);
  });

  it("serializes revision-fenced provisioning and stamps only through its pinned runner", async () => {
    const cwd = root();
    const workspaces: Workspace[] = [
      {
        name: "demo",
        sessionName: "demo",
        projectDir: cwd,
        ideConfigPath: null,
        configKind: "none",
        configPath: null,
        hasWorkspaceConfig: false,
        addedAt: "2026-08-13T00:00:00.000Z",
      },
    ];
    const calls: string[][] = [];
    const panes: FleetSessionFacts["panes"][number][] = [
      {
        runtimePaneId: "%1",
        semanticPaneId: "pane.editor",
        incarnation: 101,
        active: true,
        currentCommand: "zsh",
        currentPath: cwd,
        agentStateRaw: null,
        agentStatusTextRaw: null,
        agentDisplayNameRaw: null,
        agentHintRaw: null,
      },
    ];
    const facts = (): FleetSessionFacts[] => [
      { name: "demo", appCreated: true, cwd, panes: [...panes] },
    ];
    let nextPane = 2;
    let pendingPane: string | null = null;
    const authority = new FleetLifecycleAuthority({
      daemonInstanceId: GENERATION,
      productVersion: "2.8.0",
      startedAt: "2026-08-13T00:00:00.000Z",
      registry: { list: () => [...workspaces], add: () => workspaces[0]! },
      readFleet: async () => facts(),
      runTmux: async (args) => {
        calls.push([...args]);
        if (args[0] === "split-window" || args[0] === "new-window") {
          pendingPane = `%${nextPane++}`;
          panes.push({
            ...panes[0]!,
            runtimePaneId: pendingPane,
            semanticPaneId: null,
            incarnation: 100 + nextPane,
            currentCommand: "claude",
            active: false,
          });
          const own = args.at(args.indexOf("@tmux_ide_pane_id") + 1)!;
          (panes.at(-1) as { semanticPaneId: string | null }).semanticPaneId = own;
          return `$1\t${pendingPane}`;
        }
        if (args[0] === "has-session" && args[2] === "=_tmux-ide-chrome") return "";
        return "";
      },
    });
    const revision = fleetCatalogRevisionForFacts(facts());
    const input = {
      expectedCatalogRevision: revision,
      command: "claude",
      harness: "claude",
      displayTitle: "Claude",
      target: {
        kind: "existing-session" as const,
        fleetSessionId: fleetSessionIdForName("demo"),
        placement: "split-h" as const,
        targetSemanticPaneId: "pane.editor",
        cwd: null,
        inheritTargetCwd: true,
      },
    };
    const first = authority.provisionAgent(OPERATION, GENERATION, input);
    const second = authority.provisionAgent(
      "a2ff8da4-b66e-4684-8296-86e12d0e11b7",
      GENERATION,
      input,
    );
    await expect(first).resolves.toMatchObject({ outcome: "created" });
    await expect(second).rejects.toMatchObject({ code: "catalog_changed" });
    expect(calls).toContainEqual([
      "split-window",
      "-h",
      "-t",
      "%1",
      "-P",
      "-F",
      "#{session_id}\t#{pane_id}",
      "-e",
      "COLORTERM=truecolor",
      "-e",
      "COLORFGBG=15;0",
      "-c",
      cwd,
      "env -u NO_COLOR COLORTERM=truecolor COLORFGBG='15;0' claude",
      ...[";", "set-option", "-p", "@tmux_ide_creation_id", OPERATION],
      ...[
        ";",
        "set-option",
        "-p",
        "@tmux_ide_unfinished",
        expect.stringMatching(/^\w{32}\.\d{13}$/u),
      ],
      ...[";", "set-option", "-p", "@tmux_ide_pane_id", `pane.agent.${OPERATION}`],
    ]);
    expect(calls).toContainEqual(["set-environment", "-r", "-t", "=demo:", "NO_COLOR"]);
    expect(calls).toContainEqual(["set-environment", "-t", "=demo:", "COLORTERM", "truecolor"]);
    expect(calls).toContainEqual(["set-environment", "-t", "=demo:", "COLORFGBG", "15;0"]);
    expect(calls.some((args) => args.includes("@tmux_ide_pane_id"))).toBe(true);
    expect(calls).toContainEqual(watchForAppArgv("%2"));
    expect(panes).toHaveLength(2);
  });

  // #1089: closing the last session ends the server, and a click can fall right in between.
  describe("a server that ends while a session is created", () => {
    type Run = SessionTmuxRun;
    const creation = (servers: Run[], refusal?: Error) => {
      let asked = 0;
      const authority = new FleetLifecycleAuthority({
        daemonInstanceId: GENERATION,
        productVersion: "2.8.0",
        startedAt: "2026-08-13T00:00:00.000Z",
        registry: { list: () => [], add: (input) => input as Workspace },
        readFleet: async () => [],
        runTmux: () => Promise.reject(new Error("not the server for sessions")),
        sessionServer: async () => {
          if (refusal && asked >= servers.length) throw refusal;
          return servers[Math.min(asked++, servers.length - 1)]!;
        },
      });
      return authority.createSession(OPERATION, GENERATION, { displayName: "New", cwd: root() });
    };
    const ending = async (args: readonly string[]) => {
      if (args[0] === "new-session") throw new Error("server exited unexpectedly");
      return "";
    };

    it("creates it on the next server, with every later command", async () => {
      const commands: string[] = [];
      const next = async (args: readonly string[]) => {
        commands.push(args[0]!);
        return args[0] === "new-session" ? "901\t$0\t1234567890\n" : "";
      };
      await expect(creation([ending, next])).resolves.toMatchObject({ outcome: "created" });
      expect(commands[0]).toBe("new-session");
      expect(commands).toContain("set-environment");
    });

    it("says that tmux doesn't answer when that is why there is no next one (#1241)", async () => {
      const frozen = new TmuxNotAnsweringError(new Error("refused."));
      await expect(creation([ending], frozen)).rejects.toBe(frozen);
      // Any other reason says less than the command's own error.
      const other = new Error("no idea");
      await expect(creation([ending], other)).rejects.toThrow("server exited unexpectedly");
    });

    it("does not ask the same server twice", async () => {
      let tries = 0;
      const refusing = async (args: readonly string[]) => {
        if (args[0] === "new-session") tries += 1;
        return ending(args);
      };
      await expect(creation([refusing])).rejects.toThrow("server exited unexpectedly");
      expect(tries).toBe(1);
    });

    // #1238: tmux can still make a session after we stopped waiting for it.
    it("asks nobody for a second session when tmux doesn't answer in time", async () => {
      const commands: string[] = [];
      const slow = async ([command]: readonly string[]) => {
        commands.push(command!);
        if (command === "new-session") throw new TmuxReadStopped();
        return "";
      };
      const next = vi.fn(async () => "");
      const refused = creation([slow, next]);
      await expect(refused).rejects.toBeInstanceOf(TmuxSessionUnknownError);
      await expect(refused).rejects.toThrow("nobody knows whether the new session was made");
      expect(commands).toEqual(["-u", "new-session"]);
      expect(next).not.toHaveBeenCalled();
    });

    it.each([
      ["set-environment", new TmuxReadStopped()],
      ["set-environment", new TmuxError("no server running on /x", "TMUX_UNAVAILABLE")],
    ])("keeps a new session when %s fails with %s", async (command, failure) => {
      const commands: string[] = [];
      const freezing = async (args: readonly string[]) => {
        commands.push(args[0]!);
        if (args[0] === command) throw failure;
        return args[0] === "new-session" ? "901\t$0\t1234567890\n" : "";
      };
      await expect(creation([freezing])).rejects.toBeInstanceOf(TmuxSessionUnknownError);
      expect(commands).not.toContain("kill-session");
    });

    it("takes a refusal for no sessions only when the server is asked again", async () => {
      const refusing = async ([command]: readonly string[]) => {
        expect(command).not.toBe("new-session");
        throw new TmuxError("no server running on /x", "TMUX_UNAVAILABLE");
      };
      const frozen = new TmuxNotAnsweringError(new Error("refused."));
      await expect(creation([refusing], frozen)).rejects.toBe(frozen);
      // It ended: the next runner may start one.
      const empty = async ([command, second]: readonly string[]) => {
        if (second === "list-sessions")
          throw new TmuxError("no server running on /x", "TMUX_UNAVAILABLE");
        return command === "new-session" ? "901\t$0\t1234567890\n" : "";
      };
      await expect(creation([refusing, empty])).resolves.toMatchObject({ outcome: "created" });
      // The server goes on: the question is for the same one again, and its answer counts.
      let refusals = 1;
      const goesOn = async ([command, second]: readonly string[]) => {
        if (refusals-- > 0) throw new TmuxError("no server running on /x", "TMUX_UNAVAILABLE");
        expect(command).not.toBe("new-session");
        const mark = `${OPERATION}/new-0`;
        if (second === "list-sessions") return `9\t$1\t1234567890\t${mark}\tnew`;
        return second === "show-environment" ? `TMUX_IDE_SESSION_REQUEST=${mark}` : "";
      };
      await expect(creation([goesOn])).rejects.toMatchObject({ code: "operation_conflict" });
    });
  });

  it("makes an agent's new session on the server for new sessions, or says why not (#1241)", async () => {
    const provision = (sessionServer: () => Promise<SessionTmuxRun>) =>
      new FleetLifecycleAuthority({
        daemonInstanceId: GENERATION,
        productVersion: "2.8.0",
        startedAt: "2026-08-13T00:00:00.000Z",
        registry: { list: () => [], add: (input) => input as Workspace },
        readFleet: async () => [],
        runTmux: () => Promise.reject(new Error("not the server for sessions")),
        sessionServer,
      }).provisionAgent(OPERATION, GENERATION, {
        expectedCatalogRevision: fleetCatalogRevisionForFacts([]),
        command: "claude",
        harness: "claude",
        displayTitle: "Claude",
        target: { kind: "new-session", displayName: "Review", cwd: root() },
      });
    const commands: string[] = [];
    const run = async (args: readonly string[]) => {
      commands.push(args[0]!);
      return args[0] === "new-session" ? "$4\t%9" : "";
    };
    // This fleet never shows the pane, so the session is taken away again: there too.
    await expect(provision(async () => run)).rejects.toThrow("not confirmed");
    expect(commands.slice(0, 2)).toEqual(["-u", "new-session"]);
    expect(commands.at(-1)).toBe("kill-pane");
    const unknown = new TmuxNotAnsweringError(new Error("refused."));
    await expect(provision(() => Promise.reject(unknown))).rejects.toBe(unknown);
  });

  it("names the session that is there already, and how to end one that the app can't show", async () => {
    const registered: Workspace[] = [];
    let name = "";
    const cwd = root();
    const authority = new FleetLifecycleAuthority({
      daemonInstanceId: GENERATION,
      productVersion: "2.8.0",
      startedAt: "2026-08-13T00:00:00.000Z",
      registry: { list: () => registered } as never,
      readFleet: async () => [],
      runTmux: async () => "",
      sessionServer: async () => async (args) => {
        if (args[0] !== "new-session") return "";
        name = args[args.indexOf("-s") + 1]!;
        const stderr = `duplicate session: ${name}`;
        throw classifyTmuxError(Object.assign(new Error("Command failed"), { stderr }));
      },
    });
    const provision = () =>
      authority.provisionAgent(OPERATION, GENERATION, {
        expectedCatalogRevision: fleetCatalogRevisionForFacts([]),
        command: "claude",
        harness: "claude",
        displayTitle: "Claude",
        target: { kind: "new-session", displayName: "Review", cwd },
      });
    const refused = await provision().catch((error: Error) => error);
    expect(name).toMatch(/^review-/u);
    const exists = `The session "${name}" already exists. Use another name.`;
    expect(refused).toMatchObject({
      code: "workspace_conflict",
      message: `${exists} If you don't need it, end it and what runs in it with: tmux kill-session -t "=${name}"`,
    });
    // The app shows this one.
    registered.push({ sessionName: name } as Workspace);
    await expect(provision()).rejects.toMatchObject({ message: exists });
  });

  it("keeps an agent's new session that the catalog found while it was made (#1238)", async () => {
    const found: Workspace[] = [];
    const panes: FleetSessionFacts["panes"][number][] = [];
    const authority = new FleetLifecycleAuthority({
      daemonInstanceId: GENERATION,
      productVersion: "2.8.0",
      startedAt: "2026-08-13T00:00:00.000Z",
      registry: {
        list: () => found,
        add: () => {
          throw new Error("already exists");
        },
        renameSession: () => found[0]!,
        persist: (_name, config) => Object.assign(found[0]!, config),
      },
      readFleet: async () =>
        found.map(({ sessionName }) => ({
          ...{ name: sessionName, appCreated: true, cwd: "/", panes },
        })),
      runTmux: async () => "",
      sessionServer: async () => async (args) => {
        if (args[0] === "new-session") {
          const name = args[args.indexOf("-s") + 1]!;
          found.push({
            name,
            sessionName: name,
            projectDir: "/",
            ideConfigPath: null,
            addedAt: "",
          });
          return "$4\t%9";
        }
        const own = args[args.indexOf("@tmux_ide_pane_id") + 1]!;
        if (args.includes("@tmux_ide_pane_id"))
          panes.push({ runtimePaneId: "%9", semanticPaneId: own } as (typeof panes)[0]);
        expect(args[0]).not.toMatch(/^kill/u);
        return "";
      },
    });
    const made = await authority.provisionAgent(OPERATION, GENERATION, {
      expectedCatalogRevision: fleetCatalogRevisionForFacts([]),
      command: "claude",
      harness: "claude",
      displayTitle: "Claude",
      target: { kind: "new-session", displayName: "Review", cwd: root() },
    });
    expect(made).toMatchObject({ outcome: "created", workspaceName: found[0]!.name });
    // As one that we register ourselves.
    expect(found[0]).toMatchObject({ configKind: "none", hasWorkspaceConfig: false });
  });

  it("rolls back a fresh session without persisting registry intent when decoration fails", async () => {
    const cwd = root();
    const workspaces: Workspace[] = [];
    const calls: string[][] = [];
    const authority = new FleetLifecycleAuthority({
      daemonInstanceId: GENERATION,
      productVersion: "2.8.0",
      startedAt: "2026-08-13T00:00:00.000Z",
      registry: {
        list: () => [...workspaces],
        add: (input) => {
          const workspace = { ...input, addedAt: "2026-08-13T00:00:00.000Z" } as Workspace;
          workspaces.push(workspace);
          return workspace;
        },
      },
      readFleet: async () => [],
      runTmux: async (args) => {
        calls.push([...args]);
        if (args[0] === "new-session" && args.includes("-P")) return "$4\t%9";
        if (args.includes("@agent_launch")) throw new Error("decoration failed");
        return "";
      },
    });
    await expect(
      authority.provisionAgent(OPERATION, GENERATION, {
        expectedCatalogRevision: fleetCatalogRevisionForFacts([]),
        command: "claude",
        harness: "claude",
        displayTitle: "Claude",
        target: { kind: "new-session", displayName: "Review", cwd },
      }),
    ).rejects.toThrow("decoration failed");
    expect(workspaces).toEqual([]);
    expect(calls.find((args) => args[0] === "new-session")).toEqual([
      "new-session",
      "-d",
      "-P",
      "-F",
      "#{session_id}\t#{pane_id}",
      "-e",
      "COLORTERM=truecolor",
      "-e",
      "COLORFGBG=15;0",
      "-e",
      expect.stringMatching(
        new RegExp(`^TMUX_IDE_AGENT_REQUEST=${OPERATION}/\\w{32}\\.\\d{13}$`, "u"),
      ),
      "-s",
      expect.stringMatching(/^review-[0-9a-f]{20}$/u),
      "-c",
      realpathSync(cwd),
      "env -u NO_COLOR COLORTERM=truecolor COLORFGBG='15;0' claude",
    ]);
    expect(calls).toContainEqual(["kill-pane", "-t", "%9"]);
  });

  it("refuses to stop or restart a chat pane, and still lets its pane be killed (#896)", async () => {
    const cwd = root();
    const nowSec = Math.floor(Date.now() / 1000);
    const pane = (
      runtimePaneId: string,
      incarnation: number,
      chat: ChatPaneBadge | null,
    ): FleetSessionFacts["panes"][number] => ({
      runtimePaneId,
      semanticPaneId: `pane.${incarnation}`,
      incarnation,
      active: false,
      currentCommand: chat ? "node" : "claude",
      currentPath: cwd,
      agentStateRaw: `idle:${nowSec}`,
      agentStatusTextRaw: null,
      agentDisplayNameRaw: chat ? "Fix the flaky test" : null,
      agentHintRaw: chat ? null : "claude",
      chat,
    });
    const chatPane = pane("%2", 202, {
      chatId: "chat_abc123" as ChatPaneBadge["chatId"],
      harness: "claude-code",
    });
    const terminalPane = pane("%3", 303, null);
    const facts = (): FleetSessionFacts[] => [
      { name: "demo", appCreated: true, cwd, panes: [chatPane, terminalPane] },
    ];
    const calls: string[][] = [];
    const authority = new FleetLifecycleAuthority({
      daemonInstanceId: GENERATION,
      productVersion: "2.8.0",
      startedAt: "2026-08-13T00:00:00.000Z",
      registry: { list: () => [], add: () => ({}) as Workspace },
      readFleet: async () => facts(),
      runTmux: async (args) => {
        calls.push([...args]);
        if (args[0] === "display-message") return "claude\t/tmp\n";
        return "";
      },
    });
    const input = (
      target: FleetSessionFacts["panes"][number],
      mutation: "stop" | "restart" | "kill",
    ) => ({
      expectedCatalogRevision: fleetCatalogRevisionForFacts(facts()),
      fleetSessionId: fleetSessionIdForName("demo"),
      agentId: fleetAgentIdForPane("demo", target),
      mutation,
    });
    const operation = (n: number) =>
      `31dbe843-d1e8-42e6-b6d3-d994d9d3f5${n.toString(16).padStart(2, "0")}`;

    for (const [n, mutation] of (["stop", "restart"] as const).entries()) {
      const refused = authority.mutateAgent(operation(n), GENERATION, input(chatPane, mutation));
      await expect(refused).rejects.toBeInstanceOf(FleetLifecycleAuthorityError);
      await expect(refused).rejects.toMatchObject({
        code: "chat_pane",
        message: "Chats are stopped from the chat itself.",
      });
    }
    // Nothing reached the chat's pane: no interrupt, no respawn, no unset stamp.
    expect(calls.filter((args) => args.includes("%2"))).toEqual([]);

    // A terminal agent beside it is still stopped as before.
    await expect(
      authority.mutateAgent(operation(2), GENERATION, input(terminalPane, "stop")),
    ).resolves.toMatchObject({ outcome: "applied", mutation: "stop" });
    expect(calls.some((args) => args[3] === "%3" && args[5]?.startsWith("'send-keys'"))).toBe(true);
    // And still restarted.
    await expect(
      authority.mutateAgent(operation(4), GENERATION, input(terminalPane, "restart")),
    ).resolves.toMatchObject({ outcome: "applied", mutation: "restart" });
    expect(calls.some((args) => args[3] === "%3" && args[5]?.startsWith("'respawn-pane'"))).toBe(
      true,
    );

    // Killing the chat's pane is its close path; the chat runtime sees the pane go.
    await expect(
      authority.mutateAgent(operation(3), GENERATION, input(chatPane, "kill")),
    ).resolves.toMatchObject({ outcome: "applied", mutation: "kill" });
    expect(calls).toContainEqual([
      // tmux itself looks whether the pane still has the process that was listed.
      ...["if-shell", "-F", "-t", "%2", "#{==:#{pane_pid},202}"],
      ...["'kill-pane' '-t' '%2'", "display-message -p 'tmux-ide-pane-gone'"],
    ]);
  });
});
