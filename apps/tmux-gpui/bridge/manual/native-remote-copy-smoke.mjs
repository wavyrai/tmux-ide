// Remote copy (OSC 52) on this Mac's real pasteboard. Everything is owned by
// the run: a private tmux server (-S under /tmp/tmi-e2e-*), a private daemon
// (scratch TMUX_IDE_* dirs), a private loopback sshd (owned SSH fixture, never
// ~/.ssh) and the app's own tunnel through it. A read-only pane stream stands in
// for the window that shows the pane. The app side is the remote_copy_live
// example: the app's bridge lane, its copy policy and its pasteboard write on
// gpui's macOS platform. The pasteboard must hold plain text; it is restored.
//
//   cargo build -p tmux-ide-gpui --features integration-test --example remote_copy_live
//   node --import tsx apps/tmux-gpui/bridge/manual/native-remote-copy-smoke.mjs \
//     --repo $PWD --cli <daemon bundle> --probe <target>/debug/examples/remote_copy_live \
//     --expect live            # a daemon with the bridge (2.9.29 or later)
//     --expect unsupported     # an older daemon: the app opens no lane
import { spawn, execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createInterface } from "node:readline";
import { createServer, connect } from "node:net";
import { mkdirSync, writeFileSync } from "node:fs";
process.umask(0o077);

const args = Object.fromEntries(
  process.argv.slice(2).reduce((pairs, value, i, all) => {
    if (i % 2 === 0) pairs.push([value.replace(/^--/, ""), all[i + 1]]);
    return pairs;
  }, []),
);
for (const key of ["repo", "cli", "probe", "expect"]) if (!args[key]) throw Error(`--${key}`);
for (const key of Object.keys(process.env))
  if (
    key.startsWith("TMUX_IDE_") ||
    ["TMUX", "TMUX_PANE", "TMUX_TMPDIR", "NODE_OPTIONS", "NODE_PATH"].includes(key)
  )
    delete process.env[key];

const log = (value) => console.log(JSON.stringify({ at: new Date().toISOString(), ...value }));
const pbpaste = () => execFileSync("/usr/bin/pbpaste", { encoding: "utf8" });
const pbcopy = (text) => execFileSync("/usr/bin/pbcopy", { input: text });
const types = () =>
  execFileSync("/usr/bin/osascript", ["-e", "clipboard info"], { encoding: "utf8" });

// The pasteboard must hold plain text only, so pbcopy restores it exactly.
const before = types();
if (!/^(«class utf8»|«class ut16»|string|Unicode text|, |\d+|\s)*$/u.test(before))
  throw Error(`pasteboard holds non-text types; refusing: ${before.replace(/\d+/g, "#")}`);
const saved = pbpaste();
log({ step: "saved-pasteboard", bytes: Buffer.byteLength(saved) });

const load = (file) => import(pathToFileURL(join(args.repo, file)).href);
const { createScratchFleet } = await load("scripts/lib/product-fixtures/scratch-fleet.ts");
const { startDaemon } = await load("scripts/lib/product-fixtures/daemon.ts");
const { createNativeGuiSsh } = await load("apps/tmux-gpui/scripts/native-gui-ssh-fixture.mjs");
const { openPaneStreamRuntimeClient } = await load(
  "packages/daemon-client/src/pane-stream-client.ts",
);
const { createOpenTuiPaneStreamSocket } = await load(
  "packages/daemon/src/tui/mirror/open-tui-pane-stream-socket.ts",
);
const { PANE_STREAM_PROTOCOL_VERSION } = await load("packages/contracts/src/index.ts");

let fleet, daemon, ssh, probe, tunnel, viewer;
const results = [];
try {
  fleet = await createScratchFleet({ sessions: 1, slug: "rcopy", windowsPerSession: 1 });
  log({ step: "fleet", socket: fleet.socketPath, panes: fleet.initialPanes.map((p) => p.paneId) });
  daemon = await startDaemon(fleet, { cliPath: args.cli });
  log({ step: "daemon", productVersion: daemon.record.productVersion, port: daemon.record.port });
  const env = { ...process.env, ...fleet.environment };
  const tmuxAt = (...argv) =>
    execFileSync(fleet.environment.TMUX_IDE_TMUX_BIN, ["-S", fleet.socketPath, ...argv], {
      env,
    }).toString();
  const tmuxPane = fleet.initialPanes[0].paneId;
  // The window's session is the tmux session (as the app's catalog names it);
  // the workspace name it streams with is another name for it.
  const session = fleet.sessionNames[0];
  const workspace = await daemon.promote(session);
  const semanticPane = tmuxAt(
    "show-options",
    "-p",
    "-v",
    "-t",
    tmuxPane,
    "@tmux_ide_pane_id",
  ).trim();
  // The window that shows the pane: a read-only pane stream, as the app opens.
  const faults = [];
  viewer = await openPaneStreamRuntimeClient({
    baseUrl: daemon.baseUrl,
    ownerToken: daemon.record.authToken,
    daemonInstanceId: daemon.record.instanceId,
    origin: "tmux-ide://opentui",
    hostClientId: "remote-copy-e2e:viewer",
    requestId: randomUUID(),
    requestInitialInputAuthority: false,
    stream: {
      protocolVersion: PANE_STREAM_PROTOCOL_VERSION,
      workspaceName: workspace,
      panes: [semanticPane],
      viewerMode: "read-only",
      terminalDelivery: {
        protocolVersions: [1],
        encodings: ["semantic-v1"],
        richPlacements: false,
      },
    },
    createSocket: createOpenTuiPaneStreamSocket,
    onNegotiated: () => undefined,
    onTerminalDelivery: () => undefined,
    onFault: (e) => faults.push(String(e)),
  });
  log({ step: "viewer", workspace, session, semanticPane, tmuxPane });
  ssh = await createNativeGuiSsh({ repo: args.repo, fleet, daemon, env });
  log({ step: "sshd", target: ssh.host.sshTarget });

  // The app's tunnel (tmux_ssh::tunnel_command) through the private sshd; the
  // probe reads a private daemon.json whose port is the tunnel's local end.
  const localPort = await new Promise((resolve) => {
    const server = createServer().listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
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
  const record = join(fleet.root, "tunnel-record");
  mkdirSync(record, { mode: 0o700 });
  const recordPath = join(record, "daemon.json");
  writeFileSync(recordPath, JSON.stringify({ ...daemon.record, port: localPort }), {
    mode: 0o600,
    flag: "wx",
  });
  log({ step: "tunnel", localPort, daemonPort: daemon.record.port, sshPid: tunnel.pid });

  probe = spawn(args.probe, [], {
    env: { ...ssh.environment, TMUX_IDE_REMOTE_COPY_PROBE_RECORD: recordPath },
    stdio: ["pipe", "pipe", "inherit"],
  });
  const lines = [];
  let wake = () => {};
  createInterface({ input: probe.stdout }).on("line", (line) => {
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

  const first = await next(40_000);
  log({ step: "probe", event: first });
  if (args.expect === "unsupported") {
    results.push({
      case: "2.9.28 daemon: no lane",
      pass: first.type === "error" && /Unsupported/.test(first.error),
    });
  } else {
    if (first.type !== "lane-live") throw Error("lane not live");
    const pane = semanticPane;
    const tmux = (...argv) => tmuxAt(...argv.map((a) => (a === pane ? tmuxPane : a)));
    const copyIn = (payload) => {
      tmux("send-keys", "-t", pane, "-l", `printf '\\033]52;c;%s\\007' '${payload}'`);
      const start = performance.now();
      tmux("send-keys", "-t", pane, "Enter");
      return start;
    };
    const b64 = (text) => Buffer.from(text, "utf8").toString("base64");

    // A: the user typed into the focused pane, then a program copied.
    const textA = `remote copy e2e ${randomBytes(4).toString("hex")} ✓ ü`;
    probe.stdin.write(`typed ${session} ${pane}\n`);
    let start = copyIn(b64(textA));
    let event = await next(20_000);
    const ms = +(performance.now() - start).toFixed(1);
    const gotA = pbpaste();
    log({ step: "A typed", event, enterToWrittenMs: ms, pbpasteMatches: gotA === textA });
    results.push({
      case: "A typed+focused: on the pasteboard",
      pass: event.type === "written" && gotA === textA,
    });

    // B: no typing: the pane offers it, the pasteboard keeps A.
    const textB = `not silent ${randomBytes(4).toString("hex")}`;
    // Typing counts for 2 s; let A's input age out first.
    await new Promise((r) => setTimeout(r, 2500));
    probe.stdin.write(`idle ${session} ${pane}\n`);
    copyIn(b64(textB));
    event = await next(20_000);
    const gotB = pbpaste();
    log({ step: "B idle", event, pasteboardStillA: gotB === textA });
    results.push({
      case: "B no typing: offer, pasteboard unchanged",
      pass:
        event.type === "not-written" && event.offer === Buffer.byteLength(textB) && gotB === textA,
    });

    // C: a read query gets no copy and no answer; the pasteboard keeps A.
    probe.stdin.write(`typed ${session} ${pane}\n`);
    copyIn("?");
    event = await next(25_000);
    const gotC = pbpaste();
    log({ step: "C query", event, pasteboardStillA: gotC === textA });
    results.push({
      case: "C read query: nothing reported",
      pass: event.type === "no-copy" && gotC === textA,
    });

    // D: over 1 MiB: refused, the pasteboard keeps A.
    probe.stdin.write(`typed ${session} ${pane}\n`);
    tmux(
      "send-keys",
      "-t",
      pane,
      "-l",
      `head -c 1100000 /dev/zero | tr '\\0' x | base64 | tr -d '\\n' > big.b64; printf '\\033]52;c;%s\\007' "$(cat big.b64)"; rm big.b64`,
    );
    tmux("send-keys", "-t", pane, "Enter");
    event = await next(25_000);
    const gotD = pbpaste();
    log({ step: "D too large", event, pasteboardStillA: gotD === textA });
    results.push({
      case: "D 1.1 MB: refused, pasteboard unchanged",
      pass: event.type === "not-written" && /too large/.test(event.note ?? "") && gotD === textA,
    });

    // E: the window shows another session; the same pane id there is another
    // pane. A typed copy from this one is neither written nor offered.
    await new Promise((r) => setTimeout(r, 300));
    const textE = `other session ${randomBytes(4).toString("hex")}`;
    probe.stdin.write(`typed another-session ${pane}\n`);
    copyIn(b64(textE));
    event = await next(20_000);
    const gotE = pbpaste();
    log({ step: "E other session", event, pasteboardStillA: gotE === textA });
    results.push({
      case: "E another session's pane id: dropped",
      pass:
        event.type === "not-written" &&
        event.offer === null &&
        event.note === null &&
        gotE === textA,
    });
  }
  probe.stdin.end();
  await new Promise((resolve) =>
    probe.exitCode !== null ? resolve() : probe.once("exit", resolve),
  );
  log({ step: "probe-exit", code: probe.exitCode });
} finally {
  if (probe && probe.exitCode === null) probe.kill("SIGTERM");
  if (tunnel && tunnel.exitCode === null) tunnel.kill("SIGTERM");
  try {
    viewer?.close?.();
  } catch {}
  await ssh?.dispose().catch((e) => log({ step: "ssh-dispose-failed", error: String(e) }));
  await daemon?.stop().catch((e) => log({ step: "daemon-stop-failed", error: String(e) }));
  await fleet?.dispose().catch((e) => log({ step: "fleet-dispose-failed", error: String(e) }));
  pbcopy(saved);
  const restored = pbpaste() === saved;
  log({
    step: "restored-pasteboard",
    restored,
    typesAfter: types().replace(/\d+/g, "#") === before.replace(/\d+/g, "#"),
  });
  log({ results, pass: results.length > 0 && results.every((r) => r.pass) && restored });
}
