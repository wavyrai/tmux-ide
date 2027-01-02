/**
 * Closing the last session ends the tmux server (#1089). The daemon then says
 * that the server is offline and keeps everything that does not need tmux; a
 * new session can be created at once, and only a new server asks for a restart.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { once } from "node:events";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import {
  CHAT_LANE_PATH,
  CHAT_LANE_SUBPROTOCOL,
  REMOTE_BRIDGE_PATH,
  REMOTE_BRIDGE_SUBPROTOCOL,
  TmuxServersResourceSchemaZ,
} from "@tmux-ide/contracts";
import { CLAUDE_CODE_HARNESS } from "../../chat/chat-service.ts";
import { startEmbeddedDaemon, type EmbeddedDaemonHandle } from "../daemon-embed.ts";
import { WorkspaceRegistry, _setDefaultWorkspaceRegistryForTests } from "../workspace-registry.ts";
import { watchEventLoop } from "./event-loop-gap.ts";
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
const FAKE_AGENT = fileURLToPath(
  new URL("../../chat/__fixtures__/fake-acp-agent.mjs", import.meta.url),
);
const BUILT_CLI = fileURLToPath(new URL("../../../../../bin/cli.js", import.meta.url));

describe
  .skipIf(!executable)
  .sequential("a daemon whose last session closes", { timeout: 60_000 }, () => {
    const root = mkdtempSync("/tmp/tmux-last-session-");
    const socketName = `last-${randomUUID().slice(0, 8)}`;
    const ownerToken = `fixture-${randomUUID()}`;
    const saved = new Map<string, string | undefined>();
    let handle: EmbeddedDaemonHandle | null = null;
    let registry: WorkspaceRegistry;
    let bridge: WebSocket;
    let lane: WebSocket;
    const agents = join(root, "agents.pids");
    let firstPid = 0;

    const tmux = (...args: string[]) =>
      execFileSync(executable, ["-L", socketName, "-f", "/dev/null", ...args], {
        cwd: root,
        env: { ...process.env, TMUX: "" },
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      }).trimEnd();
    const serverPid = () => Number(tmux("display-message", "-p", "#{pid}"));
    const alive = (pid: number) => {
      try {
        return process.kill(pid, 0);
      } catch {
        return false;
      }
    };
    const agentsAlive = () =>
      readFileSync(agents, "utf8").split("\n").filter(Boolean).map(Number).filter(alive);
    const request = (path: string, body?: unknown) =>
      fetch(`${handle!.apiBaseUrl}${path}`, {
        method: body === undefined ? "GET" : "POST",
        headers: {
          Authorization: `Bearer ${ownerToken}`,
          "Content-Type": "application/json",
          "X-Tmux-Ide-Operation-Id": randomUUID(),
          "X-Tmux-Ide-Expected-Daemon-Instance-Id": handle!.instanceId,
          "X-Tmux-Ide-Host-Client-Id": "embedded:last-session",
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    const state = async () =>
      TmuxServersResourceSchemaZ.parse(await (await request("/api/v1/tmux-servers")).json())
        .servers[0]?.state;
    const offered = async () => {
      const response = await request(
        "/api/v2/capabilities?chatLane=1&remoteBridge=1&portForward=1",
        {},
      );
      const { capabilities } = (await response.json()) as { capabilities: object };
      return ["chatLane", "remoteBridge", "portForward"].filter((name) => name in capabilities);
    };
    const create = async (displayName: string) =>
      (await (
        await request("/api/v2/action/workspace.session.create", { displayName, cwd: root })
      ).json()) as { ok: boolean; error?: unknown };
    const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

    beforeAll(async () => {
      const bin = join(root, "bin");
      mkdirSync(bin);
      writeFileSync(agents, "");
      writeFileSync(
        join(bin, "claude-agent-acp"),
        `#!/bin/sh\nFAKE_ACP_REGISTRY='${agents}' exec '${process.execPath}' '${FAKE_AGENT}'\n`,
      );
      writeFileSync(join(bin, "claude"), `#!/bin/sh\necho '{"loggedIn":false}'\n`);
      chmodSync(join(bin, "claude-agent-acp"), 0o755);
      chmodSync(join(bin, "claude"), 0o755);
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
        TMUX_IDE_PORT_FORWARD: undefined,
        PATH: `${process.env.PATH}:${bin}`,
      };
      for (const [key, value] of Object.entries(env)) {
        saved.set(key, process.env[key]);
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      registry = new WorkspaceRegistry({ dir: join(root, "registry"), listSessions: () => [] });
      _setDefaultWorkspaceRegistryForTests(registry);
      tmux("new-session", "-d", "-x", "120", "-y", "40", "-s", "work", "-c", root, "exec sh -i");
      firstPid = serverPid();
      handle = await startEmbeddedDaemon({
        localBypassToken: ownerToken,
        silent: true,
        chatPlaceholderCli: [process.execPath, BUILT_CLI],
        chatHarnesses: [
          {
            ...CLAUDE_CODE_HARNESS,
            launch: (env) => ({ command: join(bin, "claude-agent-acp"), args: [], env }),
          },
        ],
      });
      bridge = new WebSocket(
        `${handle.apiBaseUrl.replace(/^http/u, "ws")}${REMOTE_BRIDGE_PATH}`,
        REMOTE_BRIDGE_SUBPROTOCOL,
        { headers: { Authorization: `Bearer ${ownerToken}` } },
      );
      await once(bridge, "open");
      bridge.send(JSON.stringify({ type: "hello", version: 1 }));
    });

    afterAll(async () => {
      if (firstPid && alive(firstPid)) sendSignal(firstPid, "SIGCONT");
      bridge?.terminate();
      lane?.terminate();
      await handle?.stop({ gracefulMs: 100 }).catch(() => undefined);
      spawnSync(executable, ["-L", socketName, "kill-server"], { stdio: "ignore" });
      for (const pid of agentsAlive()) sendSignal(pid, "SIGKILL");
      _setDefaultWorkspaceRegistryForTests(null);
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      rmSync(root, { recursive: true, force: true });
    });

    it("has a chat whose agent is busy", async () => {
      const response = await request("/api/v2/action/workspace.chat.create", {
        target: { pane: tmux("display-message", "-p", "-t", "work", "#{pane_id}") },
        harness: "claude-code",
      });
      const chat = (await response.json()) as { error?: unknown; result: { chatId: string } };
      expect(chat.error).toBeUndefined();
      const { chatId } = chat.result;
      lane = new WebSocket(
        `${handle!.apiBaseUrl.replace(/^http/u, "ws")}${CHAT_LANE_PATH}`,
        CHAT_LANE_SUBPROTOCOL,
        { headers: { Authorization: `Bearer ${ownerToken}` } },
      );
      await once(lane, "open");
      const send = (message: object) => lane.send(JSON.stringify(message));
      send({ type: "hello", version: 1 });
      await once(lane, "message");
      send({ type: "subscribe", chatId, afterSeq: null });
      const command = { type: "prompt", clientMsgId: randomUUID(), text: "hang please" };
      send({ type: "command", requestId: randomUUID(), chatId, command });
      await vi.waitFor(
        () => expect(tmux("list-panes", "-a", "-F", "#{@agent_state}")).toMatch(/^working:/mu),
        { timeout: 10_000 },
      );
      expect(agentsAlive().length).toBeGreaterThan(0);
    });

    it("stays online while tmux is frozen", async () => {
      expect(await handle!.tmuxAuthorityReplaced!()).toBe(false);
      sendSignal(firstPid, "SIGSTOP");
      try {
        const loop = watchEventLoop();
        for (const until = Date.now() + 8_000; Date.now() < until; await pause(100))
          expect(await state()).toBe("online");
        // With a chat open, tmux that does not answer holds up nobody else.
        expect(loop.stop()).toBeLessThan(1_000);
        expect(await handle!.tmuxAuthorityReplaced!()).toBe(false);
        expect(handle!.ownTmuxServerGone!()).toBe(false);
      } finally {
        sendSignal(firstPid, "SIGCONT");
      }
      expect(serverPid()).toBe(firstPid);
    });

    it("starts no second server while its own lives without a socket file", async () => {
      const path = socketPathOf.value(socketName);
      rmSync(path);
      try {
        expect((await create("Second")).ok).toBe(false);
        expect(existsSync(path)).toBe(false);
        await pause(2_500);
        expect(await state()).toBe("online");
      } finally {
        sendSignal(firstPid, "SIGUSR1"); // tmux makes its socket again
      }
      await vi.waitFor(() => expect(serverPid()).toBe(firstPid));
    });

    it("says offline soon after the last session closed, ends its chat, and keeps the rest", async () => {
      expect(agentsAlive().length).toBeGreaterThan(0); // Neither frozen nor without its file.
      tmux("kill-session", "-t", "work");
      await vi.waitFor(() => expect(alive(firstPid)).toBe(false), { timeout: 5_000 });
      await vi.waitFor(async () => expect(await state()).toBe("offline"), { timeout: 4_000 });
      await vi.waitFor(() => expect(agentsAlive()).toEqual([]), { timeout: 10_000 });
      expect(handle!.ownTmuxServerGone!()).toBe(true);
      expect(await handle!.tmuxAuthorityReplaced!()).toBe(false);
      expect(await offered()).toEqual(["chatLane", "remoteBridge", "portForward"]);
      expect(bridge.readyState).toBe(WebSocket.OPEN);
    });

    it("creates a session at once, on one new server, which asks for the restart", async () => {
      const created = await create("Next");
      expect(created.error).toBeUndefined();
      expect(created.ok).toBe(true);
      expect(tmux("list-sessions", "-F", "#{session_name}")).toMatch(/^next-/mu);
      expect(serverPid()).not.toBe(firstPid);
      expect(await handle!.tmuxAuthorityReplaced!()).toBe(true);
    });

    it("restarts also when the new server has ended again meanwhile", async () => {
      registry.add({
        name: "closed-meanwhile",
        sessionName: "closed-meanwhile",
        projectDir: root,
        ideConfigPath: null,
        configKind: "none",
        configPath: null,
        hasWorkspaceConfig: false,
      });
      await handle!.stop({ gracefulMs: 100, restarting: true });
      tmux("kill-server");
      handle = await startEmbeddedDaemon({
        localBypassToken: ownerToken,
        silent: true,
        restoreTmuxWorkspaces: true,
      });
      expect(await state()).toBe("offline");
      expect(await offered()).toEqual(["chatLane", "remoteBridge", "portForward"]);
    });
  });
