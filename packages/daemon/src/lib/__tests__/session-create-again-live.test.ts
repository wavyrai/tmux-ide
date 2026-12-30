/** The same request for a new session, sent again to a daemon that restarted (#1245). */
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { startEmbeddedDaemon, type EmbeddedDaemonHandle } from "../daemon-embed.ts";
import { WorkspaceRegistry, _setDefaultWorkspaceRegistryForTests } from "../workspace-registry.ts";

const executable = spawnSync("which", ["tmux"], { encoding: "utf8" }).stdout.trim();
type Created = { outcome: string; workspaceName: string; liveSessionId: string };

describe
  .skipIf(!executable)
  .sequential("a new session asked for again", { timeout: 60_000 }, () => {
    const root = realpathSync(mkdtempSync("/tmp/zz-again-"));
    const socket = join(root, "t");
    const registry = join(root, "registry");
    const ownerToken = `fixture-${randomUUID()}`;
    const saved = new Map<string, string | undefined>();
    let handle: EmbeddedDaemonHandle | null = null;
    const tmux = (...args: string[]) =>
      execFileSync(executable, ["-S", socket, "-f", "/dev/null", ...args], {
        ...{ cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
      }).trimEnd();
    const names = () =>
      tmux("list-sessions", "-F", "#{session_name}")
        .split("\n")
        .filter((name) => name !== "keeper" && !name.startsWith("_"));
    const start = async () => {
      _setDefaultWorkspaceRegistryForTests(
        new WorkspaceRegistry({ dir: registry, listSessions: () => names() }),
      );
      handle = await startEmbeddedDaemon({ localBypassToken: ownerToken, silent: true });
    };
    const stop = async () => {
      await handle?.stop({ gracefulMs: 100 }).catch(() => undefined);
      handle = null;
    };
    const request = async (path: string, body?: object) => {
      const response = await fetch(`${handle!.apiBaseUrl}${path}`, {
        method: body ? "POST" : "GET",
        headers: { Authorization: `Bearer ${ownerToken}`, "Content-Type": "application/json" },
        ...(body && { body: JSON.stringify(body) }),
      });
      return (await response.json()) as unknown;
    };
    /** As the app sends it: to the daemon that runs now, with the same id, name and folder. */
    const create = async (operationId: string, displayName: string) => {
      const { servers } = (await request("/api/v1/tmux-servers")) as {
        servers: { serverId: string; generation: string }[];
      };
      const { serverId, generation } = servers[0]!;
      expect(generation).toBe(handle!.instanceId);
      return (await request(`/api/v1/tmux-servers/${serverId}/${generation}/sessions/create`, {
        operationId,
        expectedDaemonInstanceId: generation,
        intent: {
          displayName,
          cwd: root,
          includeLiveSessionId: true,
          expectedDaemonInstanceId: generation,
        },
      })) as Created;
    };

    beforeAll(() => {
      tmux("new-session", "-d", "-s", "keeper", "cat");
      const env: Record<string, string | undefined> = {
        TMUX: `${socket},${process.pid},0`,
        TMUX_IDE_HOME: join(root, "home"),
        TMUX_IDE_REGISTRY_DIR: registry,
        TMUX_IDE_DAEMON_INFO_DIR: join(root, "daemon"),
        TMUX_IDE_SETTINGS_DIR: join(root, "settings"),
        TMUX_IDE_CONFIG: join(root, "config.json"),
        TMUX_IDE_SESSION: undefined,
      };
      for (const [key, value] of Object.entries(env)) {
        saved.set(key, process.env[key]);
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    });
    afterEach(async () => {
      tmux("set-hook", "-gu", "after-new-session");
      await stop();
      for (const name of names()) tmux("kill-session", "-t", `=${name}`);
      rmSync(registry, { recursive: true, force: true });
    });
    afterAll(() => {
      spawnSync(executable, ["-S", socket, "kill-server"], { stdio: "ignore" });
      _setDefaultWorkspaceRegistryForTests(null);
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      rmSync(root, { recursive: true, force: true });
    });

    it.each([
      ["with its name", false, false],
      ["renamed in tmux meanwhile", true, false],
      ["that the daemon had not saved yet", false, true],
      ["not saved and renamed", true, true],
    ])("gives the session it made, %s", async (_, renamed, unsaved) => {
      await start();
      const operationId = randomUUID();
      const first = await create(operationId, "calm-falcon");
      expect(first.outcome).toBe("created");
      await stop();
      if (renamed) tmux("rename-session", "-t", `=${first.workspaceName}`, "my build");
      if (unsaved) rmSync(registry, { recursive: true, force: true });
      await start();
      const again = await create(operationId, "calm-falcon");
      expect(names()).toEqual([renamed ? "my build" : first.workspaceName]);
      expect(again.liveSessionId).toBe(first.liveSessionId);
    });

    /** A person's own tmux hook (#1256). */
    const hook = (command: string) => tmux("set-hook", "-g", "after-new-session", command);

    it("follows a hook that gives new sessions another name", async () => {
      hook("rename-session hooked");
      await start();
      const operationId = randomUUID();
      const first = await create(operationId, "calm-falcon");
      expect(first.outcome).toBe("created");
      await stop();
      await start();
      const again = await create(operationId, "calm-falcon");
      expect(again).toMatchObject({
        outcome: "replayed",
        workspaceName: first.workspaceName,
        liveSessionId: first.liveSessionId,
      });
      expect(names()).toEqual(["hooked"]);
    });

    it("takes no session of a tmux that was started inside one made here", async () => {
      const operationId = randomUUID();
      tmux("set-environment", "-g", "TMUX_IDE_SESSION_REQUEST", `${operationId}/calm-falcon`);
      try {
        await start();
        const first = await create(operationId, "calm-falcon");
        expect(first.outcome).toBe("created");
        expect(names()).toEqual([first.workspaceName]);
      } finally {
        tmux("set-environment", "-gu", "TMUX_IDE_SESSION_REQUEST");
      }
    });

    it.each([
      ["with its name", false, false],
      ["renamed", true, false],
      ["renamed, on a daemon that restarted", true, true],
    ])("gives the session of a create that a hook held up, %s", async (_, renamed, restarted) => {
      hook("run-shell 'sleep 12'");
      await start();
      const operationId = randomUUID();
      expect(await create(operationId, "calm-falcon")).toEqual({
        error: { code: "server-unavailable" },
      });
      const [name] = names();
      if (renamed) tmux("rename-session", "-t", `=${name}`, "my build");
      if (restarted) {
        await stop();
        await start();
      }
      const again = await create(operationId, "calm-falcon");
      expect(again.outcome).toBe("replayed");
      expect(names()).toEqual([renamed ? "my build" : name]);
    });
  });
