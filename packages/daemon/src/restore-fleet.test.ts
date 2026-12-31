/**
 * restoreFleet over a fake tmux runner (#766): what the upgrade relies on.
 * No tmux runs; every command is recorded.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TmuxError } from "@tmux-ide/tmux-bridge";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { watchForAppArgv } from "./lib/chrome-updater-owner.ts";
import { snapshotToken } from "./restore-marks.ts";
import { processTicket } from "./tmux-upgrade/lock.ts";
import { readSnapshot, type FleetSnapshot } from "./tui/chrome/snapshot.ts";

const calls: string[][] = [];
let failOn: ((args: string[]) => boolean) | null = null;
/** How many changes were made, and which of them gets no answer. */
let changes = 0;
let lateAt = 0;
let prefs = { resumeAgents: false };
let liveSessions = "";
/** What `savedSessions` lists: id, server start, creation time, mark and name. */
let savedListing = "";
/** Whether nobody attached to the live sessions. */
let untouched = false;

const fake = vi.hoisted(() => ({ runTmux: (_args: string[]): string => "" }));
vi.mock("@tmux-ide/tmux-bridge", async (original) => {
  const bridge = await original<typeof import("@tmux-ide/tmux-bridge")>();
  return {
    ...bridge,
    runTmux: (args: string[]) => fake.runTmux(args),
    askTmux: (_server: unknown, args: string[]) => {
      try {
        return { answer: "output", output: fake.runTmux(args) };
      } catch (error) {
        const failure = new bridge.TmuxError((error as Error).message, "TMUX_ERROR");
        return { answer: "unknown", error: failure };
      }
    },
    changeTmux: (_server: unknown, args: string[]) => {
      const output = fake.runTmux(args);
      changes += 1;
      if (changes === lateAt)
        throw new bridge.TmuxError("tmux x did not answer within 10 s", "TMUX_TIMEOUT");
      return output;
    },
  };
});
fake.runTmux = (all) => {
  const args = all[0] === "-u" ? all.slice(1) : all;
  calls.push(args);
  if (failOn?.(args)) throw new Error(`tmux failed: ${args.join(" ")}`);
  if (args.includes("#{session_id} #{session_name}")) return liveSessions;
  if (args.some((arg) => arg.includes("#{session_created}"))) return savedListing;
  if (args.includes("#{session_id}\t#{start_time}\t#{session_name}"))
    return savedListing.replace(/^(\S+)\t(\S+)\t.*\t(.+)$/gmu, "$1\t$2\t$3");
  if (args[0] === "list-sessions")
    return args.includes("#{session_name}") ? savedListing.replace(/^.*\t/gmu, "") : "";
  if (args.includes("-P")) return args[0] === "split-window" ? "%2" : "@1";
  if (args.some((arg) => arg.includes("session_last_attached"))) return untouched ? "1" : "0";
  if (args[0] === "display-message") return "%1";
  return "";
};
vi.mock("./lib/project-registry.ts", () => ({
  listProjects: () => [{ name: "api", dir: "/work/api", configKind: "workspace" }],
}));
vi.mock("./lib/app-config.ts", async (original) => ({
  ...(await original<typeof import("./lib/app-config.ts")>()),
  loadAppConfig: () => ({ restore: prefs }),
}));
const adopted: string[] = [];
let adoptLate = false;
vi.mock("./tui/chrome/statusline.ts", () => ({
  adoptSession: (session: string) => {
    if (adoptLate) throw new TmuxError("tmux x did not answer within 10 s", "TMUX_TIMEOUT");
    adopted.push(session);
  },
}));
vi.mock("./tui/chrome/updater.ts", () => ({ startUpdaterIfNeeded: () => {} }));
const launched: string[] = [];
let launchLate = false;
let launchRefused = false;
vi.mock("./launch.ts", () => ({
  launch: async (dir: string) => {
    launched.push(dir);
    if (launchLate) throw new TmuxError("tmux x did not answer within 10 s", "TMUX_TIMEOUT");
    if (launchRefused) throw new TmuxError("no server running on /tmp/s", "TMUX_UNAVAILABLE");
  },
}));

const { restore, restoreFleet } = await import("./restore.ts");

const fleet = (): FleetSnapshot => ({
  version: 1,
  savedAt: "2026-11-10T09:00:00.000Z",
  sessions: ["api", "web"].map((name) => ({
    name,
    cwd: tmpdir(),
    adopted: false,
    windows: [
      {
        index: 0,
        name: "code",
        active: true,
        layout: "abcd,80x24,0,0{40x24,0,0,1,39x24,41,0,2}",
        panes: [
          {
            index: 0,
            cwd: tmpdir(),
            command: "claude",
            agent: "claude",
            agentSessionId: `0f3c9a2e-1111-4222-8333-944455556666-${name}`,
            agentState: null,
            title: "agent",
          },
          {
            index: 1,
            cwd: tmpdir(),
            command: null,
            agent: null,
            agentSessionId: null,
            agentState: null,
            title: "sh",
          },
        ],
      },
    ],
  })),
});

let dir = "";
let file = "";
beforeEach(() => {
  // Never run: the bridge is a fake.
  vi.stubEnv("TMUX_IDE_TMUX_BIN", "/bin/sh");
  calls.length = 0;
  launched.length = 0;
  adopted.length = 0;
  failOn = null;
  changes = 0;
  lateAt = 0;
  adoptLate = false;
  launchLate = false;
  launchRefused = false;
  savedListing = "";
  untouched = false;
  liveSessions = "$1 api\n$2 web\n";
  prefs = { resumeAgents: false };
  dir = mkdtempSync(join(tmpdir(), "restore-fleet-"));
  file = join(dir, "snapshot.json");
  writeFileSync(file, JSON.stringify(fleet()));
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

const resumes = () =>
  calls.filter((args) => args[0] === "send-keys" && args.some((a) => a.includes("--resume")));

describe("a change that tmux doesn't answer", () => {
  /** With a session that its project starts, two windows, a newer tmux's layout and a group. */
  const run = () => {
    const [api, web] = fleet().sessions;
    const window = web!.windows[0]!;
    const windows = [window, { ...window, index: 1, active: false, layout: '{"new":1}' }];
    const sessions = [
      { ...api!, app: true },
      { ...web!, windows, adopted: true, group: "g" },
      { ...web!, name: "view", windows, group: "g" },
    ];
    writeFileSync(file, JSON.stringify({ ...fleet(), sessions }));
    return restoreFleet({ from: file, resumeAgents: true });
  };

  it("ends the restore at that very step, whichever it is", async () => {
    await run();
    const steps = changes;
    expect(steps).toBeGreaterThan(20);
    for (let step = 1; step <= steps; step += 1) {
      calls.length = 0;
      changes = 0;
      lateAt = step;
      await expect(run(), `step ${step}`).rejects.toMatchObject({ code: "TMUX_UNKNOWN" });
      expect(changes, `step ${step}: ${calls.at(-1)?.join(" ")}`).toBe(step);
    }
  });

  it("ends the restore when the status bar gets no answer", async () => {
    adoptLate = true;
    await expect(run()).rejects.toMatchObject({ code: "TMUX_UNKNOWN" });
    expect(calls.at(-1)![0]).not.toBe("set-option");
    expect(calls.some((args) => args.includes("view"))).toBe(false);
  });

  it("puts the status bar on before the first command, and marks the session in between", async () => {
    const snapshot = fleet();
    snapshot.sessions = [{ ...snapshot.sessions[1]!, adopted: true }];
    writeFileSync(file, JSON.stringify(snapshot));
    await restoreFleet({ from: file, snapshotOnly: true, resumeAgents: true });
    expect(adopted).toEqual(["web"]);
    const marks = calls.map((args) => args.find((arg) => arg.startsWith(snapshotToken(snapshot))));
    const typed = calls.findIndex(([command]) => command === "send-keys");
    expect(marks[typed - 1]).toMatch(/:started-\d+-/u);
    expect(marks.filter(Boolean).at(-1)).toMatch(/:done$/u);
    // When the status bar stops it, nothing was typed.
    calls.length = 0;
    adoptLate = true;
    await expect(
      restoreFleet({ from: file, snapshotOnly: true, resumeAgents: true }),
    ).rejects.toMatchObject({ code: "TMUX_UNKNOWN" });
    expect(calls.flat().join(" ")).not.toMatch(/send-keys|:started-/u);
  });

  it.each([
    ["partial", false, []],
    ["partial", true, ["api"]],
    ["kept", false, []],
    ["kept", true, ["api"]],
    ["joined-done-1-x", true, []],
    ["joined-kept-1-x", false, []],
    ["joined-kept-1-x", true, ["api"]],
  ])("a session with the mark %s, with finish %s", async (mark, finish, failed) => {
    savedListing = `$1\t1\t1\t${snapshotToken(fleet())}:${mark}\tapi\n`;
    const outcome = await restoreFleet({ from: file, snapshotOnly: true, finish });
    expect(outcome.failed.filter((name) => name === "api")).toEqual(failed);
    expect(calls.flat().join(" ")).not.toContain("kill-session");
  });

  it("marks a session that joins a group with what its windows miss", async () => {
    const [, web] = fleet().sessions;
    const sessions = ["web", "view"].map((name) => ({ ...web!, name, group: "g" }));
    writeFileSync(file, JSON.stringify({ ...fleet(), sessions }));
    const last = () =>
      calls.flatMap((args) => args.filter((arg) => /^[0-9a-f]{16}:[a-z]+$/u.test(arg)));
    const run = (resumeAgents: boolean) =>
      restoreFleet({ from: file, snapshotOnly: true, resumeAgents });
    liveSessions += "$3 view\n";
    failOn = (args) => args[0] === "rename-window";
    await run(false);
    expect(last().map((mark) => mark.split(":")[1])).toEqual(["partial", "partial"]);
    calls.length = 0;
    await run(true);
    expect(last().map((mark) => mark.split(":")[1])).toEqual(["kept", "kept"]);
    calls.length = 0;
    failOn = null;
    await run(true);
    expect(last().map((mark) => mark.split(":")[1])).toEqual(["done", "done"]);
  });

  /** "api" and "web" share their windows; the live ones have these marks. */
  const group = (marks: Record<string, string>) => {
    const sessions = fleet().sessions.map((session) => ({ ...session, adopted: true, group: "g" }));
    writeFileSync(file, JSON.stringify({ ...fleet(), sessions }));
    const token = snapshotToken(readSnapshot(file)!);
    savedListing = Object.entries(marks)
      .map(([name, mark], at) => `$${at + 1}\t1\t1\t${token}:${mark}\t${name}\n`)
      .join("");
    liveSessions = "$1 api\n$2 web\n";
  };
  const marksOf = (name: string) =>
    calls
      .filter(
        (args) =>
          args.includes("@tmux_ide_restore") &&
          // The target of the mark: the last one, after that of a `new-session`.
          [`=${name}:`, name === "api" ? "$1:" : "$2:"].includes(args[args.lastIndexOf("-t") + 1]!),
      )
      .map((args) =>
        args
          .at(-1)!
          .split(":")[1]!
          .replace(/-?\d+-.*/u, ""),
      );

  it("tells a session that it joins finished windows, until its own steps are done", async () => {
    group({ api: "done" });
    await restoreFleet({ from: file, snapshotOnly: true });
    expect(marksOf("web")).toEqual(["joined-done", "done"]);
    // One step failed: the next restore tries that again, and leaves the windows alone.
    calls.length = 0;
    failOn = (args) => args[0] === "select-window" || args[0] === "list-windows";
    const failed = await restoreFleet({ from: file, snapshotOnly: true });
    expect(failed.failed).toEqual(["web"]);
    expect(marksOf("web")).toEqual(["joined-done", "joined-done"]);
  });

  it("never ends a session that joined finished windows, also when it is the last one", async () => {
    group({ web: "joined-done-1-x" });
    untouched = true;
    const outcome = await restoreFleet({ from: file, snapshotOnly: true, finish: true });
    expect(outcome.failed).toEqual([]);
    expect(calls.flat().join(" ")).not.toContain("kill-session");
    expect(marksOf("web")).toEqual(["done"]);
    expect(marksOf("api")).toEqual(["joined-done", "done"]);
    expect(adopted).toEqual(["web", "api"]);
    const looked = () => calls.filter(([command]) => command === "list-windows").length;
    expect(looked()).toBe(2);
    // Somebody attached to it: the window that it shows stays.
    calls.length = 0;
    untouched = false;
    await restoreFleet({ from: file, snapshotOnly: true, finish: true });
    expect(looked()).toBe(1);
  });

  it("calls a session incomplete that joins half-built windows", async () => {
    // Somebody attached to it, so it stays.
    group({ api: "1-x" });
    await restoreFleet({ from: file, snapshotOnly: true });
    expect(marksOf("web")).toEqual(["", "partial"]);
  });

  it("ends a half-built group only when nothing runs in it", async () => {
    // The fake lists no panes, which counts as busy.
    untouched = true;
    group({ api: "1-x", web: "1-x" });
    await restoreFleet({ from: file, snapshotOnly: true });
    expect(calls.flat().join(" ")).not.toContain("kill-session");
    // The windows of this one stay with the other session.
    group({ api: "done", web: "1-x" });
    await restoreFleet({ from: file, snapshotOnly: true });
    expect(calls.flat().join(" ")).toContain("kill-session -t '$2'");
  }, 15_000);

  it.each([[""], ["started-"], ["joined-done-"]])(
    "leaves the sessions of a restore that runs (%s)",
    async (state) => {
      const mark = `${snapshotToken(fleet())}:${state}${processTicket(process.ppid)}`;
      savedListing = `$1\t1\t1\t${mark}\tapi\n`;
      const options = { from: file, snapshotOnly: true };
      await expect(restoreFleet(options)).rejects.toMatchObject({ code: "RESTORE_RUNNING" });
      expect(changes).toBe(0);
      await expect(restoreFleet({ ...options, dryRun: true })).resolves.toBeDefined();
    },
  );

  it("doesn't build a project's session itself when its start got no answer", async () => {
    launchLate = true;
    await expect(run()).rejects.toMatchObject({
      code: "TMUX_UNKNOWN",
      message: expect.stringMatching(/leaves api as it is[^]*tmux-ide stop api$/u),
    });
    expect(changes).toBe(0);
  });

  it("doesn't build it itself either when a frozen tmux refused its start", async () => {
    launchRefused = true;
    // A plain list: only the question after the start.
    failOn = (args) => args.join(" ") === "list-sessions";
    await expect(run()).rejects.toMatchObject({
      code: "TMUX_UNKNOWN",
      message: expect.stringMatching(
        /tmux failed: list-sessions[^]*leaves api as it is[^]*tmux-ide stop api$/u,
      ),
    });
    expect(changes).toBe(0);
    // One that surely runs, or surely doesn't: restore builds the session as before.
    failOn = null;
    expect((await run()).restored).toContain("api");
  });

  it("says that ending a session with half its commands typed runs them again", async () => {
    savedListing = `$1\t1\t1\t${snapshotToken(fleet())}:started-1-x\tapi\n`;
    const socket = join(dir, "s.sock");
    await expect(restore({ from: file, socket })).rejects.toMatchObject({
      message: expect.stringMatching(/started in api, and .+ runs all of them again\.$/mu),
    });
  });

  it("says what is known, and what to do next", async () => {
    vi.stubEnv("TMUX", "/tmp/s,1,0");
    lateAt = 1;
    await expect(restore({ from: file, snapshotOnly: true, dryRun: false })).rejects.toThrow(
      [
        "Some sessions may already be back.",
        "Restore stopped: tmux x did not answer within 10 s. Nobody knows whether tmux still does this step.",
        "When tmux answers again, run the same command again. It finishes the sessions that restore left half built, makes none twice, and types no command twice.",
      ].join("\n"),
    );
  });
});

describe("restoreFleet", () => {
  it("relaunches a config-backed session from its config unless snapshotOnly", async () => {
    // Plain restore --from: the workspace config wins for "api".
    const plain = await restoreFleet({ from: file });
    expect(launched).toEqual(["/work/api"]);
    expect(plain.launched).toEqual(["api"]);
    expect(plain.restored).toEqual(["web"]);

    launched.length = 0;
    const pinned = await restoreFleet({ from: file, snapshotOnly: true });
    expect(launched).toEqual([]);
    expect(pinned.restored).toEqual(["api", "web"]);
  });

  it("ORs the config default into resume only when resumeFromConfig is on", async () => {
    prefs = { resumeAgents: true };
    await restoreFleet({ from: file, snapshotOnly: true, resumeFromConfig: false });
    expect(resumes()).toEqual([]);
    calls.length = 0;
    await restoreFleet({ from: file, snapshotOnly: true });
    expect(resumes()).toHaveLength(2);
    calls.length = 0;
    prefs = { resumeAgents: false };
    await restoreFleet({
      from: file,
      snapshotOnly: true,
      resumeAgents: true,
      resumeFromConfig: false,
    });
    expect(resumes()).toHaveLength(2);
  });

  it("gives the status bar back only to a session that showed it (#548)", async () => {
    const snapshot = fleet();
    const [api, web] = snapshot.sessions;
    Object.assign(api!, { adopted: true, chrome: false });
    Object.assign(web!, { adopted: true, chrome: true });
    writeFileSync(file, JSON.stringify(snapshot));
    await restoreFleet({ from: file, snapshotOnly: true });
    expect(adopted).toEqual(["web"]);
    expect(calls).toContainEqual(["set-option", "-t", "$1:", "@tmux_ide_adopted", "1"]);

    // A snapshot of 2.9.32 or earlier does not say: adopt, as it did.
    adopted.length = 0;
    delete api!.chrome;
    writeFileSync(file, JSON.stringify(snapshot));
    await restoreFleet({ from: file, snapshotOnly: true });
    expect(adopted).toEqual(["api", "web"]);
  });

  it("marks a session the app has too before adopting it, so unadopt can tell", async () => {
    const snapshot = fleet();
    const [api, web] = snapshot.sessions;
    Object.assign(api!, { adopted: true, chrome: true, app: true });
    Object.assign(web!, { adopted: true, chrome: true, app: false });
    writeFileSync(file, JSON.stringify(snapshot));
    await restoreFleet({ from: file, snapshotOnly: true });
    expect(adopted).toEqual(["api", "web"]);
    expect(calls.filter((argv) => argv.includes("@tmux_ide_adopted"))).toEqual([
      ["set-option", "-t", "$1:", "@tmux_ide_adopted", "1"],
    ]);
  });

  it("labels a relaunched session the app has too", async () => {
    const snapshot = fleet();
    Object.assign(snapshot.sessions[0]!, { adopted: true, chrome: true, app: true });
    writeFileSync(file, JSON.stringify(snapshot));
    await restoreFleet({ from: file });
    expect(calls).toContainEqual(watchForAppArgv("$1:"));
  });

  it("goes on when a relaunched project no longer starts a session of that name", async () => {
    const snapshot = fleet();
    for (const session of snapshot.sessions)
      Object.assign(session, { adopted: true, chrome: true, app: true });
    writeFileSync(file, JSON.stringify(snapshot));
    // The config of "api" now names its session "other".
    liveSessions = "$1 other\n$2 web\n";
    const outcome = await restoreFleet({ from: file });
    expect(outcome.launched).toEqual(["api"]);
    expect(outcome.restored).toEqual(["web"]);
    expect(outcome.failed).toEqual([]);
    expect(adopted).toEqual(["web"]);
  });

  it("rebuilds the rest when one session fails, and lists the failure", async () => {
    failOn = (args) => args[0] === "new-session" && args.includes("api");
    const outcome = await restoreFleet({ from: file, snapshotOnly: true });
    expect(outcome.failed).toEqual(["api"]);
    expect(outcome.restored).toEqual(["web"]);
  });

  it("rebuilds nothing when it can't read what runs (#1236)", async () => {
    failOn = (args) => args[0] === "list-sessions";
    await expect(restoreFleet({ from: file, snapshotOnly: true })).rejects.toMatchObject({
      code: "TMUX_UNKNOWN",
    });
    expect(calls.every((args) => args[0] === "list-sessions")).toBe(true);
  });

  it("calls no session missing when it can't read the panes afterwards (#1236)", async () => {
    const run = () => restore({ from: file, socket: join(dir, "s"), json: true });
    failOn = (args) => args[0] === "list-panes" && args.includes("-a");
    await expect(run()).rejects.toMatchObject({
      code: "TMUX_UNKNOWN",
      message: expect.stringMatching(/^Some sessions may already be back\./u),
    });
    // Before anything was made.
    failOn = (args) => args[0] === "list-sessions";
    await expect(run()).rejects.toThrow(
      /^Your sessions may all still be there\. Nothing was changed\./u,
    );
  });

  it("says so when something else takes a saved name during the restore", async () => {
    failOn = (args) => {
      if (args[0] !== "new-session" || !args.includes("api")) return false;
      const now = Math.floor(Date.now() / 1000);
      savedListing = `$9\t${now}\t${now}\t\tapi\n`;
      return true;
    };
    const outcome = await restoreFleet({ from: file, snapshotOnly: true, finish: true });
    expect(outcome).toMatchObject({ failed: ["api"], restored: ["web"] });
    expect(outcome.others).toMatchObject([{ name: "api", id: "$9", freeName: "api-2" }]);
    expect(outcome.problems).toEqual([expect.stringMatching(/session api .* not the saved one/u)]);
    expect(calls.some((args) => args.join(" ").includes("kill-session"))).toBe(false);
  });

  it("knows the sessions the snapshot was taken of from ones made after it", async () => {
    // The snapshot is of 09:00:00.900.
    const saved = Date.parse("2026-11-10T09:00:00.000Z") / 1000;
    writeFileSync(file, JSON.stringify({ ...fleet(), savedAt: "2026-11-10T09:00:00.900Z" }));
    const others = async (started: number, created: number) => {
      savedListing = `$1\t${started}\t${created}\t\tapi\n`;
      failOn = (args) => args[0] === "new-session" && args.includes("api");
      const outcome = await restoreFleet({ from: file, snapshotOnly: true, finish: true });
      return outcome.others.map(({ name }) => name);
    };
    expect(await others(saved - 60, saved)).toEqual([]);
    // Made after it, on the same server or on a new one.
    expect(await others(saved - 60, saved + 1)).toEqual(["api"]);
    expect(await others(saved + 2, saved + 2)).toEqual(["api"]);
    // The new server may have started in the same second: in doubt, it is reported.
    expect(await others(saved, saved)).toEqual(["api"]);
  });

  it("gives a session of a group its leader's windows instead of copies", async () => {
    const snapshot = fleet();
    for (const session of snapshot.sessions) session.group = "api";
    writeFileSync(file, JSON.stringify(snapshot));
    const outcome = await restoreFleet({ from: file, snapshotOnly: true, resumeAgents: true });
    expect(outcome.restored).toEqual(["api", "web"]);
    const joined = ["new-session", "-d", "-s", "web", "-t", "=api:"];
    expect(calls.map((args) => args.slice(0, joined.length))).toContainEqual(joined);
    expect(resumes()).toHaveLength(1);

    // When the first one can't be made, the next one gets the windows.
    calls.length = 0;
    failOn = (args) => args[0] === "new-session" && args.includes("api");
    await restoreFleet({ from: file, snapshotOnly: true, resumeAgents: true });
    expect(resumes()).toHaveLength(1);
  });

  it("starts no agent before every window is there, and marks a session at both ends", async () => {
    const snapshot = fleet();
    const [api] = snapshot.sessions;
    api!.windows.push({ ...api!.windows[0]!, index: 1, active: false });
    snapshot.sessions = [api!];
    writeFileSync(file, JSON.stringify(snapshot));
    await restoreFleet({ from: file, snapshotOnly: true, resumeAgents: true });
    const at = (match: (args: string[]) => boolean) => calls.findIndex(match);
    const typed = at((args) => args[0] === "send-keys");
    expect(typed).toBeGreaterThan(at((args) => args[0] === "new-window"));
    // The mark is in the command that makes the session, so none is ever without one.
    const create = calls[at((args) => args[0] === "new-session")]!;
    expect(create.slice(create.indexOf(";"))).toEqual([
      ...[";", "set-option", "-t", "=api:", "@tmux_ide_restore"],
      expect.stringMatching(new RegExp(`^[0-9a-f]{16}:${process.pid}-`, "u")),
    ]);
    expect(calls.at(-1)).toEqual([
      ...["set-option", "-t", "$1:", "@tmux_ide_restore"],
      expect.stringMatching(/^[0-9a-f]{16}:done$/u),
    ]);
  });

  it("still makes a session whose name tmux can't address", async () => {
    const snapshot = fleet();
    snapshot.sessions[0]!.name = "a:b";
    writeFileSync(file, JSON.stringify(snapshot));
    await restoreFleet({ from: file, snapshotOnly: true });
    const create = calls.find((args) => args[0] === "new-session")!;
    expect(create).toContain("a:b");
    expect(create).not.toContain(";");
  });

  it("opens a conversation once when its window is linked into two sessions", async () => {
    const snapshot = fleet();
    for (const session of snapshot.sessions)
      session.windows[0]!.panes[0]!.agentSessionId = "0f3c9a2e-1111-4222-8333-944455556666";
    writeFileSync(file, JSON.stringify(snapshot));
    await restoreFleet({ from: file, snapshotOnly: true, resumeAgents: true });
    expect(resumes()).toHaveLength(1);
  });

  it("types each saved command once, or the agent's resume command in its place", async () => {
    const snapshot = fleet();
    for (const session of snapshot.sessions) session.windows[0]!.panes[1]!.command = "make watch;";
    writeFileSync(file, JSON.stringify(snapshot));
    await restoreFleet({
      ...{ from: file, snapshotOnly: true },
      ...{ resumeAgents: true, runCommands: true },
    });
    const typed = calls.filter((args) => args[0] === "send-keys" && args.includes("-l"));
    expect(typed.map((args) => args.at(-1))).toEqual([
      ...[expect.stringContaining("--resume"), "make watch;"],
      ...[expect.stringContaining("--resume"), "make watch;"],
    ]);
    expect(calls.filter((args) => args[0] === "send-keys" && args.at(-1) === "Enter")).toHaveLength(
      4,
    );
  });

  it("refuses a missing or unreadable --from file", async () => {
    await expect(restoreFleet({ from: join(dir, "nope.json") })).rejects.toThrow(
      /no readable snapshot at/,
    );
  });
});
