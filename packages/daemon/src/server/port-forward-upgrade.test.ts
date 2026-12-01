import { createServer as createHttpServer, request, type Server } from "node:http";
import {
  connect,
  createServer as createTcpServer,
  type Server as TcpServer,
  type Socket,
} from "node:net";
import { once } from "node:events";
import { WebSocket } from "ws";
import { afterEach, describe, expect, it } from "vitest";
import { PORT_FORWARD_PATH, PORT_FORWARD_SUBPROTOCOL } from "@tmux-ide/contracts";
import {
  attachPortForward,
  dialLoopback,
  type PortForwardOptions,
} from "./port-forward-upgrade.ts";

const OWNER = "owner-token";

interface Fixture {
  server: Server;
  port: number;
  boundary: ReturnType<typeof attachPortForward>;
  enabled: { value: boolean };
  current: { value: boolean };
}

const fixtures: Fixture[] = [];
const targets: TcpServer[] = [];
const sockets: WebSocket[] = [];
const rawSockets: Socket[] = [];
/** Target-side sockets, destroyed before their servers close. */
const targetSockets: Socket[] = [];

afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.terminate();
  for (const socket of rawSockets.splice(0)) socket.destroy();
  for (const fixture of fixtures.splice(0)) {
    fixture.boundary.close();
    fixture.server.closeAllConnections();
    await new Promise<void>((resolve) => fixture.server.close(() => resolve()));
  }
  for (const socket of targetSockets.splice(0)) socket.destroy();
  for (const target of targets.splice(0))
    await new Promise<void>((resolve) => target.close(() => resolve()));
});

async function start(options: Partial<PortForwardOptions> = {}): Promise<Fixture> {
  const server = createHttpServer();
  const enabled = { value: true };
  const current = { value: true };
  let own = 0;
  const boundary = attachPortForward(server, {
    ownerToken: OWNER,
    isCurrent: () => current.value,
    enabled: () => enabled.value,
    reservedPorts: () => [own],
    ...options,
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no listener");
  own = address.port;
  const fixture = { server, port: address.port, boundary, enabled, current };
  fixtures.push(fixture);
  return fixture;
}

/** A loopback "dev server" that echoes each chunk back with a prefix. */
async function echoTarget(host = "127.0.0.1"): Promise<{ port: number; accepted: Socket[] }> {
  const accepted: Socket[] = [];
  const target = createTcpServer((socket) => {
    accepted.push(socket);
    socket.on("data", (chunk) => socket.write(Buffer.concat([Buffer.from("echo:"), chunk])));
    socket.on("error", () => {});
  });
  target.listen(0, host);
  await once(target, "listening");
  targets.push(target);
  const address = target.address();
  if (!address || typeof address === "string") throw new Error("no target");
  return { port: address.port, accepted };
}

/** Raw upgrade request: the status line the daemon answers before any WebSocket exists. */
function upgradeStatus(
  port: number,
  path: string,
  headers: Record<string, string | string[]> = {
    Authorization: `Bearer ${OWNER}`,
    "Sec-WebSocket-Protocol": PORT_FORWARD_SUBPROTOCOL,
  },
): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = request({
      host: "127.0.0.1",
      port,
      path,
      headers: {
        Connection: "Upgrade",
        Upgrade: "websocket",
        "Sec-WebSocket-Version": "13",
        "Sec-WebSocket-Key": Buffer.alloc(16, 1).toString("base64"),
        ...headers,
      },
    });
    req.on("upgrade", (response, socket) => {
      socket.destroy();
      resolve(response.statusCode ?? 0);
    });
    req.on("response", (response) => {
      response.resume();
      resolve(response.statusCode ?? 0);
    });
    req.on("error", reject);
    req.end();
  });
}

function open(port: number, target: number | string): WebSocket {
  const ws = new WebSocket(`ws://127.0.0.1:${port}${PORT_FORWARD_PATH}?port=${target}`, [
    PORT_FORWARD_SUBPROTOCOL,
  ]);
  // `ws` puts headers on the upgrade request through this option.
  sockets.push(ws);
  return ws;
}

function openAuthorized(port: number, target: number): WebSocket {
  const ws = new WebSocket(
    `ws://127.0.0.1:${port}${PORT_FORWARD_PATH}?port=${target}`,
    [PORT_FORWARD_SUBPROTOCOL],
    { headers: { Authorization: `Bearer ${OWNER}` } },
  );
  sockets.push(ws);
  return ws;
}

function nextMessage(ws: WebSocket): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    ws.once("message", (data) => resolve(Buffer.from(data as Buffer)));
    ws.once("close", () => reject(new Error("closed")));
  });
}

describe("port forward route", () => {
  it("dials the loopback port and pumps bytes both ways", async () => {
    const fixture = await start();
    const target = await echoTarget();
    const ws = openAuthorized(fixture.port, target.port);
    await once(ws, "open");
    expect(ws.protocol).toBe(PORT_FORWARD_SUBPROTOCOL);
    ws.send(Buffer.from("GET / HTTP/1.1\r\n\r\n"));
    expect((await nextMessage(ws)).toString()).toBe("echo:GET / HTTP/1.1\r\n\r\n");
    expect(fixture.boundary.stats().connections).toBe(1);
  });

  it("falls back to ::1 when only the IPv6 loopback listens", async () => {
    const fixture = await start();
    let target: { port: number };
    try {
      target = await echoTarget("::1");
    } catch {
      return; // No IPv6 loopback on this host.
    }
    const ws = openAuthorized(fixture.port, target.port);
    await once(ws, "open");
    ws.send(Buffer.from("hi"));
    expect((await nextMessage(ws)).toString()).toBe("echo:hi");
  });

  it("closes the target when the app side closes, and the app side when the target closes", async () => {
    const fixture = await start();
    const target = await echoTarget();
    const ws = openAuthorized(fixture.port, target.port);
    await once(ws, "open");
    ws.send(Buffer.from("x"));
    await nextMessage(ws);
    const [accepted] = target.accepted;
    if (!accepted) throw new Error("no target connection");
    ws.close();
    await once(accepted, "close");

    const again = openAuthorized(fixture.port, target.port);
    await once(again, "open");
    again.send(Buffer.from("y"));
    await nextMessage(again);
    // The target ended: the app hears it as an empty frame, ends its own side
    // the way the app's pump does, and then both close.
    const ended = new Promise<void>((resolve) =>
      again.on("message", (data) => {
        if (Buffer.from(data as Buffer).length === 0) resolve();
      }),
    );
    target.accepted[1]?.destroy();
    await ended;
    again.send(Buffer.alloc(0));
    await once(again, "close");
    await expect.poll(() => fixture.boundary.stats().connections).toBe(0);
  });

  it("refuses a request without the owner bearer", async () => {
    const fixture = await start();
    const target = await echoTarget();
    const path = `${PORT_FORWARD_PATH}?port=${target.port}`;
    expect(
      await upgradeStatus(fixture.port, path, {
        "Sec-WebSocket-Protocol": PORT_FORWARD_SUBPROTOCOL,
      }),
    ).toBe(403);
    expect(
      await upgradeStatus(fixture.port, path, {
        Authorization: "Bearer wrong",
        "Sec-WebSocket-Protocol": PORT_FORWARD_SUBPROTOCOL,
      }),
    ).toBe(403);
    expect(target.accepted).toHaveLength(0);
    const ws = open(fixture.port, target.port);
    await expect(once(ws, "open")).rejects.toThrow();
  });

  it("refuses the daemon's own port and every reserved port", async () => {
    const fixture = await start();
    const target = await echoTarget();
    expect(await upgradeStatus(fixture.port, `${PORT_FORWARD_PATH}?port=${fixture.port}`)).toBe(
      403,
    );
    const reserved = await start({ reservedPorts: () => [target.port] });
    expect(await upgradeStatus(reserved.port, `${PORT_FORWARD_PATH}?port=${target.port}`)).toBe(
      403,
    );
    expect(target.accepted).toHaveLength(0);
  });

  it("refuses every request while switched off, and resumes when switched on", async () => {
    const fixture = await start();
    const target = await echoTarget();
    const path = `${PORT_FORWARD_PATH}?port=${target.port}`;
    fixture.enabled.value = false;
    expect(await upgradeStatus(fixture.port, path)).toBe(410);
    fixture.enabled.value = true;
    fixture.current.value = false;
    expect(await upgradeStatus(fixture.port, path)).toBe(410);
    expect(target.accepted).toHaveLength(0);
    fixture.current.value = true;
    expect(await upgradeStatus(fixture.port, path)).toBe(101);
  });

  it("takes only a port number: no host, no extra parameter, no odd spelling", async () => {
    const fixture = await start();
    const target = await echoTarget();
    const bad = [
      `${PORT_FORWARD_PATH}?port=${target.port}&host=10.0.0.1`,
      `${PORT_FORWARD_PATH}?host=10.0.0.1&port=${target.port}`,
      `${PORT_FORWARD_PATH}?port=${target.port}&port=${target.port}`,
      `${PORT_FORWARD_PATH}?port=0`,
      `${PORT_FORWARD_PATH}?port=65536`,
      `${PORT_FORWARD_PATH}?port=-1`,
      `${PORT_FORWARD_PATH}?port=+${target.port}`,
      `${PORT_FORWARD_PATH}?port=0${target.port}`,
      `${PORT_FORWARD_PATH}?port=${target.port}.0`,
      `${PORT_FORWARD_PATH}?port=0x50`,
      `${PORT_FORWARD_PATH}?port=10.0.0.1:${target.port}`,
      `${PORT_FORWARD_PATH}?port=`,
      `${PORT_FORWARD_PATH}`,
    ];
    for (const path of bad) {
      const status = await upgradeStatus(fixture.port, path);
      expect([400, 403], path).toContain(status);
    }
    expect(target.accepted).toHaveLength(0);
  });

  it("dials only the loopback literals, whatever the port", async () => {
    const dialed: Array<{ host: string; port: number }> = [];
    const fixture = await start({
      dial: async (host, port) => {
        dialed.push({ host, port });
        throw Object.assign(new Error("refused"), { code: "ECONNREFUSED" });
      },
    });
    expect(await upgradeStatus(fixture.port, `${PORT_FORWARD_PATH}?port=4321`)).toBe(502);
    expect(dialed).toEqual([
      { host: "127.0.0.1", port: 4321 },
      { host: "::1", port: 4321 },
    ]);
  });

  it("answers 502 when nothing listens on the port", async () => {
    const fixture = await start();
    const target = await echoTarget();
    const port = target.port;
    await new Promise<void>((resolve) => targets.pop()?.close(() => resolve()));
    expect(await upgradeStatus(fixture.port, `${PORT_FORWARD_PATH}?port=${port}`)).toBe(502);
    expect(fixture.boundary.stats().connections).toBe(0);
  });

  it("requires exactly the port subprotocol", async () => {
    const fixture = await start();
    const target = await echoTarget();
    const path = `${PORT_FORWARD_PATH}?port=${target.port}`;
    expect(await upgradeStatus(fixture.port, path, { Authorization: `Bearer ${OWNER}` })).toBe(400);
    expect(
      await upgradeStatus(fixture.port, path, {
        Authorization: `Bearer ${OWNER}`,
        "Sec-WebSocket-Protocol": "tmux-ide-bridge-v1",
      }),
    ).toBe(400);
    expect(target.accepted).toHaveLength(0);
  });

  it("caps open connections", async () => {
    const fixture = await start({ limits: { maxConnections: 2 } });
    const target = await echoTarget();
    const path = `${PORT_FORWARD_PATH}?port=${target.port}`;
    const first = openAuthorized(fixture.port, target.port);
    const second = openAuthorized(fixture.port, target.port);
    await Promise.all([once(first, "open"), once(second, "open")]);
    expect(await upgradeStatus(fixture.port, path)).toBe(429);
    first.close();
    await expect.poll(() => fixture.boundary.stats().connections).toBe(1);
    expect(await upgradeStatus(fixture.port, path)).toBe(101);
  });

  it("caps new connections per second", async () => {
    let now = 1_000;
    const fixture = await start({ limits: { maxNewPerSecond: 3 }, now: () => now });
    const target = await echoTarget();
    const path = `${PORT_FORWARD_PATH}?port=${target.port}`;
    for (let index = 0; index < 3; index += 1)
      expect(await upgradeStatus(fixture.port, path)).toBe(101);
    expect(await upgradeStatus(fixture.port, path)).toBe(429);
    now += 1_000;
    expect(await upgradeStatus(fixture.port, path)).toBe(101);
  });

  it("closes the target at once on shutdown, even when the app never answers the close", async () => {
    const fixture = await start();
    const target = await echoTarget();
    // A raw client that completes the upgrade and then never reads or answers.
    const raw = connect(fixture.port, "127.0.0.1");
    rawSockets.push(raw);
    await once(raw, "connect");
    raw.write(
      [
        `GET ${PORT_FORWARD_PATH}?port=${target.port} HTTP/1.1`,
        "Host: 127.0.0.1",
        "Connection: Upgrade",
        "Upgrade: websocket",
        "Sec-WebSocket-Version: 13",
        `Sec-WebSocket-Key: ${Buffer.alloc(16, 2).toString("base64")}`,
        `Sec-WebSocket-Protocol: ${PORT_FORWARD_SUBPROTOCOL}`,
        `Authorization: Bearer ${OWNER}`,
        "",
        "",
      ].join("\r\n"),
    );
    const [head] = await once(raw, "data");
    expect(String(head)).toMatch(/^HTTP\/1\.1 101/);
    raw.pause();
    await expect.poll(() => target.accepted.length).toBe(1);
    const [accepted] = target.accepted;
    if (!accepted) throw new Error("no target connection");
    const started = Date.now();
    const closed = once(accepted, "close");
    fixture.boundary.close();
    await closed;
    // The close handshake would wait for the app (30 s in ws); the target must not.
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it("closes every port connection when the boundary closes", async () => {
    const fixture = await start();
    const target = await echoTarget();
    const ws = openAuthorized(fixture.port, target.port);
    await once(ws, "open");
    ws.send(Buffer.from("x"));
    await nextMessage(ws);
    const [accepted] = target.accepted;
    if (!accepted) throw new Error("no target connection");
    const wsClosed = once(ws, "close");
    const targetClosed = once(accepted, "close");
    fixture.boundary.close();
    await Promise.all([wsClosed, targetClosed]);
    await expect.poll(() => fixture.boundary.stats().connections).toBe(0);
  });

  it("keeps the app's bytes flowing to a target that ended its side first", async () => {
    const fixture = await start();
    const received: Buffer[] = [];
    let closedTarget: Promise<unknown> = Promise.resolve();
    const target = createTcpServer({ allowHalfOpen: true }, (socket) => {
      closedTarget = once(socket, "close");
      socket.on("data", (chunk) => received.push(chunk));
      socket.on("end", () => socket.destroy());
      socket.end("bye");
    });
    target.listen(0, "127.0.0.1");
    await once(target, "listening");
    targets.push(target);
    const address = target.address();
    if (!address || typeof address === "string") throw new Error("no target");
    const ws = openAuthorized(fixture.port, address.port);
    const frames: Buffer[] = [];
    ws.on("message", (data) => frames.push(Buffer.from(data as Buffer)));
    await once(ws, "open");
    // "bye", then the empty frame that says the target ended its side.
    await expect.poll(() => frames.length).toBe(2);
    expect(frames[0]?.toString()).toBe("bye");
    expect(frames[1]?.length).toBe(0);
    ws.send(Buffer.from("late"));
    ws.send(Buffer.alloc(0));
    await expect.poll(() => Buffer.concat(received).toString()).toBe("late");
    await closedTarget;
  });

  it("drops a target dialed for an app that left, or for a route switched off, meanwhile", async () => {
    const target = await echoTarget();
    let release: () => void = () => {};
    const fixture = await start({
      dial: async (host, port, timeoutMs) => {
        await new Promise<void>((resolve) => (release = resolve));
        return dialLoopback(host, port, timeoutMs);
      },
    });
    // The app goes away while the daemon is still dialing.
    const raw = connect(fixture.port, "127.0.0.1");
    rawSockets.push(raw);
    await once(raw, "connect");
    raw.write(
      [
        `GET ${PORT_FORWARD_PATH}?port=${target.port} HTTP/1.1`,
        "Host: 127.0.0.1",
        "Connection: Upgrade",
        "Upgrade: websocket",
        "Sec-WebSocket-Version: 13",
        `Sec-WebSocket-Key: ${Buffer.alloc(16, 3).toString("base64")}`,
        `Sec-WebSocket-Protocol: ${PORT_FORWARD_SUBPROTOCOL}`,
        `Authorization: Bearer ${OWNER}`,
        "",
        "",
      ].join("\r\n"),
    );
    await expect.poll(() => fixture.boundary.stats().connections).toBe(1);
    raw.destroy();
    await new Promise((resolve) => setTimeout(resolve, 50));
    release();
    await expect.poll(() => target.accepted.length).toBe(1);
    const [accepted] = target.accepted;
    if (!accepted) throw new Error("no target connection");
    await expect.poll(() => accepted.destroyed || accepted.readableEnded).toBe(true);
    await expect.poll(() => fixture.boundary.stats().connections).toBe(0);

    // The switch goes off while the daemon is still dialing.
    const pending = upgradeStatus(fixture.port, `${PORT_FORWARD_PATH}?port=${target.port}`);
    await expect.poll(() => fixture.boundary.stats().connections).toBe(1);
    fixture.enabled.value = false;
    release();
    expect(await pending).toBe(410);
    await expect.poll(() => fixture.boundary.stats().connections).toBe(0);
  });

  it("releases the dialed target when ws refuses a malformed upgrade itself", async () => {
    const fixture = await start();
    const target = await echoTarget();
    const status = await upgradeStatus(fixture.port, `${PORT_FORWARD_PATH}?port=${target.port}`, {
      Authorization: `Bearer ${OWNER}`,
      "Sec-WebSocket-Protocol": PORT_FORWARD_SUBPROTOCOL,
      "Sec-WebSocket-Key": "not-a-key",
    });
    expect(status).toBe(400);
    await expect.poll(() => target.accepted.length).toBe(1);
    const [accepted] = target.accepted;
    if (!accepted) throw new Error("no target connection");
    await expect.poll(() => accepted.destroyed || accepted.readableEnded).toBe(true);
    await expect.poll(() => fixture.boundary.stats().connections).toBe(0);
  });

  it("stops reading the app while the target reads nothing", async () => {
    const fixture = await start();
    const target = createTcpServer((socket) => {
      targetSockets.push(socket);
      socket.on("error", () => {});
      socket.pause();
    });
    target.listen(0, "127.0.0.1");
    await once(target, "listening");
    targets.push(target);
    const address = target.address();
    if (!address || typeof address === "string") throw new Error("no target");
    const ws = openAuthorized(fixture.port, address.port);
    await once(ws, "open");
    const block = Buffer.alloc(1024 * 1024, 1);
    for (let index = 0; index < 96; index += 1) ws.send(block);
    await new Promise((resolve) => setTimeout(resolve, 1000));
    // The daemon stopped reading, so most of it still waits on the app's side.
    expect(ws.bufferedAmount).toBeGreaterThan(48 * 1024 * 1024);
  });

  it("stops reading the target while the app reads nothing", async () => {
    const fixture = await start();
    let source: Socket | null = null;
    const target = createTcpServer((socket) => {
      targetSockets.push(socket);
      socket.on("error", () => {});
      source = socket;
      const block = Buffer.alloc(1024 * 1024, 2);
      for (let index = 0; index < 96; index += 1) socket.write(block);
    });
    target.listen(0, "127.0.0.1");
    await once(target, "listening");
    targets.push(target);
    const address = target.address();
    if (!address || typeof address === "string") throw new Error("no target");
    const ws = openAuthorized(fixture.port, address.port);
    ws.on("open", () => ws.pause());
    await once(ws, "open");
    await new Promise((resolve) => setTimeout(resolve, 1000));
    // The daemon paused the target, so most of it still waits on the target's side.
    expect((source as Socket | null)?.writableLength ?? 0).toBeGreaterThan(48 * 1024 * 1024);
  });

  it("passes a large transfer through without loss", async () => {
    const fixture = await start();
    const sink = createTcpServer((socket) => {
      const chunks: Buffer[] = [];
      socket.on("data", (chunk) => chunks.push(chunk));
      socket.on("end", () => socket.end(Buffer.from(String(Buffer.concat(chunks).length))));
    });
    sink.listen(0, "127.0.0.1");
    await once(sink, "listening");
    targets.push(sink);
    const address = sink.address();
    if (!address || typeof address === "string") throw new Error("no sink");
    const ws = openAuthorized(fixture.port, address.port);
    await once(ws, "open");
    const block = Buffer.alloc(256 * 1024, 7);
    for (let index = 0; index < 32; index += 1) ws.send(block);
    // A zero-length frame is the app's half-close: the daemon ends its write side.
    ws.send(Buffer.alloc(0));
    expect((await nextMessage(ws)).toString()).toBe(String(32 * 256 * 1024));
  });
});
