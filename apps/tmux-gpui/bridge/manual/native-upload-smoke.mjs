// Uploads (#900) over a real SSH route. Everything is owned by the run: a
// private tmux server, a private daemon (scratch TMUX_IDE_* dirs and HOME), a
// private loopback sshd (owned SSH fixture, never ~/.ssh) and the app's own
// tunnel through it. The app side is the upload_probe example, which reads a
// private daemon.json whose port is the tunnel's local end and uploads exactly
// as the app does. The "remote" is this Mac, so the stored file is checked in
// place. (The probe also takes an SSH target, TMUX_IDE_UPLOAD_PROBE_TARGET, for
// a real machine; the owned fixture's discovery expects another command form.)
//
//   cargo build -p herdr-client --example upload_probe
//   node --import tsx apps/tmux-gpui/bridge/manual/native-upload-smoke.mjs \
//     --repo $PWD --probe <target>/debug/examples/upload_probe
import { spawn } from "node:child_process";
import { createServer, connect } from "node:net";
import { createHash, randomBytes } from "node:crypto";
import { basename, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { deflateSync } from "node:zlib";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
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

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

/** A valid 16x16 RGB PNG of random pixels. */
function png() {
  const table = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (bytes) => {
    let c = 0xffffffff;
    for (const b of bytes) c = table[(c ^ b) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc(body), body.length + 4);
    return out;
  };
  const size = 16;
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header.set([8, 2, 0, 0, 0], 8);
  const rows = Buffer.concat(
    Array.from({ length: size }, () => Buffer.concat([Buffer.from([0]), randomBytes(size * 3)])),
  );
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(rows)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

/** Runs the probe once on `file`; resolves with its JSON line. */
function upload(env, recordPath, file, extension) {
  return new Promise((resolve, reject) => {
    const child = spawn(args.probe, [], {
      env: {
        ...env,
        TMUX_IDE_UPLOAD_PROBE_RECORD: recordPath,
        TMUX_IDE_UPLOAD_PROBE_FILE: file,
        ...(extension ? { TMUX_IDE_UPLOAD_PROBE_EXTENSION: extension } : {}),
      },
      stdio: ["ignore", "pipe", "inherit"],
    });
    let out = "";
    const timer = setTimeout(() => (child.kill("SIGTERM"), reject(Error("probe silent"))), 60_000);
    child.stdout.on("data", (data) => (out += data));
    child.on("exit", () => {
      clearTimeout(timer);
      try {
        resolve(JSON.parse(out.trim().split("\n").at(-1)));
      } catch {
        reject(Error(`probe printed no JSON: ${out.slice(0, 200)}`));
      }
    });
  });
}

/** What the "remote" holds at `path`: inside this run's scratch root, private. */
function stored(root, path, bytes) {
  if (typeof path !== "string" || !existsSync(path)) return { exists: false };
  const real = realpathSync(path);
  const file = statSync(real);
  const dir = statSync(dirname(real));
  return {
    exists: true,
    scratch: real.startsWith(`${realpathSync(root)}/`),
    inUploads: basename(dirname(real)) === "uploads",
    same: sha256(readFileSync(real)) === sha256(bytes),
    fileMode: (file.mode & 0o777).toString(8),
    dirMode: (dir.mode & 0o777).toString(8),
  };
}

let fleet, daemon, ssh, tunnel;
const results = [];
try {
  fleet = await createScratchFleet({ sessions: 1, slug: "upld", windowsPerSession: 1 });
  daemon = await startDaemon(fleet, {});
  log({ step: "daemon", productVersion: daemon.record.productVersion, port: daemon.record.port });
  const env = { ...process.env, ...fleet.environment };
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
  const recordDir = join(fleet.root, "tunnel-record");
  mkdirSync(recordDir, { mode: 0o700 });
  const recordPath = join(recordDir, "daemon.json");
  writeFileSync(recordPath, JSON.stringify({ ...daemon.record, port: localPort }), {
    mode: 0o600,
    flag: "wx",
  });
  log({ step: "tunnel", localPort, daemonPort: daemon.record.port, sshPid: tunnel.pid });
  const scratch = join(fleet.root, "upload-inputs");
  mkdirSync(scratch, { mode: 0o700 });

  const cases = [
    { name: "A a pasted screenshot (PNG)", bytes: png(), file: "shot.png", ext: undefined },
    {
      name: "B a dropped text file (.md)",
      bytes: Buffer.from(`# notes ${randomBytes(6).toString("hex")}\n`),
      file: "notes.md",
      ext: "md",
    },
  ];
  for (const { name, bytes, file, ext } of cases) {
    const path = join(scratch, file);
    writeFileSync(path, bytes, { mode: 0o600, flag: "wx" });
    const answer = await upload(ssh.environment, recordPath, path, ext);
    const held = stored(fleet.root, answer.path, bytes);
    log({ step: name, answer, held });
    const want = ext ? `${sha256(bytes)}.${ext}` : `${sha256(bytes)}.png`;
    results.push({
      case: `${name}: stored intact under the daemon's uploads, 0600 in a 0700 dir`,
      pass:
        answer.type === "uploaded" &&
        answer.id === sha256(bytes) &&
        answer.bytes === bytes.length &&
        answer.mime === (ext ? "application/octet-stream" : "image/png") &&
        basename(answer.path) === want &&
        held.exists &&
        held.scratch &&
        held.inUploads &&
        held.same &&
        held.fileMode === "600" &&
        held.dirMode === "700",
    });
  }

  // C: over the app's cap: refused before anything is sent.
  const big = join(scratch, "big.bin");
  writeFileSync(big, Buffer.alloc((32 << 20) + 1, 7), { mode: 0o600, flag: "wx" });
  const refused = await upload(ssh.environment, recordPath, big, "bin");
  log({ step: "C over the cap", refused });
  results.push({
    case: "C a file over 32 MiB is refused as too large",
    pass: refused.type === "error" && refused.kind === "too-large",
  });

  // D: the daemon itself refuses a body over its cap (413), whatever a client checks.
  const status = await fetch(new URL("/api/v2/uploads", daemon.baseUrl), {
    method: "POST",
    headers: {
      Authorization: `Bearer ${daemon.record.authToken}`,
      "Content-Type": "application/octet-stream",
    },
    body: Buffer.alloc((32 << 20) + 1, 7),
  })
    .then((r) => r.status)
    .catch((e) => `failed: ${e.message}`);
  log({ step: "D daemon cap", status });
  results.push({ case: "D the daemon answers 413 over its cap", pass: status === 413 });
  ssh.check();
} finally {
  if (tunnel && tunnel.exitCode === null) tunnel.kill("SIGTERM");
  await ssh?.dispose().catch((e) => log({ step: "ssh-dispose-failed", error: String(e) }));
  await daemon?.stop().catch((e) => log({ step: "daemon-stop-failed", error: String(e) }));
  await fleet?.dispose().catch((e) => log({ step: "fleet-dispose-failed", error: String(e) }));
  log({ results, pass: results.length > 0 && results.every((r) => r.pass) });
}
