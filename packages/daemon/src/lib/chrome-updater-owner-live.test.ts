/**
 * Replacing the chrome updater of another version, on private tmux servers.
 * The updaters are stand-ins that only record themselves the way each version
 * does; `-S` in the runner keeps every command on the test's own server.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { APP_SESSION_OPTION, sessionTarget, UPDATER_SESSION } from "./chrome-front-door.ts";
import {
  awaitUpdaterRecord,
  claimUpdaterRecord,
  forgetUpdaterArgv,
  replaceOtherUpdater as replace,
  resumeUpdaterArgv,
  retireUpdaterArgv,
  startUpdaterArgv,
  stopUnneededUpdaterArgv,
  UPDATER_IDLE_OPTION,
  UPDATER_PID_OPTION,
  UPDATER_VERSION_OPTION,
  unwatchForUnadoptArgv,
  watchForAdoptArgv,
  watchForAppArgv,
} from "./chrome-updater-owner.ts";

vi.setConfig({ testTimeout: 30_000 });

const VERSION = "9.9.9";
/** A real updater would write to the home folder of whoever runs the test. */
const SPAWN = ["new-session", "-d", "-s", UPDATER_SESSION, "exec sleep 601"];
const replaceOtherUpdater = (at: (args: string[]) => string, version: string) =>
  replace(at, version, SPAWN);
let root: string;
const servers = () => [join(root, "a"), join(root, "b")];
const on =
  (socket: string) =>
  (args: string[]): string =>
    execFileSync("tmux", ["-S", socket, "-f", "/dev/null", ...args], {
      encoding: "utf8",
      env: { ...process.env, TMUX: "" },
      stdio: ["ignore", "pipe", "pipe"],
    });
let run: (args: string[]) => string;

const sessions = () => run(["list-sessions", "-F", "#{session_name}"]).split("\n").filter(Boolean);
const updaterPid = (at = run) =>
  Number(at(["display-message", "-p", "-t", `=${UPDATER_SESSION}:`, "#{pane_pid}"]).trim());
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
/** As 2.9.32 does: the pid, no version. */
const startOldUpdater = (at = run, session = UPDATER_SESSION) => {
  at(["new-session", "-d", "-s", session, "exec sleep 600"]);
  const pid = Number(at(["display-message", "-p", "-t", `=${session}:`, "#{pane_pid}"]).trim());
  at(["set-option", "-s", UPDATER_PID_OPTION, String(pid)]);
  return pid;
};
const markOpened = (session: string) =>
  run(["set-option", "-t", session, "@tmux_ide_adopted", "1"]);
const markAdopted = (session: string) => {
  markOpened(session);
  run(["set-option", "-t", session, "status-format[1]", "#[align=left]#{@tmux_ide_status}"]);
};

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "tmux-ide-owner-"));
  run = on(servers()[0]!);
  run(["new-session", "-d", "-s", "work", "exec sleep 600"]);
});
afterEach(() => {
  for (const socket of servers())
    try {
      on(socket)(["kill-server"]);
    } catch {
      // not started
    }
  rmSync(root, { recursive: true, force: true });
});

describe("replaceOtherUpdater", () => {
  it.each([
    ["adopted", markAdopted],
    ["opened", markOpened],
  ])("replaces the updater of 2.9.32 where a session is %s", async (_kind, mark) => {
    mark("work");
    const old = startOldUpdater();
    replaceOtherUpdater(run, VERSION);
    await vi.waitFor(() => expect(alive(old)).toBe(false));
    expect(sessions()).toEqual([UPDATER_SESSION, "work"]);
    expect(updaterPid()).not.toBe(old);
    expect(run(["show-options", "-s"])).not.toContain("@tmux_ide_updater_pid");
  });

  it("keeps the tmux server when the old updater is its last session", async () => {
    const old = startOldUpdater();
    run(["set-option", "-s", "@mine", "kept"]);
    run(["kill-session", "-t", "=work"]);
    replaceOtherUpdater(run, VERSION);
    await vi.waitFor(() => expect(alive(old)).toBe(false));
    expect(sessions()).toEqual([UPDATER_SESSION]);
    expect(run(["show-options", "-sqv", "@mine"])).toBe("kept\n");
    // Nor does unadopt end it.
    run(stopUnneededUpdaterArgv());
    expect(sessions()).toEqual([UPDATER_SESSION]);
  });

  it("replaces one that runs under the shell of its pane, as with tcsh or ksh", async () => {
    markOpened("work");
    run(["new-session", "-d", "-s", UPDATER_SESSION, "sleep 600; :"]);
    const child = await vi.waitFor(() => {
      const pid = execFileSync("pgrep", ["-P", String(updaterPid())], { encoding: "utf8" }).trim();
      expect(pid).toMatch(/^\d+$/u);
      return Number(pid);
    });
    run(["set-option", "-s", UPDATER_PID_OPTION, String(child)]);
    const shell = updaterPid();
    replaceOtherUpdater(run, VERSION);
    expect(updaterPid()).not.toBe(shell);
    await vi.waitFor(() => expect(alive(shell)).toBe(false));
    await vi.waitFor(() => expect(alive(child)).toBe(false));
  });

  it("comes back for the next session the app opens if ours never got to run", () => {
    startOldUpdater();
    replaceOtherUpdater(run, VERSION);
    run(["kill-session", "-t", `=${UPDATER_SESSION}`]);
    run(resumeUpdaterArgv(SPAWN));
    expect(sessions()).toEqual([UPDATER_SESSION, "work"]);
  });

  it.each([
    ["and it runs", true],
    ["and it still starts", false],
  ])("does nothing when another client replaced it in between, %s", (_state, claimed) => {
    markOpened("work");
    startOldUpdater();
    let ours = 0;
    replaceOtherUpdater((args) => {
      if (args[0] === "if-shell") {
        replaceOtherUpdater(run, VERSION);
        ours = updaterPid();
        if (claimed) claimUpdaterRecord(run, ours, VERSION, "");
      }
      return run(args);
    }, VERSION);
    expect(updaterPid()).toBe(ours);
    expect(run(["show-options", "-sqv", UPDATER_VERSION_OPTION]).trim()).toBe(
      claimed ? `${ours} ${VERSION}` : "",
    );
  });

  it("replaces another recorded version and leaves its own", () => {
    const pid = startOldUpdater();
    expect(claimUpdaterRecord(run, pid, VERSION, String(pid))).toBe(true);
    replaceOtherUpdater(run, VERSION);
    expect(updaterPid()).toBe(pid);
    replaceOtherUpdater(run, "unknown");
    expect(updaterPid()).toBe(pid);
    replaceOtherUpdater(run, "9.9.10");
    expect(updaterPid()).not.toBe(pid);
    expect(run(["show-options", "-sqv", UPDATER_PID_OPTION])).toBe("");
    expect(run(["show-options", "-sqv", UPDATER_VERSION_OPTION])).toBe("");
  });

  it("does not take an old updater for its own by a record left behind", () => {
    run(["set-option", "-s", UPDATER_VERSION_OPTION, `1 ${VERSION}`]);
    const old = startOldUpdater();
    replaceOtherUpdater(run, VERSION);
    expect(updaterPid()).not.toBe(old);
  });

  it("leaves a session of that name alone that is no recorded updater", () => {
    markAdopted("work");
    run(["new-session", "-d", "-s", UPDATER_SESSION, "exec sleep 600"]);
    const pid = updaterPid();
    replaceOtherUpdater(run, VERSION);
    expect(updaterPid()).toBe(pid);
    run(["set-option", "-s", UPDATER_PID_OPTION, String(process.pid)]);
    replaceOtherUpdater(run, VERSION);
    expect(updaterPid()).toBe(pid);
  });

  it("leaves a recorded process alone that runs in another session", () => {
    startOldUpdater(run, "mine");
    replaceOtherUpdater(run, VERSION);
    expect(sessions()).toEqual(["mine", "work"]);
  });

  it("leaves the updater of another tmux server alone", () => {
    const other = on(servers()[1]!);
    const pid = startOldUpdater(other);
    run(["set-option", "-s", UPDATER_PID_OPTION, String(pid)]);
    replaceOtherUpdater(run, VERSION);
    expect(updaterPid(other)).toBe(pid);
    expect(alive(pid)).toBe(true);
  });
});

describe("one updater, while a session needs it", () => {
  it("starts beside none, and only one", () => {
    run(startUpdaterArgv(SPAWN));
    const pid = updaterPid();
    run(startUpdaterArgv(SPAWN));
    expect(updaterPid()).toBe(pid);
    expect(sessions()).toEqual([UPDATER_SESSION, "work"]);
  });

  it("gives the record to one of two that start at once", () => {
    expect(claimUpdaterRecord(run, 11, VERSION, "")).toBe(true);
    expect(claimUpdaterRecord(run, 12, VERSION, "")).toBe(false);
    run(forgetUpdaterArgv(12));
    expect(run(["show-options", "-sqv", UPDATER_PID_OPTION]).trim()).toBe("11");
    run(forgetUpdaterArgv(11));
    expect(run(["show-options", "-s"])).not.toContain("@tmux_ide_updater");
  });

  it("stops on unadopt once no session is watched", () => {
    markOpened("work");
    run(SPAWN);
    run(stopUnneededUpdaterArgv());
    expect(sessions()).toContain(UPDATER_SESSION);
    run(["set-option", "-u", "-t", "work", "@tmux_ide_adopted"]);
    run(stopUnneededUpdaterArgv());
    expect(sessions()).toEqual(["work"]);
  });

  it("retires by itself, and comes back for the next session the app opens", () => {
    const pane = (session: string) =>
      run(["display-message", "-p", "-t", `=${session}:`, "#{pane_id}"]).trim();
    run(resumeUpdaterArgv(SPAWN));
    expect(sessions()).toEqual(["work"]);
    run(SPAWN);
    markOpened("work");
    run(retireUpdaterArgv(pane(UPDATER_SESSION)));
    expect(sessions()).toContain(UPDATER_SESSION);
    run(["set-option", "-u", "-t", "work", "@tmux_ide_adopted"]);
    // Run by hand in someone's own session, it is not ours to close.
    run(retireUpdaterArgv(pane("work")));
    expect(sessions()).toEqual([UPDATER_SESSION, "work"]);
    run(retireUpdaterArgv(pane(UPDATER_SESSION)));
    expect(sessions()).toEqual(["work"]);

    run(resumeUpdaterArgv(SPAWN));
    run(resumeUpdaterArgv(SPAWN));
    expect(sessions()).toEqual([UPDATER_SESSION, "work"]);
    claimUpdaterRecord(run, updaterPid(), VERSION, "");
    expect(run(["show-options", "-sqv", UPDATER_IDLE_OPTION])).toBe("");
  });

  it("stays as the last session, which would end the tmux server", () => {
    run(SPAWN);
    run(["kill-session", "-t", "=work"]);
    const only = run(["list-panes", "-a", "-F", "#{pane_id}"]).trim();
    run(retireUpdaterArgv(only));
    expect(sessions()).toEqual([UPDATER_SESSION]);
  });
});

describe("awaitUpdaterRecord", () => {
  it("waits for one that has not recorded itself yet, and not for ours", async () => {
    run(["new-session", "-d", "-s", UPDATER_SESSION, "exec sleep 600"]);
    const pid = updaterPid();
    let asked = 0;
    const recordsLater = (args: string[]) => {
      if ((asked += 1) === 3) run(["set-option", "-s", UPDATER_PID_OPTION, String(pid)]);
      return run(args);
    };
    awaitUpdaterRecord(recordsLater, SPAWN, 20_000);
    expect(asked).toBe(3);

    run(["set-option", "-su", UPDATER_PID_OPTION]);
    asked = 10;
    awaitUpdaterRecord(recordsLater, SPAWN, 0);
    expect(asked).toBe(11);

    run(["kill-session", "-t", `=${UPDATER_SESSION}`]);
    run(SPAWN);
    awaitUpdaterRecord(recordsLater, SPAWN, 20_000);
    expect(asked).toBe(12);
  });
});

describe("whose session it is, for unadopt", () => {
  const label = (option: string) => run(["show-options", "-qv", "-t", "work", option]).trim();
  const watched = () => label("@tmux_ide_adopted") === "1";

  it("lets go of a session that only adopt took", () => {
    run(watchForAdoptArgv("=work:"));
    markAdopted("work");
    expect(label(APP_SESSION_OPTION)).toBe("");
    run(unwatchForUnadoptArgv("=work:"));
    expect(watched()).toBe(false);
  });

  it.each([
    [
      "opened before adopt",
      () => (markOpened("work"), run(watchForAdoptArgv("=work:")), markAdopted("work")),
    ],
    ["opened after adopt", () => (markAdopted("work"), run(watchForAppArgv("=work:")))],
    ["not adopted", () => run(watchForAppArgv("=work:"))],
    ...["@tmux_ide_workspace_promoted_v1", "@tmux_ide_workspace_open_v1"].map(
      (option) =>
        [
          `adopted, with ${option} of an earlier release`,
          () => (markAdopted("work"), run(["set-option", "-t", "work", option, "1"])),
        ] as const,
    ),
  ] as const)("keeps watching a session the app has: %s", (_how, prepare) => {
    prepare();
    run(unwatchForUnadoptArgv("=work:"));
    expect(watched()).toBe(true);
  });

  it("adds no label to a session that is only opened", () => {
    run(watchForAppArgv("=work:"));
    expect(label(APP_SESSION_OPTION)).toBe("");
  });
});

describe("sessionTarget", () => {
  it("finds a session by exactly its name, whatever tmux would take it for", () => {
    run(["rename-window", "-t", "=work:", "zsh"]);
    // `$0` is the id of another session here, `wor` the start of its name.
    for (const name of ["a.b", "c:d", "=eq", "$0", "$x", "@1", "%1", "ż ó"]) {
      run(["new-session", "-d", "-s", name, "exec sleep 600"]);
      const target = sessionTarget(run, name);
      expect(run(["-u", "display-message", "-p", "-t", target, "#{session_name}"])).toBe(
        `${name}\n`,
      );
    }
    for (const name of ["z", "zsh", "wor", "=work", "work:", "eq", ""])
      expect(() => sessionTarget(run, name)).toThrow("No tmux session is named");
  });
});
