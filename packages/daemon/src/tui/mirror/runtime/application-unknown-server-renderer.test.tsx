import { afterEach, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DAEMON_WIRE_PROTOCOL_VERSION } from "@tmux-ide/contracts";
import { UNKNOWN_SERVER_NOTE } from "./application-home-catalog.ts";

const app = fileURLToPath(new URL("../app.tsx", import.meta.url));
const version = "2.9.0";
const instanceId = "9bcf33b0-c837-4a94-b5e8-c0977f54464f";
const token = "stand-in-token";
const closers: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
});

/** The whole app in a terminal, on a stand-in daemon with one tmux server in `state`. */
async function start(state: string) {
  // Short: a socket's path has a small limit.
  const root = realpathSync(mkdtempSync("/tmp/tmux-ide-unknown-"));
  closers.push(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "state");
  mkdirSync(home, { mode: 0o700 });
  const identity = {
    pid: process.pid,
    protocolVersion: DAEMON_WIRE_PROTOCOL_VERSION,
    productVersion: version,
    instanceId,
    startedAt: "2026-07-21T00:00:00.000Z",
  };
  const server = { serverId: `tmux-server.${"a".repeat(32)}`, generation: instanceId };
  const posted: string[] = [];
  const daemon = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const { pathname } = new URL(request.url);
      if (request.method !== "GET") posted.push(pathname);
      if (pathname === "/identity") return Response.json({ ok: true, ...identity });
      if (pathname === "/health")
        return Response.json({
          ok: true,
          protocolVersion: identity.protocolVersion,
          productVersion: version,
          uptime: 1,
        });
      if (pathname === "/api/v1/tmux-servers")
        return Response.json({ version: 1, servers: [{ ...server, label: "Default", state }] });
      if (pathname.endsWith("/sessions"))
        return Response.json({ version: 1, server, sessions: [] });
      return new Response("", { status: 404 });
    },
  });
  closers.push(() => daemon.stop(true));
  writeFileSync(
    join(home, "daemon.json"),
    JSON.stringify({
      ...identity,
      port: daemon.port,
      bindHostname: "127.0.0.1",
      authToken: token,
    }),
    { mode: 0o600 },
  );
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([name]) =>
        !name.startsWith("TMUX_IDE_") && !["TMUX", "TMUX_PANE", "NODE_OPTIONS"].includes(name),
    ),
  );
  let output = "";
  const decoder = new TextDecoder();
  const run = Bun.spawn([process.execPath, "--preload", "@opentui/solid/preload", app], {
    cwd: fileURLToPath(new URL("../../../..", import.meta.url)),
    env: {
      ...env,
      HOME: root,
      TERM: "xterm-256color",
      TMUX_TMPDIR: root,
      TMUX_IDE_HOME: home,
      TMUX_IDE_CONFIG: join(home, "config.json"),
      TMUX_IDE_DAEMON_INFO_DIR: home,
      TMUX_IDE_REGISTRY_DIR: home,
      TMUX_IDE_SETTINGS_DIR: home,
    },
    terminal: {
      cols: 110,
      rows: 34,
      data: (_terminal, data) => {
        output += decoder.decode(data, { stream: true });
      },
    },
  });
  closers.push(async () => {
    run.kill("SIGKILL");
    await run.exited;
  });
  const until = async (seen: (shown: string) => boolean) => {
    const deadline = Date.now() + 30_000;
    while (!seen(output)) {
      if (run.exitCode !== null || Date.now() > deadline)
        throw new Error(`exit ${run.exitCode}: ${JSON.stringify(output.slice(-3000))}`);
      await Bun.sleep(25);
    }
  };
  return { posted, until, press: (key: string) => run.terminal!.write(key), shown: () => output };
}

const F5 = "\x1b[15~";
const CTRL_N = "\x0e";
const creates = (posted: string[]) => posted.filter((path) => path.includes("create"));

it("starts no session from a key or the palette while the only server is unknown (#1245)", async () => {
  const run = await start("from_the_future");
  await run.until((shown) => shown.includes(UNKNOWN_SERVER_NOTE));
  run.press("n");
  run.press(F5);
  await run.until((shown) => shown.includes("Search commands"));
  run.press("Machine");
  await run.until((shown) => shown.includes("New on host ^N"));
  const before = run.shown().length;
  run.press(CTRL_N);
  await run.until((shown) => shown.slice(before).includes(UNKNOWN_SERVER_NOTE));
  expect(run.shown()).not.toContain("New session N");
  expect(run.shown()).not.toContain("tmux sessions yet");
  // The control below sends its request well within this.
  await Bun.sleep(500);
  expect(creates(run.posted)).toEqual([]);
}, 90_000);

it("starts the first session with N when the server is online", async () => {
  const run = await start("online");
  await run.until((shown) => shown.includes("New session N"));
  run.press("n");
  await run.until(() => creates(run.posted).length > 0);
  expect(creates(run.posted)[0]).toBe("/api/v2/action/workspace.session.create");
}, 90_000);
