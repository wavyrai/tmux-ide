/** Closing a session through a real daemon just after its name changed in tmux (#1151). */
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { fleetSessionIdForName } from "../../command-center/resources/fleet-catalog.ts";
import { startEmbeddedDaemon, type EmbeddedDaemonHandle } from "../daemon-embed.ts";
import { liveSessionIdForNativeIdentity } from "../live-session-identity.ts";
import {
  getDefaultWorkspaceRegistry,
  WorkspaceRegistry,
  _setDefaultWorkspaceRegistryForTests,
} from "../workspace-registry.ts";

const executable = spawnSync("which", ["tmux"], { encoding: "utf8" }).stdout.trim();

describe.skipIf(!executable).sequential("closing a renamed session", { timeout: 60_000 }, () => {
  const root = realpathSync(mkdtempSync("/tmp/zz-close-"));
  const socket = join(root, "t");
  const ownerToken = `fixture-${randomUUID()}`;
  const saved = new Map<string, string | undefined>();
  let handle: EmbeddedDaemonHandle | null = null;
  const tmux = (...args: string[]) =>
    execFileSync(executable, ["-S", socket, "-f", "/dev/null", ...args], {
      ...{ cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    }).trimEnd();
  const request = async (path: string, body?: object) => {
    const response = await fetch(`${handle!.apiBaseUrl}${path}`, {
      method: body ? "POST" : "GET",
      headers: {
        Authorization: `Bearer ${ownerToken}`,
        "Content-Type": "application/json",
        "X-Tmux-Ide-Operation-Id": randomUUID(),
      },
      ...(body && { body: JSON.stringify(body) }),
    });
    return (await response.json()) as Record<string, never>;
  };

  beforeAll(async () => {
    tmux("new-session", "-d", "-s", "keeper", "cat");
    const env: Record<string, string | undefined> = {
      TMUX: `${socket},${process.pid},0`,
      TMUX_IDE_HOME: join(root, "home"),
      TMUX_IDE_REGISTRY_DIR: join(root, "registry"),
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
    _setDefaultWorkspaceRegistryForTests(
      new WorkspaceRegistry({ dir: join(root, "registry"), listSessions: () => [] }),
    );
    handle = await startEmbeddedDaemon({ localBypassToken: ownerToken, silent: true });
  }, 30_000);

  afterAll(async () => {
    await handle?.stop({ gracefulMs: 100 }).catch(() => undefined);
    spawnSync(executable, ["-S", socket, "kill-server"], { stdio: "ignore" });
    _setDefaultWorkspaceRegistryForTests(null);
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  }, 30_000);

  type Server = { serverId: string; generation: string };
  const throughAction = (workspaceName: string) =>
    request("/api/v2/action/workspace.session.kill", { workspaceName });
  const throughServer = async (workspaceName: string) => {
    const { servers } = (await request("/api/v1/tmux-servers")) as unknown as { servers: Server[] };
    const { serverId, generation } = servers[0]!;
    // The daemon's own first server, not one that was made later.
    expect(generation).toBe(handle!.instanceId);
    return () =>
      request(`/api/v1/tmux-servers/${serverId}/${generation}/mutations`, {
        operationId: randomUUID(),
        expectedDaemonInstanceId: generation,
        intent: { verb: "workspace.session.kill", workspaceName },
      });
  };

  it("makes no pane in a session that took the name after it was selected", async () => {
    tmux("new-session", "-d", "-s", "work", "cat");
    await request("/api/v2/action/workspace.promote", { sessionId: fleetSessionIdForName("work") });
    const registry = getDefaultWorkspaceRegistry();
    const workspaceName = registry.list().find((item) => item.sessionName === "work")!.name;
    const { servers } = (await request("/api/v1/tmux-servers")) as unknown as { servers: Server[] };
    const { serverId, generation } = servers[0]!;
    const scope = `/api/v1/tmux-servers/${serverId}/${generation}`;
    await request(`${scope}/catalog`);
    const live = liveSessionIdForNativeIdentity(
      ...(tmux(
        ...["display-message", "-p", "-t", "=work:"],
        "#{pid} #{session_id} #{session_created}",
      ).split(" ") as [string, string, string]),
    );
    const make = () =>
      request(`${scope}/panes/create?liveSessionId=${live}`, {
        ...{ operationId: randomUUID(), expectedDaemonInstanceId: generation },
        intent: { workspaceName, kind: "terminal", placement: { kind: "window" } },
      });
    const panes = (session: string) =>
      tmux("list-panes", "-s", "-t", `=${session}:`, "-F", "x").split("\n").length;
    expect(JSON.stringify(await make())).toContain('"outcome":"created"');
    expect(panes("work")).toBe(2);

    const get = registry.get.bind(registry);
    let asked = 0;
    const replaced = vi.spyOn(registry, "get").mockImplementation((name) => {
      // Once the session was selected, as its pane is made.
      const byPane = new Error().stack!.includes("workspace-pane-creation");
      if (name === workspaceName && byPane && (asked += 1) === 1) {
        tmux("rename-session", "-t", "=work", "first");
        tmux("new-session", "-d", "-s", "work", "cat");
      }
      return get(name);
    });
    try {
      expect(JSON.stringify(await make())).not.toContain("outcome");
      expect(asked).toBe(1);
    } finally {
      replaced.mockRestore();
    }
    expect([panes("work"), panes("first")]).toEqual([1, 2]);
    registry.remove(workspaceName);
    for (const session of ["work", "first"]) tmux("kill-session", "-t", `=${session}`);
  });

  it.each([
    ["the action", async (name: string) => () => throughAction(name)],
    ["the route of the server", throughServer],
  ])("closes the right one through %s", async (_, prepare) => {
    tmux("new-session", "-d", "-s", "work", "cat");
    tmux("new-session", "-d", "-s", "other", "cat");
    const promoted = await request("/api/v2/action/workspace.promote", {
      sessionId: fleetSessionIdForName("work"),
    });
    const { workspaceName } = (
      promoted as unknown as { result: { resource: { workspaceName: string } } }
    ).result.resource;
    // The daemon knows which session it is.
    const { servers } = (await request("/api/v1/tmux-servers")) as unknown as { servers: Server[] };
    const { serverId, generation } = servers[0]!;
    await request(`/api/v1/tmux-servers/${serverId}/${generation}/catalog`);
    const close = await prepare(workspaceName);

    // In one command, and closed at once: no list comes in between.
    tmux(
      ...["rename-session", "-t", "=work", "later", ";"],
      ...["rename-session", "-t", "=other", "work"],
    );
    const answer = JSON.stringify(await close());
    expect(answer).toContain('"outcome":"applied"');
    expect(tmux("list-sessions", "-F", "#{session_name}").split("\n").sort()).toEqual([
      "keeper",
      "work",
    ]);
    tmux("kill-session", "-t", "=work");
  });
});
