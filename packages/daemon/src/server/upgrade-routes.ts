import type { IncomingMessage, Server } from "node:http";
import type { Socket } from "node:net";
import {
  SOCKET_ACCESS,
  decisionAllows,
  type SocketRoute,
} from "../command-center/access-decisions.ts";
import { rawHeaderValues } from "../command-center/browser-origin-policy.ts";
import {
  deviceMayUseClientId,
  type DeviceAccess,
  type DeviceGrant,
} from "../command-center/device-access.ts";

const devicesByServer = new WeakMap<Server, DeviceAccess>();
const declared = new WeakSet<object>();
type Claims = (pathname: string) => boolean;
const claimsByServer = new WeakMap<Server, Set<Claims>>();

/** The devices this server's upgrades admit. Without this call it knows only its owner. */
export function admitDeviceUpgrades(server: Server, devices: DeviceAccess): void {
  devicesByServer.set(server, devices);
}

const pathnameOf = (request: IncomingMessage): string => (request.url ?? "").split("?", 1)[0]!;

function listen(
  server: Server,
  claims: Claims,
  listener: (request: IncomingMessage, socket: Socket, head: Buffer) => void,
): () => void {
  const all = claimsByServer.get(server) ?? new Set();
  claimsByServer.set(server, all);
  // One entry per call, also when two callers pass the same function.
  const entry: Claims = (pathname) => claims(pathname);
  all.add(entry);
  declared.add(listener);
  server.on("upgrade", listener);
  return () => {
    all.delete(entry);
    server.off("upgrade", listener);
  };
}

function refuse(socket: Socket): void {
  socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
}

/**
 * The only way to add a WebSocket route. The route names its line in
 * `SOCKET_ACCESS`. `handle` runs for the paths `claims` takes, with the device
 * that asked, already allowed here, or null for everyone else, whose
 * credential the handler checks as before.
 */
export function onUpgrade(
  server: Server,
  route: SocketRoute,
  claims: Claims,
  handle: (
    request: IncomingMessage,
    socket: Socket,
    head: Buffer,
    device: DeviceGrant | null,
  ) => void,
): () => void {
  const listener = (request: IncomingMessage, socket: Socket, head: Buffer): void => {
    if (!claims(pathnameOf(request))) return;
    const device =
      devicesByServer
        .get(server)
        ?.identify({ authorization: request.headers.authorization, socket }) ?? null;
    if (device) {
      device.holdSocket(socket);
      const clientIds = rawHeaderValues(request, "x-tmux-ide-host-client-id");
      if (
        rawHeaderValues(request, "authorization").length > 1 ||
        !decisionAllows(SOCKET_ACCESS[route], device.rights) ||
        !clientIds.every((id) => deviceMayUseClientId(device, id))
      )
        return refuse(socket);
    }
    handle(request, socket, head, device);
  };
  return listen(server, claims, listener);
}

/** A listener that only refuses paths nobody serves, and so needs no decision. */
export function onUnservedUpgrade(server: Server, unserved: Claims, answer: string): () => void {
  const listener = (request: IncomingMessage, socket: Socket): void => {
    if (unserved(pathnameOf(request))) socket.end(answer);
  };
  return listen(server, unserved, listener);
}

/**
 * Answer an upgrade that no route claims. Node leaves it open without an answer
 * once a server has any upgrade listener, and some routes exist on macOS only.
 */
export function answerUnclaimedUpgrades(server: Server): void {
  const listener = (request: IncomingMessage, socket: Socket): void => {
    const pathname = pathnameOf(request);
    for (const claims of claimsByServer.get(server) ?? []) if (claims(pathname)) return;
    const { authorization } = request.headers;
    if (devicesByServer.get(server)?.identify({ authorization, socket })) return refuse(socket);
    socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
  };
  declared.add(listener);
  server.on("upgrade", listener);
}

/** Upgrade listeners added past {@link onUpgrade}. The tests expect none. */
export function undeclaredUpgradeListeners(server: Server): number {
  return server.listeners("upgrade").filter((listener) => !declared.has(listener)).length;
}
