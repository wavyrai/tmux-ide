/**
 * macOS deletes the socket file of a tmux that runs, once nobody touched the
 * file for three days and the disk is nearly full (#1259).
 */
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TmuxServersResourceSchemaZ } from "@tmux-ide/contracts";
import { askTmux, type TmuxServer } from "@tmux-ide/tmux-bridge";
import { startEmbeddedDaemon, type EmbeddedDaemonHandle } from "../daemon-embed.ts";
import { createSessionCreationServer } from "../session-creation-server.ts";
import { newSession, newSessionAsync } from "../tmux-client-execution.ts";
import { WorkspaceRegistry, _setDefaultWorkspaceRegistryForTests } from "../workspace-registry.ts";
import { sendSignal } from "../../../test-support/process-signal.ts";

const executable = spawnSync("which", ["tmux"], { encoding: "utf8" }).stdout.trim();
const OLD = new Date("2020-01-01T00:00:00Z");

describe
  .skipIf(!executable || process.platform !== "darwin")
  .sequential("the socket file of a tmux that runs", { timeout: 60_000 }, () => {
    let root = "";
    let pids: number[] = [];
    const tmux = (socket: string, ...args: string[]) =>
      execFileSync(executable, ["-S", socket, "-f", "/dev/null", ...args], {
        cwd: root,
        env: { ...process.env, TMUX: "" },
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 5_000,
      }).trimEnd();
    const at = (socket: string): TmuxServer => ({
      executable,
      environment: { ...process.env, TMUX: "" },
      select: ["-S", socket],
    });
    const start = (name: string) => {
      const socket = join(root, name);
      tmux(socket, "new-session", "-d", "-s", "work", "exec sleep 300");
      const pid = Number(tmux(socket, "display-message", "-p", "#{pid}"));
      pids.push(pid);
      return { socket, pid };
    };
    beforeEach(() => {
      root = mkdtempSync("/tmp/tmux-deleted-");
      pids = [];
    });
    afterEach(() => {
      vi.unstubAllEnvs();
      for (const pid of pids) sendSignal(pid, "SIGTERM");
      rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    });

    it("is not replaced by a second server when a command makes a session", () => {
      const { socket, pid } = start("a.sock");
      const server = at(socket);
      const create = () => newSession(server, () => server, ["new-session", "-d", "-s", "more"]);
      rmSync(socket);
      expect(create).toThrow(
        `process ${pid} (tmux). To open its socket again, run "kill -USR1 ${pid}" in a terminal.`,
      );
      expect(existsSync(socket)).toBe(false);
      sendSignal(pid, "SIGUSR1");
      return vi.waitFor(() => {
        create();
        expect(tmux(socket, "list-sessions", "-F", "#{pid} #{session_name}").split("\n")).toEqual([
          `${pid} more`,
          `${pid} work`,
        ]);
      });
    });

    // lsof can't write such a path, so it can't say that nobody has the socket.
    // Neither can it for a forgotten server that was started with a relative path (#1251).
    it("doesn't keep a session from starting when nobody can say who had the socket", async () => {
      const socket = join(root, "s\u0001.sock");
      const server = at(socket);
      expect(askTmux(server, ["list-sessions"], undefined, { deletedSocket: true })).toMatchObject({
        answer: "unknown",
        error: { message: expect.stringContaining("it isn't clear whether a server still runs") },
      });

      // The app.
      const runner = await createSessionCreationServer({
        executablePath: executable,
        socketSelector: { kind: "path", path: socket },
      }).runner();
      const args = ["new-session", "-d", "-s", "new", "exec sleep 300"];
      const started = () => {
        const answer = tmux(socket, "list-sessions", "-F", "#{pid} #{session_name}").split(" ");
        pids.push(Number(answer[0]));
        expect(answer[1]).toBe("new");
        tmux(socket, "kill-server");
        pids.pop();
        rmSync(socket, { force: true });
      };
      await runner(args);
      started();
      // The commands.
      newSession(server, () => server, args);
      started();
      await newSessionAsync(server, () => server, args);
      started();
    });

    it("stays young while the daemon runs, for every server that it knows", async () => {
      const servers = [start("a.sock"), start("b.sock")];
      for (const { socket } of servers) utimesSync(socket, OLD, OLD);
      const token = `fixture-${randomUUID()}`;
      mkdirSync(join(root, "home"));
      const env: Record<string, string | undefined> = {
        TMUX: undefined,
        TMUX_IDE_HOME: join(root, "home"),
        TMUX_IDE_REGISTRY_DIR: join(root, "registry"),
        TMUX_IDE_DAEMON_INFO_DIR: join(root, "daemon"),
        TMUX_IDE_SETTINGS_DIR: join(root, "settings"),
        TMUX_IDE_CONFIG: join(root, "config.json"),
        TMUX_IDE_TMUX_SOCKET_PATH: servers[0]!.socket,
        TMUX_IDE_TMUX_SOCKET_NAME: undefined,
        TMUX_IDE_SESSION: undefined,
      };
      for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
      _setDefaultWorkspaceRegistryForTests(
        new WorkspaceRegistry({ dir: join(root, "registry"), listSessions: () => [] }),
      );
      let handle: EmbeddedDaemonHandle | null = null;
      const list = async (method = "GET", body?: object) => {
        const response = await fetch(`${handle!.apiBaseUrl}/api/v1/tmux-servers`, {
          method,
          headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
          ...(body ? { body: JSON.stringify(body) } : {}),
        });
        expect(response.ok).toBe(true);
        return response.json();
      };
      const isYoung = (socket: string) => statSync(socket).atimeMs > Date.now() - 60_000;
      try {
        handle = await startEmbeddedDaemon({ localBypassToken: token, silent: true });
        await list("POST", {
          label: "B",
          selector: { kind: "path", path: servers[1]!.socket },
        });
        const before = TmuxServersResourceSchemaZ.parse(await list()).servers;
        expect(before.map(({ state }) => state)).toEqual(["online", "online"]);
        await vi.waitFor(
          () => expect(servers.map(({ socket }) => isYoung(socket))).toEqual([true, true]),
          { timeout: 10_000, interval: 100 },
        );
        // Two more sweeps: the daemon doesn't take them for other servers.
        await new Promise((resolve) => setTimeout(resolve, 4_500));
        expect(TmuxServersResourceSchemaZ.parse(await list()).servers).toEqual(before);
        for (const { socket } of servers) expect(statSync(socket).mtimeMs).toBe(OLD.getTime());
      } finally {
        await handle?.stop({ gracefulMs: 100 }).catch(() => undefined);
        _setDefaultWorkspaceRegistryForTests(null);
      }
    });
  });
