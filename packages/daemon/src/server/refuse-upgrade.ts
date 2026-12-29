import { STATUS_CODES } from "node:http";
import type { Socket } from "node:net";
import type { WebSocket } from "ws";

/** How long a refused client may take to read its answer and close. */
const CLOSE_GRACE_MS = 1_000;

/**
 * The one way to refuse an upgrade: answer, then end the connection. Closing
 * only our side would leave it to the client, and a client that never closes
 * would hold it for good.
 */
export function refuseUpgrade(socket: Socket, status: number): void {
  // Without a listener a reset by the client would end the daemon.
  socket.on("error", () => socket.destroy());
  const timer = setTimeout(() => socket.destroy(), CLOSE_GRACE_MS);
  timer.unref();
  socket.once("close", () => clearTimeout(timer));
  // Unread bytes would turn our close into a reset, which can cost the client its answer.
  socket.resume();
  socket.end(
    `HTTP/1.1 ${status} ${STATUS_CODES[status] ?? "Refused"}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
  );
}

/** The same for a client that is told why in a close frame. */
export function refuseWebSocket(ws: WebSocket, code: number, reason: string): void {
  const timer = setTimeout(() => ws.terminate(), CLOSE_GRACE_MS);
  timer.unref();
  ws.once("close", () => clearTimeout(timer));
  ws.close(code, reason);
}
