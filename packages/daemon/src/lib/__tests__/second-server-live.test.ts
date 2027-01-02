/**
 * A daemon that starts beside a frozen tmux doesn't know that server. It must
 * not start a second one in its place: once the first wakes up, nobody could
 * reach its sessions any more (#1241). The same goes for one that lost its
 * socket file: macOS deletes those of servers that run (#1259).
 */
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createConnection, type Socket } from "node:net";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { startEmbeddedDaemon, type EmbeddedDaemonHandle } from "../daemon-embed.ts";
import { WorkspaceRegistry, _setDefaultWorkspaceRegistryForTests } from "../workspace-registry.ts";
import { endTestServer, testServer, type TestServer } from "../../../test-support/end-server.ts";
import { sendSignal } from "../../../test-support/process-signal.ts";

const executable = spawnSync("which", ["tmux"], { encoding: "utf8" }).stdout.trim();

describe
  .skipIf(!executable)
  .sequential.each(process.platform === "darwin" ? (["frozen", "deleted"] as const) : ["frozen"])(
  "a daemon that started beside a tmux whose server or socket file is %s",
  { timeout: 60_000 },
  (problem) => {
    const root = mkdtempSync("/tmp/tmux-second-");
    const project = join(root, "project");
    const socketName = `second-${randomUUID().slice(0, 8)}`;
    const ownerToken = `fixture-${randomUUID()}`;
    const saved = new Map<string, string | undefined>();
    const waiting: Socket[] = [];
    let handle: EmbeddedDaemonHandle | null = null;
    let serverPid = 0;
    const servers: TestServer[] = [];
    let socketPath = "";

    const tmux = (...args: string[]) =>
      execFileSync(executable, ["-L", socketName, "-f", "/dev/null", ...args], {
        cwd: root,
        env: { ...process.env, TMUX: "" },
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 5_000,
      }).trimEnd();
    const act = async (action: string, body: object) => {
      const response = await fetch(`${handle!.apiBaseUrl}/api/v2/action/${action}`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${ownerToken}`,
          "Content-Type": "application/json",
          "X-Tmux-Ide-Operation-Id": randomUUID(),
          "X-Tmux-Ide-Expected-Daemon-Instance-Id": handle!.instanceId,
          "X-Tmux-Ide-Host-Client-Id": "embedded:second-server",
        },
        body: JSON.stringify(body),
      });
      return (await response.json()) as { ok: boolean; error?: unknown };
    };
    const newSession = () =>
      act("workspace.session.create", { displayName: "Second", cwd: project });
    const openFolder = () => act("workspace.open", { projectDir: project });
    /** Connects until the system refuses, as it does for a server that is gone. */
    const fillQueue = async () => {
      for (let count = 0; count < 1_000; count += 1) {
        const client = createConnection({ path: socketPath });
        waiting.push(client);
        const connected = await new Promise<boolean>((resolve) => {
          client.once("connect", () => resolve(true));
          client.on("error", () => resolve(false));
        });
        if (!connected) return;
      }
      throw new Error("the server's queue has no end");
    };

    beforeAll(async () => {
      mkdirSync(project);
      const env: Record<string, string | undefined> = {
        TMUX: undefined,
        TMUX_IDE_HOME: join(root, "home"),
        TMUX_IDE_REGISTRY_DIR: join(root, "registry"),
        TMUX_IDE_DAEMON_INFO_DIR: join(root, "daemon"),
        TMUX_IDE_SETTINGS_DIR: join(root, "settings"),
        TMUX_IDE_CONFIG: join(root, "config.json"),
        TMUX_IDE_TMUX_SOCKET_PATH: undefined,
        TMUX_IDE_TMUX_SOCKET_NAME: socketName,
        TMUX_IDE_SESSION: undefined,
      };
      for (const [key, value] of Object.entries(env)) {
        saved.set(key, process.env[key]);
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      _setDefaultWorkspaceRegistryForTests(
        new WorkspaceRegistry({ dir: join(root, "registry"), listSessions: () => [] }),
      );
      tmux("new-session", "-d", "-s", "work", "-c", root, "exec sleep 300");
      serverPid = Number(tmux("display-message", "-p", "#{pid}"));
      servers.push(testServer(serverPid));
      socketPath = tmux("display-message", "-p", "#{socket_path}");
      if (problem === "deleted") {
        // The guard of these tests has to keep this away from the user's own folder.
        if (/^(?:\/private)?\/tmp\/tmux-\d+\//u.test(socketPath)) throw new Error(socketPath);
        rmSync(socketPath);
      } else {
        sendSignal(serverPid, "SIGSTOP");
        await fillQueue();
      }
      handle = await startEmbeddedDaemon({ localBypassToken: ownerToken, silent: true });
    }, 60_000);

    afterAll(async () => {
      if (serverPid) sendSignal(serverPid, "SIGCONT");
      for (const client of waiting) client.destroy();
      await handle?.stop({ gracefulMs: 100 }).catch(() => undefined);
      for (const server of servers) await endTestServer(server);
      // One that came in its place.
      spawnSync(executable, ["-L", socketName, "kill-server"], { stdio: "ignore" });
      _setDefaultWorkspaceRegistryForTests(null);
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    });

    it("starts no server in its place, and says why", async () => {
      const refused = [await newSession(), await openFolder()];
      if (problem === "deleted") {
        expect(existsSync(socketPath)).toBe(false);
        // What the message says that the person has to do.
        sendSignal(serverPid, "SIGUSR1");
      } else sendSignal(serverPid, "SIGCONT");
      for (const client of waiting) client.destroy();
      const why =
        problem === "deleted"
          ? `the file of its socket is gone: process ${serverPid} \\(tmux\\)\\. To open its socket again, run "kill -USR1 ${serverPid}"`
          : "";
      for (const { ok, error } of refused) {
        expect(ok).toBe(false);
        expect(error).toMatchObject({
          code: "workspace_unavailable",
          message: expect.stringMatching(
            new RegExp(`^tmux does not answer, so nothing was started[.:] .*${why}`, "u"),
          ),
        });
      }
      // The socket still leads to the first server, with its session.
      await vi.waitFor(() => expect(tmux("list-sessions", "-F", "#{session_name}")).toBe("work"), {
        timeout: 10_000,
      });
      expect(Number(tmux("display-message", "-p", "#{pid}"))).toBe(serverPid);
    });

    it("makes the session on the first server once that answers", async () => {
      expect((await newSession()).error).toBeUndefined();
      const names = tmux("list-sessions", "-F", "#{session_name}").split("\n");
      expect(names).toContain("work");
      expect(names.some((name) => name.startsWith("second-"))).toBe(true);
      expect(Number(tmux("display-message", "-p", "#{pid}"))).toBe(serverPid);
    });
  },
);
