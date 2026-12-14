import { randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import { connect as connectTcp, type AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { DAEMON_WIRE_PROTOCOL_VERSION } from "@tmux-ide/contracts";
import { attachWebSockets } from "../daemon-embed.ts";
import { shutdownPtyBridges } from "../../server/ws-route.ts";

/**
 * The legacy `/ws/events` and `/ws/pty/:id` upgrades: a browser connects only
 * from the daemon's own origin, and every caller presents a credential.
 * Loopback alone admits nobody.
 */

const BYPASS = "local-bypass-credential-0123456789";
const REMOTE = "remote-access-credential-0123456789";
const ROUTES = ["/ws/events", "/ws/pty/legacy-auth-test"] as const;

type Outcome = "open" | "refused-by-policy" | `http-${number}`;

interface Harness {
  readonly port: number;
  close(): Promise<void>;
}

const open: Harness[] = [];

afterEach(async () => {
  shutdownPtyBridges();
  await Promise.all(open.splice(0).map((harness) => harness.close()));
});

async function startDaemonSockets(opts: {
  bindHostname: string;
  authToken: string | null;
}): Promise<Harness> {
  const server: Server = createServer((_req, res) => res.writeHead(404).end());
  const sockets = attachWebSockets(server, {
    authToken: opts.authToken,
    localBypassToken: BYPASS,
    bindHostname: opts.bindHostname,
    ownerToken: BYPASS,
    daemonIdentity: {
      protocolVersion: DAEMON_WIRE_PROTOCOL_VERSION,
      productVersion: "0.0.0-test",
      instanceId: "10000000-0000-4000-8000-000000000912",
      startedAt: new Date(0).toISOString(),
    },
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const harness: Harness = {
    port: (server.address() as AddressInfo).port,
    async close() {
      sockets.closeClients();
      await sockets.closeServers();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
  open.push(harness);
  return harness;
}

function connect(
  port: number,
  path: string,
  headers: Record<string, string> = {},
  query = "",
): Promise<Outcome> {
  return new Promise((resolve) => {
    const socket = new WebSocket(`ws://127.0.0.1:${port}${path}${query}`, { headers });
    let settled = false;
    const settle = (outcome: Outcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.terminate();
      resolve(outcome);
    };
    // A refused credential is closed with 1008 right after the upgrade; an
    // accepted socket stays open.
    let timer: ReturnType<typeof setTimeout> = setTimeout(() => settle("open"), 5_000);
    socket.on("open", () => {
      clearTimeout(timer);
      timer = setTimeout(() => settle("open"), 250);
    });
    socket.on("close", (code) => settle(code === 1008 ? "refused-by-policy" : `http-${code}`));
    socket.on("unexpected-response", (_req, res) => settle(`http-${res.statusCode ?? 0}`));
    socket.on("error", () => undefined);
  });
}

/** The HTTP status line answer to a hand-written upgrade request. */
function rawUpgradeStatus(
  port: number,
  path: string,
  headerLines: readonly string[],
): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connectTcp(port, "127.0.0.1");
    let received = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      received += chunk;
      const line = received.split("\r\n", 1)[0];
      if (received.includes("\r\n")) {
        socket.destroy();
        resolve(line!);
      }
    });
    socket.on("error", reject);
    socket.write(
      [
        `GET ${path} HTTP/1.1`,
        "Connection: Upgrade",
        "Upgrade: websocket",
        "Sec-WebSocket-Version: 13",
        `Sec-WebSocket-Key: ${randomBytes(16).toString("base64")}`,
        ...headerLines,
        "",
        "",
      ].join("\r\n"),
    );
  });
}

const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });
const flipCase = (value: string) =>
  [...value].map((c) => (c === c.toUpperCase() ? c.toLowerCase() : c.toUpperCase())).join("");

describe.each(ROUTES)("legacy upgrade %s on a loopback daemon", (route) => {
  it("refuses a cross-origin page even with the right credential", async () => {
    const { port } = await startDaemonSockets({ bindHostname: "127.0.0.1", authToken: null });
    expect(await connect(port, route, { Origin: "http://evil.example", ...bearer(BYPASS) })).toBe(
      "http-403",
    );
    expect(await connect(port, route, { Origin: "https://evil.example", ...bearer(BYPASS) })).toBe(
      "http-403",
    );
    expect(await connect(port, route, { Origin: "null", ...bearer(BYPASS) })).toBe("http-403");
  });

  it("refuses a page whose own name resolves to loopback", async () => {
    const { port } = await startDaemonSockets({ bindHostname: "127.0.0.1", authToken: null });
    expect(
      await connect(port, route, {
        Host: `evil.example:${port}`,
        Origin: `http://evil.example:${port}`,
        ...bearer(BYPASS),
      }),
    ).toBe("http-403");
  });

  it("refuses the loopback host on another port", async () => {
    const { port } = await startDaemonSockets({ bindHostname: "127.0.0.1", authToken: null });
    expect(
      await connect(port, route, { Origin: `http://127.0.0.1:${port + 1}`, ...bearer(BYPASS) }),
    ).toBe("http-403");
    expect(
      await connect(port, route, { Origin: `https://127.0.0.1:${port}`, ...bearer(BYPASS) }),
    ).toBe("http-403");
    // Host and Origin agree on another port: the socket's own port decides.
    expect(
      await connect(port, route, {
        Host: `127.0.0.1:${port + 1}`,
        Origin: `http://127.0.0.1:${port + 1}`,
        ...bearer(BYPASS),
      }),
    ).toBe("http-403");
  });

  it("refuses a cross-site fetch marker without an Origin", async () => {
    const { port } = await startDaemonSockets({ bindHostname: "127.0.0.1", authToken: null });
    expect(await connect(port, route, { "Sec-Fetch-Site": "cross-site", ...bearer(BYPASS) })).toBe(
      "http-403",
    );
  });

  it("accepts the daemon's own served origin with the credential", async () => {
    const { port } = await startDaemonSockets({ bindHostname: "127.0.0.1", authToken: null });
    expect(
      await connect(port, route, { Origin: `http://127.0.0.1:${port}`, ...bearer(BYPASS) }),
    ).toBe("open");
    expect(
      await connect(port, route, {
        Host: `localhost:${port}`,
        Origin: `http://localhost:${port}`,
        ...bearer(BYPASS),
      }),
    ).toBe("open");
  });

  it("refuses the daemon's own origin without a credential", async () => {
    const { port } = await startDaemonSockets({ bindHostname: "127.0.0.1", authToken: null });
    expect(await connect(port, route, { Origin: `http://127.0.0.1:${port}` })).toBe(
      "refused-by-policy",
    );
  });

  it("refuses a loopback caller with no Origin and no credential", async () => {
    const { port } = await startDaemonSockets({ bindHostname: "127.0.0.1", authToken: null });
    expect(await connect(port, route)).toBe("refused-by-policy");
  });

  it("refuses a loopback caller with a wrong credential", async () => {
    const { port } = await startDaemonSockets({ bindHostname: "127.0.0.1", authToken: null });
    expect(await connect(port, route, bearer(`${BYPASS}x`))).toBe("refused-by-policy");
    expect(await connect(port, route, bearer(""))).toBe("refused-by-policy");
    expect(await connect(port, route, bearer(flipCase(BYPASS)))).toBe("refused-by-policy");
    expect(await connect(port, route, bearer(` ${BYPASS}`))).toBe("refused-by-policy");
  });

  it("refuses the loopback bypass even when a remote token is configured", async () => {
    const { port } = await startDaemonSockets({ bindHostname: "127.0.0.1", authToken: REMOTE });
    expect(await connect(port, route)).toBe("refused-by-policy");
    expect(await connect(port, route, bearer(REMOTE))).toBe("open");
  });

  it("refuses duplicated Host, Origin or Authorization headers", async () => {
    const { port } = await startDaemonSockets({ bindHostname: "127.0.0.1", authToken: null });
    const own = `http://127.0.0.1:${port}`;
    const host = `Host: 127.0.0.1:${port}`;
    const auth = `Authorization: Bearer ${BYPASS}`;
    expect(await rawUpgradeStatus(port, route, [host, auth])).toBe(
      "HTTP/1.1 101 Switching Protocols",
    );
    expect(await rawUpgradeStatus(port, route, [host, `Origin: ${own}`, auth])).toBe(
      "HTTP/1.1 101 Switching Protocols",
    );
    expect(
      await rawUpgradeStatus(port, route, [host, "Host: evil.example", `Origin: ${own}`, auth]),
    ).toBe("HTTP/1.1 403 Forbidden");
    expect(
      await rawUpgradeStatus(port, route, [host, `Origin: ${own}`, `Origin: ${own}`, auth]),
    ).toBe("HTTP/1.1 403 Forbidden");
    // Node keeps only the first Authorization; a second one is refused rather
    // than silently ignored.
    expect(await rawUpgradeStatus(port, route, [host, auth, "Authorization: Bearer other"])).toBe(
      "HTTP/1.1 403 Forbidden",
    );
  });

  it("never matches an empty configured token", async () => {
    const { port } = await startDaemonSockets({ bindHostname: "127.0.0.1", authToken: "" });
    expect(await connect(port, route, {}, "?token=")).toBe("refused-by-policy");
  });

  it("accepts a client with no Origin and the bypass credential (TUI, CLI, app)", async () => {
    const { port } = await startDaemonSockets({ bindHostname: "127.0.0.1", authToken: null });
    expect(await connect(port, route, bearer(BYPASS))).toBe("open");
  });

  it("never reads a credential from the URL, even the right one", async () => {
    const { port } = await startDaemonSockets({ bindHostname: "127.0.0.1", authToken: null });
    expect(await connect(port, route, {}, `?token=${BYPASS}`)).toBe("refused-by-policy");
  });
});

describe.each(ROUTES)("legacy upgrade %s on a remote-bound daemon", (route) => {
  it("keeps enforcing the remote-access token", async () => {
    const { port } = await startDaemonSockets({ bindHostname: "0.0.0.0", authToken: REMOTE });
    expect(await connect(port, route)).toBe("refused-by-policy");
    expect(await connect(port, route, bearer("wrong"))).toBe("refused-by-policy");
    expect(await connect(port, route, bearer(REMOTE))).toBe("open");
    expect(await connect(port, route, {}, `?token=${REMOTE}`)).toBe("refused-by-policy");
    expect(await connect(port, route, bearer(BYPASS))).toBe("open");
  });

  it("refuses a cross-origin page with the remote token", async () => {
    const { port } = await startDaemonSockets({ bindHostname: "0.0.0.0", authToken: REMOTE });
    expect(await connect(port, route, { Origin: "http://evil.example", ...bearer(REMOTE) })).toBe(
      "http-403",
    );
  });
});
