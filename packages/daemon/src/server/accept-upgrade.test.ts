import { readdirSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { connect, type AddressInfo, type Socket } from "node:net";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DAEMON_WIRE_PROTOCOL_VERSION,
  PANE_STREAM_WEBSOCKET_SUBPROTOCOL,
} from "@tmux-ide/contracts";
import { WebSocketServer, type WebSocket } from "ws";
import { attachWebSockets } from "../lib/daemon-embed.ts";
import type { PaneStreamAdmissionCoordinator } from "../terminal/pane-stream/pane-stream-websocket.ts";
import { acceptUpgrade } from "../lib/accept-upgrade.ts";
import { start } from "./index.ts";
import { attachPaneStreamWebSocket } from "./pane-stream-upgrade.ts";

const OWNER = "owner-credential-0123456789-0123456789";
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** What would have ended the daemon while a test ran. */
function uncaught(): Error[] {
  const errors: Error[] = [];
  const before = process.listeners("uncaughtException");
  process.removeAllListeners("uncaughtException");
  process.on("uncaughtException", (error) => errors.push(error));
  cleanups.push(() => {
    process.removeAllListeners("uncaughtException");
    for (const listener of before) process.on("uncaughtException", listener);
  });
  return errors;
}

async function listen(attach: (server: ReturnType<typeof createServer>) => () => unknown) {
  const server = createServer();
  const detach = attach(server);
  // As the daemon does for every connection.
  const sockets = new Set<Socket>();
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("error", () => undefined);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(async () => {
    await detach();
    // The server no longer knows the upgraded ones.
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return (server.address() as AddressInfo).port;
}

/** Upgrade, wait for the answer, break the protocol, and wait for the end. */
async function breakProtocol(port: number, path: string, headers: string[] = []): Promise<string> {
  const client = connect(port, "127.0.0.1");
  client.on("error", () => undefined);
  const closed = new Promise<void>((resolve) => client.once("close", () => resolve()));
  let answer = "";
  const answered = new Promise<void>((resolve) => {
    client.on("data", (chunk: Buffer) => {
      answer += chunk.toString("latin1");
      if (answer.includes("\r\n\r\n")) resolve();
    });
    client.once("close", () => resolve());
  });
  client.write(
    [
      `GET ${path} HTTP/1.1`,
      "Host: 127.0.0.1",
      "Connection: Upgrade",
      "Upgrade: websocket",
      "Sec-WebSocket-Version: 13",
      `Sec-WebSocket-Key: ${Buffer.alloc(16).toString("base64")}`,
      ...headers,
      "\r\n",
    ].join("\r\n"),
  );
  await answered;
  client.write(Buffer.alloc(8, 0xff));
  // The daemon reads it before it can see our end.
  client.end();
  await closed;
  await new Promise((resolve) => setImmediate(resolve));
  return answer.slice(9, 12);
}

function daemonSockets() {
  return listen((server) => {
    const sockets = attachWebSockets(server, {
      localBypassToken: OWNER,
      ownerToken: OWNER,
      bindHostname: "127.0.0.1",
      daemonIdentity: {
        protocolVersion: DAEMON_WIRE_PROTOCOL_VERSION,
        productVersion: "0.0.0-test",
        instanceId: "10000000-0000-4000-8000-000000000913",
        startedAt: new Date(0).toISOString(),
      },
    });
    return () => sockets.closeServers();
  });
}

describe("a client that breaks the protocol", () => {
  it.each(["/ws/events", "/ws/pty/any"])("ends only its own refused socket on %s", async (path) => {
    const errors = uncaught();
    expect(await breakProtocol(await daemonSockets(), path)).toBe("101");
    expect(errors).toEqual([]);
  });

  it("ends only its own socket after a route took its listeners off", async () => {
    const errors = uncaught();
    const bind = vi.fn((ws: WebSocket) => ws.close(1008, "redemption-rejected"));
    const port = await listen((server) => {
      const boundary = attachPaneStreamWebSocket(server, {
        reserveUpgrade: () => ({
          accepted: true,
          admission: { bind, cancelBeforeBind: vi.fn(), redeemFromUpgrade: vi.fn() },
        }),
        shutdown: async () => undefined,
      } as unknown as PaneStreamAdmissionCoordinator);
      return () => boundary.close();
    });
    const status = await breakProtocol(port, "/v2/terminal/pane-streams/redeem", [
      "Origin: tmux-ide://app",
      `Sec-WebSocket-Protocol: ${PANE_STREAM_WEBSOCKET_SUBPROTOCOL}`,
    ]);
    expect(status).toBe("101");
    expect(bind).toHaveBeenCalledOnce();
    expect(errors).toEqual([]);
  });

  it("still tells a route's own listener", async () => {
    const errors = uncaught();
    const told = vi.fn();
    const port = await listen((server) => {
      const wss = new WebSocketServer({ noServer: true });
      server.on("upgrade", (request, socket, head) =>
        acceptUpgrade(wss, request, socket, head, (ws) => ws.on("error", told)),
      );
      return () => wss.close();
    });
    await breakProtocol(port, "/");
    expect(told).toHaveBeenCalledOnce();
    expect(errors).toEqual([]);
  });
});

it("refuses a terminal id that is no valid URL text", async () => {
  const errors = uncaught();
  const answer = await breakProtocol(await daemonSockets(), "/ws/pty/%E0%A4%A", [
    `Authorization: Bearer ${OWNER}`,
  ]);
  expect(answer).toBe("400");
  expect(errors).toEqual([]);
});

describe("the deprecated server", () => {
  async function startServer() {
    const quiet = [vi.spyOn(console, "log"), vi.spyOn(console, "warn")];
    for (const spy of quiet) spy.mockImplementation(() => undefined);
    const probe = createServer();
    await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
    const { port } = probe.address() as AddressInfo;
    await new Promise<void>((resolve) => probe.close(() => resolve()));
    const started = await start(port, { token: OWNER });
    const sockets: Socket[] = [];
    started.server.on("upgrade", (_request, socket) => sockets.push(socket as Socket));
    cleanups.push(async () => {
      for (const socket of sockets) socket.destroy();
      await started.close();
      for (const spy of quiet) spy.mockRestore();
    });
    return { port, sockets };
  }

  it("keeps running after a target no URL parser takes", async () => {
    const errors = uncaught();
    const { port } = await startServer();
    expect(await breakProtocol(port, "http://[::1")).toBe("");
    expect(errors).toEqual([]);
  });

  it("refuses a terminal id that is no valid URL text", async () => {
    const errors = uncaught();
    const { port } = await startServer();
    const answer = await breakProtocol(port, "/ws/pty/%E0%A4%A", [
      `Authorization: Bearer ${OWNER}`,
    ]);
    expect(answer).toBe("400");
    expect(errors).toEqual([]);
  });

  it("keeps running when a refused client resets the connection", async () => {
    const errors = uncaught();
    const { port, sockets } = await startServer();
    expect(await breakProtocol(port, "/ws/pty/any")).toBe("401");
    // The same event a reset gives, at a moment we choose.
    sockets[0]!.destroy(new Error("read ECONNRESET"));
    await new Promise((resolve) => setImmediate(resolve));
    expect(errors).toEqual([]);
  });
});

it("is the only place that accepts an upgrade", () => {
  const src = fileURLToPath(new URL("..", import.meta.url));
  const callers = readdirSync(src, { recursive: true, encoding: "utf8" }).filter(
    (file) =>
      /\.tsx?$/u.test(file) &&
      !/\.test\.tsx?$/u.test(file) &&
      readFileSync(`${src}/${file}`, "utf8").includes(".handleUpgrade("),
  );
  expect(callers).toEqual(["lib/accept-upgrade.ts"]);
});
