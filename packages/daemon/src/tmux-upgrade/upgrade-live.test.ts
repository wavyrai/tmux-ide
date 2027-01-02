/**
 * `tmux-ide servers upgrade` against real servers on private sockets (#766).
 * Every server lives at `-S <mkdtemp>/s`; HOME, XDG_CONFIG_HOME, TMUX_IDE_HOME
 * and TMUX_TMPDIR point into the same temp folder, so no user config, state
 * or default socket is read or written. Skipped without a bundled tmux and a
 * stock tmux to start the old server with; in CI that fails instead.
 */
import { execFileSync, spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  writeFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { systemRefusalProbe } from "../../../tmux-bridge/src/refused-socket.ts";
import { endTestServer, testServer, type TestServer } from "../../test-support/end-server.ts";
import { chooseUpgradeTmux } from "../../test-support/live-tmux.ts";
import { serverAnswers } from "../lib/tmux-client-execution.ts";
import { nativeCommands } from "../lib/tmux-server-features.ts";
import type { FleetSnapshot } from "../tui/chrome/snapshot.ts";
import { createUpgradeIo, endScratchServer } from "./io.ts";
import { layoutGeometry } from "./layout.ts";
import { finishUpgrade } from "./run.ts";
import { sendSignal } from "../../test-support/process-signal.ts";

const root = fileURLToPath(new URL("../../../../", import.meta.url));
const cliPath = join(root, "bin/cli.js");

const pair = chooseUpgradeTmux();
const { bundled, stock } = pair ?? { bundled: "", stock: "" };
const ready = Boolean(pair && existsSync(cliPath));
/**
 * Every limit here only ends a test that hangs. A busy or slow machine needs many
 * times longer than an idle one, so none is close to what a step takes.
 */
const LIVE_TIMEOUT_MS = 600_000;
const COMMAND_MS = 60_000;
const UPGRADE_MS = 300_000;
const WAIT = { timeout: 240_000, interval: 100 };

let dir = "";
let socket = "";
let env: NodeJS.ProcessEnv = {};

const run = (binary: string, args: readonly string[]) =>
  execFileSync(binary, ["-S", socket, ...args], {
    env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: COMMAND_MS,
  });
const serverPid = () => run(bundled, ["display-message", "-p", "-t", "api", "#{pid}"]).trim();
const shape = () =>
  run(bundled, [
    "list-panes",
    "-a",
    "-F",
    "#{session_name} #{window_index} #{window_name} #{window_layout} #{pane_index} #{pane_current_path} #{pane_title}",
  ])
    .trim()
    .split("\n")
    // Pane ids and the spelling differ on a new server; the geometry must not.
    .map((line) =>
      line.replace(/ (\S*\d+x\d+,\S+|\{"V"\S+)/u, (_, text) => ` ${layoutGeometry(text)}`),
    )
    .sort();

function upgrade(...args: string[]) {
  const result = spawnSync(
    process.execPath,
    [cliPath, "servers", "upgrade", "--socket-path", socket, "--json", ...args],
    { cwd: dir, env, encoding: "utf8", timeout: UPGRADE_MS },
  );
  let parsed: { status?: string; message?: string } = {};
  try {
    parsed = JSON.parse(result.stdout.trim().split("\n").at(-1) ?? "{}");
  } catch {
    // An IdeError prints its own JSON error shape; keep the raw text for the assertion.
  }
  return { code: result.status, stdout: result.stdout, stderr: result.stderr, ...parsed };
}

beforeEach(() => {
  if (!ready) return;
  dir = realpathSync(mkdtempSync(join(tmpdir(), "tmux-upgrade-live-")));
  socket = join(dir, "s");
  for (const sub of ["home", "xdg", "state", "a", "b", "c", "empty-bin"]) mkdirSync(join(dir, sub));
  env = {
    HOME: join(dir, "home"),
    XDG_CONFIG_HOME: join(dir, "xdg"),
    TMUX_IDE_HOME: join(dir, "state"),
    TMUX_TMPDIR: dir,
    // No tmux-ide and no agents on PATH: nothing in a restored pane can reach a real server.
    PATH: `${join(dir, "empty-bin")}:/usr/bin:/bin`,
    SHELL: "/bin/sh",
    TERM: "xterm-256color",
    LANG: "en_US.UTF-8",
  };
  // The command finds our tmux next to the CLI. Its build can be outside the checkout.
  const ships = join(dir, "install", "packages/daemon/dist/native/tmux");
  mkdirSync(ships, { recursive: true });
  symlinkSync(dirname(bundled), join(ships, `${process.platform}-${process.arch}`));
  mkdirSync(join(dir, "install", "bin"));
  symlinkSync(cliPath, join(dir, "install", "bin", "cli.js"));
  env.TMUX_IDE_CLI = join(dir, "install", "bin", "cli.js");
  // The old server: stock tmux, no config, two sessions, a split, folders and titles.
  const old = (...args: string[]) =>
    execFileSync(stock, ["-S", socket, "-f", "/dev/null", ...args], { env, timeout: COMMAND_MS });
  old("new-session", "-d", "-s", "api", "-c", join(dir, "a"), "-n", "code");
  old("split-window", "-h", "-t", "api:code", "-c", join(dir, "b"));
  old("select-pane", "-t", "api:code.0", "-T", "editor");
  old("select-pane", "-t", "api:code.1", "-T", "agent");
  old("set-option", "-p", "-t", "api:code.1", "@agent_hint", "claude");
  old(
    "set-option",
    "-p",
    "-t",
    "api:code.1",
    "@agent_session_id",
    "0f3c9a2e-1111-4222-8333-944455556666",
  );
  old("new-session", "-d", "-s", "notes", "-c", join(dir, "c"), "-n", "main");
});

/** Servers that a test pauses. They end first: the calls below can't reach one that is paused. */
const paused: TestServer[] = [];
afterEach(async () => {
  if (!ready) return;
  for (const server of paused.splice(0)) await endTestServer(server);
  for (const at of [socket, join(dir, `tmux-${process.getuid!()}`, "default")])
    for (const binary of [bundled, stock])
      try {
        execFileSync(binary, ["-S", at, "kill-server"], {
          env,
          stdio: "ignore",
          timeout: COMMAND_MS,
        });
      } catch {
        // Already gone.
      }
  // A job behind a prompt outlives its shell when that is dash.
  for (const line of processesAt(dir))
    try {
      sendSignal(Number.parseInt(line, 10), "SIGTERM");
    } catch {
      // Already gone.
    }
  // A shell that is just ending can still write its history there.
  rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});

it.skipIf(!ready)(
  "moves a stock server onto the bundled tmux and restores every session",
  () => {
    // An agent that reports idle does not need --end-running-agents.
    const now = Math.floor(Date.now() / 1000);
    run(stock, ["set-option", "-p", "-t", "api:code.1", "@agent_state", `idle:${now}`]);
    const before = shape();
    const oldPid = serverPid();
    expect(nativeCommands((args) => run(bundled, args))).toBe("stock");

    const result = upgrade("--yes");
    expect(result.code, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(result.status).toBe("upgraded");

    expect(shape()).toEqual(before);
    const newPid = serverPid();
    expect(newPid).not.toBe(oldPid);
    expect(nativeCommands((args) => run(bundled, args))).toBe("full");
    // The hidden session that started the new server is gone.
    expect(
      run(bundled, ["list-sessions", "-F", "#{session_name}"]).trim().split("\n").sort(),
    ).toEqual(["api", "notes"]);
    // The pinned snapshot stays for a retry.
    const upgrades = readdirSync(join(dir, "state", "upgrades"));
    expect(upgrades).toHaveLength(1);
    expect(existsSync(join(dir, "state", "upgrades", upgrades[0]!, "snapshot.json"))).toBe(true);
  },
  LIVE_TIMEOUT_MS,
);

it.skipIf(!ready)(
  "stops nothing when the snapshot can't be written",
  () => {
    const before = shape();
    const oldPid = serverPid();
    const upgrades = join(dir, "state", "upgrades");
    mkdirSync(upgrades);
    chmodSync(upgrades, 0o500);
    try {
      const result = upgrade("--yes");
      expect(result.code).toBe(1);
      expect(`${result.stdout}${result.stderr}`).toMatch(/snapshot could not be written/i);
      expect(`${result.stdout}${result.stderr}`).toMatch(/Nothing was stopped/);
    } finally {
      chmodSync(upgrades, 0o700);
    }
    expect(serverPid()).toBe(oldPid);
    expect(shape()).toEqual(before);
  },
  LIVE_TIMEOUT_MS,
);

it.skipIf(!ready)(
  "refuses --yes alone while an agent is mid-turn, and previews without stopping",
  () => {
    const now = Math.floor(Date.now() / 1000);
    run(stock, ["set-option", "-p", "-t", "api:code.1", "@agent_state", `working:${now}`]);
    const oldPid = serverPid();

    const refused = upgrade("--yes");
    expect(refused.code).toBe(1);
    expect(refused.status).toBe("refused");
    expect(refused.message).toMatch(/--end-running-agents/);
    expect(serverPid()).toBe(oldPid);

    const preview = upgrade();
    expect(preview.code).toBe(0);
    expect(preview.status).toBe("preview");
    expect(preview.message).toMatch(/^This ends 2 sessions and 1 agent on .+ \(.+\/s\)\./);
    expect(preview.message).toMatch(/api:0\.1 {2}claude {2}working/);
    expect(serverPid()).toBe(oldPid);

    const forced = upgrade("--yes", "--end-running-agents");
    expect(forced.code, forced.stderr).toBe(0);
    expect(forced.status).toBe("upgraded");
    expect(serverPid()).not.toBe(oldPid);
  },
  LIVE_TIMEOUT_MS,
);

it.skipIf(!ready)(
  "hands the restart to a detached worker when run inside the target server",
  async () => {
    const now = Math.floor(Date.now() / 1000);
    run(stock, ["set-option", "-p", "-t", "api:code.1", "@agent_state", `idle:${now}`]);
    const before = shape();
    const oldPid = serverPid();
    const inside = { ...env, TMUX: `${socket},${oldPid},0` };
    const result = spawnSync(
      process.execPath,
      [cliPath, "servers", "upgrade", "--socket-path", socket, "--json", "--yes"],
      { cwd: dir, env: inside, encoding: "utf8", timeout: UPGRADE_MS },
    );
    expect(result.status, result.stderr).toBe(0);
    const handed = JSON.parse(result.stdout.trim()) as { status: string; message: string };
    expect(handed.status).toBe("handed-off");
    const log = /Log: (\S+)$/u.exec(handed.message)?.[1];
    expect(log).toBeDefined();
    await vi.waitFor(() => expect(readFileSync(log!, "utf8")).toMatch(/ upgraded: /u), WAIT);
    expect(serverPid()).not.toBe(oldPid);
    expect(shape()).toEqual(before);
    expect(nativeCommands((args) => run(bundled, args))).toBe("full");
  },
  LIVE_TIMEOUT_MS,
);

it.skipIf(!ready)(
  "finishes the restore when run inside a pane of the target with TMUX unset (the review's reproduction)",
  async () => {
    const now = Math.floor(Date.now() / 1000);
    run(stock, ["set-option", "-p", "-t", "api:code.1", "@agent_state", `idle:${now}`]);
    const oldPid = serverPid();
    const out = join(dir, "inside.json");
    // The pane dies with the old server; before the fix, so did the restore. It
    // stays open after the command, as a shell would (`sleep` stands in for it).
    run(stock, [
      "new-window",
      "-d",
      "-t",
      "notes",
      "-n",
      "upg",
      `env -u TMUX '${process.execPath}' '${cliPath}' servers upgrade --socket-path '${socket}' --yes --json > '${out}' 2>&1; sleep 600`,
    ]);
    await vi.waitFor(() => {
      expect(serverPid(), existsSync(out) ? readFileSync(out, "utf8") : "no output yet").not.toBe(
        oldPid,
      );
      expect(nativeCommands((args) => run(bundled, args))).toBe("full");
      const sessions = run(bundled, ["list-sessions", "-F", "#{session_name}"]).trim().split("\n");
      expect(sessions.sort()).toEqual(["api", "notes"]);
    }, WAIT);
    const [folder] = readdirSync(join(dir, "state", "upgrades"));
    await vi.waitFor(
      () =>
        expect(readFileSync(join(dir, "state", "upgrades", folder!, "log"), "utf8")).toMatch(
          / upgraded: /u,
        ),
      WAIT,
    );
    // The command saw it ran inside the target by its process tree.
    expect(readFileSync(out, "utf8")).toMatch(/handed-off/);
  },
  LIVE_TIMEOUT_MS,
);

for (const signal of ["SIGHUP", "SIGINT", "SIGTERM"] as const)
  it.skipIf(!ready)(
    `finishes the restore when the foreground gets ${signal} after the worker started`,
    async () => {
      const now = Math.floor(Date.now() / 1000);
      run(stock, ["set-option", "-p", "-t", "api:code.1", "@agent_state", `idle:${now}`]);
      const before = shape();
      const oldPid = serverPid();
      const child = spawn(
        process.execPath,
        [cliPath, "servers", "upgrade", "--socket-path", socket, "--yes", "--json"],
        { cwd: dir, env, stdio: ["ignore", "pipe", "pipe"] },
      );
      let stderr = "";
      child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
      const exited = new Promise<number | null>((resolve) => child.on("exit", resolve));
      // Before anything ends, the snapshot and the restore line are printed.
      await vi.waitFor(
        () => expect(stderr).toMatch(/The restart runs in the background\. Log: /u),
        { ...WAIT, interval: 20 },
      );
      expect(stderr).toMatch(
        /If the sessions do not come back, run: tmux-ide restore --from \S+snapshot\.json/u,
      );
      child.kill(signal);
      await exited;
      await vi.waitFor(() => {
        expect(serverPid()).not.toBe(oldPid);
        expect(shape()).toEqual(before);
      }, WAIT);
      expect(nativeCommands((args) => run(bundled, args))).toBe("full");
    },
    LIVE_TIMEOUT_MS,
  );

it.skipIf(!ready)(
  "ends the server only when both its pid and start time match",
  () => {
    const io = createUpgradeIo({ target: { socketPath: socket }, cliEntry: cliPath, json: true });
    const facts = io.identify(bundled)!;
    const server = { ...facts, host: "h", features: "stock" as const };
    expect(() => io.kill(bundled, { ...server, startTime: facts.startTime + 1 })).toThrow(
      /another server/,
    );
    expect(() => io.kill(bundled, { ...server, pid: facts.pid + 1 })).toThrow(/another server/);
    expect(serverPid()).toBe(String(facts.pid));
    io.kill(bundled, server);
    expect(io.serverGone(bundled, server)).toBe(true);
  },
  LIVE_TIMEOUT_MS,
);

it.skipIf(!ready)(
  "reads the binary of a server started by its PATH name",
  () => {
    const other = join(dir, "by-name");
    execFileSync("tmux", ["-S", other, "-f", "/dev/null", "new-session", "-d", "-s", "x"], {
      env: { ...env, PATH: `${dirname(stock)}:/usr/bin:/bin` },
      timeout: COMMAND_MS,
    });
    try {
      const io = createUpgradeIo({ target: { socketPath: other }, cliEntry: cliPath, json: true });
      const facts = io.identify(bundled)!;
      expect(realpathSync(facts.executable)).toBe(realpathSync(stock));
    } finally {
      execFileSync(stock, ["-S", other, "kill-server"], { env, stdio: "ignore" });
    }
  },
  LIVE_TIMEOUT_MS,
);

it.skipIf(!ready)(
  "does not read a stale socket as a running server",
  async () => {
    const stale = join(dir, "stale");
    execFileSync(stock, ["-S", stale, "-f", "/dev/null", "new-session", "-d", "-s", "x"], {
      env,
      timeout: COMMAND_MS,
    });
    const pid = Number(
      execFileSync(stock, ["-S", stale, "display-message", "-p", "-t", "x", "#{pid}"], {
        env,
        encoding: "utf8",
      }).trim(),
    );
    // Asked only after the kill: a running server is remembered per socket path.
    sendSignal(pid, "SIGKILL");
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), { timeout: COMMAND_MS });
    expect(existsSync(stale)).toBe(true);
    expect(serverAnswers(stale, bundled)).toBe(false);
    expect(serverAnswers(socket, bundled)).toBe(true);
  },
  LIVE_TIMEOUT_MS,
);

it.skipIf(!ready)(
  "answers No for the user when there is no terminal to ask in",
  () => {
    const oldPid = serverPid();
    const result = spawnSync(
      process.execPath,
      [cliPath, "servers", "upgrade", "--socket-path", socket],
      {
        cwd: dir,
        env,
        encoding: "utf8",
        timeout: UPGRADE_MS,
        stdio: ["pipe", "pipe", "pipe"],
        input: "y\n",
      },
    );
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toMatch(
      /No terminal to ask in\. Pass --yes to go ahead\. Nothing was stopped\./,
    );
    expect(result.stdout.trim().split("\n").at(-1)).toBe("Nothing was stopped.");
    expect(serverPid()).toBe(oldPid);
  },
  LIVE_TIMEOUT_MS,
);

it.skipIf(!ready)(
  "refuses --yes alone when a not-restored session of the user's runs a program",
  () => {
    const now = Math.floor(Date.now() / 1000);
    run(stock, ["set-option", "-p", "-t", "api:code.1", "@agent_state", `idle:${now}`]);
    run(stock, ["new-session", "-d", "-s", "_work", "sleep 600"]);
    const oldPid = serverPid();
    const refused = upgrade("--yes");
    expect(refused.code).toBe(1);
    expect(refused.status).toBe("refused");
    expect(refused.message).toMatch(/1 pane in sessions that are not restored run something/);
    expect(serverPid()).toBe(oldPid);
  },
  LIVE_TIMEOUT_MS,
);

/** The one agent of the old server has nothing to lose. */
const agentIdles = () =>
  run(stock, [
    ...["set-option", "-p", "-t", "api:code.1"],
    ...["@agent_state", `idle:${Math.floor(Date.now() / 1000)}`],
  ]);

/** Types a script's start in a pane; answers whether that very script still runs. */
async function startScript(command: (file: string) => string, at: string) {
  const file = join(dir, "work.sh");
  const started = join(dir, "started");
  writeFileSync(file, `echo $$ > ${started}\nwhile :; do sleep 1; done\n`);
  run(stock, ["send-keys", "-t", at, command(file), "Enter"]);
  const pid = () => (existsSync(started) ? readFileSync(started, "utf8").trim() : "");
  await vi.waitFor(() => expect(pid()).toMatch(/^\d+$/u), WAIT);
  return () => processesAt(file).some((line) => line.trim().startsWith(`${pid()} `));
}

for (const [how, command, at] of [
  ["a script", (file: string) => `/bin/sh ${file}`, "api:code.0"],
  ["a command", (file: string) => `/bin/sh -c '. ${file}; :'`, "notes:main.0"],
] as const)
  it.skipIf(!ready)(
    `refuses --yes alone when a shell runs ${how}, which tmux shows as just a shell`,
    async () => {
      agentIdles();
      const lives = await startScript(command, at);
      const oldPid = serverPid();
      const refused = upgrade("--yes");
      expect(refused).toMatchObject({ code: 1, status: "refused" });
      expect(refused.message).toMatch(/1 program may be an agent/);
      expect(serverPid()).toBe(oldPid);
      expect(lives()).toBe(true);
    },
    LIVE_TIMEOUT_MS,
  );

for (const [what, body, programs] of [
  // Two panes at a prompt and the one with the script: none can be looked at.
  ["fails", "exit 1", /3 programs may be agents/],
  [
    "prints more than 1 MB",
    `/bin/ps "$@"; /usr/bin/awk 'BEGIN { for (i = 0; i < 30000; i++) print 9000000 + i, 1, "a program with a long command line, to fill the list" }'`,
    /1 program may be an agent/,
  ],
] as const)
  it.skipIf(!ready)(
    `refuses --yes alone when a script runs and ps ${what}`,
    async () => {
      agentIdles();
      run(stock, ["new-session", "-d", "-s", "more"]);
      const lives = await startScript((file) => `/bin/sh ${file}`, "api:code.0");
      const oldPid = serverPid();
      // Only the list of all processes; what the command asks of one process works.
      const ps = join(dir, "empty-bin", "ps");
      writeFileSync(ps, `#!/bin/sh\n[ "$1" = -axo ] || exec /bin/ps "$@"\n${body}\n`);
      chmodSync(ps, 0o755);
      const refused = upgrade("--yes");
      expect(refused).toMatchObject({ code: 1, status: "refused" });
      expect(refused.message).toMatch(programs);
      expect(serverPid()).toBe(oldPid);
      expect(lives()).toBe(true);
    },
    LIVE_TIMEOUT_MS,
  );

it.skipIf(!ready)(
  "doesn't count a pane whose program has ended",
  async () => {
    agentIdles();
    run(stock, ["new-session", "-d", "-s", "zz-old", "-n", "main"]);
    run(stock, ["set-option", "-w", "-t", "zz-old:main", "remain-on-exit", "on"]);
    run(stock, ["send-keys", "-t", "zz-old:main", "exit", "Enter"]);
    const dead = () => run(stock, ["display-message", "-p", "-t", "zz-old:main", "#{pane_dead}"]);
    await vi.waitFor(() => expect(dead().trim()).toBe("1"), WAIT);
    const { plan } = JSON.parse(upgrade("--dry-run").stdout) as {
      plan: { programs: unknown[]; ending: unknown[]; notRestored: string[] };
    };
    expect(plan).toMatchObject({ programs: [], ending: [], notRestored: ["zz-old"] });
  },
  LIVE_TIMEOUT_MS,
);

/** More of what a user's server has: many panes, nested splits, a gap in the window numbers. */
function growOldServer() {
  const old = (...args: string[]) => run(stock, args);
  old("resize-window", "-t", "api:code", "-x", "200", "-y", "50");
  for (const flag of ["-v", "-h", "-v", "-hb", "-v", "-h"]) {
    old("split-window", flag, "-t", "api:code", "-c", join(dir, "b"));
    old("select-layout", "-t", "api:code", "tiled");
  }
  old("split-window", "-fv", "-l", "9", "-t", "api:code", "-c", join(dir, "c"));
  for (const name of ["gone", "logs", "-odd name"])
    old("new-window", "-t", "api:", "-c", join(dir, "c"), "-n", name);
  old("split-window", "-hb", "-t", "api:logs", "-c", join(dir, "b"));
  old("kill-window", "-t", "api:gone");
  old("select-window", "-t", "api:logs");
}
const windows = () =>
  run(bundled, ["list-windows", "-a", "-F", "#{session_name} #{window_name} #{window_active}"])
    .trim()
    .split("\n");
/** `shape()` without window numbers: a gap in them closes on the new server. */
const shapeUnnumbered = () =>
  shape()
    .map((line) => line.replace(/^(\S+) \d+/u, "$1"))
    .sort();

it.skipIf(!ready)(
  "moves windows with many panes, odd names and a gap in their numbers",
  () => {
    growOldServer();
    const before = [shapeUnnumbered(), windows()];
    const result = upgrade("--yes", "--end-running-agents");
    expect(result.status, `${result.message}\n${result.stderr}`).toBe("upgraded");
    expect([shapeUnnumbered(), windows()]).toEqual(before);
    expect(nativeCommands((args) => run(bundled, args))).toBe("full");
  },
  LIVE_TIMEOUT_MS,
);

const floats = ready && run38(["list-commands"]).includes("new-pane");
function run38(args: readonly string[]): string {
  return execFileSync(stock, args, { encoding: "utf8", timeout: COMMAND_MS });
}

it.skipIf(!ready || !floats)(
  "refuses, and stops nothing, when the bundled tmux can't rebuild a window",
  () => {
    run(stock, ["new-pane", "-t", "notes:main", "sleep 600"]);
    const oldPid = serverPid();
    const before = shape();
    for (const args of [[], ["--yes", "--end-running-agents"]]) {
      const result = upgrade(...args);
      expect(result.code).toBe(1);
      expect(`${result.stdout}${result.stderr}`).toMatch(
        /could not rebuild everything: window notes:0 lost its layout.*Nothing was stopped/u,
      );
    }
    expect(serverPid()).toBe(oldPid);
    expect(shape()).toEqual(before);
  },
  LIVE_TIMEOUT_MS,
);

/**
 * The bundled tmux behind a script that runs `trap` for each such `call`: one that
 * opens a window on the real socket, so the trial run (on its own socket) succeeds.
 */
function trapped(trap: string, call = `${socket} -N -u new-window`): string {
  const path = join(dir, "tmux-trapped");
  writeFileSync(
    path,
    `#!/bin/sh\nexport HOME='${env.HOME}'\ncase "$*" in *"${call}"*) ${trap};; esac\nexec '${bundled}' "$@"\n`,
    { mode: 0o755 },
  );
  return path;
}
async function finishWith(client: string) {
  const io = createUpgradeIo({ target: { socketPath: socket }, cliEntry: cliPath, json: true });
  const snapshotPath = join(dir, "snapshot.json");
  writeFileSync(snapshotPath, JSON.stringify(io.collect(bundled, socket)));
  const server = { ...io.identify(bundled)!, host: "h", features: "stock" as const };
  return finishUpgrade(io, { server, client, snapshotPath, resumeAgents: false });
}

it.skipIf(!ready)(
  "brings every session back on the old tmux when ours fails, also one from before -N",
  async () => {
    const before = shapeUnnumbered();
    const old = join(dir, "tmux-old");
    const refuse = `[ "$3" = -N ] && { echo 'tmux: unknown option -- N' >&2; exit 1; }`;
    // As 3.1c: display-message needs a session, and ends the whole line without one.
    const needsSession = `case "$*" in *display-message*) '${stock}' -S "$2" -N has-session 2>/dev/null || { echo 'no current target' >&2; exit 1; };; esac`;
    writeFileSync(old, `#!/bin/sh\n${refuse}\n${needsSession}\nexec '${stock}' "$@"\n`, {
      mode: 0o755,
    });
    const io = createUpgradeIo({ target: { socketPath: socket }, cliEntry: cliPath, json: true });
    const snapshotPath = join(dir, "snapshot.json");
    writeFileSync(snapshotPath, JSON.stringify(io.collect(bundled, socket)));
    const identity = io.identify(bundled)!;
    const server = { ...identity, executable: old, host: "h", features: "stock" as const };
    const rebuild = io.restore.bind(io);
    io.restore = async (options) => {
      if (options.client === bundled) throw new Error("ours can't start");
      return rebuild(options);
    };
    const work = { server, client: bundled, snapshotPath, resumeAgents: false };
    const result = await finishUpgrade(io, work);
    expect(result.message).toMatch(/^Every session is back\. .*restored on .*tmux-old instead/u);
    expect([...result.restored!].sort()).toEqual(["api", "notes"]);
    expect(shapeUnnumbered()).toEqual(before);
  },
  LIVE_TIMEOUT_MS,
);

it.skipIf(!ready)(
  "brings every session back when lsof is too slow to say who has the socket",
  async () => {
    conf("set -g default-command 'exec /no/such/shell'\n");
    const before = shape();
    // What the real one does with an lsof that takes 5 s: it stops waiting after 2.
    const slow = vi.spyOn(systemRefusalProbe, "listSockets").mockImplementation(() => {
      spawnSync("/bin/sleep", ["5"], { timeout: 2_000 });
      throw new Error("lsof did not answer within 2 s");
    });
    onTestFinished(() => slow.mockRestore());
    const result = await finishWith(trapped(":"));
    expect(result.message).toMatch(/^Every session is back\. Your tmux config is not loaded/u);
    expect(shape()).toEqual(before);
    // Linux needs no lsof.
    if (process.platform === "darwin") expect(slow).toHaveBeenCalled();
  },
  LIVE_TIMEOUT_MS,
);

it.skipIf(!ready)(
  "sees the old server's process end, and no other process in its place",
  () => {
    const io = createUpgradeIo({ target: { socketPath: socket }, cliEntry: cliPath, json: true });
    const server = { ...io.identify(bundled)!, host: "h", features: "stock" as const };
    // It still runs: after its wait, that is no end.
    sendSignal(server.pid, "SIGSTOP");
    expect(io.processEnded(server)).toBe(false);
    sendSignal(server.pid, "SIGCONT");
    io.kill(bundled, server);
    expect(io.serverGone(bundled, server)).toBe(true);
    expect(io.processEnded(server)).toBe(true);
    // Another process has the number now: this one.
    expect(io.processEnded({ ...server, pid: process.pid })).toBe(true);
  },
  LIVE_TIMEOUT_MS,
);

it.skipIf(!ready)(
  "rebuilds everything after the new server dies halfway through",
  async () => {
    growOldServer();
    const before = [shapeUnnumbered(), windows()];
    const once = join(dir, "died");
    const kill = `[ -e '${once}' ] || { : > '${once}'; kill -9 "$('${bundled}' -S '${socket}' display-message -p '#{pid}')"; sleep .2; }`;
    const result = await finishWith(trapped(kill));
    expect(existsSync(once)).toBe(true);
    expect(result.status, result.message).toBe("upgraded");
    expect([shapeUnnumbered(), windows()]).toEqual(before);
  },
  LIVE_TIMEOUT_MS,
);

it.skipIf(!ready)(
  "keeps what it could build when a window fails, and says what is missing",
  async () => {
    growOldServer();
    const result = await finishWith(trapped("echo 'no more windows' >&2; exit 1"));
    expect(result).toMatchObject({ status: "failed", restored: ["notes"], failed: ["api"] });
    expect(result.message).toMatch(/window api:2 is missing \(no more windows\)/u);
    expect(result.message).toMatch(/To rebuild api from the snapshot, end it first/u);
    // The first window kept its panes, name and layout.
    expect(windows()).toEqual(["api code 1", "notes main 1"]);
    expect(shape().filter((line) => line.startsWith("api "))).toHaveLength(9);
  },
  LIVE_TIMEOUT_MS,
);

const conf = (text: string) => writeFileSync(join(dir, "home", ".tmux.conf"), text);
const oldBinaries = () => ({ ...env, PATH: `${dirname(stock)}:/usr/bin:/bin` });
/** Processes whose command line names this path. */
const processesAt = (path: string) =>
  execFileSync("/bin/ps", ["-axo", "pid=,command="], { encoding: "utf8" })
    .split("\n")
    .filter((line) => line.includes(path));

const shortFolders: string[] = [];
afterEach(() => {
  for (const folder of shortFolders.splice(0)) rmSync(folder, { recursive: true, force: true });
});
/** A TMPDIR for the command: `dir` is too long for a socket two folders down. */
function shortFolder(): string {
  const folder = realpathSync(mkdtempSync("/tmp/tmu-"));
  shortFolders.push(folder);
  return folder;
}

/**
 * A trial with everything of the user's that could run in it: a config and a
 * shell that leave a mark, and a session with tmux-ide's own status bar.
 */
async function trial(replace = "") {
  const temporary = shortFolder();
  const ran = join(dir, "ran");
  const calls = join(dir, "calls");
  for (const file of [join(dir, "home", ".tmux.conf"), join(dir, "xdg", "tmux", "tmux.conf")]) {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `run-shell "echo config >> '${ran}'"\n`);
  }
  // What a login shell of any kind reads. The old server's own shells are login
  // shells too, and one that starts late still finds this file: only the mark of
  // a shell on another server counts.
  writeFileSync(
    join(dir, "home", ".profile"),
    `case "$TMUX" in '${socket}',*) ;; *) echo profile >> '${ran}';; esac\n`,
  );
  const shell = join(dir, "user-shell");
  writeFileSync(shell, `#!/bin/sh\necho shell >> '${ran}'\nexec /bin/sh "$@"\n`, { mode: 0o755 });
  const client = join(dir, "tmux-logged");
  writeFileSync(
    client,
    `#!/bin/sh\nexport HOME='${env.HOME}' XDG_CONFIG_HOME='${env.XDG_CONFIG_HOME}' SHELL='${shell}'\necho "$*" >> '${calls}'\ncase "$*" in *kill-server) sleep .3;; esac\n${replace}\nexec '${bundled}' "$@"\n`,
    { mode: 0o755 },
  );
  const io = createUpgradeIo({ target: { socketPath: socket }, cliEntry: cliPath, json: true });
  const snapshot: FleetSnapshot = io.collect(bundled, socket);
  for (const session of snapshot.sessions) session.adopted = true;
  const snapshotPath = join(dir, "snapshot.json");
  writeFileSync(snapshotPath, JSON.stringify(snapshot));
  vi.stubEnv("TMPDIR", temporary);
  try {
    const features = await io.scratchFeatures(client);
    const missing = await io.rehearse({ client, snapshotPath });
    // A shell or an updater started last would need a moment to leave its mark.
    await new Promise((resolve) => setTimeout(resolve, 500));
    return {
      features,
      missing,
      ran: existsSync(ran) ? readFileSync(ran, "utf8") : "",
      calls: readFileSync(calls, "utf8"),
      left: [...readdirSync(temporary), ...processesAt(temporary)],
    };
  } finally {
    vi.unstubAllEnvs();
  }
}

it.skipIf(!ready)(
  "tries the rebuild without the user's config, shell or status bar, and leaves nothing",
  async () => {
    growOldServer();
    // These still start when the trial begins, as every shell can on a busy machine.
    for (const name of ["late", "later"])
      run(stock, ["new-window", "-d", "-t", "notes:", "-n", name]);
    const result = await trial();
    expect(result.features).toBe("full");
    expect(result.missing).toEqual([]);
    expect(result.ran).toBe("");
    // Nor does the trial touch the old server, whose shells leave no mark.
    expect(result.calls).not.toContain(socket);
    expect(result.calls).toMatch(/ new-window /u);
    expect(result.calls).not.toMatch(/send-keys|adopted|updater|status|set-hook/u);
    expect(result.left).toEqual([]);
  },
  LIVE_TIMEOUT_MS,
);

it.skipIf(!ready)(
  "compares the layouts of the trial with the snapshot",
  async () => {
    growOldServer();
    const result = await trial(`case "$*" in *" select-layout "*,*) exit 0;; esac`);
    expect(result.missing.join("; ")).toMatch(/window api:0 gets another layout/u);
    expect(result.left).toEqual([]);
  },
  LIVE_TIMEOUT_MS,
);

for (const [signal, code] of [
  ["SIGINT", 130],
  ["SIGHUP", 129],
  ["SIGTERM", 143],
] as const)
  it.skipIf(!ready)(
    `ends the trial's server and folder on ${signal}`,
    async () => {
      growOldServer();
      const oldPid = serverPid();
      const temporary = shortFolder();
      const child = spawn(
        process.execPath,
        [cliPath, "servers", "upgrade", "--socket-path", socket, "--yes", "--end-running-agents"],
        { cwd: dir, env: { ...env, TMPDIR: temporary }, stdio: "ignore" },
      );
      const exited = new Promise((resolve) => child.on("exit", resolve));
      await vi.waitFor(
        () => {
          const [folder] = readdirSync(temporary).filter((name) => name.startsWith("tmi-reh"));
          expect(existsSync(join(temporary, folder ?? "none", "s"))).toBe(true);
        },
        { ...WAIT, interval: 5 },
      );
      child.kill(signal);
      expect(await exited).toBe(code);
      expect([...readdirSync(temporary), ...processesAt(temporary)]).toEqual([]);
      expect(serverPid()).toBe(oldPid);
    },
    LIVE_TIMEOUT_MS,
  );

it.skipIf(!ready)(
  "ends a trial's server that is not on its socket, and nothing else that names it",
  async () => {
    const at = join(shortFolder(), "s");
    const start = (path: string) => {
      const args = ["-f", "/dev/null", "new-session", "-d", "-s", "x", "sleep", "600"];
      execFileSync(bundled, ["-S", path, ...args], { env, timeout: COMMAND_MS });
      const format = ["display-message", "-p", "-t", "x", "#{pid}"];
      return Number(execFileSync(bundled, ["-S", path, ...format], { env, encoding: "utf8" }));
    };
    const runs = (pid: number) => {
      try {
        return process.kill(pid, 0);
      } catch {
        return false;
      }
    };
    const pid = start(at);
    const neighbour = start(`${at}2`);
    const reader = spawn("/bin/sh", ["-c", "sleep 600; :", at], { stdio: "ignore" });
    onTestFinished(() => {
      for (const left of [pid, neighbour, reader.pid!]) if (runs(left)) sendSignal(left, "SIGKILL");
    });
    // As when a hangup ended the client that was starting it.
    rmSync(at);
    await endScratchServer(bundled, at);
    await vi.waitFor(() => expect(runs(pid)).toBe(false), WAIT);
    expect([runs(neighbour), runs(reader.pid!)]).toEqual([true, true]);
  },
  LIVE_TIMEOUT_MS,
);

it.skipIf(!ready)(
  "lets one upgrade of a server run at a time, also after one was killed",
  async () => {
    const args = [cliPath, "servers", "upgrade", "--socket-path", socket, "--yes"];
    const first = spawn(process.execPath, [...args, "--end-running-agents"], {
      cwd: dir,
      env,
      stdio: "ignore",
    });
    const exited = new Promise((resolve) => first.on("exit", resolve));
    onTestFinished(() => void first.kill("SIGKILL"));
    const locks = join(dir, "state", "upgrade-locks");
    await vi.waitFor(
      () => expect(readdirSync(join(locks, readdirSync(locks)[0]!))).toHaveLength(1),
      { ...WAIT, interval: 5 },
    );
    first.kill("SIGSTOP");
    const oldPid = serverPid();
    const second = upgrade("--yes", "--end-running-agents");
    expect(second.code).toBe(1);
    expect(`${second.stdout}${second.stderr}`).toMatch(
      new RegExp(`Another upgrade of this server is running \\(process ${first.pid}\\)`, "u"),
    );
    expect(upgrade().status).toBe("preview");
    expect(serverPid()).toBe(oldPid);
    first.kill("SIGKILL");
    await exited;
    expect(upgrade("--yes", "--end-running-agents").status).toBe("upgraded");
  },
  LIVE_TIMEOUT_MS,
);

const ENDS_SESSIONS = [
  ["set -g destroy-unattached on", /destroy-unattached is on/u],
  ["set-hook -g session-created 'kill-server'", /the hook session-created runs kill-server/u],
  ["set -g default-command 'exec /no/such/shell'", /default-command is "?exec \/no\/such\/shell/u],
] as const;

for (const [line, why] of ENDS_SESSIONS)
  it.skipIf(!ready)(
    `brings every session back without a config that says: ${line}`,
    () => {
      conf(`${line}\n`);
      const before = shape();
      const result = upgrade("--yes", "--end-running-agents");
      expect(result.status, result.stderr).toBe("failed");
      expect(result.code).toBe(1);
      expect(result.message).toMatch(/^Every session is back\. Your tmux config is not loaded/u);
      expect(result.message).toMatch(why);
      expect(shape()).toEqual(before);
      expect(nativeCommands((args) => run(bundled, args))).toBe("full");

      // The printed line does the same, with another tmux first on the PATH.
      run(bundled, ["kill-server"]);
      const [folder] = readdirSync(join(dir, "state", "upgrades"));
      const from = join(dir, "state", "upgrades", folder!, "snapshot.json");
      const again = spawnSync(
        process.execPath,
        [cliPath, "restore", "--from", from, "--socket-path", socket],
        { cwd: dir, env: oldBinaries(), encoding: "utf8", timeout: UPGRADE_MS },
      );
      expect(again.stderr).toMatch(why);
      expect(shape()).toEqual(before);
      expect(nativeCommands((args) => run(bundled, args))).toBe("full");
      // Nothing went to the default server.
      expect(existsSync(join(dir, `tmux-${process.getuid!()}`, "default"))).toBe(false);
    },
    LIVE_TIMEOUT_MS,
  );

it.skipIf(!ready)(
  "restores on the default server without such a config too, on tmux-ide's own tmux",
  () => {
    // This one leaves the server up for a moment, long enough to be remembered.
    conf("set -g default-command 'sleep 0.6'\n");
    const before = shape();
    const io = createUpgradeIo({ target: { socketPath: socket }, cliEntry: cliPath, json: true });
    const from = join(dir, "snapshot.json");
    writeFileSync(from, JSON.stringify(io.collect(bundled, socket)));
    run(stock, ["kill-server"]);
    // As after a reboot: tmux's own folder is not there.
    const result = spawnSync(process.execPath, [cliPath, "restore", "--from", from], {
      cwd: dir,
      env: oldBinaries(),
      encoding: "utf8",
      timeout: UPGRADE_MS,
    });
    expect(result.stderr).toMatch(/Your tmux config is not loaded/u);
    // The rest of this test, and its cleanup, read that server.
    socket = join(dir, `tmux-${process.getuid!()}`, "default");
    expect(shape()).toEqual(before);
    expect(nativeCommands((args) => run(bundled, args))).toBe("full");
  },
  LIVE_TIMEOUT_MS,
);

it.skipIf(!ready)(
  "stops nothing when the running server shows that its config ends sessions",
  () => {
    run(stock, ["set-hook", "-g", "session-created", "kill-server"]);
    const oldPid = serverPid();
    for (const args of [[], ["--yes", "--end-running-agents"]]) {
      const result = upgrade(...args);
      expect(result.code).toBe(1);
      expect(`${result.stdout}${result.stderr}`).toMatch(
        /the hook session-created runs kill-server.*Nothing was stopped/u,
      );
    }
    expect(serverPid()).toBe(oldPid);
  },
  LIVE_TIMEOUT_MS,
);

it.skipIf(!ready)(
  "keeps sessions of a group on the same windows, each on its own active one",
  () => {
    run(stock, ["new-window", "-t", "api:", "-n", "logs", "-c", join(dir, "c")]);
    run(stock, ["new-session", "-d", "-s", "view", "-t", "api"]);
    run(stock, ["select-window", "-t", "view:code"]);
    const before = [shape(), windows()];
    const result = upgrade("--yes", "--end-running-agents");
    expect(result.status, result.message).toBe("upgraded");
    expect([shape(), windows()]).toEqual(before);
    const ids = (session: string) =>
      run(bundled, ["list-panes", "-s", "-t", session, "-F", "#{pane_id}"]);
    expect(ids("view")).toBe(ids("api"));
  },
  LIVE_TIMEOUT_MS,
);

it.skipIf(!ready)(
  "keeps the layouts under a config with other borders, bars and numbers",
  () => {
    conf(
      "set -g pane-border-status top\nset -g pane-border-lines heavy\nset -g status 2\nset -g base-index 1\nset -g pane-base-index 1\n",
    );
    growOldServer();
    run(stock, ["source-file", join(dir, "home", ".tmux.conf")]);
    const before = [shapeUnnumbered(), windows()];
    const result = upgrade("--yes", "--end-running-agents");
    expect(result.status, result.message).toBe("upgraded");
    expect([shapeUnnumbered(), windows()]).toEqual(before);
    expect(run(bundled, ["show-options", "-gv", "status"]).trim()).toBe("2");
  },
  LIVE_TIMEOUT_MS,
);

const restoreArgs = (...more: string[]) => {
  const [folder] = readdirSync(join(dir, "state", "upgrades"));
  const from = join(dir, "state", "upgrades", folder!, "snapshot.json");
  return ["restore", "--from", from, "--socket-path", socket, ...more];
};
/** Runs a line the command printed, as the user would paste it. */
function paste(line: string) {
  const bin = join(dir, "install", "bin");
  writeFileSync(
    join(bin, "tmux-ide"),
    `#!/bin/sh\nexec '${process.execPath}' '${cliPath}' "$@"\n`,
    {
      mode: 0o755,
    },
  );
  const result = spawnSync("/bin/sh", ["-c", line], {
    cwd: dir,
    env: { ...env, PATH: `${bin}:${oldBinaries().PATH}` },
    encoding: "utf8",
    timeout: UPGRADE_MS,
  });
  return { code: result.status, text: `${result.stdout}${result.stderr}` };
}
const sessions = () =>
  run(bundled, ["list-sessions", "-F", "#{session_name}"]).trim().split("\n").sort();
const RESUME = "claude --resume 0f3c9a2e-1111-4222-8333-944455556666";
/** How often the agent's conversation was opened: its line is typed into the pane once. */
const opened = () =>
  run(bundled, ["list-panes", "-a", "-F", "#{pane_id}"])
    .trim()
    .split("\n")
    .map((id) => run(bundled, ["capture-pane", "-p", "-J", "-t", id]).split(RESUME).length - 1)
    .reduce((sum, times) => sum + Math.min(times, 1), 0);

for (const [what, line] of [
  ["a session of the config", "new-session -d -s api"],
  ["one with a program and a window name", "new-session -s api -n mine 'sleep 600'"],
] as const)
  it.skipIf(!ready)(
    `gives a saved session its name back from ${what}`,
    async () => {
      const before = shape();
      conf(`${line}\nnew-session -d -s notes\nnew-session -d -s extra\nset -g status 2\n`);
      const result = upgrade("--yes", "--end-running-agents");
      expect(result.status, result.message).toBe("upgraded");
      // A session of the config that has no saved one stays.
      expect(sessions()).toEqual(["api", "extra", "notes"]);
      run(bundled, ["kill-session", "-t", "=extra"]);
      expect(shape()).toEqual(before);
      await vi.waitFor(() => expect(opened()).toBe(1), WAIT);

      // The printed line starts the server with that config as well.
      run(bundled, ["kill-server"]);
      const again = paste(`tmux-ide ${restoreArgs("--resume-agents").join(" ")}`);
      expect(again, again.text).toMatchObject({ code: 0 });
      run(bundled, ["kill-session", "-t", "=extra"]);
      expect(shape()).toEqual(before);
      expect(run(bundled, ["show-options", "-gv", "status"]).trim()).toBe("2");
    },
    LIVE_TIMEOUT_MS,
  );

/** The other session `api` was not ended, and the printed line keeps it under another name. */
async function expectKept(result: { message?: string; code?: number | null }, before: string[]) {
  const pids = (session: string) =>
    run(bundled, ["list-panes", "-s", "-t", `=${session}`, "-F", "#{pane_pid}"]);
  const other = pids("api");
  expect(result.message).toMatch(/session api on this server is not the saved one/u);
  const line = /To bring the saved api back and keep api as api-2, run: (.+)$/u.exec(
    result.message!,
  )?.[1];
  expect(line, result.message).toBeDefined();
  // Without the renames the line changes nothing and says so.
  const bare = paste(line!.slice(line!.indexOf("tmux-ide restore")));
  expect(bare.code, bare.text).toBe(1);
  expect(bare.text).toMatch(/session api on this server is not the saved one/u);
  // The same line, though this command has its own path for the tmux client.
  const rename = line!.slice(line!.indexOf(" -S "));
  expect(bare.text).toContain(rename);
  expect(pids("api")).toBe(other);

  const repaired = paste(line!);
  expect(repaired.code, repaired.text).toBe(0);
  expect(pids("api-2")).toBe(other);
  const saved = pids("api");

  // The line again, and once more after the other session was closed.
  for (const close of [false, true]) {
    if (close) run(bundled, ["kill-session", "-t", "=api-2"]);
    const again = paste(line!);
    expect(again.code, again.text).toBe(0);
    expect(again.text).toMatch(/Nothing to rename\./u);
    expect(again.text).toMatch(/skipped api, notes \(already running\)/u);
    expect(pids("api")).toBe(saved);
  }
  expect(shape()).toEqual(before);
}

for (const [who, prefix] of [
  ["a plugin", "run-shell"],
  ["a plugin in the background", "run-shell -b"],
])
  it.skipIf(!ready)(
    `never ends a session that ${who} started, and says how to get the saved one back`,
    async () => {
      const before = shape();
      conf(`${prefix} "'${stock}' -S '${socket}' new-session -d -s api 'sleep 600'"\n`);
      const result = upgrade("--yes", "--end-running-agents");
      expect(result).toMatchObject({ code: 1, status: "failed" });
      await expectKept(result, before);
    },
    LIVE_TIMEOUT_MS,
  );

it.skipIf(!ready)(
  "never ends a session of the config that someone attached to",
  async () => {
    conf("new-session -d -s api\n");
    const before = shape();
    const list = `'${bundled}' -S '${socket}' list-sessions -F '#{session_name} #{session_attached}'`;
    // At the last moment: right before the call that would end the session.
    const client = `sleep 600 | '${bundled}' -S '${socket}' -C attach-session -t =api`;
    const attach = `(${client}) >/dev/null 2>&1 & until ${list} | grep -q 'api 1'; do sleep .05; done`;
    const result = await finishWith(trapped(attach, "if-shell -F -t"));
    onTestFinished(() => {
      for (const line of processesAt(join(dir, "s")))
        sendSignal(Number.parseInt(line, 10), "SIGTERM");
    });
    expect(result).toMatchObject({ status: "failed", restored: ["notes"], failed: ["api"] });
    expect(run(bundled, ["list-clients", "-t", "=api"]).trim()).not.toBe("");
    await expectKept(result, before);
  },
  LIVE_TIMEOUT_MS,
);

it.skipIf(!ready)(
  "never ends a session of a server that something else started",
  async () => {
    const before = shape();
    conf("new-session -d -s api\n");
    const io = createUpgradeIo({ target: { socketPath: socket }, cliEntry: cliPath, json: true });
    const snapshotPath = join(dir, "snapshot.json");
    writeFileSync(snapshotPath, JSON.stringify(io.collect(bundled, socket)));
    const server = { ...io.identify(bundled)!, host: "h", features: "stock" as const };
    const kill = io.kill.bind(io);
    io.kill = (client, target) => {
      kill(client, target);
      expect(io.serverGone(client, target)).toBe(true);
      run(stock, ["new-session", "-d", "-s", "zz-other"]);
      expect(sessions()).toEqual(["api", "zz-other"]);
    };
    const work = { server, client: bundled, snapshotPath, resumeAgents: false };
    const result = await finishUpgrade(io, work);
    expect(result).toMatchObject({ status: "failed", restored: ["notes"], failed: ["api"] });
    const left = () => shape().filter((line) => !line.startsWith("zz-other "));
    run(bundled, ["kill-session", "-t", "=zz-other"]);
    expect(left()).not.toEqual(before);
    await expectKept(result, before);
  },
  LIVE_TIMEOUT_MS,
);

/**
 * The background worker as its own process, on a tmux that runs `trap` once,
 * when the third window is made. There, $PPID is the worker.
 */
async function workerWith(trap: string) {
  growOldServer();
  const before = [shapeUnnumbered(), windows()];
  const once = join(dir, "trapped");
  const client = trapped(`[ -e '${once}' ] || { : > '${once}'; ${trap}; }`);
  const io = createUpgradeIo({ target: { socketPath: socket }, cliEntry: cliPath, json: true });
  const folder = join(dir, "state", "upgrades", "t");
  mkdirSync(folder, { recursive: true });
  const snapshotPath = join(folder, "snapshot.json");
  writeFileSync(snapshotPath, JSON.stringify(io.collect(bundled, socket)));
  const server = { ...io.identify(bundled)!, host: "h", features: "stock" as const };
  const state = join(folder, "worker.json");
  writeFileSync(state, JSON.stringify({ server, client, snapshotPath, resumeAgents: true }));
  const worker = spawn(process.execPath, [cliPath, "servers", "upgrade", "--continue", state], {
    cwd: dir,
    env,
    stdio: "ignore",
  });
  onTestFinished(() => void worker.kill("SIGKILL"));
  const exited = new Promise<number | null>((resolve) => worker.on("exit", resolve));
  await vi.waitFor(() => expect(existsSync(once)).toBe(true), WAIT);
  return { before, worker, exited, now: () => [shapeUnnumbered(), windows()] };
}

for (const signal of ["HUP", "INT", "TERM"])
  it.skipIf(!ready)(
    `finishes the restore when the worker itself gets SIG${signal} halfway`,
    async () => {
      const { before, exited, now } = await workerWith(`kill -${signal} $PPID`);
      expect(await exited).toBe(0);
      expect(now()).toEqual(before);
    },
    LIVE_TIMEOUT_MS,
  );

it.skipIf(!ready)(
  "finishes with the printed line what a killed worker left half built",
  async () => {
    const { before, exited, now } = await workerWith("kill -9 $PPID; sleep .3; exit 1");
    await exited;
    expect(now()).not.toEqual(before);
    const line = `tmux-ide ${restoreArgs("--resume-agents").join(" ")}`;
    const first = paste(line);
    expect(first.code, first.text).toBe(0);
    expect(now()).toEqual(before);
    await vi.waitFor(() => expect(opened()).toBe(1), WAIT);
    // Again: everything is there, so nothing is touched.
    const pids = run(bundled, ["list-panes", "-a", "-F", "#{pane_pid}"]);
    const again = paste(line);
    expect(again.code, again.text).toBe(0);
    expect(again.text).toMatch(/skipped api, notes \(already running\)/u);
    expect(run(bundled, ["list-panes", "-a", "-F", "#{pane_pid}"])).toBe(pids);
  },
  LIVE_TIMEOUT_MS,
);

const panesOfApi = () => run(bundled, ["list-panes", "-s", "-t", "=api", "-F", "#{pane_pid}"]);
/** Types a command, and waits for the process with this command line. */
async function type(command: string, process = command) {
  run(bundled, ["send-keys", "-t", "api:", command, "Enter"]);
  await vi.waitFor(() => expect(processesAt(process)).not.toEqual([]), WAIT);
}
const USES = {
  "runs a program in": () => type(`tail -f /dev/null ${join(dir, "a")}`),
  "runs a script in": () => {
    writeFileSync(join(dir, "work.sh"), "while :; do sleep 1; done\n");
    return type(`/bin/bash ${join(dir, "work.sh")}`);
  },
  "runs a job behind the prompt of": () =>
    type(`tail -f ${join(dir, "home", ".profile")} /dev/null &`, `tail -f ${dir}`),
  // Between two rounds the shell has no child and can be asleep, as at its prompt.
  "runs a fast loop in": async () => {
    const started = join(dir, "looping");
    const loop = `: > '${started}'; while :; do /usr/bin/true; done`;
    run(bundled, ["send-keys", "-t", "api:", loop, "Enter"]);
    await vi.waitFor(() => expect(existsSync(started)).toBe(true), WAIT);
  },
  "opened a window with a program in": async () => {
    run(bundled, ["new-window", "-d", "-t", "api:", "sleep 600"]);
  },
  // At its prompt, but the restore opens no pane with a command.
  "opened a shell of their own in": async () => {
    run(bundled, ["new-window", "-d", "-t", "api:", "exec /bin/bash --norc"]);
  },
  // And left it again: what was typed there can't be seen any more.
  "attached once to": async () => {
    const seen = () =>
      run(bundled, ["display-message", "-p", "-t", "api:", "#{session_last_attached}"]);
    const client = spawn(bundled, ["-S", socket, "-C", "attach-session", "-t", "=api"], { env });
    const left = new Promise((resolve) => client.on("exit", resolve));
    await vi.waitFor(() => expect(seen().trim()).not.toBe(""), WAIT);
    client.stdin.end();
    await left;
  },
};
for (const [use, start] of Object.entries(USES))
  it.skipIf(!ready)(
    `keeps a half-built session that someone ${use}, names it and exits 1`,
    async () => {
      const { before, exited, now } = await workerWith("kill -9 $PPID; sleep .3; exit 1");
      await exited;
      await start();
      const kept = panesOfApi();
      const line = `tmux-ide ${restoreArgs().join(" ")}`;
      const refused = paste(line);
      expect(refused.code, refused.text).toBe(1);
      expect(refused.text).toMatch(/session api is only partly rebuilt/u);
      expect(refused.text).not.toMatch(/skipped api/u);
      expect(panesOfApi()).toBe(kept);
      // It says what to end; after that the same line brings it back.
      const end = /end it first \((.+)\)\./u.exec(refused.text)?.[1];
      const repaired = paste(`${end} && ${line}`);
      expect(repaired.code, repaired.text).toBe(0);
      expect(now()).toEqual(before);
    },
    LIVE_TIMEOUT_MS,
  );

it.skipIf(!ready)(
  "leaves the sessions to a worker that is still at it",
  async () => {
    const { before, worker, exited, now } = await workerWith("kill -STOP $PPID");
    const line = `tmux-ide ${restoreArgs().join(" ")}`;
    const panes = () =>
      run(bundled, ["list-panes", "-a", "-F", "#{session_name} #{window_id} #{pane_pid}"]);
    const half = panes();
    const refused = paste(line);
    expect(refused.code, refused.text).toBe(1);
    expect(refused.text).toContain(`Process ${worker.pid} is still rebuilding api`);
    expect(panes()).toBe(half);
    worker.kill("SIGCONT");
    expect(await exited).toBe(0);
    expect(now()).toEqual(before);
  },
  LIVE_TIMEOUT_MS,
);

it.skipIf(!ready)(
  "rebuilds on the named server only, also while another one runs on the default socket",
  () => {
    const before = shape();
    expect(upgrade("--yes", "--end-running-agents").status).toBe("upgraded");
    run(bundled, ["kill-server"]);
    const named = socket;
    socket = join(dir, `tmux-${process.getuid!()}`, "default");
    mkdirSync(dirname(socket), { mode: 0o700, recursive: true });
    run(stock, ["-f", "/dev/null", "new-session", "-d", "-s", "api", "-n", "mine", "sleep 600"]);
    const mine = shape();
    socket = named;
    const result = paste(`tmux-ide ${restoreArgs().join(" ")}`);
    expect(result.code, result.text).toBe(0);
    expect(shape()).toEqual(before);
    socket = join(dir, `tmux-${process.getuid!()}`, "default");
    expect(shape()).toEqual(mine);
    socket = named;
  },
  LIVE_TIMEOUT_MS,
);

it.skipIf(!ready)(
  "compares what runs with the snapshot when the printed line is run later",
  async () => {
    const before = shape();
    // Longer than the second that tmux counts in, from the start of the server.
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    // The old server still runs: these are the saved sessions, nothing is missing.
    expect(upgrade().status).toBe("preview");
    const line = () => paste(`tmux-ide ${restoreArgs().join(" ")}`);
    const early = line();
    expect(early.code, early.text).toBe(0);
    expect(shape()).toEqual(before);

    rmSync(join(dir, "state", "upgrades"), { recursive: true });
    expect(upgrade("--yes", "--end-running-agents").status).toBe("upgraded");
    run(bundled, ["kill-pane", "-t", "api:code.1"]);
    const late = line();
    expect(late.code, late.text).toBe(1);
    expect(late.text).toMatch(/session api came back with 1 panes, the snapshot has 2/u);
    expect(sessions()).toEqual(["api", "notes"]);
  },
  LIVE_TIMEOUT_MS,
);

/** The command in a message that says that nobody knows. It stands at the end. */
const safeCommand = (message: string) =>
  /safe either way: .*doesn't answer: (tmux-ide restore .+)$/u.exec(message)?.[1] ?? "";
/** Right before the call that ends the old server. The trial's servers end without this guard. */
const ENDS = "kill-server display-message -p identity-mismatch";
/**
 * Sends the call with a small environment. tmux sends that first, and on macOS a
 * paused server takes some 8 KB in all: with more, the command never leaves the
 * client, and the server doesn't end when it goes on.
 */
const SENDS = `exec /usr/bin/env -i PATH=/usr/bin:/bin TERM=xterm-256color '${bundled}' "$@"`;
const lives = (pid: string) => {
  try {
    return Boolean(process.kill(Number(pid), 0));
  } catch {
    return false;
  }
};
const wake = (pid: string) => lives(pid) && sendSignal(pid, "SIGCONT");

/**
 * A shell line that stops the server and fills its queue, and what frees the queue
 * again. `pid` can be a variable of that shell; then `free` needs the number.
 */
function fullQueue(pid: string) {
  const [script, full, filler] = ["fill.mjs", "full", "filler"].map((name) => join(dir, name));
  writeFileSync(
    script!,
    `import { connect } from "node:net";
import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(filler)}, String(process.pid));
const held = [];
for (let refused = false; !refused && held.length < 600; ) {
  const socket = connect(${JSON.stringify(socket)});
  refused = await new Promise((resolve) => {
    socket.once("connect", () => resolve(false));
    socket.on("error", () => resolve(true));
  });
  if (!refused) held.push(socket);
}
writeFileSync(${JSON.stringify(full)}, "");
setInterval(() => {}, 1000);
`,
  );
  return {
    fill: `kill -STOP ${pid}; '${process.execPath}' '${script}' >/dev/null 2>&1 & until [ -e '${full}' ]; do sleep .05; done`,
    async free(paused = pid) {
      sendSignal(readFileSync(filler!, "utf8"), "SIGKILL");
      wake(paused);
      await vi.waitFor(() => expect(sessions()).toEqual(["api", "notes"]), WAIT);
    },
  };
}

it.skipIf(!ready)(
  "says that nobody knows whether a frozen server ended, with a command that is safe either way",
  async () => {
    const before = shape();
    const pid = serverPid();
    paused.push(testServer(Number(pid)));
    const result = await finishWith(trapped(`kill -STOP ${pid}; ${SENDS}`, ENDS));
    expect(result.status).toBe("failed");
    expect(result.message).toMatch(
      /^tmux if-shell did not answer within 10 s\. Nobody knows whether the old server ended\. It can still end later, together with its sessions\. Snapshot: /u,
    );
    expect(result.message).not.toMatch(/still running|refused/u);
    const line = safeCommand(result.message);

    // While it is frozen, neither the command nor another upgrade changes anything.
    const stopped = paste(line);
    expect(stopped.code, stopped.text).toBe(1);
    expect(stopped.text).toMatch(/Nothing was changed/u);
    const refused = upgrade("--yes", "--end-running-agents");
    expect(refused.code).toBe(1);
    expect(`${refused.stdout}${refused.stderr}`).toMatch(
      /Could not read the server at .*did not answer within 10 s\. Nothing was stopped\./u,
    );
    expect(lives(pid)).toBe(true);

    // It goes on, and carries out what it was told.
    wake(pid);
    await vi.waitFor(() => expect(lives(pid)).toBe(false), WAIT);
    const none = upgrade("--yes", "--end-running-agents");
    expect(none.code).toBe(1);
    expect(`${none.stdout}${none.stderr}`).toMatch(/No tmux server is running here/u);
    const back = paste(line);
    expect(back.code, back.text).toBe(0);
    expect(shape()).toEqual(before);
    expect(upgrade("--yes").status).toBe("already-full");
  },
  LIVE_TIMEOUT_MS,
);

it.skipIf(!ready)(
  "goes on by itself when the old server ends just after the limit",
  async () => {
    const before = shape();
    const pid = serverPid();
    paused.push(testServer(Number(pid)));
    const late = `kill -STOP ${pid}; (sleep 12; kill -CONT ${pid}) >/dev/null 2>&1 & ${SENDS}`;
    const result = await finishWith(trapped(late, ENDS));
    expect(result.status, result.message).toBe("upgraded");
    expect(shape()).toEqual(before);
  },
  LIVE_TIMEOUT_MS,
);

it.skipIf(!ready)(
  "doesn't take a full queue for a server that ended, and leaves its sessions alone",
  async () => {
    const before = shape();
    const pid = serverPid();
    paused.push(testServer(Number(pid)));
    const queue = fullQueue(pid);
    // A restore knows the sessions of the snapshot by their age, in whole seconds.
    await new Promise((resolve) => setTimeout(resolve, 2_100));
    const result = await finishWith(trapped(queue.fill, ENDS));
    expect(result.status).toBe("failed");
    expect(result.message).toMatch(/Nobody knows whether the old server ended\./u);
    expect(result.message).not.toMatch(/still running|did not come back|No session/u);

    await queue.free();
    // The server never got it, so the command finds everything there.
    const again = paste(safeCommand(result.message));
    expect(again.code, again.text).toBe(0);
    expect(again.text).toMatch(/skipped api, notes \(already running\)/u);
    expect(serverPid()).toBe(pid);
    expect(shape()).toEqual(before);
    expect(upgrade("--yes", "--end-running-agents").status).toBe("upgraded");
    expect(shape()).toEqual(before);
  },
  LIVE_TIMEOUT_MS,
);

it.skipIf(!ready).each(["paused", "paused, with a full queue"])(
  "starts no second server when the new one is %s once the sessions are back",
  async (how) => {
    // A restore knows the sessions of the snapshot by their age, in whole seconds.
    await new Promise((resolve) => setTimeout(resolve, 2_100));
    const before = shape();
    const old = serverPid();
    const rebuilt = join(dir, "rebuilt");
    const queue = fullQueue("$new");
    const freeze = how === "paused" ? "kill -STOP $new" : queue.fill;
    // The hidden session ends when the rebuild is done; the next list is the look at it.
    const client = trapped(
      `case "$*" in *"kill-session -t =_tmux-ide-upgrade"*) : > '${rebuilt}';; *list-panes*) if [ -e '${rebuilt}' ] && [ ! -e '${rebuilt}-seen' ]; then new=$('${bundled}' -S '${socket}' display-message -p '#{pid}'); echo $new > '${rebuilt}-seen'; ${freeze}; fi;; esac`,
      socket,
    );
    const result = await finishWith(client);
    const pid = readFileSync(`${rebuilt}-seen`, "utf8").trim();
    paused.push(testServer(Number(pid)));
    expect(pid).not.toBe(old);
    expect(result.status, result.message).toBe("failed");
    expect(result.message).toMatch(
      /Nobody knows which of your sessions are back on the new one\./u,
    );
    const line = safeCommand(result.message);

    if (how === "paused") wake(pid);
    else await queue.free(pid);
    expect(serverPid()).toBe(pid);
    expect(shape()).toEqual(before);
    const again = paste(line);
    expect(again.code, again.text).toBe(0);
    expect(serverPid()).toBe(pid);
    expect(shape()).toEqual(before);
  },
  LIVE_TIMEOUT_MS,
);

it.skipIf(!ready)(
  "stops when the new server goes silent halfway, and the printed command finishes it",
  async () => {
    const frozen = join(dir, "frozen");
    const { before, exited, now } = await workerWith(
      `new=$('${bundled}' -S '${socket}' display-message -p '#{pid}'); echo $new > '${frozen}'; kill -STOP $new`,
    );
    const code = await exited;
    const pid = readFileSync(frozen, "utf8").trim();
    paused.push(testServer(Number(pid)));
    expect(code).toBe(1);
    const folder = join(dir, "state", "upgrades", "t");
    const said = readdirSync(folder)
      .map((name) => readFileSync(join(folder, name), "utf8"))
      .join("\n");
    expect(said).toMatch(/tmux new-window did not answer within 10 s\./u);
    expect(said).toMatch(/Nobody knows which of your sessions are back on the new one\./u);
    wake(pid);
    const again = paste(`tmux-ide ${restoreArgs("--resume-agents").join(" ")}`);
    expect(again.code, again.text).toBe(0);
    expect(now()).toEqual(before);
    expect(serverPid()).toBe(pid);
  },
  LIVE_TIMEOUT_MS,
);

it.skipIf(!ready)("tells a stock server from one that it can't read", () => {
  const io = createUpgradeIo({ target: { socketPath: socket }, cliEntry: cliPath, json: true });
  expect(io.features(bundled, socket)).toBe("stock");
});

it.skipIf(!ready)(
  "doesn't say that no server runs when its queue is full",
  async () => {
    const pid = serverPid();
    paused.push(testServer(Number(pid)));
    const queue = fullQueue(pid);
    spawnSync("/bin/sh", ["-c", queue.fill], { env, stdio: "ignore", timeout: COMMAND_MS });
    const result = upgrade("--yes", "--end-running-agents");
    expect(result.code).toBe(1);
    const said = `${result.stdout}${result.stderr}`;
    expect(said).toMatch(/Could not read the server at .*\. Nothing was stopped\./su);
    expect(said).not.toMatch(/No tmux server is running/u);
    await queue.free();
    expect(serverPid()).toBe(pid);
  },
  LIVE_TIMEOUT_MS,
);

it.skipIf(!ready)(
  "upgrades and restores in a locale without UTF-8 too",
  () => {
    run(stock, ["-u", "rename-session", "-t", "=notes", "w\u00f6rk"]);
    delete env.LANG;
    env.LC_ALL = "C";
    const names = () =>
      run(bundled, ["-u", "list-sessions", "-F", "#{session_name}"]).trim().split("\n").sort();
    const before = shape();
    const result = upgrade("--yes", "--end-running-agents");
    expect(result.status, `${result.stdout}${result.stderr}`).toBe("upgraded");
    expect([names(), shape()]).toEqual([["api", "w\u00f6rk"], before]);
    run(bundled, ["kill-server"]);
    const back = paste(`tmux-ide ${restoreArgs().join(" ")}`);
    expect(back.code, back.text).toBe(0);
    expect([names(), shape()]).toEqual([["api", "w\u00f6rk"], before]);
  },
  LIVE_TIMEOUT_MS,
);
