import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";
import { privateTmuxSocket } from "./private-tmux-socket.mjs";
import { createScratchFleet } from "./product-fixtures/scratch-fleet.ts";

const root = resolve(import.meta.dirname, "../..");

test("a socket in the folder of the user's own tmux is refused", () => {
  const own = mkdtempSync("/tmp/tmi-private-socket-");
  try {
    symlinkSync("/tmp", join(own, "tmp"));
    for (const path of [
      "/tmp/tmux-501/default",
      "/private/tmp/tmux-501/zz-own",
      "/tmp/tmux-501",
      `${own}/../tmux-501/default`,
      join(own, "tmp/tmux-4294967/s"),
    ])
      assert.throws(() => privateTmuxSocket(path), /user's own tmux/, path);
    for (const path of ["t.sock", "", undefined])
      assert.throws(() => privateTmuxSocket(path), /absolute path/);
    for (const path of [join(own, "t.sock"), "/tmp/tmux-ide-test-a1/s"])
      assert.equal(privateTmuxSocket(path), path);
  } finally {
    rmSync(own, { recursive: true });
  }
});

test("a scratch fleet with a socket name stays out of that folder", async (t) => {
  if (spawnSync("tmux", ["-V"], { stdio: "ignore" }).status !== 0) return t.skip("no tmux");
  const fleet = await createScratchFleet({ sessions: 1, slug: "named", namedSocket: true });
  let error;
  try {
    assert.equal(privateTmuxSocket(fleet.socketPath), fleet.socketPath);
    assert.equal(statSync(fleet.socketPath).isSocket(), true);
    // As the daemon calls it: by name, without a folder of its own.
    const environment = fleet.environment;
    const args = ["-L", environment.TMUX_IDE_TMUX_SOCKET_NAME, "list-sessions", "-F", "#S"];
    const listed = execFileSync(environment.TMUX_IDE_TMUX_BIN, args, {
      encoding: "utf8",
      env: { PATH: environment.PATH },
    });
    assert.deepEqual(listed.trim().split("\n"), fleet.sessionNames);
    const refused = spawnSync(
      environment.TMUX_IDE_TMUX_BIN,
      ["-S", "/tmp/tmux-4294967/default", "list-sessions"],
      { env: { PATH: environment.PATH }, encoding: "utf8" },
    );
    assert.equal(refused.status, 97);
  } finally {
    error = await fleet.dispose().then(
      () => null,
      (reason) => reason,
    );
  }
  assert.match(error?.message ?? "", /4294967/);
  assert.equal(existsSync(fleet.socketPath), false);
});

// The tests of the packages run under a tmux guard. These files don't: scripts,
// and Rust live tests that are run by hand. So a new one is found by its text.
// Each entry says how often and why, so that one more in the same file is found too.
const FORWARD = "ssh -L forwards a port";
const CONTAINER = "runs in a container of its own";
const SETTING = "only checks the setting, starts no tmux";
const DEVELOPER = "a developer's tool that shows their own workspace";
const FLEET = "goes through the tmux guard, see above";
const KNOWN = {
  "a socket name (-L)": {
    "apps/tmux-gpui/bridge/manual/native-idle-fleet-report.mjs": [1, "reads a list of processes"],
    "apps/tmux-gpui/bridge/manual/native-port-forward-smoke.mjs": [1, FORWARD],
    "apps/tmux-gpui/bridge/manual/native-remote-copy-smoke.mjs": [1, FORWARD],
    "apps/tmux-gpui/bridge/manual/native-upload-smoke.mjs": [1, FORWARD],
    "apps/tmux-gpui/bridge/performance/owned-ssh.mjs": [1, FORWARD],
    "apps/tmux-gpui/bridge/remote-browser-fixture.cjs": [1, FORWARD],
    "apps/tmux-gpui/scripts/assemble-local-app.mjs": [1, "otool -L"],
    "apps/tmux-gpui/upstream/crates/herdr-client/src/tmux_daemon/create_session_tests.rs": [
      1,
      "a session name that is refused",
    ],
    "apps/tmux-gpui/upstream/crates/herdr-client/src/tmux_ssh/command.rs": [1, FORWARD],
    "scripts/build-bundled-tmux.mjs": [1, "otool -L"],
    "scripts/lib/owned-systemd-fixture.mjs": [1, CONTAINER],
    "scripts/lib/owned-systemd-fixture.test.mjs": [1, CONTAINER],
    "scripts/lib/product-fixtures/scratch-fleet.ts": [1, FLEET],
    "scripts/lib/spark-qualification-ssh.mjs": [1, FORWARD],
    "scripts/lib/spark-qualification-ssh.test.mjs": [1, FORWARD],
    "scripts/lib/spark-recovery.ts": [1, FORWARD],
    "scripts/lib/spark-retained-tui-route.ts": [2, FORWARD],
    "scripts/lib/spark-retained-tui.test.ts": [1, FORWARD],
    "scripts/lib/tmux-terminfo-bundle.mjs": [1, "dpkg-query -L"],
    "scripts/lib/tui-testdrive-clipboard-hook.mjs": [1, "tmux wait-for -L, a lock"],
    "scripts/qualify-owned-ssh-replacement.ts": [2, FORWARD],
    "scripts/qualify-owned-ssh.ts": [1, FORWARD],
    "scripts/tui-testdrive.mjs": [1, DEVELOPER],
  },
  "a socket name for a daemon": {
    "apps/tmux-gpui/bridge/manual/native-config-namespace-smoke.mjs": [1, SETTING],
    "scripts/lib/owned-systemd-fixture.mjs": [1, CONTAINER],
    "scripts/lib/owned-systemd-fixture.test.mjs": [1, CONTAINER],
    "scripts/lib/product-fixtures/scratch-fleet.ts": [1, FLEET],
    "scripts/lib/product-rig-reference-environment.test.mjs": [1, SETTING],
    "scripts/lib/tui-testdrive-launch.mjs": [1, DEVELOPER],
    "scripts/lib/tui-testdrive-launch.test.mjs": [1, SETTING],
  },
  "no socket": {
    "scripts/lib/owned-reference-capture.test.mjs": [1, "a stand-in for tmux"],
    "scripts/lib/product-rig-causal-cell-fixture.mjs": [2, "runs in a pane of its scratch tmux"],
  },
};
const PATTERNS = {
  "a socket name (-L)": /["'`]-L["'`]|\btmux -L\b/gu,
  "a socket name for a daemon":
    /TMUX_IDE_TMUX_SOCKET_NAME["']?\s*[:=]\s*(?!["']{2}|undefined)[^\s=]/gu,
  "no socket":
    /\w\(\s*["']tmux["'],\s*\[(?!\s*(?:["']-S["']|["']-V["']|\.\.\.|["']-f["'],[^,\]]+,\s*["']-S["']))|Command::new\([^\n]*(?:&tmux|"tmux"|TMUX_BIN)[^\n]*\)\s*\.args?\((?!&?\[?"-S")/gu,
};

test("no script or Rust test puts a tmux socket in the user's folder", () => {
  const files = execFileSync(
    "git",
    [
      "ls-files",
      "scripts",
      "apps/tmux-gpui",
      "docker",
      "native/tmux/tests",
      "packages/*/scripts/*",
    ],
    { cwd: root, encoding: "utf8" },
  )
    .split("\n")
    .filter((file) => /\.(?:[cm]?[jt]s|py|sh|rs)$/u.test(file))
    .filter((file) => file !== "scripts/lib/private-tmux-socket.test.mjs");
  assert.ok(files.length > 500, String(files.length));
  const found = Object.fromEntries(Object.keys(PATTERNS).map((kind) => [kind, {}]));
  for (const file of files) {
    const text = readFileSync(join(root, file), "utf8");
    for (const [kind, pattern] of Object.entries(PATTERNS)) {
      const count = [...text.matchAll(pattern)].length;
      if (count > 0) found[kind][file] = count;
    }
  }
  const known = Object.fromEntries(
    Object.entries(KNOWN).map(([kind, files]) => [
      kind,
      Object.fromEntries(Object.entries(files).map(([file, [count]]) => [file, count])),
    ]),
  );
  assert.deepEqual(found, known, "Use a socket of its own with -S: private-tmux-socket.mjs");
});
