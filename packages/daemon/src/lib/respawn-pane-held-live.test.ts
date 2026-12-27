// #1136: a tmux server before 3.8 can end when a flooding pane is respawned
// while a control client is behind. Run with such a tmux first on PATH, a plain
// respawn-pane in place of respawnPaneHeld loses the server here.
import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { respawnPaneHeld } from "./respawn-pane-held.ts";

const hasTmux = spawnSync("tmux", ["-V"]).status === 0;
const FLOOD = "yes 'a line of output that is long enough to fill some of the row 0123456789'";
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe.skipIf(!hasTmux)("respawnPaneHeld on a real server", () => {
  it("keeps the server and the clients' output through respawns of a flooding pane", async () => {
    const root = mkdtempSync("/tmp/tmi-held-");
    const env = { ...process.env, TMUX: "" };
    const server = ["-S", join(root, "sock"), "-f", "/dev/null"];
    const tmux = (args: readonly string[]) =>
      execFileSync("tmux", [...server, ...args], { encoding: "utf8", env, stdio: "pipe" }).trim();
    const clients: ChildProcess[] = [];
    const attach = () => {
      const client = spawn("tmux", [...server, "-C", "attach-session", "-t", "a"], { env });
      clients.push(client);
      return client;
    };
    try {
      const [pane = "", pid] = tmux([
        "new-session",
        "-d",
        "-P",
        "-F",
        "#{pane_id} #{pid}",
        "-s",
        "a",
        FLOOD,
      ]).split(" ");
      let heard = "";
      attach().stdout!.on("data", (data) => (heard = (heard + String(data)).slice(-100_000)));
      attach(); // never read: its output stays queued in the server
      for (let turn = 0; turn < 6; turn += 1) {
        await wait(350);
        await respawnPaneHeld(tmux, pane, ["respawn-pane", "-k", "-t", pane, FLOOD]);
        expect(tmux(["display-message", "-p", "#{pid}"])).toBe(pid);
      }
      await respawnPaneHeld(tmux, pane, [
        "respawn-pane",
        "-k",
        "-t",
        pane,
        "echo the-new-program; exec sleep 60",
      ]);
      await expect.poll(() => heard, { timeout: 5_000 }).toContain("the-new-program");
    } finally {
      spawnSync("tmux", [...server, "kill-server"], { env });
      for (const client of clients) client.kill("SIGKILL");
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);
});
