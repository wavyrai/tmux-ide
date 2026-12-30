/**
 * The first session on a machine where no tmux runs. The daemon starts a server
 * only with a call that begins with `new-session` (#1241), so each way to a new
 * session must get there, with the user's own config and without a refusal.
 */
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { startEmbeddedDaemon } from "../daemon-embed.ts";
import { WorkspaceRegistry, _setDefaultWorkspaceRegistryForTests } from "../workspace-registry.ts";

const executable = spawnSync("which", ["tmux"], { encoding: "utf8" }).stdout.trim();

describe.skipIf(!executable)("the first session while no tmux runs", { timeout: 60_000 }, () => {
  /** A machine of its own: home, sockets, and a `tmux` that writes down each call. */
  async function machine(named: boolean) {
    const root = mkdtempSync("/tmp/tmux-first-start-");
    const socketName = named ? `start-${randomUUID().slice(0, 8)}` : "default";
    const ownerToken = `fixture-${randomUUID()}`;
    const project = join(root, "project");
    const bin = join(root, "bin");
    for (const folder of [project, bin, join(root, "h"), join(root, "sockets")]) mkdirSync(folder);
    writeFileSync(join(root, "h/.tmux.conf"), "set -g @from_my_config yes\n");
    writeFileSync(join(root, "calls"), "");
    const tmuxPath = join(bin, "tmux");
    writeFileSync(
      tmuxPath,
      `#!/bin/sh
echo "$*" >> '${root}/calls'
case "$*" in *"/tmp/tmux-$(id -u)/"*) echo "not this machine's socket" >&2; exit 1;; esac
export HOME='${root}/h' TMUX_TMPDIR='${root}/sockets' TMUX_IDE_HOME='${root}/home'
exec '${executable}' "$@"
`,
      { mode: 0o755 },
    );
    const env: Record<string, string | undefined> = {
      PATH: `${bin}:/usr/bin:/bin`,
      HOME: join(root, "h"),
      TMUX: undefined,
      TMUX_IDE_HOME: join(root, "home"),
      TMUX_IDE_REGISTRY_DIR: join(root, "registry"),
      TMUX_IDE_DAEMON_INFO_DIR: join(root, "daemon"),
      TMUX_IDE_SETTINGS_DIR: join(root, "settings"),
      TMUX_IDE_CONFIG: join(root, "config.json"),
      TMUX_IDE_TMUX_SOCKET_PATH: undefined,
      TMUX_IDE_TMUX_SOCKET_NAME: named ? socketName : undefined,
      TMUX_IDE_TMUX_BIN: tmuxPath,
      TMUX_IDE_SESSION: undefined,
    };
    const saved = Object.keys(env).map((key) => [key, process.env[key]] as const);
    const apply = (entries: readonly (readonly [string, string | undefined])[]) => {
      for (const [key, value] of entries)
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
    };
    apply(Object.entries(env));
    _setDefaultWorkspaceRegistryForTests(
      new WorkspaceRegistry({ dir: join(root, "registry"), listSessions: () => [] }),
    );
    const tmux = (...args: string[]) =>
      spawnSync(tmuxPath, ["-L", socketName, "-N", ...args], { encoding: "utf8" });
    const handle = await startEmbeddedDaemon({ localBypassToken: ownerToken, silent: true });
    onTestFinished(async () => {
      await handle.stop({ gracefulMs: 100 }).catch(() => undefined);
      tmux("kill-server");
      _setDefaultWorkspaceRegistryForTests(null);
      apply(saved);
      rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    });
    const headers = {
      Authorization: `Bearer ${ownerToken}`,
      "Content-Type": "application/json",
      "X-Tmux-Ide-Expected-Daemon-Instance-Id": handle.instanceId,
      "X-Tmux-Ide-Host-Client-Id": "embedded:first-start",
    };
    const act = async (action: string, body: object) => {
      const response = await fetch(`${handle.apiBaseUrl}/api/v2/action/${action}`, {
        method: "POST",
        headers: { ...headers, "X-Tmux-Ide-Operation-Id": randomUUID() },
        body: JSON.stringify(body),
      });
      return (await response.json()) as { ok: boolean; error?: unknown };
    };
    const calls = () => readFileSync(join(root, "calls"), "utf8").trim().split("\n");
    return { act, calls, tmux, project, socketName };
  }

  const newSession = (cwd: string) =>
    ["workspace.session.create", { displayName: "First", cwd }] as const;
  const openFolder = (projectDir: string) => ["workspace.open", { projectDir }] as const;

  it.each([
    ["New session", "default", newSession],
    ["New session", "a named", newSession],
    ["Open folder", "default", openFolder],
    ["Open folder", "a named", openFolder],
  ])("%s starts the server on %s socket, with the user's config", async (_, kind, asks) => {
    const { act, calls, tmux, project, socketName } = await machine(kind !== "default");
    expect(tmux("list-sessions").status).not.toBe(0);
    expect((await act(...asks(project))).error).toBeUndefined();
    expect(tmux("list-sessions").stdout).not.toBe("");
    expect(tmux("show-options", "-gv", "@from_my_config").stdout).toBe("yes\n");
    // One call could start it, and that is the new session itself.
    const starting = calls().filter((call) => /new-session/u.test(call) && !/ -N /u.test(call));
    expect(starting).toHaveLength(1);
    expect(starting[0]).toMatch(new RegExp(`^-L ${socketName} -u new-session `, "u"));
  });
});
