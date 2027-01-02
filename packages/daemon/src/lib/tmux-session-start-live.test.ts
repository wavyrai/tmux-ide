import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createConnection, type Socket } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { spawnAgent } from "../control/lifecycle.ts";
import { attachSession, createDetachedSession } from "./tmux-session-start.ts";
import { sendSignal } from "../../test-support/process-signal.ts";

const hasTmux = spawnSync("tmux", ["-V"], { stdio: "ignore" }).status === 0;

/** The ways to a new session or an attached one, outside of the app (#1198). */
describe.skipIf(!hasTmux).sequential("a session that a command makes", () => {
  vi.setConfig({ testTimeout: 30_000 });
  let root = "";
  let paused: number | null = null;
  const waiting: Socket[] = [];
  const tmux = (...args: string[]) =>
    execFileSync("tmux", ["-f", "/dev/null", ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  const serverPid = () => Number(tmux("display-message", "-p", "#{pid}"));
  const socketPath = () => tmux("display-message", "-p", "#{socket_path}");
  const sessions = () => tmux("list-sessions", "-F", "#{session_name}").split("\n");

  beforeEach(() => {
    root = mkdtempSync("/tmp/tmux-ide-session-");
    vi.stubEnv("TMUX_TMPDIR", root);
    vi.stubEnv("TMUX", undefined);
    vi.stubEnv("TMUX_PANE", undefined);
    tmux("new-session", "-d", "-s", "work", "cat");
  });
  function wake() {
    for (const socket of waiting.splice(0)) socket.destroy();
    if (paused !== null) sendSignal(paused, "SIGCONT");
    paused = null;
  }
  afterEach(() => {
    wake();
    spawnSync("tmux", ["kill-server"], { stdio: "ignore" });
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  const NEW: [string, () => unknown][] = [
    ["a new session", () => createDetachedSession("new", root)],
    ["an agent in a new session", () => spawnAgent({ command: "cat", sessionName: "new" })],
  ];

  // Only macOS refuses a connection when the queue is full; Linux lets it wait.
  it
    .skipIf(process.platform !== "darwin")
    .each([...NEW, ["attaching", () => attachSession("work")] as (typeof NEW)[number]])(
    "%s leaves a server alone that refuses because it is busy",
    async (_, make) => {
      const [pid, socket] = [serverPid(), socketPath()];
      sendSignal(pid, "SIGSTOP");
      paused = pid;
      let refused = false;
      while (!refused && waiting.length <= 128) {
        const connection = createConnection(socket);
        refused = await new Promise<boolean>((resolve) => {
          connection.once("connect", () => resolve(false));
          connection.on("error", () => resolve(true));
        });
        if (!refused) waiting.push(connection);
      }
      expect(refused).toBe(true);
      await expect((async () => make())()).rejects.toThrow(
        `process ${pid} (tmux) still has that socket`,
      );
      wake();
      await vi.waitFor(() => expect(sessions()).toEqual(["work"]), { timeout: 10_000 });
      expect(serverPid()).toBe(pid);
    },
  );

  it.each(NEW)("%s joins the server that runs", async (_, make) => {
    const pid = serverPid();
    await make();
    expect(sessions()).toEqual(["new", "work"]);
    expect(serverPid()).toBe(pid);
  });

  it.each(NEW)(
    "%s starts a server where there is none, or only its old socket",
    async (_, make) => {
      const socket = socketPath();
      tmux("kill-server");
      await vi.waitFor(() => expect(() => tmux("-N", "list-sessions")).toThrow());
      await make();
      expect(sessions()).toEqual(["new"]);
      const pid = serverPid();
      sendSignal(pid, "SIGKILL");
      await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow());
      expect(existsSync(socket)).toBe(true);
      await make();
      expect(sessions()).toEqual(["new"]);
    },
  );
});
