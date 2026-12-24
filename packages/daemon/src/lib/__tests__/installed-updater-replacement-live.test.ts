/**
 * An updater of another version gives way to the built CLI's own, when that
 * CLI adopts a session and when its daemon starts (#548). The old one is a
 * stand-in that records itself as 2.9.32 does. TMUX_IDE_OLD_CLI names a real
 * older `cli.js` to run in its place.
 */
import { readFileSync } from "node:fs";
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
    fleet.tmux("kill-session", "-t", `=${UPDATER_SESSION}`);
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
});
