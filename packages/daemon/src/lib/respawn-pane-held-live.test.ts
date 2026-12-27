// #1136: a tmux server before 3.8 can end when a flooding pane is respawned
// while a control client is behind. Run with such a tmux first on PATH, a plain
// respawn-pane in place of respawnPaneHeld loses the server here.
import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { respawnPaneHeld } from "./respawn-pane-held.ts";

const hasTmux = spawnSync("tmux", ["-V"]).status === 0;
const FLOOD = "yes 'a line of output that is long enough to fill some of the row 0123456789'";
/** About 10 MB/s: more than a client is ever behind with, and still a lot. */
const STEADY = `while :; do ${FLOOD} | head -c 1000000; sleep .1; done`;
const SPEAKS = "echo the-new-program; exec sleep 60";
const PAUSES = ["-f", "ignore-size,pause-after=2"];
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe.skipIf(!hasTmux)("respawnPaneHeld on a real server", () => {
  let root: string;
  let clients: ChildProcess[];
  let pane: string;
  let pid: string;
  const env = { ...process.env, TMUX: "" };
  const server = () => ["-S", join(root, "sock"), "-f", "/dev/null"];
  const tmux = (args: readonly string[]) =>
    execFileSync("tmux", [...server(), ...args], { encoding: "utf8", env, stdio: "pipe" }).trim();
  const attach = (session: string, flags: readonly string[] = []) => {
    const client = spawn("tmux", [...server(), "-C", "attach-session", "-t", session, ...flags], {
      env,
    });
    clients.push(client);
    return client;
  };
  /** A client that reads: the panes' output it got since `clear`, and all else tmux told it. */
  const reader = async (session: string, flags: readonly string[] = []) => {
    const client = attach(session, flags);
    let rest = "";
    let output = "";
    let notices = "";
    client.stdout!.on("data", (data) => {
      const lines = (rest + String(data)).split("\n");
      rest = lines.pop()!;
      for (const line of lines)
        if (/^%(extended-)?output /u.test(line)) output = (output + line).slice(-200_000);
        else notices += `${line}\n`;
    });
    await expect.poll(() => notices).toContain("%session-changed");
    return {
      heard: () => output,
      notices: () => notices,
      clear: () => (output = notices = ""),
      send: (line: string) => client.stdin!.write(`${line}\n`),
    };
  };
  const relaunch = (command: string) =>
    respawnPaneHeld(tmux, pane, ["respawn-pane", "-k", "-t", pane, command]);
  const alive = () => expect(tmux(["display-message", "-p", "#{pid}"])).toBe(pid);
  const megabytes = () =>
    Number(execFileSync("ps", ["-o", "rss=", "-p", pid], { encoding: "utf8" })) / 1024;

  beforeEach(() => {
    root = mkdtempSync("/tmp/tmi-held-");
    clients = [];
    [pane = "", pid = ""] = tmux([
      ...["new-session", "-d", "-P", "-F", "#{pane_id} #{pid}", "-s", "a", FLOOD],
    ]).split(" ");
    tmux(["new-session", "-d", "-s", "other", "exec sleep 600"]);
  });
  afterEach(() => {
    spawnSync("tmux", [...server(), "kill-server"], { env });
    for (const client of clients) client.kill("SIGKILL");
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  it("keeps the server and the clients' output through respawns of a flooding pane", async () => {
    const plain = await reader("a");
    const pausing = await reader("a", PAUSES);
    attach("a"); // never read: its output stays queued in the server
    attach("a", PAUSES);
    for (let turn = 0; turn < 6; turn += 1) {
      await wait(350);
      await relaunch(FLOOD);
      alive();
    }
    await relaunch(SPEAKS);
    await expect.poll(plain.heard, { timeout: 5_000 }).toContain("the-new-program");
    await expect.poll(pausing.heard, { timeout: 5_000 }).toContain("the-new-program");
  }, 30_000);

  it("doesn't make the server keep the output for a client of another session", async () => {
    await reader("a", PAUSES);
    await reader("other", PAUSES);
    await reader("other");
    await relaunch(STEADY);
    await wait(1_000);
    const before = megabytes();
    await wait(5_000);
    // Stays the same; grows by some 40 MB when a client of `other` is held too.
    expect(megabytes() - before).toBeLessThan(10);
    alive();
  }, 30_000);

  it("holds the clients of both sessions that share the window", async () => {
    tmux(["link-window", "-s", "a:", "-t", "other:7"]);
    const there = await reader("other", PAUSES);
    attach("other"); // never read
    for (let turn = 0; turn < 5; turn += 1) {
      await wait(350);
      await relaunch(FLOOD);
      alive();
    }
    await relaunch(SPEAKS);
    await expect.poll(there.heard, { timeout: 5_000 }).toContain("the-new-program");
  }, 30_000);

  it("leaves a pane off or paused for a client that had it so", async () => {
    const off = await reader("a");
    const paused = await reader("a", PAUSES);
    off.send(`refresh-client -A '${pane}:off'`);
    paused.send(`refresh-client -A '${pane}:pause'`);
    await expect.poll(paused.notices).toContain(`%pause ${pane}`);
    await wait(300);
    off.clear();
    paused.clear();
    await relaunch(`echo the-new-program; ${FLOOD}`);
    await wait(700);
    expect(off.heard()).toBe("");
    expect(paused.heard()).toBe("");
    expect(paused.notices()).not.toContain("%continue");
    alive();
  }, 30_000);

  it("respawns a pane that no client shows", async () => {
    await reader("other", PAUSES);
    await wait(300);
    await relaunch(SPEAKS);
    await expect
      .poll(() => tmux(["capture-pane", "-p", "-t", pane]), { timeout: 5_000 })
      .toContain("the-new-program");
    alive();
  }, 30_000);
});
