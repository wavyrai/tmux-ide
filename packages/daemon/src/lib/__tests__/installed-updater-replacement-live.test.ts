/**
 * An updater of another version gives way to the built CLI's own, when that
 * CLI adopts a session and when its daemon starts (#548). The old one is a
 * stand-in that records itself as 2.9.32 does. TMUX_IDE_OLD_CLI names a real
 * older `cli.js` to run in its place.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { UPDATER_SESSION } from "../chrome-front-door.ts";
import { UPDATER_PID_OPTION, UPDATER_VERSION_OPTION } from "../chrome-updater-owner.ts";
import {
  assertUnifiedSocket,
  createPrivateFleet,
  repoRoot,
  tmuxAvailable,
  type PrivateFleet,
} from "./installed-recovery-fixture.ts";

describe.skipIf(!tmuxAvailable).sequential("replacing an older chrome updater (live)", () => {
  let fleet: PrivateFleet;
  const cli = process.env.TMUX_IDE_QUALIFY_CLI ?? join(repoRoot, "bin/cli.js");
  const version = JSON.parse(readFileSync(join(cli, "../../package.json"), "utf8")).version;
  const option = (name: string) => fleet.tmux("show-options", "-sqv", name);
  const panePid = () =>
    fleet.tmux("display-message", "-p", "-t", `=${UPDATER_SESSION}:`, "#{pane_pid}");
  const borders = (session: string) =>
    fleet.tmux("list-windows", "-t", session, "-F", "#{pane-border-status}");
  const adopt = async () => {
    const result = await fleet.bounded(
      fleet.exit(fleet.cli(["adopt", "work", "--json"])),
      "adopt",
      40_000,
    );
    expect(result.code, result.stderr).toBe(0);
  };
  const startOld = async () => {
    const old = process.env.TMUX_IDE_OLD_CLI;
    const command = old ? `exec '${process.execPath}' '${old}' chrome-updater` : "exec sleep 600";
    fleet.tmux("new-session", "-d", "-s", UPDATER_SESSION, command);
    const pid = panePid();
    if (!old) fleet.tmux("set-option", "-s", UPDATER_PID_OPTION, pid);
    await fleet.until(() => (option(UPDATER_PID_OPTION) === pid ? true : null), "old updater");
    return pid;
  };
  const ours = (old: string) =>
    fleet.until(() => {
      const pid = option(UPDATER_PID_OPTION);
      return pid && pid !== old && option(UPDATER_VERSION_OPTION) === `${pid} ${version}`
        ? pid
        : null;
    }, "our updater");

  beforeAll(async () => {
    const configured = process.env.TMUX_IDE_QUALIFY_CLI;
    process.env.TMUX_IDE_QUALIFY_CLI = cli;
    try {
      fleet = await createPrivateFleet("updater");
    } finally {
      if (configured === undefined) delete process.env.TMUX_IDE_QUALIFY_CLI;
    }
    fleet.tmux("-f", "/dev/null", "new-session", "-d", "-s", "work", "exec sleep 600");
    fleet.tmux("new-session", "-d", "-s", "opened", "exec sleep 600");
    assertUnifiedSocket(fleet);
  }, 60_000);
  afterAll(async () => {
    await fleet?.cleanup();
  }, 45_000);

  it("on adopt, and leaves its own running on the next one", async () => {
    const old = await startOld();
    await adopt();
    const pid = await ours(old);
    expect(panePid()).toBe(pid);
    await adopt();
    expect(panePid()).toBe(pid);
  }, 90_000);

  it("when the daemon starts, and then draws nothing in a session the app opened", async () => {
    fleet.tmuxStatus("kill-session", "-t", `=${UPDATER_SESSION}`);
    const old = await startOld();
    const { child } = await fleet.startDaemon();
    await ours(old);
    fleet.tmux("set-option", "-t", "opened", "@tmux_ide_adopted", "1");
    fleet.tmux("new-window", "-d", "-t", "work", "exec sleep 600");
    await fleet.until(() => (borders("work") === "top\ntop" ? true : null), "borders");
    expect(borders("opened")).toBe("off");
    child.kill("SIGTERM");
    await fleet.bounded(fleet.exit(child), "daemon stop");
  }, 90_000);

  it("as the last session, without ending the server or freezing the snapshot", async () => {
    // The daemon looks at the snapshot every 30 s.
    const file = join(fleet.env.TMUX_IDE_HOME!, "snapshot.json");
    const listed = () =>
      (JSON.parse(readFileSync(file, "utf8")) as { sessions: { name: string }[] }).sessions.map(
        (session) => session.name,
      );
    fleet.tmuxStatus("kill-session", "-t", `=${UPDATER_SESSION}`);
    const old = await startOld();
    for (const name of ["work", "opened"]) fleet.tmux("kill-session", "-t", `=${name}`);
    const server = fleet.tmux("display-message", "-p", "#{pid}");
    // What the old updater wrote before the user closed that session.
    writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        savedAt: new Date().toISOString(),
        sessions: [{ name: "closed", cwd: "/", adopted: true, windows: [] }],
      }),
    );
    const { child } = await fleet.startDaemon();
    await ours(old);
    expect(fleet.tmux("display-message", "-p", "#{pid}")).toBe(server);
    fleet.tmux("new-session", "-d", "-s", "work", "exec sleep 600");
    await fleet.until(() => (listed().join() === "work" ? true : null), "a new snapshot", 75_000);
    child.kill("SIGTERM");
    await fleet.bounded(fleet.exit(child), "daemon stop");
  }, 180_000);

  /** The released 2.9.32 CLI from this clone's tags; null in a shallow one. */
  const released = (): string | null => {
    const show = (path: string) =>
      execFileSync("git", ["-C", repoRoot, "show", `v2.9.32:${path}`], {
        maxBuffer: 64 * 1024 * 1024,
        stdio: ["ignore", "pipe", "ignore"],
      });
    try {
      const at = join(fleet.root, "released");
      mkdirSync(join(at, "bin"), { recursive: true });
      writeFileSync(join(at, "bin/cli.js"), show("bin/cli.js"));
      writeFileSync(join(at, "package.json"), show("package.json"));
      symlinkSync(join(repoRoot, "node_modules"), join(at, "node_modules"));
      return join(at, "bin/cli.js");
    } catch {
      return null;
    }
  };

  it("on adopt, before that updater draws over borders not saved yet", async () => {
    writeFileSync(fleet.env.TMUX_IDE_CONFIG!, JSON.stringify({ updater: { tickMs: 250 } }));
    const old = process.env.TMUX_IDE_OLD_CLI ?? released();
    // Draws as 2.9.32 does, only without a pause.
    const standIn = join(fleet.root, "old-updater.sh");
    writeFileSync(
      standIn,
      `tmux set-option -s ${UPDATER_PID_OPTION} $$
while :; do
  tmux list-windows -a -F '#{@tmux_ide_adopted} #{pane-border-status} #{window_id}' |
    grep '^1' | grep -v ' top ' | while read -r _ _ id; do
      tmux set-option -w -t "$id" pane-border-status top
      tmux set-option -w -t "$id" pane-border-format old
    done
done
`,
    );
    const windows = () =>
      fleet
        .tmux("list-windows", "-t", "=mine", "-F", "#{window_id}")
        .split("\n")
        .map((id) => fleet.tmux("show-options", "-w", "-t", id));
    const lost: string[] = [];
    for (let round = 0; round < (old ? 40 : 10); round += 1) {
      fleet.tmuxStatus("kill-session", "-t", `=${UPDATER_SESSION}`);
      fleet.tmuxStatus("kill-session", "-t", "=mine");
      fleet.tmux("new-session", "-d", "-s", "mine", "exec sleep 600");
      for (let i = 0; i < 3; i += 1) fleet.tmux("new-window", "-d", "-t", "mine", "exec sleep 600");
      for (const id of fleet
        .tmux("list-windows", "-t", "=mine", "-F", "#{window_id}")
        .split("\n")) {
        fleet.tmux("set-option", "-w", "-t", id, "pane-border-status", "bottom");
        fleet.tmux("set-option", "-w", "-t", id, "pane-border-format", `mine ${id}`);
      }
      const before = windows();
      fleet.tmux(
        "new-session",
        "-d",
        "-s",
        UPDATER_SESSION,
        old ? `exec '${process.execPath}' '${old}' chrome-updater` : `exec sh '${standIn}'`,
      );
      // Every third round it has not recorded itself yet when adopt starts.
      const pid = panePid();
      if (round % 3 !== 0)
        await fleet.until(() => (option(UPDATER_PID_OPTION) === pid ? true : null), "old updater");
      const adopting = fleet.exit(fleet.cli(["adopt", "mine"]));
      // Windows made while `adopt` runs, the way a user sets one up.
      for (let i = 0; i < 6; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        const id = fleet.tmux("new-window", "-dP", "-F", "#{window_id}", "-t", "mine", "sleep 600");
        fleet.tmux("set-option", "-w", "-t", id, "pane-border-status", "bottom");
        fleet.tmux("set-option", "-w", "-t", id, "pane-border-format", `mine ${id}`);
        before.push(`pane-border-format "mine ${id}"\npane-border-status bottom`);
      }
      for (const [verb, exit] of [
        ["adopt", adopting],
        ["unadopt", null],
      ] as const) {
        const done = exit ?? fleet.exit(fleet.cli([verb, "mine"]));
        const result = await fleet.bounded(done, verb, 40_000);
        expect(result.code, result.stderr).toBe(0);
      }
      const after = windows();
      if (JSON.stringify(after.sort()) !== JSON.stringify(before.sort()))
        lost.push(`round ${round}: ${after.join(" | ")}`);
    }
    expect(lost).toEqual([]);
  }, 900_000);
});
