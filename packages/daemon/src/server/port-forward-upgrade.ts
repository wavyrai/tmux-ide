import type { IncomingMessage, Server } from "node:http";
import { connect, type Socket } from "node:net";
import { WebSocket, WebSocketServer, type RawData } from "ws";
import {
  PORT_FORWARD_DIAL_TIMEOUT_MS,
  PORT_FORWARD_MAX_CONNECTIONS,
  PORT_FORWARD_MAX_FRAME_BYTES,
  PORT_FORWARD_MAX_NEW_PER_SECOND,
  PORT_FORWARD_PATH,
  PORT_FORWARD_SUBPROTOCOL,
  parseForwardPort,
} from "@tmux-ide/contracts";
import type { DeviceGrant } from "../command-center/device-access.ts";
import { ownerBearerMatches } from "../command-center/owner-authority.ts";
import { onUpgrade } from "./upgrade-routes.ts";
import { daemonWebSocketHeartbeat, type WebSocketHeartbeat } from "./websocket-heartbeat.ts";
import { acceptUpgrade } from "../lib/accept-upgrade.ts";

/** The only hosts this route ever dials, in order. Never a name: no DNS, nothing to rebind. */
const LOOPBACK = ["127.0.0.1", "::1"] as const;
type LoopbackHost = (typeof LOOPBACK)[number];
/** A target that reads slower than the app sends pauses the app's side above this. */
const HIGH_WATER_BYTES = 1024 * 1024;
const GOING_AWAY = 1001;
/** How long a closing port connection waits for the app's close answer. */
const CLOSE_GRACE_MS = 1000;

export interface PortForwardLimits {
  readonly maxConnections?: number;
  readonly maxNewPerSecond?: number;
  readonly dialTimeoutMs?: number;
}

export interface PortForwardOptions {
  readonly ownerToken: string | null;
  /** The off switch, read on every request. */
  readonly enabled: () => boolean;
  /** Ports never dialed: this daemon's own, and the canonical daemon's. */
  readonly reservedPorts: () => Iterable<number>;
  /** Opens a TCP connection; tests replace it. Only ever called with a {@link LOOPBACK} host. */
  readonly dial?: (host: LoopbackHost, port: number, timeoutMs: number) => Promise<Socket>;
  readonly limits?: PortForwardLimits;
  readonly heartbeat?: WebSocketHeartbeat;
  readonly now?: () => number;
}

export interface PortForwardBoundary {
  close(): void;
  stats(): { readonly connections: number; readonly refused: number };
}

type Refusal = 400 | 403 | 410 | 429 | 502;
const PHRASES: Record<Refusal, string> = {
  400: "Bad Request",
  403: "Forbidden",
  410: "Gone",
  429: "Too Many Requests",
  502: "Bad Gateway",
};

function headerCount(request: IncomingMessage, name: string): number {
  let count = 0;
  for (let index = 0; index < request.rawHeaders.length; index += 2)
    if (request.rawHeaders[index]?.toLowerCase() === name) count += 1;
  return count;
}

function reject(socket: Socket, status: Refusal): void {
  try {
    socket.end(
      `HTTP/1.1 ${status} ${PHRASES[status]}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
    );
  } catch {
    socket.destroy();
  }
}

/** `?port=N` and nothing else: one parameter, decimal, 1..65535. */
function requestedPort(url: string): number | null {
  const query = url.slice(PORT_FORWARD_PATH.length);
  if (!query.startsWith("?port=")) return null;
  return parseForwardPort(query.slice("?port=".length));
}

export function dialLoopback(host: LoopbackHost, port: number, timeoutMs: number): Promise<Socket> {
  return new Promise((resolve, reject) => {
    // Half-open: a dev server that ends its side first still gets the app's bytes.
    const socket = connect({ host, port, family: host === "::1" ? 6 : 4, allowHalfOpen: true });
    const timer = setTimeout(() => {
      socket.destroy();
      reject(Object.assign(new Error("dial timed out"), { code: "ETIMEDOUT" }));
    }, timeoutMs);
    timer.unref?.();
    socket.once("connect", () => {
      clearTimeout(timer);
      socket.removeAllListeners("error");
      resolve(socket);
    });
    socket.once("error", (error) => {
      clearTimeout(timer);
      socket.destroy();
      reject(error);
    });
  });
}

function bytes(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.from(data);
}

/**
 * `GET /api/v2/port?port=N`: one app-side TCP connection to a forwarded port,
 * owner-authenticated like the bridge. The daemon dials `127.0.0.1:N`, then
 * `::1:N`, completes the upgrade only once a target accepted, and pumps raw
 * bytes as binary frames. A zero-length frame is a half-close in either
 * direction. Either side closing ends both.
 */
export function attachPortForward(
  server: Server,
  options: PortForwardOptions,
): PortForwardBoundary {
  const heartbeat = options.heartbeat ?? daemonWebSocketHeartbeat();
  const dial = options.dial ?? dialLoopback;
  const now = options.now ?? Date.now;
  const maxConnections = options.limits?.maxConnections ?? PORT_FORWARD_MAX_CONNECTIONS;
  const maxNewPerSecond = options.limits?.maxNewPerSecond ?? PORT_FORWARD_MAX_NEW_PER_SECOND;
  const dialTimeoutMs = options.limits?.dialTimeoutMs ?? PORT_FORWARD_DIAL_TIMEOUT_MS;
  const wss = new WebSocketServer({
    noServer: true,
    clientTracking: false,
    perMessageDeflate: false,
    maxPayload: PORT_FORWARD_MAX_FRAME_BYTES,
    handleProtocols: (offered) =>
      offered.size === 1 && offered.has(PORT_FORWARD_SUBPROTOCOL)
        ? PORT_FORWARD_SUBPROTOCOL
        : false,
  });
  wss.on("headers", (headers) => heartbeat.advertise(headers));
  /** Admitted connections, from the dial until both sides closed. */
  const live = new Set<{ ws: WebSocket | null; target: Socket | null; upgrade: Socket }>();
  let tokens = maxNewPerSecond;
  let refilled = now();
  let refused = 0;
  let closed = false;

  const admit = (): boolean => {
    const at = now();
    tokens = Math.min(maxNewPerSecond, tokens + ((at - refilled) / 1000) * maxNewPerSecond);
    refilled = at;
    if (live.size >= maxConnections || tokens < 1) return false;
    tokens -= 1;
    return true;
  };

  const pump = (ws: WebSocket, target: Socket, entry: { ws: WebSocket | null }): void => {
    entry.ws = ws;
    heartbeat.watch(ws, "port-forward");
    let pending = 0;
    let finished = false;
    const finish = (): void => {
      if (finished) return;
      finished = true;
      target.destroy();
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) ws.close();
      // A WebSocket held back for a slow target may never read the app's
      // close answer: it goes at the latest after the grace.
      setTimeout(() => ws.terminate(), CLOSE_GRACE_MS).unref?.();
    };
    ws.on("message", (data) => {
      const chunk = bytes(data);
      if (chunk.length === 0) {
        target.end();
        return;
      }
      if (!target.write(chunk)) {
        ws.pause();
        target.once("drain", () => ws.resume());
      }
    });
    target.on("data", (chunk: Buffer) => {
      if (ws.readyState !== WebSocket.OPEN) return;
      pending += chunk.length;
      if (pending > HIGH_WATER_BYTES) target.pause();
      ws.send(chunk, { binary: true }, () => {
        pending -= chunk.length;
        if (pending <= HIGH_WATER_BYTES / 2 && target.isPaused()) target.resume();
      });
    });
    target.on("end", () => {
      if (ws.readyState === WebSocket.OPEN) ws.send(Buffer.alloc(0), { binary: true });
    });
    target.on("close", finish);
    target.on("error", finish);
    ws.on("close", finish);
    ws.on("error", finish);
  };

  const upgrade = (
    request: IncomingMessage,
    socket: Socket,
    head: Buffer,
    device: DeviceGrant | null,
  ): void => {
    const url = request.url ?? "";
    const authorized =
      device !== null ||
      (headerCount(request, "authorization") === 1 &&
        ownerBearerMatches(request.headers.authorization, options.ownerToken));
    if (!authorized) return reject(socket, 403);
    if (closed || !options.enabled()) return reject(socket, 410);
    const port = requestedPort(url);
    if (
      port === null ||
      headerCount(request, "sec-websocket-protocol") !== 1 ||
      request.headers["sec-websocket-protocol"] !== PORT_FORWARD_SUBPROTOCOL
    )
      return reject(socket, 400);
    if (new Set(options.reservedPorts()).has(port)) return reject(socket, 403);
    if (!admit()) {
      refused += 1;
      return reject(socket, 429);
    }
    const entry: { ws: WebSocket | null; target: Socket | null; upgrade: Socket } = {
      ws: null,
      target: null,
      upgrade: socket,
    };
    live.add(entry);
    let gone = false;
    const leave = (): void => {
      gone = true;
    };
    socket.once("close", leave);
    void (async () => {
      let target: Socket | null = null;
      for (const host of LOOPBACK) {
        try {
          target = await dial(host, port, dialTimeoutMs);
          break;
        } catch {
          target = null;
        }
      }
      socket.off("close", leave);
      if (!target) {
        live.delete(entry);
        return reject(socket, 502);
      }
      entry.target = target;
      const release = (): void => {
        live.delete(entry);
      };
      target.once("close", release);
      // `ws` can refuse the upgrade itself (a malformed key) without calling
      // back: the dialed target and its slot go with the upgrade socket.
      socket.once("close", () => {
        if (!entry.ws) target.destroy();
      });
      if (gone || closed || !options.enabled()) {
        target.destroy();
        return reject(socket, 410);
      }
      try {
        acceptUpgrade(wss, request, socket, head, (ws) => {
          ws.once("close", release);
          pump(ws, target, entry);
        });
      } catch {
        target.destroy();
        socket.destroy();
      }
    })();
  };

  const stopListening = onUpgrade(
    server,
    "port-forward",
    (pathname) => pathname === PORT_FORWARD_PATH,
    upgrade,
  );
  return {
    close: () => {
      closed = true;
      stopListening();
      for (const entry of [...live]) {
        entry.ws?.close(GOING_AWAY, "daemon-shutdown");
        entry.target?.destroy();
        if (!entry.ws) entry.upgrade.destroy();
      }
      wss.close();
    },
    stats: () => ({ connections: live.size, refused }),
  };
}
