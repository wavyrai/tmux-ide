/**
 * What the daemon reads of tmux grows with every pane. Many of them must not
 * make it say that tmux can't be reached, or that nothing runs (#1238).
 */
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import { startEmbeddedDaemon, type EmbeddedDaemonHandle } from "../daemon-embed.ts";
import { WorkspaceRegistry, _setDefaultWorkspaceRegistryForTests } from "../workspace-registry.ts";

const executable = spawnSync("which", ["tmux"], { encoding: "utf8" }).stdout.trim();
const OTHERS = 200;
/** A long name gives each pane as much text as the options of an agent's pane do. */
const other = (index: number) => `other-${index}-${"n".repeat(300)}`;
/** The text that stood between the fields before, and a tab: a person can use both. */
const TITLE = "a|tmux-ide-session-field-v1|b ö";
const FOLDER = "fold\ter ö";

describe
  .skipIf(!executable)
  .sequential("a daemon whose tmux has many panes", { timeout: 60_000 }, () => {
    const root = realpathSync(mkdtempSync("/tmp/tmux-many-"));
    const folder = join(root, FOLDER);
    const socket = join(root, "s");
    const ownerToken = `fixture-${randomUUID()}`;
    const saved = new Map<string, string | undefined>();
    let handle: EmbeddedDaemonHandle | null = null;

    const tmux = (...args: string[]) =>
      execFileSync(executable, ["-u", "-S", socket, "-f", "/dev/null", ...args], {
        cwd: root,
        env: { ...process.env, TMUX: "" },
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      }).trimEnd();
    const get = async (path: string) => {
      const answer = await fetch(`${handle!.apiBaseUrl}${path}`, {
        headers: { Authorization: `Bearer ${ownerToken}` },
      });
      return { status: answer.status, body: (await answer.json()) as Record<string, unknown> };
    };
    const listen = async () => {
      const client = new WebSocket(`${handle!.apiBaseUrl.replace(/^http/u, "ws")}/ws/events`, {
        headers: { Authorization: `Bearer ${ownerToken}` },
      });
      const frames: Record<string, unknown>[] = [];
      client.on("message", (data) => frames.push(JSON.parse(String(data))));
      await new Promise((first, fail) => client.once("message", first).once("error", fail));
      return { client, frames };
    };

    beforeAll(async () => {
      mkdirSync(folder);
      const env: Record<string, string | undefined> = {
        // Without -u, tmux writes a tab as "_" here (#1271).
        LC_ALL: "C",
        TMUX: undefined,
        TMUX_IDE_HOME: join(root, "home"),
        TMUX_IDE_REGISTRY_DIR: join(root, "registry"),
        TMUX_IDE_DAEMON_INFO_DIR: join(root, "daemon"),
        TMUX_IDE_SETTINGS_DIR: join(root, "settings"),
        TMUX_IDE_CONFIG: join(root, "config.json"),
        TMUX_IDE_TMUX_SOCKET_PATH: socket,
        TMUX_IDE_TMUX_SOCKET_NAME: undefined,
        TMUX_IDE_SESSION: undefined,
      };
      for (const [key, value] of Object.entries(env)) {
        saved.set(key, process.env[key]);
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      const registry = new WorkspaceRegistry({
        dir: join(root, "registry"),
        listSessions: () => [],
      });
      _setDefaultWorkspaceRegistryForTests(registry);
      tmux("new-session", "-d", "-s", "work", "-c", folder, "exec sleep 300");
      tmux("select-pane", "-t", "=work:", "-T", TITLE);
      tmux("set-option", "-t", "=work:", "@tmux_ide_adopted", "1");
      for (let from = 0; from < OTHERS; from += 20)
        tmux(
          ...Array.from({ length: 20 }, (_, index) => [
            ...["new-session", "-d", "-s", other(from + index), "-c", root, "exec sleep 300", ";"],
          ]).flat(),
        );
      handle = await startEmbeddedDaemon({ localBypassToken: ownerToken, silent: true });
      registry.add({ name: "work", sessionName: "work", projectDir: folder });
    }, 60_000);

    afterAll(async () => {
      await handle?.stop({ gracefulMs: 100 }).catch(() => undefined);
      spawnSync(executable, ["-S", socket, "kill-server"], { stdio: "ignore" });
      _setDefaultWorkspaceRegistryForTests(null);
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      rmSync(root, { recursive: true, force: true });
    });

    it("answers for one session, whatever its title and folder are called", async () => {
      expect(await get("/api/sessions")).toMatchObject({
        status: 200,
        body: { sessions: [{ name: "work", dir: folder }] },
      });
      expect(await get("/api/project/work")).toMatchObject({
        status: 200,
        body: { dir: folder, panes: [{ title: TITLE }] },
      });
      expect((await get("/api/project/work/panes")).status).toBe(200);
    });

    it("names in the first message the sessions that the person opened, and no others", async () => {
      const { client, frames } = await listen();
      client.terminate();
      expect(frames[0]).toMatchObject({ type: "hello" });
      expect(frames[0]!.sessions).toEqual([{ name: "work", dir: folder }]);
    });

    it("lists the fleet, and finds an agent in it to act on", async () => {
      tmux("set-option", "-p", "-t", "=work:", "@agent_state", "working:1");
      const { status, body } = await get("/api/resources/fleet-catalog");
      const sessions = body.sessions as { sessionId: string; agents: { agentId: string }[] }[];
      expect([status, sessions?.length, sessions?.[0]?.agents.length]).toEqual([200, 1, 1]);
      const answer = await fetch(`${handle!.apiBaseUrl}/api/v2/action/fleet.agent.mutate`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${ownerToken}`,
          "Content-Type": "application/json",
          "X-Tmux-Ide-Operation-Id": randomUUID(),
          "X-Tmux-Ide-Expected-Daemon-Instance-Id": handle!.instanceId,
          "X-Tmux-Ide-Host-Client-Id": "embedded:many-panes",
        },
        body: JSON.stringify({
          fleetSessionId: sessions[0]!.sessionId,
          agentId: sessions[0]!.agents[0]!.agentId,
          // Of an older list, so that nothing happens to the pane.
          expectedCatalogRevision: String(body.catalogRevision).replace(/.$/u, (last) =>
            last === "0" ? "1" : "0",
          ),
          mutation: "stop",
        }),
      });
      expect(await answer.json()).toMatchObject({
        error: { details: { lifecycleCode: "catalog_changed" } },
      });
    });

    it("tells a client of a new session", async () => {
      const { client, frames } = await listen();
      const interests = [{ resource: "fleet-catalog", workspaceName: null }];
      client.send(
        JSON.stringify({ type: "subscribe", sessions: [], interests, interestRevision: 1 }),
      );
      // The first look at tmux has been taken: the later ones are compared with it.
      await vi.waitFor(
        () =>
          expect(frames).toContainEqual(
            expect.objectContaining({ type: "resource.interests-ack", unavailableInterests: [] }),
          ),
        { timeout: 10_000 },
      );
      frames.length = 0;
      tmux("new-session", "-d", "-s", "late", "-c", root, "exec sleep 300");
      try {
        await vi.waitFor(() => expect(frames).toContainEqual({ type: "sessions.changed" }), {
          timeout: 10_000,
        });
      } finally {
        client.terminate();
      }
    });
  });
