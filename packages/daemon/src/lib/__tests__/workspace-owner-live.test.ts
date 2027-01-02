/**
 * Opening and promoting a workspace go on when the daemon's first owner is
 * retired (#1149): a daemon that started before tmux, a restart of tmux, and a
 * socket file that was deleted and made again.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { fleetSessionIdForName } from "../../command-center/resources/fleet-catalog.ts";
import { startEmbeddedDaemon, type EmbeddedDaemonHandle } from "../daemon-embed.ts";
import { WorkspaceRegistry, _setDefaultWorkspaceRegistryForTests } from "../workspace-registry.ts";
import { sendSignal } from "../../../test-support/process-signal.ts";

const executable = spawnSync("which", ["tmux"], { encoding: "utf8" }).stdout.trim();
// The run's tmux guard keeps named sockets in its own directory, so that is
// where the daemon has to look for this one (it looks in /tmp/tmux-<uid>).
const socketPathOf = vi.hoisted(() => ({ value: (_name: string): string => "" }));
socketPathOf.value = (name) => join(dirname(executable), `tmux-${process.getuid!()}`, name);
vi.mock("../tmux-server-registration.ts", async (original) => {
  const real = await original<typeof import("../tmux-server-registration.ts")>();
  const path = (selector: Parameters<typeof real.tmuxSelectorSocketPath>[0]) =>
    selector.kind === "path" ? selector.path : socketPathOf.value(selector.name);
  return {
    ...real,
    tmuxSelectorSocketPath: path,
    tmuxServerSocketPresent: (selector: Parameters<typeof path>[0]) =>
      real.tmuxServerSocketPresent({ kind: "path", path: path(selector) }),
  };
});

describe
  .skipIf(!executable)
  .sequential("opening and promoting follow the daemon's server", { timeout: 60_000 }, () => {
    const root = realpathSync(mkdtempSync("/tmp/tmux-ws-owner-"));
    const name = `ws-owner-${randomUUID().slice(0, 8)}`;
    const ownerToken = `fixture-${randomUUID()}`;
    const saved = new Map<string, string | undefined>();
    let handle: EmbeddedDaemonHandle | null = null;

    const tmux = (...args: string[]) =>
      execFileSync(executable, ["-L", name, "-f", "/dev/null", ...args], {
        cwd: root,
        env: { ...process.env, TMUX: "" },
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      }).trimEnd();
    const session = (sessionName: string) =>
      tmux("new-session", "-d", "-s", sessionName, "-c", root, "exec sleep 300");
    const pid = () => Number(tmux("display-message", "-p", "#{pid}"));
    const sessions = () => tmux("list-sessions", "-F", "#{session_name}").split("\n");

    type Answer = {
      ok: boolean;
      result?: { outcome: string; resource: { workspaceName: string } };
      error?: { code: string; message: string; details?: { reason?: string } };
    };
    const act = async (action: string, body: object): Promise<Answer> => {
      const operation = randomUUID();
      const response = await fetch(`${handle!.apiBaseUrl}/api/v2/action/${action}`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${ownerToken}`,
          "Content-Type": "application/json",
          "X-Tmux-Ide-Operation-Id": operation,
          "X-Tmux-Ide-Host-Client-Id": `test:${operation}`,
        },
        body: JSON.stringify(body),
      });
      return (await response.json()) as Answer;
    };
    const serverList = async (method: string, path = "", body?: object) => {
      const response = await fetch(`${handle!.apiBaseUrl}/api/v1/tmux-servers${path}`, {
        method,
        headers: { Authorization: `Bearer ${ownerToken}`, "Content-Type": "application/json" },
        ...(body && { body: JSON.stringify(body) }),
      });
      return (await response.json()) as {
        servers: { state: string; generation: string; serverId: string }[];
      };
    };
    const generation = async () => {
      const { servers } = await serverList("GET");
      return servers[0]?.state === "online" ? servers[0].generation : null;
    };
    const removeServer = async () => {
      const { servers } = await serverList("GET");
      expect(servers).toHaveLength(1);
      expect(await serverList("DELETE", `/${servers[0]!.serverId}`)).toEqual({ removed: true });
    };
    const refuses = async (folder: string) => {
      const projectDir = join(root, folder);
      mkdirSync(projectDir);
      expect(await act("workspace.open", { projectDir })).toMatchObject({
        ok: false,
        error: {
          code: "workspace_unavailable",
          message: expect.stringContaining("Run `tmux-ide daemon restart`"),
          details: { reason: "tmux_server_removed" },
        },
      });
    };
    /** The daemon has an owner for the server that runs now, not the one it had. */
    const owned = async (before: string | null) => {
      await vi.waitFor(
        async () => {
          const now = await generation();
          expect(now).not.toBeNull();
          expect(now).not.toBe(before);
          expect(now).not.toBe(handle!.instanceId);
        },
        { timeout: 15_000, interval: 50 },
      );
      return generation();
    };
    const promotes = async (sessionName: string) => {
      session(sessionName);
      expect(
        await act("workspace.promote", { sessionId: fleetSessionIdForName(sessionName) }),
      ).toMatchObject({ ok: true, result: { outcome: "promoted" } });
      expect(
        tmux("list-panes", "-s", "-t", `=${sessionName}`, "-F", "#{@tmux_ide_pane_id}"),
      ).toMatch(/^pane\.promoted\./u);
    };
    const opens = async (folder: string) => {
      const projectDir = join(root, folder);
      mkdirSync(projectDir);
      const answer = await act("workspace.open", { projectDir });
      expect(answer).toMatchObject({ ok: true, result: { outcome: "created" } });
      expect(sessions()).toContain(answer.result!.resource.workspaceName);
      expect(await act("workspace.open", { projectDir })).toMatchObject({
        ok: true,
        result: { outcome: "reopened" },
      });
    };

    beforeAll(async () => {
      const env: Record<string, string | undefined> = {
        TMUX: undefined,
        TMUX_IDE_HOME: join(root, "home"),
        TMUX_IDE_REGISTRY_DIR: join(root, "registry"),
        TMUX_IDE_DAEMON_INFO_DIR: join(root, "daemon"),
        TMUX_IDE_SETTINGS_DIR: join(root, "settings"),
        TMUX_IDE_CONFIG: join(root, "config.json"),
        TMUX_IDE_TMUX_SOCKET_PATH: undefined,
        TMUX_IDE_TMUX_SOCKET_NAME: name,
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
      handle = await startEmbeddedDaemon({ localBypassToken: ownerToken, silent: true });
    }, 30_000);

    afterAll(async () => {
      await handle?.stop({ gracefulMs: 100 }).catch(() => undefined);
      spawnSync(executable, ["-L", name, "kill-server"], { stdio: "ignore" });
      _setDefaultWorkspaceRegistryForTests(null);
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      rmSync(root, { recursive: true, force: true });
    }, 30_000);

    let server: string | null = null;

    it("works on a server that started after the daemon", async () => {
      session("first");
      server = await owned(null);
      await promotes("later");
      await opens("later-project");
    });

    it("works after the socket file was deleted and made again", async () => {
      const before = pid();
      unlinkSync(socketPathOf.value(name));
      sendSignal(before, "SIGUSR1");
      await vi.waitFor(() => expect(existsSync(socketPathOf.value(name))).toBe(true));
      server = await owned(server);
      expect(pid()).toBe(before);
      await promotes("remade");
      await opens("remade-project");
    });

    it("works after tmux restarted", async () => {
      tmux("kill-server");
      await vi.waitFor(() => expect(() => pid()).toThrow(), { timeout: 5_000 });
      session("again");
      server = await owned(server);
      await promotes("restarted");
      await opens("restarted-project");
      expect(sessions()).not.toContain("later");
    });

    it("opens a project when no tmux server runs, as a new session does", async () => {
      tmux("kill-server");
      await vi.waitFor(() => expect(() => pid()).toThrow(), { timeout: 5_000 });
      await opens("starts-tmux");
      server = await owned(server);
      await promotes("after-start");
    });

    it("opens and promotes nothing in a server that was taken off the list", async () => {
      await removeServer();
      await refuses("removed-project");
      session("removed");
      expect(
        await act("workspace.promote", { sessionId: fleetSessionIdForName("removed") }),
      ).toMatchObject({ ok: false, error: { details: { reason: "authority_disposed" } } });
      expect(tmux("list-panes", "-t", "=removed", "-F", "#{@tmux_ide_pane_id}")).toBe("");
      // Nor does it start that server again.
      tmux("kill-server");
      await vi.waitFor(() => expect(() => pid()).toThrow(), { timeout: 5_000 });
      await refuses("removed-and-gone");
      expect(() => pid()).toThrow();
    });

    it("opens again once the server is back on the list", async () => {
      session("back");
      await serverList("POST", "", { label: "Back", selector: { kind: "name", name } });
      await opens("back-project");
    });

    it("has the server on the list again after a restart, as the refusal says", async () => {
      await removeServer();
      await handle!.stop({ gracefulMs: 100 });
      handle = await startEmbeddedDaemon({ localBypassToken: ownerToken, silent: true });
      await opens("restart-project");
      // The owner from the start of the daemon, this time.
      await removeServer();
      await refuses("removed-at-first");
    });

    it("still ends with the daemon", async () => {
      const { apiBaseUrl } = handle!;
      await handle!.stop({ gracefulMs: 100 });
      await expect(fetch(`${apiBaseUrl}/api/v1/tmux-servers`)).rejects.toThrow();
    });
  });
