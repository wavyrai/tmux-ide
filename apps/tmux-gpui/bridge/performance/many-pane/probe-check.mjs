// Live check for the many-pane Rust probe (#974). Node 24 from the repository root:
//   node --import tsx apps/tmux-gpui/bridge/performance/many-pane/probe-check.mjs <many_pane_probe>
// Everything is private: a scratch tmux server on its own -S socket and a
// scratch daemon with its own HOME. One session, one window, four panes: the
// target runs `cat`, one prints a steady stream, two sit idle.
/* global process, setTimeout, fetch, URL, console */
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { isAbsolute } from "node:path";
import { createInterface } from "node:readline";
import { createScratchFleet } from "../../../../../scripts/lib/product-fixtures/scratch-fleet.ts";
import { privateTmuxSocket } from "../../../../../scripts/lib/private-tmux-socket.mjs";
import { startDaemon } from "../../../../../scripts/lib/product-fixtures/daemon.ts";

const [binary] = process.argv.slice(2);
if (!binary || !isAbsolute(binary) || !existsSync(binary))
  throw Error("usage: probe-check.mjs <absolute path to many_pane_probe>");
for (const key of Object.keys(process.env))
  if (
    key.startsWith("TMUX_IDE_") ||
    ["TMUX", "TMUX_PANE", "TMUX_TMPDIR", "NODE_OPTIONS", "NODE_PATH"].includes(key)
  )
    delete process.env[key];

const SAMPLES = 10;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const fleet = await createScratchFleet({ sessions: 1, windowsPerSession: 1, slug: "many-pane" });
privateTmuxSocket(fleet.socketPath);
const tmux = (...argv) =>
  execFileSync(fleet.environment.TMUX_IDE_TMUX_BIN, ["-S", fleet.socketPath, ...argv], {
    encoding: "utf8",
    env: { ...process.env, ...fleet.environment },
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
const session = fleet.sessionNames[0];
const split = (command) =>
  tmux("split-window", "-d", "-t", `=${session}:=one`, "-P", "-F", "#{pane_id}", command);
const line = "x".repeat(80);
const runtime = {
  idle: fleet.initialPanes[0].paneId,
  target: split("exec cat"),
  chatty: split(`exec sh -c 'while :; do echo ${line}; sleep 0.01; done'`),
  idle2: split("exec sh -i"),
};
tmux("select-layout", "-t", `=${session}:=one`, "tiled");

let daemon, child, ownerToken;
const out = [];
let exitCode;
let stderr = "";
let typed = 0;
let chattyHistory;
try {
  daemon = await startDaemon(fleet);
  ownerToken = daemon.record.authToken;
  const workspace = await daemon.promote(session);
  const get = async (path) => {
    const response = await fetch(new URL(path, daemon.baseUrl + "/"), {
      headers: { Authorization: `Bearer ${ownerToken}` },
    });
    assert.equal(response.status, 200, path);
    return response.json();
  };
  const { servers } = await get("api/v1/tmux-servers");
  const server = servers.find((s) => s.state === "online");
  assert(server, "no online tmux server");
  const { sessions } = await get(
    `api/v1/tmux-servers/${server.serverId}/${server.generation}/sessions?version=3`,
  );
  const live = sessions.find((s) => s.sessionName === session);
  assert(live, "session missing from the daemon's list");
  assert.equal(live.workspaceName, workspace);
  const semantic = {};
  for (let attempt = 0; attempt < 75; attempt += 1) {
    for (const [role, id] of Object.entries(runtime))
      semantic[role] = tmux("show-options", "-p", "-v", "-t", id, "@tmux_ide_pane_id");
    if (Object.values(semantic).every(Boolean)) break;
    await wait(200);
  }
  assert(semantic.target, "target pane has no semantic id");

  child = spawn(binary, [], { stdio: ["pipe", "pipe", "pipe"] });
  const exited = new Promise((r) => child.once("exit", (code) => r(code)));
  child.stderr.on("data", (d) => (stderr = (stderr + d).slice(-4096)));
  const waiters = [];
  createInterface({ input: child.stdout }).on("line", (text) => {
    const value = JSON.parse(text);
    out.push({ text, value });
    for (const w of waiters.splice(0)) w();
  });
  const until = async (predicate, ms, what) => {
    const deadline = Date.now() + ms;
    while (!predicate()) {
      if (Date.now() > deadline) throw Error(`timed out waiting for ${what}`);
      if (out.some((o) => o.value.type === "closed"))
        throw Error(`probe closed: ${JSON.stringify(out.at(-1).value)}`);
      await Promise.race([new Promise((r) => waiters.push(r)), wait(100)]);
    }
  };
  const send = (value) => child.stdin.write(JSON.stringify(value) + "\n");
  send({
    daemonRecordPath: `${fleet.daemonInfoDir}/daemon.json`,
    serverId: server.serverId,
    generation: server.generation,
    liveSessionId: live.liveSessionId,
    workspaceName: workspace,
    targetPane: semantic.target,
    markerPrefix: "MPP",
  });
  await until(() => out.some((o) => o.value.type === "ready"), 60_000, "ready");
  send({ type: "echo", samples: SAMPLES, intervalMs: 200, timeoutMs: 3000 });
  const echoes = () => out.filter((o) => o.value.type.startsWith("echo"));
  await until(() => echoes().length === SAMPLES, SAMPLES * 4000, "echo samples");
  send({ type: "stop" });
  child.stdin.end();
  exitCode = await exited;
  await until(() => out.some((o) => o.value.type === "done"), 2000, "done");
  // The work happened in tmux itself: every marker is in the target pane, and
  // the chatty pane really scrolled meanwhile.
  const text = tmux("capture-pane", "-p", "-J", "-S", "-", "-t", runtime.target);
  for (let serial = 1; serial <= SAMPLES; serial += 1)
    if (new RegExp(`^MPP${serial}$`, "m").test(text)) typed += 1;
  chattyHistory = Number(tmux("display-message", "-p", "-t", runtime.chatty, "#{history_size}"));
} finally {
  if (child && child.exitCode === null) child.kill();
  const daemonPid = daemon?.record.pid;
  await daemon?.stop().catch(() => undefined);
  await fleet.dispose();
  const alive = (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  let tmuxGone = true;
  try {
    tmux("has-session");
    tmuxGone = false;
  } catch {
    // No server on the scratch socket: the expected outcome.
  }
  console.log(
    JSON.stringify({ cleanup: { daemonStopped: !daemonPid || !alive(daemonPid), tmuxGone } }),
  );
}

for (const { text } of out) {
  assert(!text.includes(ownerToken), "probe printed the owner token");
  console.log(text);
}
const ready = out.find((o) => o.value.type === "ready").value;
const ok = out.filter((o) => o.value.type === "echo").map((o) => o.value.latencyMs);
const sorted = [...ok].sort((a, b) => a - b);
const pick = (q) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))];
const summary = {
  passed:
    exitCode === 0 &&
    ok.length === SAMPLES &&
    ready.panes === 4 &&
    typed === SAMPLES &&
    chattyHistory > 0,
  markersInTmux: typed,
  chattyHistoryLines: chattyHistory,
  exitCode,
  panes: ready.panes,
  openMs: ready.openMs,
  echoOk: ok.length,
  echoTimeouts: out.filter((o) => o.value.type === "echo-timeout").length,
  latencyMs: { min: sorted[0], p50: pick(0.5), p90: pick(0.9), max: sorted.at(-1) },
  probeStderr: stderr.trim().split("\n"),
};
console.log(JSON.stringify(summary));
process.exit(summary.passed ? 0 : 1);
