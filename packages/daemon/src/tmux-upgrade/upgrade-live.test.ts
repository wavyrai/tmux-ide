/**
 * `tmux-ide servers upgrade` against real servers on private sockets (#766).
 * Every server lives at `-S <mkdtemp>/s`; HOME, XDG_CONFIG_HOME, TMUX_IDE_HOME
 * and TMUX_TMPDIR point into the same temp folder, so no user config, state
 * or default socket is read or written. Skipped without a bundled tmux and a
 * stock tmux to start the old server with.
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
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { resolveBundledTmux } from "../lib/bundled-tmux.ts";
import { serverAnswers } from "../lib/tmux-client-execution.ts";
import { nativeCommands } from "../lib/tmux-server-features.ts";
import type { FleetSnapshot } from "../tui/chrome/snapshot.ts";
import { createUpgradeIo } from "./io.ts";
import { layoutGeometry } from "./layout.ts";
import { finishUpgrade } from "./run.ts";

const root = fileURLToPath(new URL("../../../../", import.meta.url));
const cliPath = join(root, "bin/cli.js");

function findBundle(): string | null {
  try {
    return resolveBundledTmux([cliPath]);
  } catch {
    return null;
  }
}
const bundled = findBundle();
const stock = [process.env.TMUX_IDE_TEST_STOCK_TMUX, "/opt/homebrew/bin/tmux", "/usr/bin/tmux"]
  .filter((path): path is string => Boolean(path) && existsSync(path!))
  .find((path) => realpathSync(path) !== (bundled && realpathSync(bundled)));
const ready = Boolean(bundled && stock && existsSync(cliPath));
/** Each live test owns real servers; a hung one fails here instead of stalling the lane. */
const LIVE_TIMEOUT_MS = 120_000;

let dir = "";
let socket = "";
let env: NodeJS.ProcessEnv = {};

const run = (binary: string, args: readonly string[]) =>
  execFileSync(binary, ["-S", socket, ...args], {
    env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 5000,
  });
const serverPid = () => run(bundled!, ["display-message", "-p", "-t", "api", "#{pid}"]).trim();
const shape = () =>
  run(bundled!, [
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
    { cwd: dir, env, encoding: "utf8", timeout: 60_000 },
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
  // The old server: stock tmux, no config, two sessions, a split, folders and titles.
  const old = (...args: string[]) =>
    execFileSync(stock!, ["-S", socket, "-f", "/dev/null", ...args], { env, timeout: 5000 });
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

afterEach(() => {
  if (!ready) return;
  for (const binary of [bundled!, stock!])
    try {
      execFileSync(binary, ["-S", socket, "kill-server"], { env, stdio: "ignore", timeout: 5000 });
    } catch {
      // Already gone.
    }
  rmSync(dir, { recursive: true, force: true });
});

it.skipIf(!ready)(
  "moves a stock server onto the bundled tmux and restores every session",
  () => {
    // An agent that reports idle does not need --end-running-agents.
    const now = Math.floor(Date.now() / 1000);
    run(stock!, ["set-option", "-p", "-t", "api:code.1", "@agent_state", `idle:${now}`]);
    const before = shape();
    const oldPid = serverPid();
    expect(nativeCommands((args) => run(bundled!, args))).toBe("stock");

    const result = upgrade("--yes");
    expect(result.code, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(result.status).toBe("upgraded");

    expect(shape()).toEqual(before);
    const newPid = serverPid();
    expect(newPid).not.toBe(oldPid);
    expect(nativeCommands((args) => run(bundled!, args))).toBe("full");
    // The hidden session that started the new server is gone.
    expect(
      run(bundled!, ["list-sessions", "-F", "#{session_name}"]).trim().split("\n").sort(),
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
    run(stock!, ["set-option", "-p", "-t", "api:code.1", "@agent_state", `working:${now}`]);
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
    run(stock!, ["set-option", "-p", "-t", "api:code.1", "@agent_state", `idle:${now}`]);
    const before = shape();
    const oldPid = serverPid();
    const inside = { ...env, TMUX: `${socket},${oldPid},0` };
    const result = spawnSync(
      process.execPath,
      [cliPath, "servers", "upgrade", "--socket-path", socket, "--json", "--yes"],
      { cwd: dir, env: inside, encoding: "utf8", timeout: 60_000 },
    );
    expect(result.status, result.stderr).toBe(0);
    const handed = JSON.parse(result.stdout.trim()) as { status: string; message: string };
    expect(handed.status).toBe("handed-off");
    const log = /Log: (\S+)$/u.exec(handed.message)?.[1];
    expect(log).toBeDefined();
    await vi.waitFor(() => expect(readFileSync(log!, "utf8")).toMatch(/ upgraded: /u), {
      timeout: 30_000,
      interval: 200,
    });
    expect(serverPid()).not.toBe(oldPid);
    expect(shape()).toEqual(before);
    expect(nativeCommands((args) => run(bundled!, args))).toBe("full");
  },
  LIVE_TIMEOUT_MS,
);

it.skipIf(!ready)(
  "finishes the restore when run inside a pane of the target with TMUX unset (the review's reproduction)",
  async () => {
    const now = Math.floor(Date.now() / 1000);
    run(stock!, ["set-option", "-p", "-t", "api:code.1", "@agent_state", `idle:${now}`]);
    const oldPid = serverPid();
    const out = join(dir, "inside.json");
    // The pane dies with the old server; before the fix, so did the restore. It
    // stays open after the command, as a shell would (`sleep` stands in for it).
    run(stock!, [
      "new-window",
      "-d",
      "-t",
      "notes",
      "-n",
      "upg",
      `env -u TMUX '${process.execPath}' '${cliPath}' servers upgrade --socket-path '${socket}' --yes --json > '${out}' 2>&1; sleep 600`,
    ]);
    await vi.waitFor(
      () => {
        expect(serverPid(), existsSync(out) ? readFileSync(out, "utf8") : "no output yet").not.toBe(
          oldPid,
        );
        expect(nativeCommands((args) => run(bundled!, args))).toBe("full");
        const sessions = run(bundled!, ["list-sessions", "-F", "#{session_name}"])
          .trim()
          .split("\n");
        expect(sessions.sort()).toEqual(["api", "notes"]);
      },
      { timeout: 60_000, interval: 250 },
    );
    const [folder] = readdirSync(join(dir, "state", "upgrades"));
    await vi.waitFor(
      () =>
        expect(readFileSync(join(dir, "state", "upgrades", folder!, "log"), "utf8")).toMatch(
          / upgraded: /u,
        ),
      { timeout: 30_000, interval: 200 },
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
      run(stock!, ["set-option", "-p", "-t", "api:code.1", "@agent_state", `idle:${now}`]);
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
        {
          timeout: 30_000,
          interval: 20,
        },
      );
      expect(stderr).toMatch(
        /If the sessions do not come back, run: tmux-ide restore --from \S+snapshot\.json/u,
      );
      child.kill(signal);
      await exited;
      await vi.waitFor(
        () => {
          expect(serverPid()).not.toBe(oldPid);
          expect(shape()).toEqual(before);
        },
        { timeout: 60_000, interval: 250 },
      );
      expect(nativeCommands((args) => run(bundled!, args))).toBe("full");
    },
    LIVE_TIMEOUT_MS,
  );

it.skipIf(!ready)(
  "ends the server only when both its pid and start time match",
  () => {
    const io = createUpgradeIo({ target: { socketPath: socket }, cliEntry: cliPath, json: true });
    const facts = io.identify(bundled!)!;
    const server = { ...facts, host: "h", features: "stock" as const };
    expect(() => io.kill(bundled!, { ...server, startTime: facts.startTime + 1 })).toThrow(
      /another server/,
    );
    expect(() => io.kill(bundled!, { ...server, pid: facts.pid + 1 })).toThrow(/another server/);
    expect(serverPid()).toBe(String(facts.pid));
    io.kill(bundled!, server);
    expect(io.serverGone(bundled!, socket)).toBe(true);
  },
  LIVE_TIMEOUT_MS,
);

it.skipIf(!ready)(
  "reads the binary of a server started by its PATH name",
  () => {
    const other = join(dir, "by-name");
    execFileSync("tmux", ["-S", other, "-f", "/dev/null", "new-session", "-d", "-s", "x"], {
      env: { ...env, PATH: `${dirname(stock!)}:/usr/bin:/bin` },
      timeout: 5000,
    });
    try {
      const io = createUpgradeIo({ target: { socketPath: other }, cliEntry: cliPath, json: true });
      const facts = io.identify(bundled!)!;
      expect(realpathSync(facts.executable)).toBe(realpathSync(stock!));
    } finally {
      execFileSync(stock!, ["-S", other, "kill-server"], { env, stdio: "ignore" });
    }
  },
  LIVE_TIMEOUT_MS,
);

it.skipIf(!ready)(
  "does not read a stale socket as a running server",
  async () => {
    const stale = join(dir, "stale");
    execFileSync(stock!, ["-S", stale, "-f", "/dev/null", "new-session", "-d", "-s", "x"], {
      env,
      timeout: 5000,
    });
    const pid = Number(
      execFileSync(stock!, ["-S", stale, "display-message", "-p", "-t", "x", "#{pid}"], {
        env,
        encoding: "utf8",
      }).trim(),
    );
    // Asked only after the kill: a running server is remembered per socket path.
    process.kill(pid, "SIGKILL");
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), { timeout: 5000 });
    expect(existsSync(stale)).toBe(true);
    expect(serverAnswers(stale, bundled!)).toBe(false);
    expect(serverAnswers(socket, bundled!)).toBe(true);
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
        timeout: 60_000,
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
    run(stock!, ["set-option", "-p", "-t", "api:code.1", "@agent_state", `idle:${now}`]);
    run(stock!, ["new-session", "-d", "-s", "_work", "sleep 600"]);
    const oldPid = serverPid();
    const refused = upgrade("--yes");
    expect(refused.code).toBe(1);
    expect(refused.status).toBe("refused");
    expect(refused.message).toMatch(/1 pane in sessions that are not restored run something/);
    expect(serverPid()).toBe(oldPid);
  },
  LIVE_TIMEOUT_MS,
);

/** More of what a user's server has: many panes, nested splits, a gap in the window numbers. */
function growOldServer() {
  const old = (...args: string[]) => run(stock!, args);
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
  run(bundled!, ["list-windows", "-a", "-F", "#{session_name} #{window_name} #{window_active}"])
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
    expect(nativeCommands((args) => run(bundled!, args))).toBe("full");
  },
  LIVE_TIMEOUT_MS,
);

const floats = ready && run38(["list-commands"]).includes("new-pane");
function run38(args: readonly string[]): string {
  return execFileSync(stock!, args, { encoding: "utf8", timeout: 5000 });
}

it.skipIf(!ready || !floats)(
  "refuses, and stops nothing, when the bundled tmux can't rebuild a window",
  () => {
    run(stock!, ["new-pane", "-t", "notes:main", "sleep 600"]);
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
 * The bundled tmux behind a script that runs `trap` for each call that opens a
 * window on the real socket, so the trial run (on its own socket) succeeds.
 */
function trapped(trap: string): string {
  const path = join(dir, "tmux-trapped");
  writeFileSync(
    path,
    `#!/bin/sh\nexport HOME='${env.HOME}'\ncase "$*" in *"${socket} new-window"*) ${trap};; esac\nexec '${bundled}' "$@"\n`,
    { mode: 0o755 },
  );
  return path;
}
async function finishWith(client: string) {
  const io = createUpgradeIo({ target: { socketPath: socket }, cliEntry: cliPath, json: true });
  const snapshotPath = join(dir, "snapshot.json");
  writeFileSync(snapshotPath, JSON.stringify(io.collect(bundled!, socket)));
  const server = { ...io.identify(bundled!)!, host: "h", features: "stock" as const };
  return finishUpgrade(io, { server, client, snapshotPath, resumeAgents: false });
}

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
const oldBinaries = () => ({ ...env, PATH: `${dirname(stock!)}:/usr/bin:/bin` });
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
  const shell = join(dir, "user-shell");
  writeFileSync(shell, `#!/bin/sh\necho shell >> '${ran}'\nexec /bin/sh "$@"\n`, { mode: 0o755 });
  const client = join(dir, "tmux-logged");
  writeFileSync(
    client,
    `#!/bin/sh\nexport HOME='${env.HOME}' XDG_CONFIG_HOME='${env.XDG_CONFIG_HOME}' SHELL='${shell}'\necho "$*" >> '${calls}'\ncase "$*" in *kill-server) sleep .3;; esac\n${replace}\nexec '${bundled}' "$@"\n`,
    { mode: 0o755 },
  );
  const io = createUpgradeIo({ target: { socketPath: socket }, cliEntry: cliPath, json: true });
  const snapshot: FleetSnapshot = io.collect(bundled!, socket);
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
    const result = await trial();
    expect(result.features).toBe("full");
    expect(result.missing).toEqual([]);
    expect(result.ran).toBe("");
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
        { timeout: 30_000, interval: 5 },
      );
      child.kill(signal);
      expect(await exited).toBe(code);
      expect([...readdirSync(temporary), ...processesAt(temporary)]).toEqual([]);
      expect(serverPid()).toBe(oldPid);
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
      { timeout: 30_000, interval: 5 },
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
      expect(nativeCommands((args) => run(bundled!, args))).toBe("full");

      // The printed line does the same, with another tmux first on the PATH.
      run(bundled!, ["kill-server"]);
      const [folder] = readdirSync(join(dir, "state", "upgrades"));
      const from = join(dir, "state", "upgrades", folder!, "snapshot.json");
      const again = spawnSync(
        process.execPath,
        [cliPath, "restore", "--from", from, "--socket-path", socket],
        { cwd: dir, env: oldBinaries(), encoding: "utf8", timeout: 60_000 },
      );
      expect(again.stderr).toMatch(why);
      expect(shape()).toEqual(before);
      expect(nativeCommands((args) => run(bundled!, args))).toBe("full");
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
    writeFileSync(from, JSON.stringify(io.collect(bundled!, socket)));
    run(stock!, ["kill-server"]);
    // As after a reboot: tmux's own folder is not there.
    const result = spawnSync(process.execPath, [cliPath, "restore", "--from", from], {
      cwd: dir,
      env: oldBinaries(),
      encoding: "utf8",
      timeout: 60_000,
    });
    expect(result.stderr).toMatch(/Your tmux config is not loaded/u);
    // The rest of this test, and its cleanup, read that server.
    socket = join(dir, `tmux-${process.getuid!()}`, "default");
    expect(shape()).toEqual(before);
    expect(nativeCommands((args) => run(bundled!, args))).toBe("full");
  },
  LIVE_TIMEOUT_MS,
);

it.skipIf(!ready)(
  "stops nothing when the running server shows that its config ends sessions",
  () => {
    run(stock!, ["set-hook", "-g", "session-created", "kill-server"]);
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
    run(stock!, ["new-window", "-t", "api:", "-n", "logs", "-c", join(dir, "c")]);
    run(stock!, ["new-session", "-d", "-s", "view", "-t", "api"]);
    run(stock!, ["select-window", "-t", "view:code"]);
    const before = [shape(), windows()];
    const result = upgrade("--yes", "--end-running-agents");
    expect(result.status, result.message).toBe("upgraded");
    expect([shape(), windows()]).toEqual(before);
    const ids = (session: string) =>
      run(bundled!, ["list-panes", "-s", "-t", session, "-F", "#{pane_id}"]);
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
    run(stock!, ["source-file", join(dir, "home", ".tmux.conf")]);
    const before = [shapeUnnumbered(), windows()];
    const result = upgrade("--yes", "--end-running-agents");
    expect(result.status, result.message).toBe("upgraded");
    expect([shapeUnnumbered(), windows()]).toEqual(before);
    expect(run(bundled!, ["show-options", "-gv", "status"]).trim()).toBe("2");
  },
  LIVE_TIMEOUT_MS,
);
