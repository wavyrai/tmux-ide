/**
 * The commands on a tmux that gives no answer (#1254): they stop within a fixed
 * time, say why, and never say "no" for "nobody knows". A tmux that is only slow
 * gets all the time it needs.
 */
import { execFile, execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createConnection, type Socket } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { endTestServer, testServer, type TestServer } from "../../test-support/end-server.ts";
import { processId, sendSignal } from "../../test-support/process-signal.ts";

const hasTmux = spawnSync("tmux", ["-V"], { stdio: "ignore" }).status === 0;
const repository = fileURLToPath(new URL("../../../../", import.meta.url));

describe.skipIf(!hasTmux)("a command on a tmux that gives no answer", () => {
  vi.setConfig({ testTimeout: 120_000, hookTimeout: 60_000 });

  let root = "";
  let project = "";
  let pid = 0;
  let server: TestServer | null = null;
  let env: Record<string, string> = {};
  const waiting: Socket[] = [];

  /** The test's own calls, past the stand-in. */
  const tmux = (...args: string[]) =>
    execFileSync("tmux", ["-f", "/dev/null", ...args], {
      encoding: "utf8",
      env,
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  const sessions = () =>
    tmux("list-sessions", "-F", "#{session_name}")
      .split("\n")
      .filter((name) => !name.startsWith("_"));

  /** From now on tmux first runs `script`, for the command only. Gives the calls it got. */
  function standIn(script: string) {
    const [path, calls] = [join(root, "stand-in"), join(root, "calls")];
    const real = execFileSync("/bin/sh", ["-c", "command -v tmux"], { encoding: "utf8" }).trim();
    writeFileSync(calls, "");
    writeFileSync(
      path,
      `#!/bin/sh\nprintf '%s\\n' "$*" >> '${calls}'\n${script}\nexec '${real}' "$@"\n`,
      { mode: 0o755 },
    );
    env.TMUX_IDE_TMUX_BIN = path;
    return () => readFileSync(calls, "utf8").split("\n").filter(Boolean);
  }
  /** The server stops right before it gets the first call of `command`. */
  const freezeBefore = (command: string) =>
    standIn(`case " $* " in *" ${command} "*) kill -STOP ${processId(pid)};; esac`);

  beforeEach(() => {
    // Short: a tmux socket's path has a small limit.
    root = realpathSync(mkdtempSync("/tmp/tmux-ide-mute-"));
    const state = join(root, "state");
    mkdirSync(state, { mode: 0o700 });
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
      SHELL: "/bin/sh",
      TERM: "xterm-256color",
      TMUX_TMPDIR: root,
      GIT_CONFIG_GLOBAL: "/dev/null",
      TMUX_IDE_HOME: state,
      TMUX_IDE_CONFIG: join(state, "config.json"),
      TMUX_IDE_DAEMON_INFO_DIR: state,
      TMUX_IDE_REGISTRY_DIR: state,
      TMUX_IDE_SETTINGS_DIR: state,
    });
    project = join(root, "proj");
    mkdirSync(project);
    writeFileSync(
      join(project, "ide.yml"),
      "name: proj\nrows:\n  - panes:\n      - title: A\n      - title: B\n",
    );
    const git = (...args: string[]) => execFileSync("git", args, { cwd: project, env });
    git("init", "-q", "-b", "main");
    const author = ["-c", "user.name=t", "-c", "user.email=t@example.invalid"];
    git(...author, "commit", "-q", "--allow-empty", "-m", "x");
    git("worktree", "add", "-q", "-b", "ready", join(root, "ready"));
    tmux("new-session", "-d", "-s", "work", "cat");
    pid = Number(tmux("display-message", "-p", "#{pid}"));
    server = testServer(pid);
    standIn("");
  });

  function wake() {
    for (const socket of waiting.splice(0)) socket.destroy();
    if (pid) sendSignal(pid, "SIGCONT");
  }
  afterEach(async () => {
    for (const socket of waiting.splice(0)) socket.destroy();
    pid = 0;
    if (server) await endTestServer(server);
    server = null;
    // A server that a command of the test started, after this one ended.
    spawnSync("tmux", ["kill-server"], { env, stdio: "ignore" });
    rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });

  function run(...command: string[]) {
    const args = ["--import", import.meta.resolve("tsx"), join(repository, "bin/cli.ts")];
    const started = Date.now();
    return new Promise<{ code: unknown; out: string; err: string; seconds: number }>((resolve) => {
      const options = { cwd: project, env, timeout: 90_000, killSignal: "SIGKILL" as const };
      const child = execFile(process.execPath, [...args, ...command], options, (error, out, err) =>
        resolve({ code: error?.code ?? 0, out, err, seconds: (Date.now() - started) / 1000 }),
      );
      child.stdin?.end();
    });
  }

  const ALL = [
    ["start"],
    ["restart"],
    ["stop"],
    ["status"],
    ["inspect"],
    ["adopt", "work"],
    ["sidebar-toggle", "--session", "work"],
    ["worktree", "create", "new", "--plain"],
    ["worktree", "open", "ready", "--plain"],
    ["worktree", "remove", "ready"],
  ];

  /** All of them at once: each waits for its own limit, and they change nothing. */
  async function allSayNobodyKnows(reason: string) {
    const calls = standIn("");
    const runs = await Promise.all(
      ALL.map(async (command) => ({ command: command.join(" "), ...(await run(...command)) })),
    );
    for (const { command, code, out, err, seconds } of runs) {
      const said = `${command}: ${out}${err}`;
      expect(code, said).toBe(1);
      expect(said).toContain(reason);
      expect(said).not.toMatch(/No active session|Running: +no|^\s+at /mu);
      expect(seconds, said).toBeLessThan(40);
    }
    // They only asked.
    const asked = / (?:-V|list-sessions|has-session)\b/u;
    expect(calls().filter((call) => !asked.test(` ${call}`))).toEqual([]);
    wake();
    await vi.waitFor(() => expect(sessions()).toEqual(["work"]), { timeout: 10_000 });
    expect(Number(tmux("display-message", "-p", "#{pid}"))).toBe(pid);
    expect(existsSync(join(root, "ready"))).toBe(true);
  }

  it("every command stops and says so when tmux is frozen", async () => {
    sendSignal(pid, "SIGSTOP");
    await allSayNobodyKnows("did not answer within 5 s");
  });

  // macOS refuses a connection when the queue is full. Linux lets tmux wait in connect().
  it("every command stops and says so when tmux is frozen and its queue is full", async () => {
    const socket = tmux("display-message", "-p", "#{socket_path}");
    sendSignal(pid, "SIGSTOP");
    for (let refused = false; !refused && waiting.length <= 300; ) {
      const connection = createConnection(socket);
      refused = await new Promise<boolean>((resolve) => {
        connection.once("connect", () => resolve(false));
        connection.on("error", () => resolve(true));
      });
      if (!refused) waiting.push(connection);
    }
    expect(waiting.length).toBeLessThan(300);
    await allSayNobodyKnows(
      process.platform === "darwin"
        ? `process ${pid} (tmux) still has that socket`
        : "did not answer within 5 s",
    );
  });

  it.each([
    [["status", "--json"], (data: Record<string, unknown>) => data],
    [["inspect", "--json"], (data: Record<string, unknown>) => data.tmux],
  ] as const)("gives null and the reason in %s", async (command, part) => {
    sendSignal(pid, "SIGSTOP");
    const { code, out } = await run(...command);
    expect(code).toBe(1);
    expect(part(JSON.parse(out) as Record<string, unknown>)).toMatchObject({
      running: null,
      reason: expect.stringContaining("did not answer within 5 s"),
      panes: [],
    });
  });

  const NOBODY_KNOWS = "did not answer within 10 s. Nobody knows whether tmux still does it.";
  const HALF = `tmux kill-session -t '=proj:'`;

  it.each([
    [["start"], "split-window", [HALF]],
    [["restart"], "kill-session", []],
    [["stop"], "kill-session", []],
    [["adopt", "work"], "set-option", []],
    [["sidebar-toggle", "--session", "work"], "split-window", []],
    [
      ["worktree", "create", "new", "--plain"],
      "set-option",
      ["tmux-ide worktree open 'new' --plain", "tmux kill-session -t '=proj@new:'"],
    ],
    [
      ["worktree", "remove", "ready"],
      "kill-session",
      ["The worktree is removed: ", "tmux kill-session -t '=proj@ready:'"],
    ],
  ] as const)("asks nothing more once tmux froze halfway: %j at %s", async (command, at, says) => {
    if (at === "kill-session")
      for (const make of [["start"], ["worktree", "open", "ready", "--plain"]])
        expect((await run(...make)).code).toBe(0);
    const calls = freezeBefore(at);
    const { code, out, err } = await run(...command);
    expect(code, out + err).toBe(1);
    expect(err).toContain(NOBODY_KNOWS);
    for (const text of says) expect(err).toContain(text);
    expect(err).not.toMatch(/^\s+at /mu);
    expect(` ${calls().at(-1)} `).toContain(` ${at} `);
    expect(calls().filter((call) => ` ${call} `.includes(` ${at} `))).toHaveLength(1);
  });

  it("says how to end a new session that only an id can name", async () => {
    writeFileSync(join(project, "ide.yml"), 'name: "a:b"\nrows:\n  - panes: [{ title: A }]\n');
    freezeBefore("set-environment");
    const { code, err } = await run("start");
    expect(code, err).toBe(1);
    expect(err).toContain("did not answer within");
    expect(err).toContain(`Session "a:b" can be there, but not complete.`);
    expect(err).toContain(`tmux kill-session -t '<id>:'`);
    expect(err).not.toContain("No tmux session is named");
  });

  it("says after a new session without an answer that it can be there", async () => {
    freezeBefore("new-session");
    const { code, err } = await run("worktree", "create", "new", "--plain");
    expect(code, err).toBe(1);
    expect(err).toContain(`Session "proj@new" can be there, but not complete.`);
    expect(err).toContain("The worktree is ready: ");
  });

  it.each(["status", "inspect"])("knows nothing when tmux froze at the panes: %s", async (name) => {
    expect((await run("start")).code).toBe(0);
    freezeBefore("list-panes");
    const { code, out } = await run(name, "--json");
    expect(code).toBe(1);
    const data = JSON.parse(out);
    expect(name === "status" ? data : data.tmux).toMatchObject({
      running: null,
      reason: expect.stringContaining("did not answer within 10 s"),
      panes: [],
    });
  });

  it("doesn't attach when tmux froze while it got the status bar", async () => {
    const calls = freezeBefore("@tmux_ide_adopted");
    // `start` attaches only in a terminal, so this calls what it calls there.
    const from = (path: string) => JSON.stringify(join(repository, "packages", path));
    const script = `
      const { configureTmuxClientResolver, withTmuxLimit } =
        await import(${from("tmux-bridge/src/index.ts")});
      const { resolveOrdinaryTmuxClient } =
        await import(${from("daemon/src/lib/tmux-client-execution.ts")});
      configureTmuxClientResolver(resolveOrdinaryTmuxClient);
      const { launch } = await import(${from("daemon/src/launch.ts")});
      await withTmuxLimit(10_000, () => launch(${JSON.stringify(project)}, { attach: true }));`;
    const file = join(root, "launch.mjs");
    writeFileSync(file, script);
    const args = ["--import", import.meta.resolve("tsx"), file];
    const options = { cwd: project, env, timeout: 60_000, killSignal: "SIGKILL" as const };
    const err = await new Promise<string>((resolve) =>
      execFile(process.execPath, args, options, (_error, _out, said) => resolve(said)),
    );
    expect(err).toContain(NOBODY_KNOWS);
    expect(calls().at(-1)).toContain("@tmux_ide_adopted");
  });

  it("takes no other repository when nobody knows whether the session runs", async () => {
    standIn(`echo "error connecting to x (Permission denied)" >&2; exit 1`);
    const { code, out, err } = await run(
      ...["worktree", "create", "new", "--no-session", "--session", "work"],
    );
    expect(code, out + err).toBe(1);
    expect(err).toContain("Permission denied");
    const branches = execFileSync("git", ["branch", "--list", "new"], { cwd: project, env });
    expect(branches.toString()).toBe("");
  });

  it("removes a worktree where no tmux is installed", async () => {
    // Beside this test's own PATH there can be one: so a folder with only git.
    const git = execFileSync("/bin/sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
    mkdirSync(join(root, "bin"));
    symlinkSync(git, join(root, "bin", "git"));
    delete env.TMUX_IDE_TMUX_BIN;
    env.PATH = join(root, "bin");
    const { code, out, err } = await run("worktree", "remove", "ready");
    expect([code, err]).toEqual([0, ""]);
    expect(out).toContain("Removed worktree");
    expect(existsSync(join(root, "ready"))).toBe(false);
  });

  it("doesn't leave the caller's output with a paused server", async () => {
    const calls = freezeBefore("send-keys");
    writeFileSync(join(project, "ide.yml"), "name: proj\nrows:\n  - panes: [{ command: cat }]\n");
    const { code, seconds } = await run("start", "--json");
    expect(code).toBe(1);
    expect(calls().at(-1)).toContain("send-keys");
    // execFile waits until nobody has the output any more; the server is still paused.
    expect(seconds).toBeLessThan(40);
  });

  it("lets a slow tmux take longer than the limit of one call", async () => {
    const calls = standIn("sleep 0.2");
    const { code, out, err, seconds } = await run("start");
    expect(code, out + err).toBe(0);
    expect(seconds).toBeGreaterThan(10);
    expect(calls().length).toBeGreaterThan(40);
    expect(sessions()).toEqual(["proj", "work"]);
    expect(tmux("list-panes", "-s", "-t", "=proj:", "-F", "#{pane_title}").split("\n")).toEqual([
      "A",
      "B",
    ]);
    const known = await run("status");
    expect(known).toMatchObject({ code: 0, out: expect.stringContaining("Running: yes") });
  });

  it("still says no when it is sure", async () => {
    expect(await run("status")).toMatchObject({
      code: 0,
      out: expect.stringContaining("Running: no"),
    });
    expect(await run("stop")).toMatchObject({
      code: 1,
      err: expect.stringContaining('No active session "proj" found'),
    });
    tmux("kill-server");
    pid = 0;
    expect(await run("inspect")).toMatchObject({
      code: 0,
      out: expect.stringContaining("Running:   no"),
    });
    expect((await run("stop")).err).toContain('No active session "proj" found');
  });
});
