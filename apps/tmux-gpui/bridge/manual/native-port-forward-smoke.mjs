// Dev-server port forwarding (#899) over a real SSH forward. Everything is
// owned by the run: a private tmux server, a private daemon (scratch
// TMUX_IDE_* dirs), a private loopback sshd (owned SSH fixture, never ~/.ssh)
// and the app's own tunnel command through it. The "remote" dev server is an
// HTTP server with a WebSocket endpoint on the sshd host's loopback; the app
// side is the port_forward_probe example, which opens a forward exactly as
// the app does (owner check by lsof included).
//
//   cargo build -p herdr-client --example port_forward_probe
//   node --import tsx apps/tmux-gpui/bridge/manual/native-port-forward-smoke.mjs \
//     --repo $PWD --probe <target>/debug/examples/port_forward_probe
//
// The sshd host is this Mac, so the dev server's port is taken here and the
// forward listens on another local port; the app test covers "same number when
// free".
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createInterface } from "node:readline";
import { createServer, connect } from "node:net";
import { createServer as createHttpServer } from "node:http";
import { mkdirSync, writeFileSync } from "node:fs";
process.umask(0o077);

const args = Object.fromEntries(
  process.argv.slice(2).reduce((pairs, value, i, all) => {
    if (i % 2 === 0) pairs.push([value.replace(/^--/, ""), all[i + 1]]);
    return pairs;
  }, []),
);
for (const key of ["repo", "probe"]) if (!args[key]) throw Error(`--${key}`);
for (const key of Object.keys(process.env))
  if (
    key.startsWith("TMUX_IDE_") ||
    ["TMUX", "TMUX_PANE", "TMUX_TMPDIR", "NODE_OPTIONS", "NODE_PATH"].includes(key)
  )
    delete process.env[key];

const log = (value) => console.log(JSON.stringify({ at: new Date().toISOString(), ...value }));
const load = (file) => import(pathToFileURL(join(args.repo, file)).href);
const { createScratchFleet } = await load("scripts/lib/product-fixtures/scratch-fleet.ts");
const { startDaemon } = await load("scripts/lib/product-fixtures/daemon.ts");
const { createNativeGuiSsh } = await load("apps/tmux-gpui/scripts/native-gui-ssh-fixture.mjs");
const { WebSocket, WebSocketServer } = await import(
  pathToFileURL(join(args.repo, "packages/daemon/node_modules/ws/wrapper.mjs")).href
);

const freePort = () =>
  new Promise((resolve) => {
    const server = createServer().listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });

/** Starts the probe on `port`; resolves with its first line and a line reader. */
function startProbe(env, recordPath, port) {
  const child = spawn(args.probe, [], {
    env: {
      ...env,
      TMUX_IDE_PORT_FORWARD_PROBE_RECORD: recordPath,
      TMUX_IDE_PORT_FORWARD_PROBE_PORT: String(port),
    },
    stdio: ["pipe", "pipe", "inherit"],
  });
  const lines = [];
  let wake = () => {};
  createInterface({ input: child.stdout }).on("line", (line) => {
    lines.push(JSON.parse(line));
    wake();
  });
  const next = (ms) =>
    new Promise((resolve, reject) => {
      const take = () => lines.length && (clearTimeout(timer), resolve(lines.shift()));
      const timer = setTimeout(() => reject(Error("probe silent")), ms);
      wake = take;
      take();
    });
  return { child, next };
}

const exited = (child) =>
  new Promise((resolve) => (child.exitCode !== null ? resolve() : child.once("exit", resolve)));

let fleet, daemon, ssh, tunnel, dev, devWss;
const probes = [];
const results = [];
try {
  // The remote dev server: one page and an HMR-like WebSocket that echoes.
  const nonce = randomBytes(6).toString("hex");
  dev = createHttpServer((request, response) => {
    response.writeHead(200, { "Content-Type": "text/plain" });
    response.end(`dev server ${nonce} ${request.url}`);
  });
  devWss = new WebSocketServer({ server: dev, path: "/hmr" });
  devWss.on("connection", (ws) => ws.on("message", (data) => ws.send(`hmr:${data}`)));
  await new Promise((resolve) => dev.listen(0, "127.0.0.1", resolve));
  const devPort = dev.address().port;
  log({ step: "dev-server", devPort });

  fleet = await createScratchFleet({ sessions: 1, slug: "pfwd", windowsPerSession: 1 });
  daemon = await startDaemon(fleet, {});
  log({ step: "daemon", productVersion: daemon.record.productVersion, port: daemon.record.port });
  const env = { ...process.env, ...fleet.environment };
  ssh = await createNativeGuiSsh({ repo: args.repo, fleet, daemon, env });
  log({ step: "sshd", target: ssh.host.sshTarget });

  // The app's tunnel (tmux_ssh::tunnel_command) through the private sshd.
  const localPort = await freePort();
  tunnel = spawn(
    "ssh",
    [
      "-N",
      "-T",
      "-o",
      "BatchMode=yes",
      "-o",
      "ControlMaster=no",
      "-o",
      "ControlPath=none",
      "-o",
      "ForkAfterAuthentication=no",
      "-o",
      "ExitOnForwardFailure=yes",
      "-o",
      "ServerAliveInterval=15",
      "-o",
      "ServerAliveCountMax=3",
      "-L",
      `127.0.0.1:${localPort}:127.0.0.1:${daemon.record.port}`,
      "--",
      ssh.host.sshTarget,
    ],
    { env: ssh.environment, stdio: ["ignore", "ignore", "pipe"] },
  );
  for (let i = 0; ; i++) {
    const open = await new Promise((resolve) => {
      const socket = connect(localPort, "127.0.0.1", () => (socket.destroy(), resolve(true)));
      socket.on("error", () => resolve(false));
    });
    if (open) break;
    if (i > 100 || tunnel.exitCode !== null) throw Error("tunnel did not open");
    await new Promise((r) => setTimeout(r, 50));
  }
  const recordDir = join(fleet.root, "tunnel-record");
  mkdirSync(recordDir, { mode: 0o700 });
  const recordPath = join(recordDir, "daemon.json");
  writeFileSync(recordPath, JSON.stringify({ ...daemon.record, port: localPort }), {
    mode: 0o600,
    flag: "wx",
  });
  log({ step: "tunnel", localPort, daemonPort: daemon.record.port, sshPid: tunnel.pid });

  // A: forward the dev server's port; HTTP and a WebSocket upgrade work.
  const probe = startProbe(ssh.environment, recordPath, devPort);
  probes.push(probe.child);
  const opened = await probe.next(40_000);
  log({ step: "A open", opened });
  if (opened.type !== "open") throw Error(`forward did not open: ${JSON.stringify(opened)}`);
  const forwarded = opened.localPort;
  let started = performance.now();
  const page = await fetch(`http://127.0.0.1:${forwarded}/index.html`).then((r) => r.text());
  const httpMs = +(performance.now() - started).toFixed(1);
  log({ step: "A http", page, httpMs });
  results.push({
    case: "A http://localhost:<forwarded>/ reaches the remote dev server",
    pass: page === `dev server ${nonce} /index.html`,
  });
  started = performance.now();
  const echoed = await new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${forwarded}/hmr`);
    const timer = setTimeout(() => reject(Error("ws silent")), 10_000);
    ws.on("open", () => ws.send(`update ${nonce}`));
    ws.on("message", (data) => {
      clearTimeout(timer);
      ws.close();
      resolve(String(data));
    });
    ws.on("error", reject);
  });
  const wsMs = +(performance.now() - started).toFixed(1);
  log({ step: "A websocket", echoed, wsMs });
  results.push({
    case: "A WebSocket upgrade through the forward works",
    pass: echoed === `hmr:update ${nonce}`,
  });
  // A 4 MiB body both ways.
  const big = randomBytes(4 * 1024 * 1024).toString("hex");
  dev.removeAllListeners("request");
  dev.on("request", (request, response) => {
    const chunks = [];
    request.on("data", (c) => chunks.push(c));
    request.on("end", () => response.end(Buffer.concat(chunks)));
  });
  const back = await fetch(`http://127.0.0.1:${forwarded}/echo`, {
    method: "POST",
    body: big,
  }).then((r) => r.text());
  results.push({ case: "A 8 MB request and response pass intact", pass: back === big });
  probe.child.stdin.write("state\n");
  log({ step: "A state", state: await probe.next(5_000) });

  // B: closing the forward closes its local port.
  probe.child.stdin.end();
  await exited(probe.child);
  const refused = await new Promise((resolve) => {
    const socket = connect(forwarded, "127.0.0.1", () => (socket.destroy(), resolve(false)));
    socket.on("error", () => resolve(true));
  });
  results.push({ case: "B a closed forward frees its local port", pass: refused });

  // C: the daemon's own port is never forwarded: the listener opens, but a
  // connection gets nothing (the daemon answers 403 before dialing).
  const own = startProbe(ssh.environment, recordPath, daemon.record.port);
  probes.push(own.child);
  const ownOpened = await own.next(40_000);
  let ownAnswered = null;
  if (ownOpened.type === "open") {
    ownAnswered = await fetch(`http://127.0.0.1:${ownOpened.localPort}/health`)
      .then((r) => r.status)
      .catch(() => null);
  }
  log({ step: "C daemon port", ownOpened, ownAnswered });
  results.push({ case: "C the daemon's own port answers nothing", pass: ownAnswered === null });
  own.child.stdin.end();
  await exited(own.child);
} finally {
  for (const child of probes) if (child.exitCode === null) child.kill("SIGTERM");
  if (tunnel && tunnel.exitCode === null) tunnel.kill("SIGTERM");
  devWss?.close();
  dev?.closeAllConnections?.();
  dev?.close();
  await ssh?.dispose().catch((e) => log({ step: "ssh-dispose-failed", error: String(e) }));
  await daemon?.stop().catch((e) => log({ step: "daemon-stop-failed", error: String(e) }));
  await fleet?.dispose().catch((e) => log({ step: "fleet-dispose-failed", error: String(e) }));
  log({ results, pass: results.length > 0 && results.every((r) => r.pass) });
}
