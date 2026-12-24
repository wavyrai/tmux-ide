/**
 * The updater's two jobs, with the built CLI on a private server (#548):
 * notifications and the event log for every session the app opened or `adopt`
 * took, the status bar, borders and keys only for adopted ones. A client in a
 * second private server shows the toasts. TMUX_IDE_OLD_CLI names a real older
 * `cli.js` to update from, in place of a stand-in.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ADOPTED_OPTION, UPDATER_SESSION } from "../chrome-front-door.ts";
import { UPDATER_PID_OPTION, UPDATER_VERSION_OPTION } from "../chrome-updater-owner.ts";
import {
  assertUnifiedSocket,
  createPrivateFleet,
  repoRoot,
  tmuxAvailable,
  type PrivateFleet,
} from "./installed-recovery-fixture.ts";

vi.setConfig({ testTimeout: 120_000, hookTimeout: 60_000 });

describe.skipIf(!tmuxAvailable).sequential("the chrome updater's two jobs (live)", () => {
  let fleet: PrivateFleet;
  let viewer: (...args: string[]) => string;
  const cli = process.env.TMUX_IDE_QUALIFY_CLI ?? join(repoRoot, "bin/cli.js");
  const version = JSON.parse(readFileSync(join(cli, "../../package.json"), "utf8")).version;

  const option = (name: string) => fleet.tmux("show-options", "-sqv", name);
  const running = () => fleet.tmuxStatus("has-session", "-t", `=${UPDATER_SESSION}`) === 0;
  const run = async (...args: string[]) => {
    const result = await fleet.bounded(fleet.exit(fleet.cli(args)), args.join(" "), 60_000);
    expect(result.code, result.stderr).toBe(0);
  };
  const updaters = () =>
    execFileSync("ps", ["-axo", "pid=,command="], { encoding: "utf8" })
      .split("\n")
      .filter((line) => line.includes("chrome-updater") && line.includes(cli))
      .map((line) => Number.parseInt(line, 10))
      // Other checkouts' tests may run the same CLI: count this server's only.
      .filter((pid) =>
        execFileSync("ps", ["-Eww", "-o", "command=", "-p", String(pid)], {
          encoding: "utf8",
        }).includes(fleet.root),
      );
  const startOld = async () => {
    const old = process.env.TMUX_IDE_OLD_CLI;
    const command = old ? `exec '${process.execPath}' '${old}' chrome-updater` : "exec sleep 600";
    fleet.tmux("new-session", "-d", "-s", UPDATER_SESSION, command);
    const pid = fleet.tmux("display-message", "-p", "-t", `=${UPDATER_SESSION}:`, "#{pane_pid}");
    if (!old) fleet.tmux("set-option", "-s", UPDATER_PID_OPTION, pid);
    await fleet.until(() => (option(UPDATER_PID_OPTION) === pid ? true : null), "old updater");
    return pid;
  };
  const ours = () =>
    fleet.until(() => {
      const pid = option(UPDATER_PID_OPTION);
      return pid && option(UPDATER_VERSION_OPTION) === `${pid} ${version}` ? pid : null;
    }, "our updater");
  const look = (session: string) =>
    [
      fleet.tmux("show-options", "-t", session),
      ...fleet
        .tmux("list-windows", "-t", session, "-F", "#{window_id}")
        .split("\n")
        .map((id) => fleet.tmux("show-options", "-w", "-t", id)),
      ...fleet
        .tmux("list-panes", "-s", "-t", session, "-F", "#{pane_id}")
        .split("\n")
        .map((id) => fleet.tmux("show-options", "-p", "-t", id)),
    ].join("\n--\n");
  const ourKeys = () =>
    fleet
      .tmux("list-keys")
      .split("\n")
      .filter((line) => line.includes("tmux-ide") || line.includes("User1"));
  const events = () => {
    const path = join(fleet.stateDir, "events.jsonl");
    if (!existsSync(path)) return [];
    return readFileSync(path, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { session: string; to: string });
  };
  /** An agent in a new window works, then finishes; both signals must come. */
  const expectNotified = async (session: string) => {
    const pane = fleet.tmux(
      "new-window",
      "-dP",
      "-F",
      "#{pane_id}",
      "-t",
      `=${session}:`,
      "exec sleep 600",
    );
    const seen = events().length;
    const reached = (to: string) => () =>
      events()
        .slice(seen)
        .some((event) => event.session === session && event.to === to)
        ? true
        : null;
    fleet.stampAgent(pane, "working");
    await fleet.until(reached("working"), "working in the event log");
    fleet.stampAgent(pane, "done");
    const toast = fleet.until(
      () => (/\bdone\b|finished/iu.test(viewer("capture-pane", "-p")) ? true : null),
      "toast",
    );
    await Promise.all([toast, fleet.until(reached("done"), "done in the event log")]);
    fleet.tmux("kill-pane", "-t", pane);
    await fleet.until(
      () => (/\bdone\b|finished/iu.test(viewer("capture-pane", "-p")) ? null : true),
      "toast gone",
    );
  };
  const ticks = () => new Promise((resolve) => setTimeout(resolve, 2_500));

  beforeEach(async () => {
    const configured = process.env.TMUX_IDE_QUALIFY_CLI;
    process.env.TMUX_IDE_QUALIFY_CLI = cli;
    try {
      fleet = await createPrivateFleet("jobs");
    } finally {
      if (configured === undefined) delete process.env.TMUX_IDE_QUALIFY_CLI;
    }
    // Only the in-tmux toast: the other channels would reach the real desktop.
    writeFileSync(
      fleet.env.TMUX_IDE_CONFIG!,
      JSON.stringify({
        updater: { tickMs: 250 },
        updates: { check: false },
        notifications: { macos: false, terminal: false, sound: "none", toast: true, onDone: true },
      }),
    );
    fleet.tmux("-f", "/dev/null", "new-session", "-d", "-s", "opened", "exec sleep 600");
    fleet.tmux("new-session", "-d", "-s", "work", "exec sleep 600");
    fleet.tmux("new-session", "-d", "-s", "plain", "exec sleep 600");
    assertUnifiedSocket(fleet);
    fleet.tmux("set-option", "-t", "opened", ADOPTED_OPTION, "1");
    const outer = join(fleet.root, "viewer");
    viewer = (...args) =>
      execFileSync(fleet.env.TMUX_IDE_TMUX_BIN!, ["-S", outer, ...args], {
        encoding: "utf8",
        env: fleet.env,
        stdio: ["ignore", "pipe", "pipe"],
      });
    const attach = `env -u TMUX '${fleet.env.TMUX_IDE_TMUX_BIN}' -S '${fleet.socketPath}' attach -t plain`;
    viewer("-f", "/dev/null", "new-session", "-d", "-x", "200", "-y", "20", attach);
    await fleet.until(() => (fleet.tmux("list-clients") ? true : null), "attached client");
  });
  afterEach(async () => {
    try {
      viewer("kill-server");
    } catch {
      // not started
    }
    await fleet?.cleanup();
  });

  it("update with only app-opened sessions: notifications go on, nothing is drawn", async () => {
    const before = [look("opened"), look("plain"), ourKeys()];
    await startOld();
    const { child } = await fleet.startDaemon();
    await ours();
    await expectNotified("opened");
    await ticks();
    if (!process.env.TMUX_IDE_OLD_CLI)
      expect([look("opened"), look("plain"), ourKeys()]).toEqual(before);
    expect(ourKeys()).toEqual([]);
    child.kill("SIGTERM");
    await fleet.bounded(fleet.exit(child), "daemon stop");
    await expectNotified("opened");
  });

  it("the last unadopt takes bar, borders and keys, and leaves notifications", async () => {
    const before = [look("opened"), look("work")];
    await run("adopt", "work", "--json");
    const pid = await ours();
    await expectNotified("opened");
    expect(ourKeys()).not.toEqual([]);
    expect(look("opened")).toBe(before[0]);

    // A daemon restart in between.
    for (let i = 0; i < 2; i += 1) {
      const { child } = await fleet.startDaemon();
      child.kill("SIGTERM");
      await fleet.bounded(fleet.exit(child), "daemon stop");
    }

    await run("unadopt", "work");
    await ticks();
    expect(ourKeys()).toEqual([]);
    expect([look("opened"), look("work")]).toEqual(before);
    expect(option(UPDATER_PID_OPTION)).toBe(pid);
    await expectNotified("opened");
    expect([look("opened"), look("work")]).toEqual(before);

    // Neither job has a session left.
    await run("unadopt", "opened");
    expect(running()).toBe(false);
  });

  it("stops once the last session it watches is closed", async () => {
    await run("adopt", "work", "--json");
    await ours();
    fleet.tmux("kill-session", "-t", "=opened");
    await ticks();
    expect(running()).toBe(true);
    fleet.tmux("kill-session", "-t", "=work");
    await fleet.until(() => (running() ? null : true), "updater stopped");
    expect(updaters()).toEqual([]);
    expect(fleet.tmux("list-sessions", "-F", "#{session_name}")).toBe("plain");
  });

  it("never runs twice when the daemon starts while a session is adopted", async () => {
    for (let round = 0; round < 3; round += 1) {
      if (running()) fleet.tmux("kill-session", "-t", `=${UPDATER_SESSION}`);
      await startOld();
      const [{ child }] = await Promise.all([
        fleet.startDaemon(),
        run("adopt", "work", "--json"),
        run("adopt", "plain", "--json"),
      ]);
      const pid = await ours();
      await ticks();
      expect(updaters()).toEqual([Number(pid)]);
      child.kill("SIGTERM");
      await fleet.bounded(fleet.exit(child), "daemon stop");
    }
  });
});
