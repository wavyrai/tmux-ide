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

/** The devices this server's upgrades admit. Without this call it knows only its owner. */
export function admitDeviceUpgrades(server: Server, devices: DeviceAccess): void {
  devicesByServer.set(server, devices);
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
  claims: (pathname: string) => boolean,
  handle: (
    request: IncomingMessage,
    socket: Socket,
    head: Buffer,
    device: DeviceGrant | null,
  ) => void,
): () => void {
  const listener = (request: IncomingMessage, socket: Socket, head: Buffer): void => {
    if (!claims((request.url ?? "").split("?", 1)[0]!)) return;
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
  declared.add(listener);
  server.on("upgrade", listener);
  return () => {
    server.off("upgrade", listener);
  };
}

/** A listener that only refuses paths nobody serves, and so needs no decision. */
export function onUnservedUpgrade(
  server: Server,
  unserved: (pathname: string) => boolean,
  answer: string,
): () => void {
  const listener = (request: IncomingMessage, socket: Socket): void => {
    if (unserved((request.url ?? "").split("?", 1)[0]!)) socket.end(answer);
  };
  declared.add(listener);
  server.on("upgrade", listener);
  return () => {
    server.off("upgrade", listener);
  };
}

/** Upgrade listeners added past {@link onUpgrade}. The tests expect none. */
export function undeclaredUpgradeListeners(server: Server): number {
  return server.listeners("upgrade").filter((listener) => !declared.has(listener)).length;
}
