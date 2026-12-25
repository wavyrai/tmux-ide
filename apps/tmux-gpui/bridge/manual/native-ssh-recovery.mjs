// Real private OpenSSH, synthetic daemon HTTP: how the app's SSH connections
// fail and come back (#935, #936, #937). Runs the client's ignored `ssh_recovery_live`
// tests, one process each. Never touches ~/.ssh, a personal daemon or tmux.
//
//   node --import tsx apps/tmux-gpui/bridge/manual/native-ssh-recovery.mjs \
//     ABS_CLIENT_TEST_BINARY
import assert from "node:assert/strict";
import process from "node:process";
import console from "node:console";
import { execFile, execFileSync, spawn } from "node:child_process";
import { createServer } from "node:http";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import { clearInterval, setInterval } from "node:timers";
import { promisify } from "node:util";
import {
  clientConfiguration,
  createMacProcessIdentity,
  createOwnedSshFixture,
  ownedProcesses,
} from "../../../../scripts/lib/owned-ssh-fixture.mjs";

const [binary] = process.argv.slice(2);
assert(binary && isAbsolute(binary), "Usage: native-ssh-recovery.mjs ABS_CLIENT_TEST_BINARY");
const execute = promisify(execFile);
process.umask(0o077);
const root = mkdtempSync(join(realpathSync(tmpdir()), "sshrec-"));
const env = { PATH: "/usr/bin:/bin", HOME: root, ZDOTDIR: root };
const allocations = [];
let witness, timer, flight;
const tracker = ownedProcesses({
  identify: (pid) => witness.identify(pid),
  list: async () =>
    execFileSync("/bin/ps", ["-axo", "pid=,ppid="], { encoding: "utf8" })
      .trim()
      .split("\n")
      .map((line) => {
        const [pid, ppid] = line.trim().split(/\s+/u).map(Number);
        return { pid, ppid };
      }),
});
const daemon = {
  pid: process.pid,
  port: 0,
  protocolVersion: 4,
  productVersion: "2.9.32",
  instanceId: randomUUID(),
  startedAt: new Date().toISOString(),
  bindHostname: "127.0.0.1",
  authToken: randomBytes(32).toString("base64url"),
};
const server = createServer((request, response) => {
  if (request.url === "/identity") {
    const identity = { ...daemon };
    delete identity.authToken;
    response.end(JSON.stringify({ ok: true, ...identity }));
  } else if (
    request.url === "/api/v2/capabilities" &&
    request.headers.authorization === `Bearer ${daemon.authToken}`
  ) {
    response.end("{}");
  } else {
    response.writeHead(request.headers.authorization === `Bearer ${daemon.authToken}` ? 404 : 403);
    response.end();
  }
});
let failed = true;
let stopped = false;
let serviceHome;
try {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  daemon.port = server.address().port;
  const onAllocated = (owner) => allocations.push(owner);
  witness = await createMacProcessIdentity({ parent: root, onAllocated });
  timer = setInterval(() => {
    flight ??= tracker
      .capture()
      .catch(() => {})
      .finally(() => (flight = undefined));
  }, 100);
  const fixture = await createOwnedSshFixture({
    parent: root,
    node: realpathSync(process.execPath),
    targetPort: daemon.port,
    processes: tracker,
    logTail: true,
    handshake: () =>
      stopped ? { version: 1, error: { code: "daemon-missing" } } : { version: 1, daemon },
    onAllocated,
  });
  // The service's log, with the daemon's token in it.
  serviceHome = join(fixture.root, "home/.tmux-ide");
  mkdirSync(serviceHome);
  writeFileSync(
    join(serviceHome, "service.stderr.log"),
    [
      { level: "warn", msg: `accepted ${daemon.authToken}`, cookie: "a field" },
      { level: "error", msg: "stop missed the signal deadline; exiting anyway" },
    ]
      .map((line) =>
        JSON.stringify({ ts: "2026-10-25T02:03:04.567Z", component: "daemon-lifecycle", ...line }),
      )
      .concat("Error: some other text", "")
      .join("\n"),
  );
  // A key the server does not know, and a host key ssh does not expect.
  const extra = join(root, "extra");
  mkdirSync(extra);
  for (const name of ["other-client", "other-host"])
    await execute("/usr/bin/ssh-keygen", ["-qt", "ed25519", "-N", "", "-f", join(extra, name)], {
      env,
    });
  const otherHosts = join(extra, "known_hosts");
  writeFileSync(
    otherHosts,
    `[127.0.0.1]:${fixture.port} ${readFileSync(join(extra, "other-host.pub"), "utf8")}`,
  );
  const alias = (name, options = {}) =>
    clientConfiguration({
      root: fixture.root,
      account: fixture.account,
      port: fixture.port,
      alias: name,
      sharing: false,
      defaults: false,
      ...options,
    });
  const config = join(extra, "config");
  const names = [
    alias("target"),
    alias("same-machine"),
    alias("moved"),
    alias("wrong-key", { identity: join(extra, "other-client") }),
    alias("wrong-host", { known: otherHosts }),
  ].join("");
  const bin = join(extra, "bin");
  mkdirSync(bin);
  const log = join(extra, "ssh.log");
  writeFileSync(
    join(bin, "ssh"),
    `#!/bin/sh\nkind=command\nfor a in "$@"; do case "$a" in -N) kind=forward;; -G) kind=resolve;; esac; done\necho "$$ $kind" >> '${log}'\nexec /usr/bin/ssh -F '${config}' "$@"\n`,
    { mode: 0o700 },
  );
  const last = (name) => ["a_dead_daemon", "a_refused_key"].findIndex((it) => name.includes(it));
  const tests = (await execute(binary, ["--list", "--ignored", "ssh_recovery_live"])).stdout
    .split("\n")
    .filter((line) => line.endsWith(": test"))
    .map((line) => line.slice(0, -": test".length))
    // sshd turns an address away for a while after a few refused sign-ins.
    .sort((a, b) => last(a) - last(b));
  assert(tests.length > 0, "the test binary has no ssh_recovery_live tests");
  for (const test of tests.filter((name) => name.includes(process.env.ONLY ?? ""))) {
    writeFileSync(log, "");
    writeFileSync(config, names); // A test may edit it.
    stopped = test.endsWith("a_stopped_daemon_shows_the_end_of_its_log");
    // Late, for the daemon dies and its record stays.
    if (test.endsWith("a_dead_daemon_with_a_record_shows_both_sides")) server.close();
    const child = spawn(binary, ["--ignored", "--exact", test, "--nocapture"], {
      stdio: "inherit",
      env: {
        ...env,
        PATH: `${bin}:${env.PATH}`,
        TMUX_IDE_TEST_OWNED_SSH: "private-fixture",
        TMUX_IDE_TEST_SSH_LOG: log,
        TMUX_IDE_TEST_SSH_CONFIG: config,
        TMUX_IDE_TEST_TOKEN: daemon.authToken,
      },
    });
    tracker.retain(child);
    const [code] = await once(child, "exit");
    assert.equal(code, 0, `${test} failed`);
  }
  console.log(JSON.stringify({ passed: tests }));
  failed = false;
} finally {
  clearInterval(timer);
  await flight;
  await tracker.dispose();
  // The fixture removes only files it made.
  if (serviceHome) rmSync(serviceHome, { recursive: true, force: true });
  for (const allocation of allocations.reverse()) await allocation.disposeFiles();
  server.close();
  rmSync(root, { recursive: true, force: true });
  if (failed) process.exitCode = 1;
}
