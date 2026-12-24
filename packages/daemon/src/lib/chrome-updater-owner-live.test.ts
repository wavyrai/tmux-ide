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
import { UPDATER_SESSION } from "./chrome-front-door.ts";
import {
  recordUpdater,
  replaceOtherUpdater,
  UPDATER_PID_OPTION,
  UPDATER_VERSION_OPTION,
} from "./chrome-updater-owner.ts";

vi.setConfig({ testTimeout: 30_000 });

const VERSION = "9.9.9";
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
  it("replaces the updater of 2.9.32 where a session is adopted", async () => {
    markAdopted("work");
    const old = startOldUpdater();
    // A real updater would write to the home folder of whoever runs the test.
    replaceOtherUpdater(
      (args) => run(args[0] === "new-session" ? [...args.slice(0, -1), "exec sleep 600"] : args),
      VERSION,
    );
    await vi.waitFor(() => expect(alive(old)).toBe(false));
    expect(sessions()).toEqual([UPDATER_SESSION, "work"]);
    expect(updaterPid()).not.toBe(old);
    expect(run(["show-options", "-s"])).not.toContain("@tmux_ide_updater");
  });

  it("starts ours only for a session adopt drew in", () => {
    const starts = (prepare: (session: string) => void) => {
      const calls: string[][] = [];
      prepare("work");
      startOldUpdater();
      replaceOtherUpdater((args) => {
        calls.push(args);
        return args[0] === "new-session" ? "" : run(args);
      }, VERSION);
      expect(sessions()).toEqual(["work"]);
      return calls.filter((args) => args[0] === "new-session").length;
    };
    expect(starts(markOpened)).toBe(0);
    expect(starts(markAdopted)).toBe(1);
  });

  it("replaces another recorded version and leaves its own", () => {
    markOpened("work");
    const pid = startOldUpdater();
    recordUpdater(run, pid, VERSION);
    replaceOtherUpdater(run, VERSION);
    expect(updaterPid()).toBe(pid);
    replaceOtherUpdater(run, "unknown");
    expect(updaterPid()).toBe(pid);
    replaceOtherUpdater(run, "9.9.10");
    expect(sessions()).toEqual(["work"]);
    expect(run(["show-options", "-s"])).not.toContain("@tmux_ide_updater");
  });

  it("does not take an old updater for its own by a record left behind", () => {
    markOpened("work");
    run(["set-option", "-s", UPDATER_VERSION_OPTION, `1 ${VERSION}`]);
    startOldUpdater();
    replaceOtherUpdater(run, VERSION);
    expect(sessions()).toEqual(["work"]);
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

  it("does nothing without a tmux server", () => {
    run(["kill-server"]);
    expect(() => replaceOtherUpdater(run, VERSION)).not.toThrow();
  });
});
