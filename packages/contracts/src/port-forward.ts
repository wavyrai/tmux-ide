import { z } from "zod";

/**
 * Dev-server port forwarding (#899). Each TCP connection the Mac app accepts
 * on a forwarded port rides its own WebSocket to `PORT_FORWARD_PATH?port=N`,
 * on the machine's existing daemon forward and the owner bearer the bridge
 * uses. The daemon dials only the loopback literals `127.0.0.1` and `::1` on
 * that port and pumps raw bytes as binary frames. No frame names a host.
 */
export const PORT_FORWARD_PATH = "/api/v2/port";
export const PORT_FORWARD_SUBPROTOCOL = "tmux-ide-port-v1";
export const PORT_FORWARD_VERSION = 1;
/** Open port connections one daemon carries at once, over all apps. */
export const PORT_FORWARD_MAX_CONNECTIONS = 256;
/** New port connections one daemon accepts per second (a token bucket of this size). */
export const PORT_FORWARD_MAX_NEW_PER_SECOND = 64;
/** How long the daemon waits for the loopback port to accept. */
export const PORT_FORWARD_DIAL_TIMEOUT_MS = 5000;
/** Largest binary frame either side sends; larger frames close the connection. */
export const PORT_FORWARD_MAX_FRAME_BYTES = 1024 * 1024;

/** Advertised in `POST /api/v2/capabilities?portForward=1`; absent on older daemons and when switched off. */
export const PortForwardCapabilitySchemaZ = z
  .object({
    version: z.literal(PORT_FORWARD_VERSION),
    path: z.literal(PORT_FORWARD_PATH),
  })
  .strict();
export type PortForwardCapability = z.infer<typeof PortForwardCapabilitySchemaZ>;

/** A TCP port as the route accepts it: decimal digits only, 1..65535, no sign or padding. */
export function parseForwardPort(raw: string | null | undefined): number | null {
  if (raw == null || !/^[1-9][0-9]{0,4}$/.test(raw)) return null;
  const port = Number(raw);
  return port <= 65535 ? port : null;
}
