/** Without any tmux, the first new session or opened folder starts one (#1238). */
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startEmbeddedDaemon } from "../daemon-embed.ts";
import { WorkspaceRegistry, _setDefaultWorkspaceRegistryForTests } from "../workspace-registry.ts";

const executable = spawnSync("which", ["tmux"], { encoding: "utf8" }).stdout.trim();

describe.skipIf(!executable).sequential("a daemon without a tmux", { timeout: 60_000 }, () => {
  const undo: (() => unknown)[] = [];
  afterEach(async () => {
    for (const step of undo.splice(0).reverse()) await step();
  });

  it.each([
    ["workspace.session.create", (folder: string) => ({ displayName: "First", cwd: folder })],
    ["workspace.open", (folder: string) => ({ projectDir: folder })],
  ])("starts one for %s", async (action, body) => {
    const root = realpathSync(mkdtempSync("/tmp/tmux-first-"));
    undo.push(() => rmSync(root, { recursive: true, force: true, maxRetries: 20 }));
    const socket = join(root, "s");
    const folder = join(root, "project");
    mkdirSync(folder);
    const env: Record<string, string | undefined> = {
      TMUX: undefined,
      TMUX_PANE: undefined,
      HOME: root,
      TMUX_IDE_HOME: join(root, "home"),
      TMUX_IDE_REGISTRY_DIR: join(root, "registry"),
      TMUX_IDE_DAEMON_INFO_DIR: join(root, "daemon"),
      TMUX_IDE_SETTINGS_DIR: join(root, "settings"),
      TMUX_IDE_CONFIG: join(root, "config.json"),
      TMUX_IDE_TMUX_SOCKET_PATH: socket,
      TMUX_IDE_TMUX_SOCKET_NAME: undefined,
      TMUX_IDE_SESSION: undefined,
    };
    for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
    undo.push(() => vi.unstubAllEnvs());
    _setDefaultWorkspaceRegistryForTests(
      new WorkspaceRegistry({ dir: join(root, "registry"), listSessions: () => [] }),
    );
    undo.push(() => _setDefaultWorkspaceRegistryForTests(null));
    const tmux = (...args: string[]) =>
      spawnSync(executable, ["-N", "-S", socket, ...args], { encoding: "utf8", timeout: 5_000 });
    undo.push(() => tmux("kill-server"));
    const ownerToken = `fixture-${randomUUID()}`;
    const handle = await startEmbeddedDaemon({ localBypassToken: ownerToken, silent: true });
    undo.push(() => handle.stop({ gracefulMs: 100 }));
    expect(tmux("list-sessions").status).toBe(1);

    const answer = await fetch(`${handle.apiBaseUrl}/api/v2/action/${action}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${ownerToken}`,
        "Content-Type": "application/json",
        "X-Tmux-Ide-Operation-Id": randomUUID(),
        "X-Tmux-Ide-Expected-Daemon-Instance-Id": handle.instanceId,
        "X-Tmux-Ide-Host-Client-Id": "embedded:first-server",
      },
      body: JSON.stringify(body(folder)),
    });
    expect(await answer.json()).toMatchObject({ ok: true, result: { outcome: "created" } });
    const listed = tmux("list-sessions", "-F", "#{session_name}").stdout.trim().split("\n");
    expect(listed.filter((name) => !name.startsWith("_tmux-ide"))).toHaveLength(1);
  });
});
