// Card #979: the idle-fleet census. Three scratch daemons on three scratch tmux
// servers: the local one, and 2 saved machines the app reaches through its own
// SSH discovery and tunnel over the owned loopback sshd. 10 sessions, 6 agents.
// The ignored Rust test drives the app's catalog actor through 3 phases (Home,
// one session open, Home while this script flips agents and adds and removes
// sessions) and logs every request the app process counts. This script also
// counts every HTTP request on the wire to each saved machine (a counting
// proxy behind its SSH tunnel), samples each daemon's CPU, and counts its tmux spawns (a logging
// wrapper as its tmux binary). Owned scratch processes and paths only: never
// the developer's tmux server, daemon, registry, ~/.ssh or config.
//
//   node --import tsx apps/tmux-gpui/bridge/manual/native-idle-fleet.mjs \
//     ABS_GUI_TEST_BINARY ABS_REPORT_DIR
//
// IDLE_FLEET_SECS sets each phase's length (default 120).
import assert from "node:assert/strict";
import process from "node:process";
import console from "node:console";
import { Buffer } from "node:buffer";
import { spawn, execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { once } from "node:events";
import { createServer, connect } from "node:net";
import {
  mkdtempSync,
  mkdirSync,
  realpathSync,
  writeFileSync,
  readFileSync,
  existsSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { randomUUID } from "node:crypto";
import { setInterval, clearInterval, setTimeout, clearTimeout } from "node:timers";
import { createScratchFleet } from "../../../../scripts/lib/product-fixtures/scratch-fleet.ts";
import { startDaemon } from "../../../../scripts/lib/product-fixtures/daemon.ts";
import {
  clientConfiguration,
  createOwnedSshFixture,
  createMacProcessIdentity,
  ownedProcesses,
} from "../../../../scripts/lib/owned-ssh-fixture.mjs";
import { shellEscape } from "../../../../packages/daemon/src/lib/shell.ts";
import { remoteTmuxIdeCommand } from "../../../../packages/daemon/src/lib/remote-tmux-command.ts";
import { parseCputime } from "../performance/many-pane/stats.mjs";
import { stopFixtureChild } from "../fixture-child.mjs";
const execute = promisify(execFile);

const [guiBinary, reportDir] = process.argv.slice(2);
assert(
  guiBinary && isAbsolute(guiBinary) && reportDir && isAbsolute(reportDir),
  "Usage: node --import tsx native-idle-fleet.mjs ABS_GUI_TEST_BINARY ABS_REPORT_DIR",
);
assert(!existsSync(reportDir), "the report directory must be new");
mkdirSync(reportDir, { recursive: true });
const secs = Number(process.env.IDLE_FLEET_SECS ?? 120);
process.umask(0o077);
const root = mkdtempSync(join(realpathSync(tmpdir()), "idle979-"));
const env = { PATH: "/usr/bin:/bin", HOME: root, ZDOTDIR: root };
const realTmux = execFileSync("/usr/bin/which", ["tmux"], { encoding: "utf8" }).trim();
const MACHINES = [
  { name: "local", sessions: 4 },
  { name: "fleet-a", sessions: 3 },
  { name: "fleet-b", sessions: 3 },
];
const AGENTS_PER_MACHINE = 2;

/** HTTP requests on the wire to one daemon. WebSocket upgrades are noted, then piped raw. */
function countingProxy(machine, targetPort, log) {
  const sockets = new Set();
  const mask = (target) => {
    const [path, query = ""] = target.split("?");
    const masked = path
      .split("/")
      .map((s) => (s.length <= 24 && /^[a-z-]*$/u.test(s) ? s : ":"))
      .join("/");
    // Only these query keys are kept: anything else may be a credential.
    const kept = query
      .split("&")
      .filter((kv) => /^(mode|push)=/u.test(kv))
      .join("&");
    return kept ? `${masked}?${kept}` : masked;
  };
  const server = createServer((client) => {
    const upstream = connect(targetPort, "127.0.0.1");
    sockets.add(client).add(upstream);
    for (const s of [client, upstream]) {
      s.on("error", () => {
        client.destroy();
        upstream.destroy();
      });
      s.on("close", () => {
        sockets.delete(s);
        client.destroy();
        upstream.destroy();
      });
    }
    let buffer = Buffer.alloc(0),
      raw = false,
      body = 0,
      sniff = null;
    client.on("data", (chunk) => {
      upstream.write(chunk);
      if (raw) return;
      buffer = Buffer.concat([buffer, chunk]);
      while (!raw) {
        if (body > 0) {
          const n = Math.min(body, buffer.length);
          buffer = buffer.subarray(n);
          body -= n;
          if (body > 0) break;
          continue;
        }
        const end = buffer.indexOf("\r\n\r\n");
        if (end < 0) break;
        const [line, ...rest] = buffer.subarray(0, end).toString("latin1").split("\r\n");
        buffer = buffer.subarray(end + 4);
        const headers = Object.fromEntries(
          rest.map((h) => [
            h.slice(0, h.indexOf(":")).toLowerCase(),
            h.slice(h.indexOf(":") + 1).trim(),
          ]),
        );
        const [method, target = ""] = line.split(" ");
        const upgrade = Boolean(headers.upgrade) && /upgrade/iu.test(headers.connection ?? "");
        const entry = { at: Date.now(), machine, method, path: mask(target), upgrade };
        log.push(entry);
        if (upgrade) {
          raw = true;
          sniff = entry;
        } else if (headers["transfer-encoding"]) {
          raw = true;
          entry.unparsedAfter = true;
        } else body = Number(headers["content-length"] ?? 0);
      }
    });
    upstream.on("data", (chunk) => {
      client.write(chunk);
      if (sniff && sniff.status === undefined) {
        const text = chunk.toString("latin1");
        sniff.status = Number(text.split(" ")[1]);
        const grant = /\r\nx-tmux-ide-push: *([^\r\n]*)/iu.exec(text);
        sniff.pushGrant = grant ? grant[1] : null;
      }
    });
    client.on("end", () => upstream.end());
    upstream.on("end", () => client.end());
  });
  return {
    async listen() {
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      return server.address().port;
    },
    async close() {
      for (const s of sockets) s.destroy();
      if (server.listening) await new Promise((r) => server.close(r));
    },
  };
}

const allocations = [];
const proxies = [];
const wireLog = [];
const machines = [];
let sshLog,
  witness,
  timer,
  cpuTimer,
  captureFlight = null,
  captureFailed = false,
  child = null,
  phase = "witness";
const receipt = { passed: false, cleanup: false, root };
const tracker = ownedProcesses({
  identify: (pid) => witness.identify(pid),
  list: async () => {
    const { stdout } = await execute("/bin/ps", ["-axo", "pid=,ppid="], {
      env,
      timeout: 3000,
      maxBuffer: 1024 * 1024,
    });
    return stdout
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const match = /^\s*(\d+)\s+(\d+)\s*$/u.exec(line);
        assert(match);
        return { pid: Number(match[1]), ppid: Number(match[2]) };
      });
  },
});
const cpuSamples = [];
const scheduled = [];
const marks = [];
const events = [];
const spawnLines = (m) => {
  try {
    return readFileSync(m.spawnLog, "utf8").split("\n").filter(Boolean);
  } catch {
    return [];
  }
};
const stamp = (state) => `${state}:${Math.floor(Date.now() / 1000)}`;
const tmuxOf =
  (m) =>
  (...args) =>
    execFileSync(realTmux, ["-S", m.fleet.socketPath, ...args], {
      env: { ...process.env, ...m.fleet.environment },
      timeout: 5000,
    });
try {
  witness = await createMacProcessIdentity({
    parent: root,
    onAllocated: (owner) => allocations.push(owner),
  });
  timer = setInterval(() => {
    if (!captureFlight)
      captureFlight = tracker
        .capture()
        .catch(() => {
          captureFailed = true;
        })
        .finally(() => {
          captureFlight = null;
        });
  }, 200);

  phase = "fleets";
  for (const spec of MACHINES) {
    const fleet = await createScratchFleet({
      sessions: spec.sessions,
      windowsPerSession: 1,
      slug: `idle979-${spec.name.slice(-1)}`,
    });
    const m = { ...spec, fleet };
    machines.push(m);
    // Every tmux the daemon runs goes through this wrapper, which logs it.
    const wrap = join(fleet.root, "tmuxwrap");
    mkdirSync(wrap, { mode: 0o700 });
    m.spawnLog = join(fleet.root, "tmux-spawns.log");
    writeFileSync(m.spawnLog, "", { mode: 0o600 });
    writeFileSync(
      join(wrap, "tmux"),
      `#!/bin/sh\necho "$*" >> ${shellEscape(m.spawnLog)}\nexec ${shellEscape(realTmux)} "$@"\n`,
      { mode: 0o700 },
    );
    const tmux = tmuxOf(m);
    m.agents = fleet.initialPanes.slice(0, AGENTS_PER_MACHINE).map((p, i) => ({
      name: `Idle agent ${spec.name.slice(-1).toUpperCase()}${i + 1}`,
      pane: p.paneId,
      state: "working",
    }));
    for (const a of m.agents) {
      tmux("set-option", "-p", "-t", a.pane, "@agent_display_name", a.name);
      tmux("set-option", "-p", "-t", a.pane, "@agent_state", stamp(a.state));
    }
    m.tmuxPid = Number(tmux("display-message", "-p", "#{pid}").toString().trim());
    phase = `daemon-${spec.name}`;
    m.daemon = await startDaemon({
      ...fleet,
      environment: {
        ...fleet.environment,
        TMUX_IDE_TMUX_BIN: join(wrap, "tmux"),
        PATH: `${wrap}:${fleet.environment.PATH}`,
      },
    });
    for (const name of fleet.sessionNames) await m.daemon.promote(name);
    // The saved machines' wire, behind the SSH tunnel. The local daemon is not
    // proxied: its attach answer names the daemon's own port, so the app's
    // in-process counter is the local census.
    if (spec.name !== "local") {
      m.proxy = countingProxy(spec.name, m.daemon.record.port, wireLog);
      proxies.push(m.proxy);
      m.proxyPort = await m.proxy.listen();
    }
  }
  receipt.spawnWrapperUsed = machines.map((m) => [m.name, spawnLines(m).length]);
  assert(
    machines.every((m) => spawnLines(m).length > 0),
    "a daemon ran no tmux through the logging wrapper",
  );

  phase = "sshd";
  const account = (await execute("/usr/bin/id", ["-un"], { env })).stdout.trim();
  const remotes = machines.slice(1);
  for (const m of remotes) {
    const daemon = { ...m.daemon.record, port: m.proxyPort };
    m.ssh = await createOwnedSshFixture({
      parent: root,
      node: realpathSync(process.execPath),
      targetPort: m.proxyPort,
      processes: tracker,
      handshake: () => ({ version: 1, daemon }),
      onAllocated: (owner) => allocations.push(owner),
    });
  }
  // One client config with an alias per machine; no sharing, no personal config.
  const sshDir = join(root, "ssh-client");
  mkdirSync(sshDir, { mode: 0o700 });
  const config = join(sshDir, "config");
  sshLog = join(sshDir, "log");
  const ssh = `/usr/bin/ssh -F ${shellEscape(config)} -o ControlMaster=no -o ControlPath=none`;
  writeFileSync(
    config,
    remotes
      .map((m) =>
        clientConfiguration({
          root: m.ssh.root,
          account,
          port: m.ssh.port,
          alias: m.name,
          sharing: false,
          defaults: false,
        }),
      )
      .join(""),
    { mode: 0o600 },
  );
  writeFileSync(
    join(sshDir, "ssh"),
    // The fixture's sshd answers discovery only for the daemon's exact quoted
    // command, and the app sends it unquoted: discovery is sent as the fixture
    // expects. Every invocation is logged with its time.
    `#!/bin/sh\necho "$(/bin/date +%s) $*" >> ${shellEscape(sshLog)}\ncase "$*" in *remote-daemon-info*)\n  while [ "$#" -gt 0 ] && [ "$1" != "--" ]; do shift; done\n  exec ${ssh} -T -o BatchMode=yes -- "$2" ${shellEscape(remoteTmuxIdeCommand("discover"))} ;;\nesac\nexec ${ssh} "$@"\n`,
    { mode: 0o700 },
  );

  // Preflight: each alias answers discovery through the wrapper, as the app runs it.
  phase = "ssh-preflight";
  for (const m of remotes) {
    const r = await execute(
      join(sshDir, "ssh"),
      ["-T", "-o", "BatchMode=yes", "--", m.name, remoteTmuxIdeCommand("discover")],
      { env: { ...env, PATH: `${sshDir}:/usr/bin:/bin` }, timeout: 15000 },
    ).catch((error) => ({ stdout: "", stderr: String(error.stderr ?? error).slice(0, 2000) }));
    receipt[`preflight-${m.name}`] = r.stdout.includes(m.daemon.record.instanceId)
      ? "ok"
      : `failed: ${r.stderr}`;
  }
  phase = "registry";
  const local = machines[0];
  const profiles = remotes.map((m) => ({
    id: randomUUID(),
    label: `Idle ${m.name}`,
    sshTarget: m.name,
    enabled: true,
    ...(m.daemon.record.environmentId
      ? { expectedEnvironmentId: m.daemon.record.environmentId }
      : {}),
  }));
  const saved = await globalThis.fetch(`${local.daemon.baseUrl}/api/resources/saved-machines`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${local.daemon.record.authToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      expectedInstanceId: local.daemon.record.instanceId,
      registry: { version: 1, machines: profiles },
    }),
    signal: globalThis.AbortSignal.timeout(5000),
  });
  assert.equal(saved.status, 200);
  phase = "cpu";
  const pids = machines.flatMap((m) => [m.daemon.record.pid, m.tmuxPid]);
  cpuTimer = setInterval(() => {
    const at = Date.now();
    // Spawns so far, for the idle tiers' timeline.
    const spawns = Object.fromEntries(machines.map((m) => [m.name, spawnLines(m).length]));
    execute("/bin/ps", ["-o", "pid=,cputime=", "-p", pids.join(",")], { env, timeout: 3000 })
      .then(({ stdout }) => {
        const row = { at, spawns };
        for (const line of stdout.trim().split("\n")) {
          const [pid, time] = line.trim().split(/\s+/u);
          row[pid] = parseCputime(time);
        }
        cpuSamples.push(row);
      })
      .catch(() => {});
  }, 1000);

  phase = "rust";
  const loads = [];
  const agents = machines.flatMap((m) => m.agents.map((a) => ({ m, a })));
  const flipOrder = [0, 2, 4, 1, 3, 5, 0, 2, 4, 1].map((i) => agents[i]);
  // Flips every 5 s across the 6 agents, then a session added and removed on
  // the local machine and on fleet-a, relative to the events phase's start.
  const schedule = (start) => {
    const at = (ms, what, fn) =>
      scheduled.push(
        setTimeout(() => {
          try {
            const extra = fn();
            events.push({ at: Date.now(), offsetMs: Date.now() - start, ...what, ...extra });
          } catch (error) {
            events.push({ at: Date.now(), failed: String(error), ...what });
          }
        }, ms),
      );
    flipOrder.forEach(({ m, a }, i) =>
      at(5000 * (i + 1), { kind: "flip", machine: m.name, agent: a.name }, () => {
        a.state = a.state === "working" ? "blocked" : "working";
        tmuxOf(m)("set-option", "-p", "-t", a.pane, "@agent_state", stamp(a.state));
        return { state: a.state };
      }),
    );
    for (const [ms, m, kind] of [
      [60000, machines[0], "add"],
      [70000, machines[0], "remove"],
      [80000, machines[1], "add"],
      [90000, machines[1], "remove"],
    ]) {
      const session = `e2e-idle979-new-${m.name.slice(-1)}`;
      at(ms, { kind, machine: m.name, session }, () => {
        if (kind === "add") m.fleet.createSession(session);
        else m.fleet.killSession(session);
        return {};
      });
    }
  };
  mkdirSync(join(root, "app-home"), { mode: 0o700 });
  child = tracker.retain(
    spawn(
      guiBinary,
      [
        "--exact",
        "--ignored",
        "--nocapture",
        "--test-threads=1",
        "tmux_snapshot::browser::native_transport::local::idle_fleet_live_tests::idle_fleet_request_census",
      ],
      {
        env: {
          ...env,
          PATH: `${sshDir}:/usr/bin:/bin`,
          HOME: join(root, "app-home"),
          ZDOTDIR: join(root, "app-home"),
          XDG_CONFIG_HOME: join(root, "app-home", ".config"),
          TMUX_IDE_TEST_IDLE_FLEET: "owned-fleet",
          TMUX_IDE_TEST_DAEMON_RECORD: join(local.fleet.daemonInfoDir, "daemon.json"),
          TMUX_IDE_TEST_IDLE_FLEET_REPORT: join(reportDir, "rust.json"),
          TMUX_IDE_TEST_IDLE_FLEET_PROFILES: profiles.map((p) => p.id).join(","),
          TMUX_IDE_TEST_IDLE_FLEET_SESSIONS: String(MACHINES.reduce((n, m) => n + m.sessions, 0)),
          TMUX_IDE_TEST_IDLE_FLEET_AGENTS: String(agents.length),
          TMUX_IDE_TEST_IDLE_SECS: String(secs),
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    ),
  );
  let output = "";
  const secrets = machines.map((m) => m.daemon.record.authToken);
  for (const stream of [child.stdout, child.stderr])
    stream.on("data", (chunk) => {
      const text = String(chunk);
      output += text;
      for (const line of text.split("\n")) {
        const match = /^IDLE_FLEET_PHASE (\w+) (START|END) (\d+)/u.exec(line);
        if (!match) continue;
        const at = Number(match[3]);
        marks.push({
          phase: match[1],
          edge: match[2],
          at,
          spawns: Object.fromEntries(machines.map((m) => [m.name, spawnLines(m).length])),
        });
        loads.push({
          at,
          load: execFileSync("/usr/sbin/sysctl", ["-n", "vm.loadavg"], { encoding: "utf8" }).trim(),
        });
        if (match[1] === "events" && match[2] === "START") schedule(at);
      }
    });
  const deadline = setTimeout(() => child.kill("SIGTERM"), (secs * 3 + 300) * 1000);
  const [code] = await once(child, "exit");
  clearTimeout(deadline);
  let redacted = output;
  for (const s of secrets) redacted = redacted.replaceAll(s, "<redacted>");
  writeFileSync(join(reportDir, "rust.log"), redacted.slice(-1048576));
  assert.equal(code, 0, "the idle-fleet test failed; see rust.log");
  assert(output.includes("IDLE_FLEET_DONE"));
  receipt.loads = loads;
  receipt.passed = true;
} catch (error) {
  receipt.failedPhase = phase;
  receipt.error = String(error?.message ?? error).slice(0, 2000);
} finally {
  clearInterval(timer);
  clearInterval(cpuTimer);
  for (const t of scheduled) clearTimeout(t);
  try {
    receipt.sshLog = readFileSync(sshLog, "utf8").split("\n").slice(-40);
  } catch {
    receipt.sshLog = null;
  }
  receipt.discovery = machines.filter((m) => m.ssh).map((m) => [m.name, m.ssh.metrics()]);
  await captureFlight;
  const steps = {
    capture: !captureFailed,
    child: true,
    processes: true,
    files: true,
    proxies: true,
    daemons: true,
    fleets: true,
  };
  try {
    await stopFixtureChild(child);
  } catch {
    steps.child = false;
  }
  try {
    await tracker.dispose();
  } catch {
    steps.processes = false;
  }
  for (const owner of allocations.reverse()) {
    try {
      await owner.disposeFiles();
    } catch {
      steps.files = false;
    }
  }
  for (const p of proxies) {
    try {
      await p.close();
    } catch {
      steps.proxies = false;
    }
  }
  const spawnTotals = machines.map((m) => [m.name, spawnLines(m)]);
  for (const m of machines) {
    try {
      await m.daemon?.stop();
    } catch {
      steps.daemons = false;
    }
  }
  const owned = machines.flatMap((m) => [m.daemon?.record.pid, m.tmuxPid]).filter(Boolean);
  for (const m of machines) {
    try {
      await m.fleet.dispose();
    } catch {
      steps.fleets = false;
    }
  }
  // Cleanup evidence: none of this run's processes is alive, and no process
  // names one of its paths.
  const alive = owned.filter((pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  });
  const ps = execFileSync("/bin/ps", ["-axo", "pid=,command="], { encoding: "utf8" });
  const paths = [root, ...machines.map((m) => m.fleet.root)];
  const leftovers = ps
    .split("\n")
    .filter((l) => paths.some((p) => l.includes(p)) && !l.includes(" ps -axo"));
  if (alive.length === 0 && leftovers.length === 0 && steps.files) {
    try {
      execFileSync("/bin/rm", ["-rf", "--", root]);
    } catch {
      steps.root = false;
    }
  }
  receipt.cleanupSteps = steps;
  receipt.cleanupEvidence = {
    ownedPids: owned,
    alive,
    leftovers,
    rootsExist: paths.filter(existsSync),
  };
  receipt.cleanup =
    Object.values(steps).every(Boolean) && alive.length === 0 && leftovers.length === 0;
  writeFileSync(
    join(reportDir, "harness.json"),
    JSON.stringify(
      {
        receipt,
        secs,
        machines: machines.map((m) => ({
          name: m.name,
          sessions: m.sessions,
          agents: m.agents?.map((a) => a.name),
          daemonPid: m.daemon?.record.pid,
          tmuxPid: m.tmuxPid,
          productVersion: m.daemon?.record.productVersion,
        })),
        marks,
        events,
        wire: wireLog,
        cpuSamples,
        spawns: Object.fromEntries(spawnTotals.map(([n, lines]) => [n, lines.length])),
        spawnCommands: Object.fromEntries(spawnTotals.map(([n, lines]) => [n, lines])),
      },
      null,
      1,
    ),
  );
  console.log(JSON.stringify({ ...receipt, reportDir }));
  if (!receipt.passed || !receipt.cleanup) process.exitCode = 1;
}
