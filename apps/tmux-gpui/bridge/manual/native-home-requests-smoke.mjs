// Card #703: daemon requests before Home and while Home sits idle, under the
// ignored Rust Home test (SMOKE_TEST names another, such as Session → Home;
// SMOKE_NO_TMUX=1 or =leftover stops the scratch tmux server before the daemon
// starts). Owned scratch tmux server (behind the tests' tmux guard) and daemon
// only; never the developer's.
import assert from "node:assert/strict";
import process from "node:process";
import console from "node:console";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { appendFileSync, existsSync, rmSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { createScratchFleet } from "../../../../scripts/lib/product-fixtures/scratch-fleet.ts";
import { startDaemon } from "../../../../scripts/lib/product-fixtures/daemon.ts";
import { stopFixtureChild } from "../fixture-child.mjs";
const { AbortSignal } = globalThis;

const [guiTestBinary] = process.argv.slice(2);
assert(
  guiTestBinary && isAbsolute(guiTestBinary),
  "Usage: node --import tsx native-home-requests-smoke.mjs ABS_GUI_TEST_BINARY",
);
// The daemon looks for a named socket in the user's own tmux folder, not in the
// guard's, and with a socket path it doesn't start without a server.
assert(!process.env.SMOKE_NO_TMUX, "SMOKE_NO_TMUX can't run on a private socket before #1091");
const fleet = await createScratchFleet({
  sessions: Number(process.env.SMOKE_SESSIONS ?? 3),
  windowsPerSession: 1,
  slug: "home-requests",
  namedSocket: true,
});
let daemon, child;
try {
  // #1081: a daemon that starts on a Mac without a tmux server. Its socket
  // file goes too, unless "leftover" asks for a server that crashed (#1084).
  if (process.env.SMOKE_NO_TMUX) {
    const tmux = (...args) =>
      execFileSync(fleet.environment.TMUX_IDE_TMUX_BIN, ["-S", fleet.socketPath, ...args], {
        encoding: "utf8",
      });
    if (process.env.SMOKE_NO_TMUX === "leftover") {
      const pid = Number(tmux("display-message", "-p", "#{pid}"));
      assert(pid > 1);
      process.kill(pid, "SIGKILL");
      assert(existsSync(fleet.socketPath));
    } else {
      tmux("kill-server");
      rmSync(fleet.socketPath, { force: true });
    }
  }
  // SMOKE_CLI: a released daemon's own bin/cli.js, for an app that is newer.
  const cliPath = process.env.SMOKE_CLI;
  daemon = await startDaemon(fleet, cliPath ? { cliPath } : {});
  child = spawn(
    guiTestBinary,
    [
      "--ignored",
      "--nocapture",
      "--test-threads=1",
      process.env.SMOKE_TEST ?? "home_loads_with_few_requests_and_stays_quiet_when_idle",
    ],
    {
      env: {
        ...process.env,
        ...fleet.environment,
        TMUX_IDE_TEST_TMUX_SOCKET: fleet.socketPath,
        TMUX_IDE_TEST_DAEMON_RECORD: join(fleet.daemonInfoDir, "daemon.json"),
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let output = "";
  for (const stream of [child.stdout, child.stderr])
    stream.on("data", (chunk) => {
      output = (output + chunk).slice(-262144);
      if (process.env.SMOKE_TRANSCRIPT) appendFileSync(process.env.SMOKE_TRANSCRIPT, chunk);
    });
  const [code, signal] = await once(child, "close", { signal: AbortSignal.timeout(180000) });
  const line = output.split("\n").find((l) => l.startsWith("HOME_LIVE "));
  console.log(line ? JSON.stringify(JSON.parse(line.slice(10)), null, 1) : output.slice(-4000));
  assert.equal(signal, null);
  assert.equal(code, 0, output.replaceAll(daemon.record.authToken, "[redacted]"));
} finally {
  try {
    await stopFixtureChild(child);
  } finally {
    try {
      await daemon?.stop();
    } finally {
      await fleet.dispose();
    }
  }
}
