import { createServer as createHttpServer, request } from "node:http";
import { createServer as createTcpServer, type Server as TcpServer } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PORT_FORWARD_PATH, PORT_FORWARD_SUBPROTOCOL } from "@tmux-ide/contracts";
import { setDaemonShutdownBackend } from "../../command-center/actions/handlers/daemon-shutdown.ts";
import { daemonPorts, startEmbeddedDaemon, type EmbeddedDaemonHandle } from "../daemon-embed.ts";
import { WorkspaceRegistry, _setDefaultWorkspaceRegistryForTests } from "../workspace-registry.ts";
import { declareDaemonWithoutTmuxServer } from "../../../test-support/tmux-isolation-vitest.ts";

// The port route as the real daemon wires it (#899 review items 2 and 3):
// its own port is never dialed, and TMUX_IDE_PORT_FORWARD=off turns it off.
declareDaemonWithoutTmuxServer();

const OWNER = "port-forward-owner";
const ENV_KEYS = [
  "TMUX_IDE_DAEMON_INFO_DIR",
  "TMUX_IDE_REGISTRY_DIR",
  "TMUX_IDE_SETTINGS_DIR",
  "TMUX_IDE_HOME",
  "TMUX_IDE_PORT_FORWARD",
] as const;

let stateDir: string;
let previousEnv: Record<string, string | undefined>;
let handle: EmbeddedDaemonHandle | null = null;
let target: TcpServer | null = null;

beforeEach(() => {
  stateDir = mkdtempSync(join(tmpdir(), "tmux-ide-port-forward-"));
  previousEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  for (const key of ENV_KEYS.slice(0, 4)) process.env[key] = stateDir;
  delete process.env.TMUX_IDE_PORT_FORWARD;
  _setDefaultWorkspaceRegistryForTests(
    new WorkspaceRegistry({ dir: stateDir, listSessions: () => [] }),
  );
  setDaemonShutdownBackend(null);
});

afterEach(async () => {
  await handle?.stop().catch(() => undefined);
  handle = null;
  if (target) await new Promise<void>((resolve) => target?.close(() => resolve()));
  target = null;
  setDaemonShutdownBackend(null);
  _setDefaultWorkspaceRegistryForTests(null);
  for (const [key, value] of Object.entries(previousEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(stateDir, { recursive: true, force: true });
});

/** A loopback "dev server" that accepts and closes. */
async function devServer(): Promise<number> {
  target = createTcpServer((socket) => socket.destroy());
  target.listen(0, "127.0.0.1");
  await once(target, "listening");
  const address = target.address();
  if (!address || typeof address === "string") throw new Error("no target");
  return address.port;
}

function upgradeStatus(port: number, forwarded: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = request({
      host: "127.0.0.1",
      port,
      path: `${PORT_FORWARD_PATH}?port=${forwarded}`,
      headers: {
        Connection: "Upgrade",
        Upgrade: "websocket",
        "Sec-WebSocket-Version": "13",
        "Sec-WebSocket-Key": Buffer.alloc(16, 1).toString("base64"),
        "Sec-WebSocket-Protocol": PORT_FORWARD_SUBPROTOCOL,
        Authorization: `Bearer ${OWNER}`,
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

async function offered(port: number): Promise<unknown> {
  const response = await fetch(`http://127.0.0.1:${port}/api/v2/capabilities?portForward=1`, {
    method: "POST",
    headers: { Authorization: `Bearer ${OWNER}`, "Content-Type": "application/json" },
    body: "{}",
  });
  const body = (await response.json()) as { capabilities?: { portForward?: unknown } };
  return body.capabilities?.portForward;
}

describe.sequential("the embedded daemon's port route", () => {
  vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

  it("never forwards the daemon's own port, and forwards another", async () => {
    handle = await startEmbeddedDaemon({ silent: true, localBypassToken: OWNER });
    expect(await offered(handle.port)).toEqual({ version: 1, path: PORT_FORWARD_PATH });
    expect(await upgradeStatus(handle.port, handle.port)).toBe(403);
    expect(await upgradeStatus(handle.port, await devServer())).toBe(101);
  });

  it("is off, and not offered, with TMUX_IDE_PORT_FORWARD=off", async () => {
    process.env.TMUX_IDE_PORT_FORWARD = "off";
    handle = await startEmbeddedDaemon({ silent: true, localBypassToken: OWNER });
    expect(await offered(handle.port)).toBeUndefined();
    expect(await upgradeStatus(handle.port, await devServer())).toBe(410);
  });
});

describe("daemonPorts", () => {
  it("names the server's bound port and the canonical daemon's", async () => {
    const server = createHttpServer();
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("no listener");
    try {
      expect(daemonPorts(server, () => 4321).sort()).toEqual([address.port, 4321].sort());
      expect(daemonPorts(server, () => null)).toEqual([address.port]);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
