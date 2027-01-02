// #1136: a tmux server before 3.8 can end when a flooding pane is respawned
// while a control client is behind. Run with such a tmux first on PATH, a plain
// respawn-pane in place of respawnPaneHeld loses the server here.
import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { respawnPaneHeld } from "./respawn-pane-held.ts";
import { sendSignal } from "../../test-support/process-signal.ts";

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
    execFileSync("tmux", [...server(), ...args], {
      ...{ encoding: "utf8", env, stdio: "pipe" },
      // A server with a broken read position can also spin instead of end.
      timeout: 5_000,
    }).trim();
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

  /**
   * What the server keeps for a client that never reads the pane grows without
   * end. A client that is behind for a moment makes it grow for a moment.
   */
  const staysTheSameSize = async () => {
    const grown: number[] = [];
    while (grown.length < 6 && !grown.some((size) => size < 3)) {
      const before = megabytes();
      await wait(2_000);
      grown.push(megabytes() - before);
    }
    expect(Math.min(...grown)).toBeLessThan(3);
  };

  beforeEach(() => {
    root = mkdtempSync("/tmp/tmi-held-");
    clients = [];
    [pane = "", pid = ""] = tmux([
      ...["new-session", "-d", "-P", "-F", "#{pane_id} #{pid}", "-s", "a", FLOOD],
    ]).split(" ");
    tmux(["new-session", "-d", "-s", "other", "exec sleep 600"]);
  });
  afterEach(() => {
    spawnSync("tmux", [...server(), "kill-server"], { env, timeout: 5_000 });
    try {
      sendSignal(pid, "SIGKILL");
    } catch {
      // It has ended.
    }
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
    await staysTheSameSize();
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

  // The client keeps its read position in the pane that its session showed.
  for (const [what, part] of [
    [
      "its window has moved to another session",
      () => tmux(["move-window", "-s", "a:0", "-t", "other:7"]),
    ],
    [
      "it has been joined to a window elsewhere",
      () => tmux(["join-pane", "-d", "-s", pane, "-t", "other:0"]),
    ],
    [
      "a client has gone to another session",
      (name: string) => tmux(["switch-client", "-c", name, "-t", "other"]),
    ],
  ] as const)
    it(`keeps the server when a pane is relaunched after ${what}`, async () => {
      tmux(["new-window", "-d", "-t", "a:", "exec sleep 600"]);
      const lines = "while :; do echo a line; sleep .05; done";
      await relaunch(lines);
      const [left, stays] = [await reader("a", PAUSES), await reader("a")];
      const name = tmux(["list-clients", "-F", "#{client_flags} #{client_name}"])
        .split("\n")
        .find((line) => line.includes("pause-after"))!
        .split(" ")[1]!;
      await expect.poll(left.heard).toContain("a line");
      await expect.poll(stays.heard).toContain("a line");
      part(name);
      await wait(300);
      const there = await reader("other", PAUSES);
      for (let turn = 0; turn < 5; turn += 1) {
        await relaunch(turn < 4 ? lines : STEADY);
        await wait(250);
        alive();
      }
      // Who shows the pane still gets it.
      const shows = what.startsWith("a client") ? stays : there;
      await expect.poll(shows.heard, { timeout: 5_000 }).toContain("a line of output");
      await wait(1_000);
      await staysTheSameSize();
      alive();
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
