/**
 * #1052: the real daemon with two injected devices. The test finds the
 * routes, actions, sockets and frames itself, so one that is added without a
 * decision fails here, and tries each on a Read-only device.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { Agent, get, type Server } from "node:http";
import { connect, type Socket } from "node:net";
import { join } from "node:path";
import type { Hono } from "hono";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import {
  ACTION_NAMES,
  CHAT_CONTRACT_VERSION,
  CHAT_LANE_PATH,
  CHAT_LANE_SUBPROTOCOL,
  ChatCommandSchemaZ,
  PANE_STREAM_PROTOCOL_VERSION,
  PANE_STREAM_WEBSOCKET_SUBPROTOCOL,
  PORT_FORWARD_PATH,
  PORT_FORWARD_SUBPROTOCOL,
  PaneStreamClientFrameSchemaZ,
  REMOTE_BRIDGE_PATH,
  REMOTE_BRIDGE_SUBPROTOCOL,
  TERMINAL_ATTACHMENT_REDEEM_PATH,
  TERMINAL_ATTACHMENT_WEBSOCKET_SUBPROTOCOL,
  TmuxServersResourceSchemaZ,
  type ChatCommand,
  type PaneStreamClientFrame,
} from "@tmux-ide/contracts";
import { createTmuxServerClient } from "@tmux-ide/daemon-client/tmux-server-client";
import {
  ACTION_ACCESS,
  CHAT_COMMAND_ACCESS,
  EVENT_FRAME_ACCESS,
  PANE_STREAM_FRAME_ACCESS,
  ROUTE_ACCESS,
  SOCKET_ACCESS,
  type SocketRoute,
} from "../command-center/access-decisions.ts";
import { DeviceAccess, type DeviceRights } from "../command-center/device-access.ts";
import { NATIVE_SURFACE_PROVIDER_PATH } from "../server/native-surface-provider-upgrade.ts";
import { undeclaredUpgradeListeners } from "../server/upgrade-routes.ts";
import { startEmbeddedDaemon, type EmbeddedDaemonHandle } from "./daemon-embed.ts";
import { WorkspaceRegistry, _setDefaultWorkspaceRegistryForTests } from "./workspace-registry.ts";

const executable = spawnSync("which", ["tmux"], { encoding: "utf8" }).stdout.trim();
const ORIGIN = "tmux-ide://app";
const REFUSED = { error: "This device may not do that", code: "device-not-allowed" };

describe.skipIf(!executable).sequential("a paired device on the real daemon", () => {
  const root = mkdtempSync("/tmp/tmux-device-");
  const socket = join(root, "t.sock");
  const tmux = executable ? realpathSync(executable) : "";
  const ownerToken = `fixture-${randomUUID()}`;
  const devices = new DeviceAccess();
  const saved = new Map<string, string | undefined>();
  const opened: WebSocket[] = [];
  let handle: EmbeddedDaemonHandle;
  let http: { readonly app: Hono; readonly server: Server };
  let scope: { serverId: string; generation: string };
  let workspaceName: string;
  let liveSessionId: string;
  let panes: string[];

  const run = (...args: string[]) =>
    execFileSync(tmux, ["-S", socket, "-f", "/dev/null", ...args], {
      encoding: "utf8",
      env: { ...process.env, TMUX: "" },
    }).trimEnd();

  /** A device nothing else in this file uses. */
  const device = (rights: DeviceRights) => {
    const id = `d-${randomUUID()}`;
    const credential = `device-${randomUUID()}`;
    const grant = devices.admit({ deviceId: id, rights, credential });
    return { id, credential, grant, clientId: `device:${id}:one` };
  };
  type Caller = { readonly credential: string; readonly clientId: string };
  const owner = (): Caller => ({ credential: ownerToken, clientId: `owner:${randomUUID()}` });

  const call = (caller: Caller, method: string, path: string, headers = {}) =>
    fetch(`${handle.apiBaseUrl}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${caller.credential}`,
        // Many devices from one process: none may get another's connection.
        Connection: "close",
        ...(method === "GET" ? {} : { "Content-Type": "application/json" }),
        ...headers,
      },
      ...(method === "GET" ? {} : { body: "{}" }),
      signal: AbortSignal.timeout(10_000),
    });

  const client = (caller: Caller) =>
    createTmuxServerClient(
      {
        baseUrl: handle.apiBaseUrl,
        ownerToken: caller.credential,
        hostClientId: caller.clientId,
        origin: ORIGIN,
        timeoutMs: 10_000,
      },
      scope,
    );

  const issue = async (caller: Caller, viewerMode: "interactive" | "read-only") => {
    const issued = await client(caller).issuePaneStream(
      randomUUID(),
      { protocolVersion: PANE_STREAM_PROTOCOL_VERSION, workspaceName, panes, viewerMode },
      liveSessionId,
    );
    if (issued.status !== "issued") throw new Error(JSON.stringify(issued));
    return issued.descriptor;
  };

  type Opened = {
    readonly status: number;
    readonly ws: WebSocket;
    readonly frames: { readonly type: string; readonly [key: string]: unknown }[];
    readonly closed: { code: number | null };
  };
  /** Try an upgrade. 101 or the refusal's status. */
  const upgrade = (
    url: string,
    protocol: string | null,
    credential: string | null,
    headers: Record<string, string> = {},
  ) =>
    new Promise<Opened>((resolve, reject) => {
      const ws = new WebSocket(url, protocol ? [protocol] : [], {
        ...(protocol === PANE_STREAM_WEBSOCKET_SUBPROTOCOL ? { origin: ORIGIN } : {}),
        headers: { ...(credential ? { Authorization: `Bearer ${credential}` } : {}), ...headers },
      });
      opened.push(ws);
      const result = { ws, frames: [] as Opened["frames"], closed: { code: null } };
      ws.on("message", (data) => result.frames.push(JSON.parse(String(data))));
      ws.on("close", (code) => Object.assign(result.closed, { code }));
      ws.once("open", () => resolve({ ...result, status: 101 }));
      ws.once("unexpected-response", (_request, response) => {
        response.resume();
        resolve({ ...result, status: response.statusCode ?? 0 });
      });
      ws.once("error", reject);
    });
  const socketUrl = (path: string) => handle.apiBaseUrl.replace("http:", "ws:") + path;

  const redeem = async (
    descriptor: Awaited<ReturnType<typeof issue>>,
    credential: string | null,
    clientId?: string,
  ) => {
    const stream = await upgrade(
      descriptor.webSocketUrl,
      PANE_STREAM_WEBSOCKET_SUBPROTOCOL,
      credential,
      clientId ? { "X-Tmux-Ide-Host-Client-Id": clientId } : {},
    );
    if (stream.status === 101)
      stream.ws.send(
        JSON.stringify({
          type: "redeem",
          protocolVersion: PANE_STREAM_PROTOCOL_VERSION,
          ticket: descriptor.redemptionTicket,
          requestId: descriptor.requestId,
          daemonInstanceId: scope.generation,
        }),
      );
    return stream;
  };
  const watch = async (caller: Caller, viewerMode: "interactive" | "read-only") => {
    const stream = await redeem(await issue(caller, viewerMode), caller.credential);
    await vi.waitFor(
      () => expect(stream.frames.map((f) => f.type)).toContain("seed-batch"),
      10_000,
    );
    return stream;
  };
  const closes = (stream: Opened) =>
    vi.waitFor(() => expect(stream.closed.code).not.toBeNull(), 5_000);

  beforeAll(async () => {
    for (const [key, value] of Object.entries({
      TMUX: `${socket},0,0`,
      TMUX_IDE_RUNTIME_MODE: "test",
      TMUX_IDE_CLEANUP_TOKEN: randomUUID(),
      TMUX_IDE_HOME: root,
      TMUX_IDE_REGISTRY_DIR: join(root, "registry"),
      TMUX_IDE_DAEMON_INFO_DIR: join(root, "daemon"),
      TMUX_IDE_SETTINGS_DIR: join(root, "settings"),
      TMUX_IDE_CONFIG: join(root, "config.json"),
      TMUX_IDE_TMUX_SOCKET_PATH: socket,
      TMUX_IDE_TMUX_SOCKET_NAME: undefined,
    })) {
      saved.set(key, process.env[key]);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    run("new-session", "-d", "-s", "work", "-x", "120", "-y", "40", "exec cat");
    run("split-window", "-d", "-t", "work", "exec cat");
    _setDefaultWorkspaceRegistryForTests(
      new WorkspaceRegistry({
        dir: join(root, "registry"),
        listSessions: () => run("list-sessions", "-F", "#{session_name}").split("\n"),
      }),
    );
    handle = await startEmbeddedDaemon({
      bindHostname: "127.0.0.1",
      localBypassToken: ownerToken,
      silent: true,
      devices,
      inspectHttp: (inspected) => {
        http = inspected;
      },
    });
    const servers = TmuxServersResourceSchemaZ.parse(
      await (await call(owner(), "GET", "/api/v1/tmux-servers")).json(),
    );
    const server = servers.servers[0]!;
    scope = { serverId: server.serverId, generation: server.generation! };
    const session = (await client(owner()).sessions()).sessions[0]!;
    liveSessionId = session.liveSessionId;
    workspaceName = (await client(owner()).openSession(liveSessionId)).workspaceName;
    panes = [...(await client(owner()).inventory(workspaceName)).resource.semanticPaneIds];
  }, 60_000);

  afterAll(async () => {
    for (const ws of opened) ws.terminate();
    await handle?.stop({ gracefulMs: 100 }).catch(() => undefined);
    _setDefaultWorkspaceRegistryForTests(null);
    spawnSync(tmux, ["-S", socket, "kill-server"], { stdio: "ignore" });
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  });

  /** Real values, so an allowed route gets past its own address checks. */
  const concrete = (path: string) =>
    path
      .replace(":serverId", scope.serverId)
      .replace(":generation", scope.generation)
      .replace(":liveSessionId", encodeURIComponent(liveSessionId))
      .replace(":workspaceName", workspaceName)
      .replace(":pane", panes[0]!)
      .replace(/^(\/api\/project\/):name/u, `$1${workspaceName}`)
      .replace(/:[A-Za-z]+/gu, "none");

  it("has a decision for every route, action and socket, and no other way in", () => {
    const routes = http.app.routes
      .filter((route) => route.method !== "ALL")
      .map((route) => `${route.method} ${route.path}`);
    expect([...new Set(routes)].sort()).toEqual(Object.keys(ROUTE_ACCESS).sort());
    expect(routes.length).toBeGreaterThan(90);
    // Middleware may not answer for a route: these only pass on or refuse.
    expect(
      [...new Set(http.app.routes.filter((r) => r.method === "ALL").map((r) => r.path))].sort(),
    ).toEqual([
      "/*",
      "/api/*",
      "/api/v1/automation/*",
      "/api/v1/tmux-servers",
      "/api/v1/tmux-servers/*",
    ]);
    expect(Object.keys(ACTION_ACCESS).sort()).toEqual([...ACTION_NAMES].sort());
    expect(http.server.listenerCount("upgrade")).toBeGreaterThan(6);
    expect(undeclaredUpgradeListeners(http.server)).toBe(0);
  });

  it("answers a Read-only device on each route by the table, every refusal alike", async () => {
    const reader = device("read-only");
    for (const [key, decision] of Object.entries(ROUTE_ACCESS)) {
      const [method, path] = key.split(" ") as [string, string];
      const response = await call(reader, method, concrete(path));
      if (decision === "read") {
        expect([key, response.status, [401, 403].includes(response.status)]).toEqual([
          key,
          response.status,
          false,
        ]);
        await response.body?.cancel();
      } else {
        expect([key, response.status, await response.json()]).toEqual([key, 403, REFUSED]);
      }
    }
    for (const path of ["/api/v2/not-a-route", "/api/project/none/not-a-route", "/nothing"]) {
      const response = await call(reader, "GET", path);
      expect([path, response.status, await response.json()]).toEqual([path, 403, REFUSED]);
    }
  }, 60_000);

  it("refuses a Read-only device every action, and a Full one those of this Mac only", async () => {
    const reader = device("read-only");
    for (const name of [...ACTION_NAMES, "not.an.action", "constructor"]) {
      const response = await call(reader, "POST", `/api/v2/action/${name}`, {
        "X-Tmux-Ide-Operation-Id": randomUUID(),
      });
      expect([name, response.status, await response.json()]).toEqual([name, 403, REFUSED]);
    }
    const full = device("full");
    for (const [name, decision] of Object.entries(ACTION_ACCESS)) {
      if (decision !== "host-only") continue;
      const response = await call(full, "POST", `/api/v2/action/${name}`);
      expect([name, response.status, await response.json()]).toEqual([name, 403, REFUSED]);
    }
    for (const [key, decision] of Object.entries(ROUTE_ACCESS)) {
      if (decision !== "host-only") continue;
      const [method, path] = key.split(" ") as [string, string];
      expect([key, (await call(full, method, path)).status]).toEqual([key, 403]);
    }
    // What it may do, it does: this creates nothing, but gets to the handler.
    const reached = await call(full, "POST", "/api/v2/action/workspace.pane.select", {
      "X-Tmux-Ide-Operation-Id": randomUUID(),
    });
    expect(await reached.json()).toMatchObject({ ok: false, error: { code: "validation_failed" } });
    expect((await call(full, "GET", "/api/resources/saved-machines")).status).toBe(200);
  }, 60_000);

  it("changes nothing for the owner and for a stranger", async () => {
    expect((await call(owner(), "GET", "/api/resources/saved-machines")).status).toBe(200);
    expect((await call(owner(), "GET", "/api/v2/not-a-route")).status).toBe(404);
    const stranger = { credential: `device-${randomUUID()}`, clientId: "x" };
    for (const path of ["/api/sessions", "/api/v1/tmux-servers", "/api/v2/not-a-route"])
      expect([path, (await call(stranger, "GET", path)).status]).toEqual([path, 401]);
  });

  const SOCKETS: Record<SocketRoute, { path: string; protocol: string | null }> = {
    "daemon-events": { path: "/ws/events?protocol=1", protocol: null },
    "pane-stream": {
      path: "/v2/terminal/pane-streams/redeem",
      protocol: PANE_STREAM_WEBSOCKET_SUBPROTOCOL,
    },
    chat: { path: CHAT_LANE_PATH, protocol: CHAT_LANE_SUBPROTOCOL },
    pty: { path: "/ws/pty/none", protocol: null },
    "terminal-attachment": {
      path: TERMINAL_ATTACHMENT_REDEEM_PATH,
      protocol: TERMINAL_ATTACHMENT_WEBSOCKET_SUBPROTOCOL,
    },
    "remote-bridge": { path: REMOTE_BRIDGE_PATH, protocol: REMOTE_BRIDGE_SUBPROTOCOL },
    "port-forward": { path: PORT_FORWARD_PATH, protocol: PORT_FORWARD_SUBPROTOCOL },
    "native-surface-provider": { path: NATIVE_SURFACE_PROVIDER_PATH, protocol: null },
  };

  it.each(Object.entries(SOCKETS))("opens %s for a device by the table", async (name, target) => {
    const decision = SOCKET_ACCESS[name as SocketRoute];
    const open = async (caller: Caller, headers = {}) => {
      const result = await upgrade(
        socketUrl(target.path),
        target.protocol,
        caller.credential,
        headers,
      );
      result.ws.terminate();
      return result.status;
    };
    // Without a ticket a pane stream is refused later on; the next tests have one.
    if (name !== "pane-stream")
      expect(await open(device("read-only"))).toBe(decision === "read" ? 101 : 403);
    if (decision === "host-only") expect(await open(device("full"))).toBe(403);
    // A device can't come in under another client's name.
    expect(await open(device("full"), { "X-Tmux-Ide-Host-Client-Id": "desktop:one" })).toBe(403);
  });

  it("answers a socket path that no route serves", async () => {
    for (const path of ["/ws/none", "/ws/pty/none/none"])
      for (const [caller, status] of [
        [owner(), 404],
        [device("full"), 403],
        [{ credential: `device-${randomUUID()}`, clientId: "x" }, 404],
      ] as const)
        expect([path, (await upgrade(socketUrl(path), null, caller.credential)).status]).toEqual([
          path,
          status,
        ]);
  });

  it("keeps no connection of a stranger that never closes its own side", async () => {
    const { port } = new URL(handle.apiBaseUrl);
    const paths = [
      ...Object.values(SOCKETS).map(({ path }) => path),
      `/v2/tmux-servers/${randomUUID()}/generations/${randomUUID()}/pane-streams/redeem`,
      "/ws/none",
    ];
    const atServer: Socket[] = [];
    const seen = (socket: Socket) => atServer.push(socket);
    http.server.on("connection", seen);
    const clients = paths.map((path) => {
      const client = connect({ port: Number(port), host: "127.0.0.1", allowHalfOpen: true });
      client.on("error", () => undefined);
      client.resume();
      client.write(
        `GET ${path} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: Upgrade\r\n` +
          "Upgrade: websocket\r\nSec-WebSocket-Version: 13\r\n" +
          `Sec-WebSocket-Key: ${randomBytes(16).toString("base64")}\r\n\r\n`,
      );
      return client;
    });
    try {
      await vi.waitFor(() => expect(atServer.length).toBeGreaterThanOrEqual(paths.length));
      const mine = clients.map(
        (client) => atServer.find((s) => s.remotePort === client.localPort)!,
      );
      await vi
        .waitFor(() => expect(mine.every((socket) => socket.destroyed)).toBe(true), 4_000)
        .catch(() => undefined);
      expect(paths.filter((_, index) => !mine[index]!.destroyed)).toEqual([]);
    } finally {
      http.server.off("connection", seen);
      for (const client of clients) client.destroy();
    }
  }, 20_000);

  it("gives a Read-only device a stream to watch, never one to type in", async () => {
    const reader = device("read-only");
    await expect(issue(reader, "interactive")).rejects.toThrow();
    const response = await fetch(`${handle.apiBaseUrl}/api/v2/terminal/pane-streams/issue`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${reader.credential}`,
        "Content-Type": "application/json",
        Origin: ORIGIN,
        "X-Tmux-Ide-Request-Id": "00000000-0000-4000-8000-000000000001",
        "X-Tmux-Ide-Expected-Daemon-Instance-Id": scope.generation,
        "X-Tmux-Ide-Host-Client-Id": reader.clientId,
      },
      body: JSON.stringify({
        requestId: "00000000-0000-4000-8000-000000000001",
        expectedDaemonInstanceId: scope.generation,
        stream: {
          protocolVersion: PANE_STREAM_PROTOCOL_VERSION,
          workspaceName,
          panes,
          viewerMode: "interactive",
        },
      }),
    });
    expect([response.status, await response.json()]).toEqual([403, REFUSED]);
    const stream = await watch(reader, "read-only");
    expect(stream.frames.find((frame) => frame.type === "ready")).toBeTruthy();
    // Not under the name of the owner's window, or of another device.
    await expect(
      issue({ credential: reader.credential, clientId: "owner:x" }, "read-only"),
    ).rejects.toThrow();
  }, 30_000);

  it("a Read-only stream can send every changing frame and nothing changes", async () => {
    const lease = {
      generation: scope.generation,
      session: "work",
      clientId: "device:x:one",
      authority: "geometry" as const,
      token: randomUUID(),
      revision: 1,
    };
    type FullFrame = "input" | "semantic-intent" | "viewport" | "terminal-cell-pixels";
    const changing: Record<FullFrame | "authority-request", PaneStreamClientFrame[]> = {
      input: [{ type: "input", kind: "text", data: "FROM-A-READER", pane: panes[0]!, seq: 1 }],
      "semantic-intent": [
        {
          type: "semantic-intent",
          operationId: randomUUID(),
          intent: { verb: "workspace.pane.kill", workspaceName, semanticPaneId: panes[1]! },
        } as PaneStreamClientFrame,
      ],
      viewport: [{ type: "viewport", seq: 1, cols: 33, rows: 11, authorityLease: lease }],
      "terminal-cell-pixels": [{ type: "terminal-cell-pixels", width: 3, height: 5 }],
      "authority-request": (["input", "focus", "geometry"] as const).map((authority) => ({
        type: "authority-request",
        generation: scope.generation,
        requestId: randomUUID(),
        authority,
      })),
    };
    expect(Object.keys(changing).sort()).toEqual(
      Object.entries(PANE_STREAM_FRAME_ACCESS)
        .filter(([, decision]) => decision === "full")
        .map(([type]) => type)
        .sort(),
    );
    const state = () =>
      run(
        "list-panes",
        "-s",
        "-t",
        "work",
        "-F",
        "#{pane_id} #{pane_width}x#{pane_height} #{pane_active} #{window_width}x#{window_height}",
      ) + panes.map((_, index) => run("capture-pane", "-p", "-t", `work:0.${index}`)).join("\n");
    const before = state();
    const reader = device("read-only");
    for (const frames of Object.values(changing)) {
      const stream = await watch(reader, "read-only");
      for (const frame of frames) {
        expect(PaneStreamClientFrameSchemaZ.safeParse(frame).error).toBeUndefined();
        stream.ws.send(JSON.stringify(frame));
      }
      await new Promise((resolve) => setTimeout(resolve, 300));
      const grants = stream.frames.filter(
        (frame) => frame.type === "authority-result" && frame.status !== "rejected",
      );
      expect(grants).toEqual([]);
      stream.ws.terminate();
    }
    expect(state()).toBe(before);
  }, 60_000);

  it("answers every chat command of a Read-only device not_allowed", async () => {
    const commands: Record<ChatCommand["type"], ChatCommand> = {
      prompt: { type: "prompt", clientMsgId: randomUUID() as never, text: "hi" },
      cancel: { type: "cancel" },
      answer: { type: "answer", key: "p1" as never, optionId: "yes" },
      setMode: { type: "setMode", modeId: "plan" },
      forceStop: { type: "forceStop" },
      close: { type: "close" },
      resume: { type: "resume" },
    };
    expect(Object.keys(commands).sort()).toEqual(Object.keys(CHAT_COMMAND_ACCESS).sort());
    const ask = async (caller: Caller) => {
      const lane = await upgrade(
        socketUrl(CHAT_LANE_PATH),
        CHAT_LANE_SUBPROTOCOL,
        caller.credential,
      );
      lane.ws.send(JSON.stringify({ type: "hello", version: CHAT_CONTRACT_VERSION }));
      const answers: unknown[] = [];
      for (const command of Object.values(commands)) {
        expect(ChatCommandSchemaZ.safeParse(command).error).toBeUndefined();
        const requestId = randomUUID().slice(0, 20);
        lane.ws.send(JSON.stringify({ type: "command", requestId, chatId: "chat_none", command }));
        const answer = await vi.waitFor(() => {
          const found = lane.frames.find((frame) => frame.requestId === requestId);
          if (!found) throw new Error(JSON.stringify([command, lane.frames, lane.closed]));
          return found;
        }, 3_000);
        answers.push(answer);
      }
      return new Set(
        answers.map((answer) => JSON.stringify(answer).match(/"reason":"(\w+)"/u)?.[1]),
      );
    };
    expect(await ask(device("read-only"))).toEqual(new Set(["not_allowed"]));
    expect(await ask(device("full"))).toEqual(new Set(["unknown_chat"]));
    expect(await ask(owner())).toEqual(new Set(["unknown_chat"]));
  }, 30_000);

  it("keeps the events about refused areas from a Read-only device", async () => {
    // Pushed frames go to a semantic socket, action results to a legacy one.
    const listen = async (caller: Caller) => {
      const both = [
        await upgrade(
          socketUrl("/ws/events?mode=semantic&push=catalog,machines"),
          null,
          caller.credential,
        ),
        await upgrade(socketUrl("/ws/events"), null, caller.credential),
      ];
      both[0]!.ws.send(JSON.stringify({ type: "subscribe", sessions: ["work"] }));
      return {
        types: () => new Set(both.flatMap((stream) => stream.frames.map((frame) => frame.type))),
        ping: () => both.forEach((stream) => stream.ws.send(JSON.stringify({ type: "ping" }))),
      };
    };
    const reader = await listen(device("read-only"));
    const others = [await listen(device("full")), await listen(owner())];
    const activated = await fetch(`${handle.apiBaseUrl}/api/v2/action/project.activate`, {
      method: "POST",
      headers: { Authorization: `Bearer ${ownerToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ name: workspaceName }),
    });
    expect(await activated.json()).toMatchObject({ ok: true });
    for (const other of others)
      await vi.waitFor(
        () =>
          expect([...other.types()]).toEqual(
            expect.arrayContaining(["machines.registry", "action.complete"]),
          ),
        5_000,
      );
    const refused = Object.entries(EVENT_FRAME_ACCESS)
      .filter(([, decision]) => decision !== "read")
      .map(([type]) => type);
    // It gets all the owner gets in the same time, except these.
    reader.ping();
    await vi.waitFor(
      () =>
        expect([...reader.types()].filter((type) => type !== "pong").sort()).toEqual(
          [...others[1]!.types()].filter((type) => !refused.includes(type)).sort(),
        ),
      5_000,
    );
    await vi.waitFor(() => expect(reader.types()).toContain("pong"), 5_000);
    expect([...reader.types()].filter((type) => refused.includes(type))).toEqual([]);
  }, 30_000);

  it("a ticket works only for the device that asked for it", async () => {
    const phone = device("full");
    const tablet = device("full");
    for (const [issuer, user] of [
      [phone, tablet],
      [phone, owner()],
      [phone, { credential: null }],
      [owner(), phone],
    ] as const) {
      const stolen = await redeem(await issue(issuer, "interactive"), user.credential);
      if (stolen.status === 101) await closes(stolen);
      expect(stolen.frames.filter((frame) => frame.type !== "error")).toEqual([]);
    }
    const own = await redeem(await issue(phone, "interactive"), phone.credential, phone.clientId);
    await vi.waitFor(() => expect(own.frames.map((f) => f.type)).toContain("ready"), 5_000);
  }, 30_000);

  it.each(["read-only", null] as const)(
    "ends everything a device has at %s",
    async (rights) => {
      const phone = device("full");
      const bystander = device("full");
      const mine = owner();
      const kept = [await watch(bystander, "interactive"), await watch(mine, "interactive")];
      const agent = new Agent({ keepAlive: true });
      const idle = await new Promise<import("node:net").Socket>((resolve, reject) => {
        get(
          `${handle.apiBaseUrl}/api/sessions`,
          { agent, headers: { Authorization: `Bearer ${phone.credential}` } },
          (response) => {
            const { socket: connection } = response;
            response.resume().once("end", () => resolve(connection));
          },
        ).once("error", reject);
      });
      const pending = await issue(phone, "interactive");
      const live = [
        await watch(phone, "interactive"),
        await upgrade(socketUrl("/ws/events?protocol=1"), null, phone.credential),
        await upgrade(socketUrl(CHAT_LANE_PATH), CHAT_LANE_SUBPROTOCOL, phone.credential),
      ];
      expect(live.map((stream) => stream.status)).toEqual([101, 101, 101]);
      expect(idle.destroyed).toBe(false);

      devices.setRights(phone.id, rights);
      for (const stream of live) await closes(stream);
      await vi.waitFor(() => expect(idle.destroyed).toBe(true), 5_000);
      agent.destroy();
      // The ticket from before the change is gone too, for whoever holds it.
      for (const credential of [phone.credential, bystander.credential, null]) {
        const late = await redeem(pending, credential);
        if (late.status === 101) await closes(late);
        expect(late.frames.filter((frame) => frame.type !== "error")).toEqual([]);
      }
      const again = await call(phone, "GET", "/api/sessions");
      expect(again.status).toBe(rights === null ? 401 : 200);
      if (rights !== null) {
        await expect(issue(phone, "interactive")).rejects.toThrow();
        await watch(phone, "read-only");
      }
      expect(kept.map((stream) => stream.closed.code)).toEqual([null, null]);
    },
    60_000,
  );
});
