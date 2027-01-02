/**
 * A daemon that starts at login runs before any tmux server. When the first
 * session comes, chats, the machine's bridge and port forwarding must be
 * offered and work; and when that server is replaced by another one, nothing
 * of a chat may reach a pane of the new server that happens to have its id.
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
import { createServer, type Server } from "node:net";
import { once } from "node:events";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import {
  CHAT_LANE_PATH,
  CHAT_LANE_SUBPROTOCOL,
  PANE_STREAM_PROTOCOL_VERSION,
  PANE_STREAM_WEBSOCKET_SUBPROTOCOL,
  PORT_FORWARD_PATH,
  PORT_FORWARD_SUBPROTOCOL,
  PaneStreamIssueResultSchemaZ,
  REMOTE_BRIDGE_PATH,
  REMOTE_BRIDGE_SUBPROTOCOL,
  TmuxServersResourceSchemaZ,
} from "@tmux-ide/contracts";
import { CLAUDE_CODE_HARNESS } from "../../chat/chat-service.ts";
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
const FAKE_AGENT = fileURLToPath(
  new URL("../../chat/__fixtures__/fake-acp-agent.mjs", import.meta.url),
);
const BUILT_CLI = fileURLToPath(new URL("../../../../../bin/cli.js", import.meta.url));

type Frame = Record<string, unknown> & { type?: string };

describe
  .skipIf(!executable)
  .sequential("a daemon that started before tmux", { timeout: 60_000 }, () => {
    const root = mkdtempSync("/tmp/tmux-first-session-");
    const socketName = `first-${randomUUID().slice(0, 8)}`;
    const ownerToken = `fixture-${randomUUID()}`;
    const agents = join(root, "agents.pids");
    const saved = new Map<string, string | undefined>();
    const sockets: WebSocket[] = [];
    let handle: EmbeddedDaemonHandle | null = null;
    let devServer: Server | null = null;

    const tmux = (...args: string[]) =>
      execFileSync(executable, ["-L", socketName, "-f", "/dev/null", ...args], {
        cwd: root,
        env: { ...process.env, TMUX: "" },
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      }).trimEnd();
    const request = (path: string, body?: unknown, headers: Record<string, string> = {}) =>
      fetch(`${handle!.apiBaseUrl}${path}`, {
        method: body === undefined ? "GET" : "POST",
        headers: {
          Authorization: `Bearer ${ownerToken}`,
          "Content-Type": "application/json",
          ...headers,
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    const until = async <T>(
      what: string,
      read: () => T | null | undefined | false | Promise<T | null | undefined | false>,
      timeoutMs = 20_000,
    ): Promise<T> => {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const value = await read();
        if (value) return value;
        if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    };
    const offered = async () => {
      const response = await request(
        "/api/v2/capabilities?chatLane=1&remoteBridge=1&portForward=1",
        {},
      );
      const { capabilities } = (await response.json()) as { capabilities: object };
      return ["chatLane", "remoteBridge", "portForward"].filter((name) => name in capabilities);
    };
    const socket = async (path: string, protocol: string, binary = false) => {
      const ws = new WebSocket(`${handle!.apiBaseUrl.replace(/^http/u, "ws")}${path}`, protocol, {
        headers: { Authorization: `Bearer ${ownerToken}` },
      });
      sockets.push(ws);
      const frames: Frame[] = [];
      ws.on("message", (data) =>
        frames.push(
          binary ? { text: String(data) } : (JSON.parse(String(data)) as unknown as Frame),
        ),
      );
      await new Promise((resolve, reject) => {
        ws.once("open", resolve);
        ws.once("error", reject);
      });
      return { ws, frames };
    };
    const greeted = async (path: string, protocol: string) => {
      const open = await socket(path, protocol);
      open.ws.send(JSON.stringify({ type: "hello", version: 1 }));
      await until("ready", () => open.frames.some((frame) => frame.type === "ready"));
      return open;
    };
    /** The online server with its one session opened, as the app opens it. */
    const openOnlySession = async (previousGeneration?: string) => {
      const server = await until("the server online", async () => {
        const body = await (await request("/api/v1/tmux-servers")).json();
        const [only] = TmuxServersResourceSchemaZ.parse(body).servers;
        return only?.state === "online" && only.generation !== previousGeneration && only;
      });
      const scope = `/api/v1/tmux-servers/${server.serverId}/${server.generation}`;
      const { sessions } = (await (await request(`${scope}/sessions`)).json()) as {
        sessions: { liveSessionId: string }[];
      };
      const opened = (await (
        await request(`${scope}/sessions/${sessions[0]!.liveSessionId}/open`, {})
      ).json()) as { workspaceName: string };
      const inventory = await (await request(`${scope}/inventory/${opened.workspaceName}`)).text();
      const semanticPaneId = /"(pane\.[^"]+)"/u.exec(inventory)![1]!;
      return {
        scope,
        generation: server.generation!,
        workspaceName: opened.workspaceName,
        semanticPaneId,
      };
    };
    const createChat = async (target: { workspaceName: string; semanticPaneId: string }) => {
      const response = await request(
        "/api/v2/action/workspace.chat.create",
        {
          target: { workspaceName: target.workspaceName, semanticPaneId: target.semanticPaneId },
          harness: "claude-code",
        },
        { "X-Tmux-Ide-Operation-Id": randomUUID() },
      );
      return (await response.json()) as {
        ok: boolean;
        error?: unknown;
        result: { chatId: string; pane: string };
      };
    };
    const says = async (
      lane: Awaited<ReturnType<typeof greeted>>,
      chat: { chatId: string; pane: string },
      text: string,
    ) => {
      lane.ws.send(JSON.stringify({ type: "subscribe", chatId: chat.chatId, afterSeq: null }));
      lane.ws.send(
        JSON.stringify({
          type: "command",
          requestId: randomUUID(),
          chatId: chat.chatId,
          command: { type: "prompt", clientMsgId: randomUUID(), text },
        }),
      );
      await until("the agent's reply on the lane", () =>
        lane.frames.some((frame) => JSON.stringify(frame).includes(`echo: ${text}`)),
      );
    };

    beforeAll(async () => {
      const bin = join(root, "bin");
      mkdirSync(bin);
      writeFileSync(agents, "");
      writeFileSync(
        join(bin, "claude-agent-acp"),
        `#!/bin/sh\nFAKE_ACP_REGISTRY='${agents}' FAKE_ACP_LOAD_SESSION=1 exec '${process.execPath}' '${FAKE_AGENT}'\n`,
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
      _setDefaultWorkspaceRegistryForTests(
        new WorkspaceRegistry({ dir: join(root, "registry"), listSessions: () => [] }),
      );
      handle = await startEmbeddedDaemon({
        localBypassToken: ownerToken,
        silent: true,
        chatPlaceholderCli: [process.execPath, BUILT_CLI],
        chatHarnesses: [
          {
            ...CLAUDE_CODE_HARNESS,
            launch: (agentEnv) => ({
              command: join(bin, "claude-agent-acp"),
              args: [],
              env: agentEnv,
            }),
          },
        ],
      });
      devServer = createServer((connection) => connection.pipe(connection));
      devServer.listen(0, "127.0.0.1");
      await once(devServer, "listening");
    });

    afterAll(async () => {
      for (const ws of sockets) ws.terminate();
      await handle?.stop({ gracefulMs: 100 }).catch(() => undefined);
      spawnSync(executable, ["-L", socketName, "kill-server"], { stdio: "ignore" });
      devServer?.close();
      for (const pid of readFileSync(agents, "utf8").split("\n").filter(Boolean))
        try {
          sendSignal(pid, "SIGKILL");
        } catch {
          // It ended with its chat.
        }
      _setDefaultWorkspaceRegistryForTests(null);
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      rmSync(root, { recursive: true, force: true });
    });

    let first: Awaited<ReturnType<typeof openOnlySession>>;
    let earlyBridge: Awaited<ReturnType<typeof greeted>>;
    let lastPane = "";
    let lastGeneration = "";
    const agentPids = () => readFileSync(agents, "utf8").split("\n").filter(Boolean).map(Number);
    const alive = (pid: number) => {
      try {
        return process.kill(pid, 0);
      } catch {
        return false;
      }
    };
    const createSession = async (displayName: string) =>
      (await (
        await request(
          "/api/v2/action/workspace.session.create",
          { displayName, cwd: root },
          {
            "X-Tmux-Ide-Operation-Id": randomUUID(),
            "X-Tmux-Ide-Expected-Daemon-Instance-Id": handle!.instanceId,
            "X-Tmux-Ide-Host-Client-Id": "embedded:first-session",
          },
        )
      ).json()) as { ok: boolean; error?: unknown };
    /** A turn that never ends, so the agent is busy when its server goes. */
    const hangs = async (
      lane: Awaited<ReturnType<typeof greeted>>,
      chat: { chatId: string; pane: string },
    ) => {
      lane.ws.send(
        JSON.stringify({
          type: "command",
          requestId: randomUUID(),
          chatId: chat.chatId,
          command: { type: "prompt", clientMsgId: randomUUID(), text: "hang please" },
        }),
      );
      lastPane = chat.pane;
      await until("the pane to say working", () => agentState(lastPane).startsWith("working:"));
    };
    const agentState = (pane: string) =>
      tmux("display-message", "-p", "-t", pane, "#{@agent_state}");
    let oldChat: { chatId: string; pane: string };

    it("still offers chat, bridge and port forwarding once the first session is there", async () => {
      const [server] = TmuxServersResourceSchemaZ.parse(
        await (await request("/api/v1/tmux-servers")).json(),
      ).servers;
      expect(server?.state).toBe("offline");
      // The daemon's loop asks this every second, from the start.
      expect(await handle!.tmuxAuthorityReplaced!()).toBe(false);
      expect(await offered()).toEqual(["chatLane", "remoteBridge", "portForward"]);
      earlyBridge = await greeted(REMOTE_BRIDGE_PATH, REMOTE_BRIDGE_SUBPROTOCOL);

      tmux("new-session", "-d", "-x", "120", "-y", "40", "-s", "work", "-c", root, "exec sh -i");
      first = await openOnlySession();
      expect(await offered()).toEqual(["chatLane", "remoteBridge", "portForward"]);
    });

    it("forwards a port", async () => {
      const address = devServer!.address() as { port: number };
      const forward = await socket(
        `${PORT_FORWARD_PATH}?port=${address.port}`,
        PORT_FORWARD_SUBPROTOCOL,
        true,
      );
      forward.ws.send(Buffer.from("ping"), { binary: true });
      await until("the echo", () => forward.frames.some((frame) => frame.text === "ping"));
    });

    it("reports what a pane copies, on a bridge from before the session and on a new one", async () => {
      const later = await greeted(REMOTE_BRIDGE_PATH, REMOTE_BRIDGE_SUBPROTOCOL);
      const requestId = randomUUID();
      const origin = "tmux-ide://app";
      const issued = PaneStreamIssueResultSchemaZ.parse(
        await (
          await request(
            `${first.scope}/pane-streams/issue`,
            {
              requestId,
              expectedDaemonInstanceId: first.generation,
              stream: {
                protocolVersion: PANE_STREAM_PROTOCOL_VERSION,
                workspaceName: first.workspaceName,
                panes: [first.semanticPaneId],
                viewerMode: "read-only",
                terminalDelivery: {
                  protocolVersions: [1],
                  encodings: ["semantic-v1"],
                  richPlacements: true,
                },
              },
            },
            {
              Origin: origin,
              "X-Tmux-Ide-Request-Id": requestId,
              "X-Tmux-Ide-Expected-Daemon-Instance-Id": first.generation,
              "X-Tmux-Ide-Host-Client-Id": `embedded:${requestId}`,
            },
          )
        ).json(),
      );
      if (issued.status !== "issued") throw new Error(JSON.stringify(issued));
      const { descriptor } = issued;
      const viewer = new WebSocket(descriptor.webSocketUrl, [PANE_STREAM_WEBSOCKET_SUBPROTOCOL], {
        origin,
      });
      sockets.push(viewer);
      const seen: string[] = [];
      viewer.on("message", (data) => seen.push((JSON.parse(String(data)) as Frame).type!));
      await once(viewer, "open");
      viewer.send(
        JSON.stringify({
          type: "redeem",
          protocolVersion: PANE_STREAM_PROTOCOL_VERSION,
          ticket: descriptor.redemptionTicket,
          requestId: descriptor.requestId,
          daemonInstanceId: descriptor.daemonInstanceId,
        }),
      );
      await until("the terminal", () => seen.includes("terminal-delivery-ready"));
      const text = Buffer.from("copied").toString("base64");
      tmux("send-keys", "-t", "work", `printf '\\033]52;c;${text}\\007'`, "Enter");
      for (const { frames } of [earlyBridge, later])
        await until("the copy on the bridge", () =>
          frames.some((frame) => JSON.stringify(frame).includes('"copied"')),
        );
      viewer.close();
    });

    it("starts a chat beside a pane of that session, and the chat answers", async () => {
      const created = await createChat(first);
      expect(created.error).toBeUndefined();
      oldChat = created.result;
      expect(tmux("display-message", "-p", "-t", oldChat.pane, "#{session_name}")).toBe("work");
      await says(await greeted(CHAT_LANE_PATH, CHAT_LANE_SUBPROTOCOL), oldChat, "hello");
    });

    it("goes on with the chat while tmux's socket file is made again (#1125)", async () => {
      const lane = await greeted(CHAT_LANE_PATH, CHAT_LANE_SUBPROTOCOL);
      const path = tmux("display-message", "-p", "#{socket_path}");
      const pid = Number(tmux("display-message", "-p", "#{pid}"));
      rmSync(path);
      await says(lane, oldChat, "without a file");
      sendSignal(pid, "SIGUSR1");
      await until("the file", () => existsSync(path));
      await says(lane, oldChat, "right after");
      first = await openOnlySession(first.generation);
      await says(lane, oldChat, "with the new owner");
      expect(tmux("display-message", "-p", "-t", oldChat.pane, "#{session_name}")).toBe("work");
      const second = await createChat(first);
      expect(second.error).toBeUndefined();
      await says(lane, second.result, "a new chat");
    });

    it("never touches a pane of another server that has the chat pane's id", async () => {
      tmux("kill-server");
      await until("the old server to end", () => {
        try {
          tmux("list-sessions");
          return false;
        } catch {
          return true;
        }
      });
      tmux("new-session", "-d", "-x", "120", "-y", "40", "-s", "work", "-c", root, "exec sh -i");
      tmux("split-window", "-t", "work", "exec sh -i");
      const second = await openOnlySession(first.generation);
      expect(tmux("list-panes", "-a", "-F", "#{pane_id}").split("\n")).toContain(oldChat.pane);

      // The old chat ended with its pane; two watcher passes leave the namesake alone.
      await new Promise((resolve) => setTimeout(resolve, 2_500));
      const facts = "#{@tmux_ide_chat}#{@agent_state}#{@agent_display_name}";
      expect(tmux("display-message", "-p", "-t", oldChat.pane, facts)).toBe("");
      const lane = await greeted(CHAT_LANE_PATH, CHAT_LANE_SUBPROTOCOL);
      lane.ws.send(JSON.stringify({ type: "subscribe", chatId: oldChat.chatId, afterSeq: null }));
      await until("the old chat to be unknown", () =>
        lane.frames.some((frame) => JSON.stringify(frame).includes("unknown_chat")),
      );

      expect(await offered()).toEqual(["chatLane", "remoteBridge", "portForward"]);
      const created = await createChat(second);
      expect(created.error).toBeUndefined();
      await says(lane, created.result, "again");
      await hangs(lane, created.result);
      lastGeneration = second.generation;
    });

    it("starts no second server while its own lives without a socket file", async () => {
      const path = socketPathOf.value(socketName);
      const pid = Number(tmux("display-message", "-p", "#{pid}"));
      rmSync(path);
      try {
        expect((await createSession("Second")).ok).toBe(false);
        expect(existsSync(path)).toBe(false);
      } finally {
        sendSignal(pid, "SIGUSR1"); // tmux makes its socket again
      }
      await until("the socket", () => existsSync(path));
      expect(Number(tmux("display-message", "-p", "#{pid}"))).toBe(pid);
      expect(agentPids().some(alive)).toBe(true);
    });

    it("ends a busy chat with its server, and follows the next session without a restart", async () => {
      const lost = agentPids();
      tmux("kill-session", "-t", "work");
      await until("the agents to end", () => !lost.some(alive), 10_000);
      expect(await handle!.tmuxAuthorityReplaced!()).toBe(false);

      const session = await createSession("Third");
      expect(session.error).toBeUndefined();
      const third = await openOnlySession(lastGeneration);
      expect(await handle!.tmuxAuthorityReplaced!()).toBe(false);
      const created = await createChat(third);
      expect(created.error).toBeUndefined();
      const lane = await greeted(CHAT_LANE_PATH, CHAT_LANE_SUBPROTOCOL);
      await says(lane, created.result, "third");
      await hangs(lane, created.result);
    });

    it("ends the chats' agents when the daemon stops, and their panes say idle", async () => {
      const pids = agentPids();
      expect(pids.some(alive)).toBe(true);
      await handle!.stop({ gracefulMs: 100 });
      expect(agentState(lastPane)).toMatch(/^idle:/u);
      await until("the agents to end", () => !pids.some(alive), 5_000);
    });
  });
