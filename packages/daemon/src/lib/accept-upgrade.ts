import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import type { WebSocket, WebSocketServer } from "ws";

/**
 * The only way to accept an upgrade. An `error` event nobody listens to ends
 * the process, so every socket gets a listener before a route sees it, and
 * keeps it when the route takes its own listeners off.
 */
export function acceptUpgrade(
  wss: WebSocketServer,
  request: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  serve: (ws: WebSocket) => void,
): void {
  wss.handleUpgrade(request, socket, head, (ws) => {
    // `ws` has already begun to close the connection by itself.
    ws.on("error", () => undefined);
    serve(ws);
  });
}

/** The terminal a path names, or null when it is no valid URL text. */
export function terminalIdFromUrl(encoded: string): string | null {
  try {
    return decodeURIComponent(encoded);
  } catch {
    return null;
  }
}
