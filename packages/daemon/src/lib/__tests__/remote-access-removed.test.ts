/** Card #1014: a real daemon on a settings file that 2.9.32 left with remote access on. */
import { subscribe, unsubscribe } from "node:diagnostics_channel";
import { EventEmitter, once } from "node:events";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { connect, type Socket } from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { readCanonicalDaemonInfo } from "../canonical-daemon.ts";
import { startEmbeddedDaemon, type EmbeddedDaemonHandle } from "../daemon-embed.ts";
import { WorkspaceRegistry, _setDefaultWorkspaceRegistryForTests } from "../workspace-registry.ts";
import { declareDaemonWithoutTmuxServer } from "../../../test-support/tmux-isolation-vitest.ts";

declareDaemonWithoutTmuxServer();
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const SHARED = "shared-token-from-2-9-32-abcdefghijklmnopqr";
const OLD_SETTINGS = {
  theme: "dusk",
  nested: { keep: [1, 2] },
  remoteAccess: { enabled: true, token: SHARED },
};
const DIR_ENV = [
  "TMUX_IDE_DAEMON_INFO_DIR",
  "TMUX_IDE_REGISTRY_DIR",
  "TMUX_IDE_HOME",
  "TMUX_IDE_SETTINGS_DIR",
] as const;

let stateDir: string;
let settingsDir: string;
let settingsFile: string;
let previousEnv: Record<string, string | undefined>;
let daemon: EmbeddedDaemonHandle | null;

beforeEach(() => {
  daemon = null;
  stateDir = mkdtempSync(join(tmpdir(), "tmux-ide-remote-removed-"));
  settingsDir = join(stateDir, "settings");
  mkdirSync(settingsDir);
  settingsFile = join(settingsDir, "app-settings.json");
  previousEnv = Object.fromEntries(DIR_ENV.map((key) => [key, process.env[key]]));
  for (const key of DIR_ENV) process.env[key] = stateDir;
  process.env.TMUX_IDE_SETTINGS_DIR = settingsDir;
  _setDefaultWorkspaceRegistryForTests(
    new WorkspaceRegistry({ dir: stateDir, listSessions: () => [] }),
  );
});

afterEach(async () => {
  await daemon?.stop().catch(() => undefined);
  _setDefaultWorkspaceRegistryForTests(null);
  for (const [key, value] of Object.entries(previousEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  chmodSync(settingsDir, 0o700);
  rmSync(stateDir, { recursive: true, force: true });
});

/** The daemon on `settings`, started the way an embedder does: no address, no token. */
async function startOn(settings: string): Promise<EmbeddedDaemonHandle> {
  writeFileSync(settingsFile, settings);
  daemon = await startEmbeddedDaemon({ silent: true });
  return daemon;
}

/**
 * Whether the daemon, which runs in this process, takes a connection to
 * `host`. That something answers there is not enough: a program that listens
 * on every address can hold the same port number beside a loopback listener.
 */
async function reachable(host: string, port: number): Promise<boolean> {
  const accepted: (number | undefined)[] = [];
  const arrived = new EventEmitter();
  const onAccept = (message: unknown) => {
    accepted.push((message as { socket: Socket }).socket.remotePort);
    arrived.emit("one");
  };
  subscribe("net.server.socket", onAccept);
  const socket = connect({ host, port });
  try {
    const signal = AbortSignal.timeout(2_000);
    await once(socket, "connect", { signal });
    while (!accepted.includes(socket.localPort)) await once(arrived, "one", { signal });
    return true;
  } catch {
    return false;
  } finally {
    unsubscribe("net.server.socket", onAccept);
    socket.destroy();
  }
}

/** Every address of this machine that another one could use. */
const networkAddresses = () =>
  Object.values(networkInterfaces())
    .flatMap((entries) => entries ?? [])
    .filter((entry) => entry.family === "IPv4" && !entry.internal)
    .map((entry) => entry.address);

async function expectLoopbackOnly(port: number): Promise<void> {
  expect(readCanonicalDaemonInfo()).toMatchObject({ bindHostname: "127.0.0.1" });
  expect(await reachable("127.0.0.1", port)).toBe(true);
  for (const address of networkAddresses()) expect(await reachable(address, port)).toBe(false);
}

const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

function setRemoteAccess(port: number, token: string, enabled: boolean): Promise<Response> {
  return fetch(`http://127.0.0.1:${port}/api/v2/action/app.setRemoteAccess`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...bearer(token) },
    body: JSON.stringify({ enabled }),
  });
}

/** 1008 is the daemon's refusal; null means the socket stayed open. */
async function upgradeCloseCode(port: number, path: string, token: string): Promise<number | null> {
  const socket = new WebSocket(`ws://127.0.0.1:${port}${path}`, { headers: bearer(token) });
  socket.on("error", () => undefined);
  try {
    const closed = once(socket, "close").then(([code]) => code as number);
    await once(socket, "open");
    return await Promise.race([
      closed,
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 300)),
    ]);
  } finally {
    socket.terminate();
  }
}

describe.sequential("a settings file with remote access on", () => {
  it("starts on loopback, deletes the token and keeps the other settings", async () => {
    const { port } = await startOn(JSON.stringify(OLD_SETTINGS));

    await expectLoopbackOnly(port);
    expect(JSON.parse(readFileSync(settingsFile, "utf-8"))).toEqual({
      ...OLD_SETTINGS,
      remoteAccess: { enabled: false, token: null },
    });
    for (const entry of readdirSync(stateDir, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const path = join(entry.parentPath, entry.name);
      expect(readFileSync(path, "utf-8"), path).not.toContain(SHARED);
    }
  });

  it("accepts the shared token nowhere and the owner token as before", async () => {
    const { port } = await startOn(JSON.stringify(OLD_SETTINGS));
    const owner = readCanonicalDaemonInfo()!.authToken!;
    const call = (path: string, token: string, body?: unknown) =>
      fetch(`http://127.0.0.1:${port}${path}`, {
        method: body === undefined ? "GET" : "POST",
        headers: { "Content-Type": "application/json", ...bearer(token) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    const requests: Array<[path: string, body?: unknown]> = [
      ["/api/sessions"],
      ["/api/v2/capabilities"],
      ["/api/project/none/inject", { text: "ls" }],
      ["/api/project/none/send", { target: "%1", message: "ls" }],
      ["/api/v2/action/app.setRemoteAccess", { enabled: false }],
    ];
    for (const [path, body] of requests) {
      expect((await call(path, SHARED, body)).status, path).toBe(401);
      expect((await call(path, owner, body)).status, path).not.toBe(401);
    }
    for (const path of ["/ws/events", "/ws/pty/removed-token"]) {
      expect(await upgradeCloseCode(port, path, SHARED), path).toBe(1008);
      expect(await upgradeCloseCode(port, path, owner), path).toBeNull();
    }
  });
});

describe.sequential("a caller that asks for a network address", () => {
  it.each(["bindHostname", "hostname"] as const)("is refused through %s", async (option) => {
    for (const address of ["0.0.0.0", "::", "", "::ffff:127.0.0.1", ...networkAddresses()]) {
      const started = startEmbeddedDaemon({ silent: true, [option]: address });
      void started.then((handle) => (daemon = handle)).catch(() => undefined);
      await expect(started, address).rejects.toThrow("this machine only");
      expect(readCanonicalDaemonInfo()).toBeNull();
    }
  });

  it("still gets localhost", async () => {
    daemon = await startEmbeddedDaemon({ silent: true, bindHostname: "localhost" });
    expect(["127.0.0.1", "::1"]).toContain(readCanonicalDaemonInfo()!.bindHostname);
    for (const address of networkAddresses())
      expect(await reachable(address, daemon.port)).toBe(false);
  });
});

describe.sequential("app.setRemoteAccess from an older client", () => {
  it("refuses on with a message, writes nothing and does not restart", async () => {
    const { port, instanceId } = await startOn(JSON.stringify({ theme: "dusk" }));
    const owner = readCanonicalDaemonInfo()!.authToken!;

    const response = await setRemoteAccess(port, owner, true);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      ok: false,
      error: { code: "remote_access_removed", message: expect.stringContaining("SSH") },
    });

    // The old switch restarted the daemon 50 ms after its answer.
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(daemon!.instanceId).toBe(instanceId);
    await expectLoopbackOnly(port);
    expect(readFileSync(settingsFile, "utf-8")).toBe(JSON.stringify({ theme: "dusk" }));
  });

  it("answers off as before", async () => {
    const { port } = await startOn("{}");
    const response = await setRemoteAccess(port, readCanonicalDaemonInfo()!.authToken!, false);
    expect(await response.json()).toEqual({
      ok: true,
      result: { enabled: false, url: null, token: null, qrPayload: null },
    });
    await expectLoopbackOnly(port);
  });
});

describe.sequential("a settings file the daemon can't use", () => {
  it.each([
    ["cut off", `{"remoteAccess":{"enabled":true,"token":"${SHARED}"`],
    ["empty", ""],
    ["not an object", "null"],
    ["the wrong shape", `{"remoteAccess":{"enabled":"yes","token":7}}`],
  ])("starts on loopback when it is %s, and leaves it alone", async (_name, content) => {
    const { port } = await startOn(content);
    await expectLoopbackOnly(port);
    expect(readFileSync(settingsFile, "utf-8")).toBe(content);
  });

  it("starts on loopback when it can't be changed, and refuses its token", async () => {
    writeFileSync(settingsFile, JSON.stringify(OLD_SETTINGS), { mode: 0o400 });
    chmodSync(settingsDir, 0o500);
    daemon = await startEmbeddedDaemon({ silent: true });
    await expectLoopbackOnly(daemon.port);
    expect((await setRemoteAccess(daemon.port, SHARED, false)).status).toBe(401);
    const owner = readCanonicalDaemonInfo()!.authToken!;
    const off = await setRemoteAccess(daemon.port, owner, false);
    expect(await off.json()).toMatchObject({ ok: true, result: { enabled: false } });
    expect(existsSync(settingsFile)).toBe(true);
  });
});
