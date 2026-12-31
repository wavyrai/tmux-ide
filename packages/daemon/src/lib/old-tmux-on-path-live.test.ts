/**
 * The commands with a real tmux from before 3.6 on the PATH while our server runs
 * (#1246). That server drops such a client before it reads the command, so each
 * command goes on with our tmux, and must not do its work twice. The server itself
 * records what happened, through its hooks. Skipped without such a tmux, and the
 * log says why; in CI that fails instead (`chooseOldTmux`). The same without a real
 * old tmux: "a command that lost the server" in `tmux-start.test.ts`.
 */
import { execFileSync, spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn as spawnPty, type IPty } from "node-pty";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { chooseOldTmux } from "../../test-support/live-tmux.ts";

const repository = fileURLToPath(new URL("../../../../", import.meta.url));
const pair = chooseOldTmux();
// Not through the console: vitest hides that of a skipped test from coding agents.
writeSync(
  2,
  "skipped" in pair
    ? `[old tmux] SKIPPED, no old tmux to test with: ${pair.skipped}\n`
    : `[old tmux] on the PATH: ${pair.old.version}, ${pair.old.executable}\n`,
);
const { ours, old } =
  "skipped" in pair
    ? { ours: "", old: "" }
    : { ours: pair.ours.executable, old: pair.old.executable };

vi.setConfig({ testTimeout: 240_000, hookTimeout: 30_000 });
const WAIT = { timeout: 60_000, interval: 50 };

let root = "";
let env: Record<string, string> = {};
let terminal: IPty | null = null;

/** Our tmux, on the default socket of this test's own folder. */
const tmux = (...args: string[]) =>
  execFileSync(ours, ["-f", "/dev/null", ...args], {
    encoding: "utf8",
    env,
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
const happened = () => readFileSync(join(root, "happened"), "utf8").split("\n").filter(Boolean);

beforeEach(() => {
  if (!ours) return;
  // Short: a tmux socket's path has a small limit.
  root = realpathSync(mkdtempSync("/tmp/tmux-ide-old-"));
  const [state, bin] = [join(root, "state"), join(root, "bin")];
  mkdirSync(state, { mode: 0o700 });
  mkdirSync(bin);
  symlinkSync(old, join(bin, "tmux"));
  // The command finds our tmux where an installed tmux-ide has it.
  const bundles = join(root, "installed/packages/daemon/dist/native/tmux");
  mkdirSync(bundles, { recursive: true });
  symlinkSync(dirname(ours), join(bundles, `${process.platform}-${process.arch}`));
  env = Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] =>
        entry[1] !== undefined &&
        !entry[0].startsWith("TMUX_IDE_") &&
        !["TMUX", "TMUX_PANE", "NODE_OPTIONS"].includes(entry[0]),
    ),
  );
  Object.assign(env, {
    HOME: root,
    PATH: `${bin}:${env.PATH}`,
    SHELL: "/bin/sh",
    TERM: "xterm-256color",
    TMUX_TMPDIR: root,
    TMUX_IDE_CLI: join(root, "installed/cli.js"),
    TMUX_IDE_HOME: state,
    TMUX_IDE_CONFIG: join(state, "config.json"),
    TMUX_IDE_DAEMON_INFO_DIR: state,
    TMUX_IDE_REGISTRY_DIR: state,
    TMUX_IDE_SETTINGS_DIR: state,
  });
  writeFileSync(join(root, "happened"), "");
  tmux("new-session", "-d", "-s", "work", "cat");
  for (const [hook, name] of [
    ["session-created", "#{hook_session_name}"],
    ["session-closed", "#{hook_session_name}"],
    ["after-split-window", "#{session_name}"],
  ] as const)
    tmux("set-hook", "-g", hook, `run-shell "echo ${hook} '${name}' >> '${root}/happened'"`);
});

afterEach(() => {
  if (!ours) return;
  spawnSync(ours, ["kill-server"], { env, stdio: "ignore" });
  terminal?.kill("SIGKILL");
  terminal = null;
  // On Linux a process that is just ending can still write here.
  rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});

function launch(cwd: string, ...command: string[]) {
  const started = spawnPty(
    process.execPath,
    ["--import", import.meta.resolve("tsx"), join(repository, "bin/cli.ts"), ...command],
    { cwd, env, cols: 100, rows: 30 },
  );
  terminal = started;
  const run = { output: "", exitCode: null as number | null };
  started.onData((data) => (run.output += data));
  started.onExit(({ exitCode }) => {
    run.exitCode = exitCode;
    terminal = null;
  });
  return run;
}
async function succeeds(run: ReturnType<typeof launch>) {
  await vi.waitFor(() => expect(run.exitCode, run.output).not.toBeNull(), WAIT);
  expect(run.exitCode, run.output).toBe(0);
  expect(run.output).not.toContain("exited unexpectedly");
  return run.output;
}

it.skipIf(!ours)(
  "ls, start twice, send and stop each do their work once with an old tmux on the PATH",
  async () => {
    // What this is about: the real old one can't talk to this server.
    const refused = spawnSync("tmux", ["list-sessions"], { env, encoding: "utf8" });
    expect(refused).toMatchObject({ status: 1, stderr: "server exited unexpectedly\n" });
    const pid = tmux("display-message", "-p", "#{pid}");

    const project = join(root, "proj");
    mkdirSync(project);
    const received = join(root, "received");
    writeFileSync(
      join(project, "ide.yml"),
      `name: proj\nrows:\n  - panes:\n      - title: A\n        command: "cat > '${received}'"\n      - title: B\n`,
    );

    expect(await succeeds(launch(project, "ls"))).toContain("work");

    const panes = () => tmux("list-panes", "-s", "-t", "=proj", "-F", "#{pane_id} #{pane_pid}");
    let first = "";
    for (const time of [1, 2]) {
      const run = launch(project, "start");
      await vi.waitFor(() => {
        expect(run.exitCode, run.output).toBeNull();
        expect(tmux("list-clients", "-F", "#{session_name}"), run.output).toBe("proj");
      }, WAIT);
      tmux("detach-client", "-s", "=proj");
      await succeeds(run);
      if (time === 1) first = panes();
    }
    expect(first.split("\n")).toHaveLength(2);
    expect(panes()).toBe(first);

    await vi.waitFor(() => expect(readFileSync(received, "utf8")).toBe(""), WAIT);
    await succeeds(launch(project, "send", "A", "hello"));
    await vi.waitFor(() => expect(readFileSync(received, "utf8")).toContain("hello"), WAIT);

    await succeeds(launch(project, "stop"));
    await vi.waitFor(() => expect(happened()).toContain("session-closed proj"), WAIT);
    // `cat` ended with its session, so nothing more can arrive.
    expect(readFileSync(received, "utf8")).toBe("hello\n");
    expect(happened().filter((line) => line.endsWith(" proj"))).toEqual([
      "session-created proj",
      "after-split-window proj",
      "session-closed proj",
    ]);
    // Beside the person's session only the hidden one of tmux-ide is left.
    const left = tmux("list-sessions", "-F", "#{session_name}").split("\n");
    expect(left.filter((name) => !name.startsWith("_tmux-ide-"))).toEqual(["work"]);
    expect(happened()).toEqual([...new Set(happened())]);
    expect(tmux("display-message", "-p", "#{pid}")).toBe(pid);
  },
);
