import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import { createConnection, type AddressInfo, type Socket } from "node:net";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";
import { spawn as spawnPty, type IPty } from "node-pty";
import { DAEMON_WIRE_PROTOCOL_VERSION } from "@tmux-ide/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { checkoutBundle, LIVE_TMUX_CHOICE } from "../../../test-support/live-tmux.ts";
import { APP_HOST_SESSION, hostedPutAwayBindingState, hostSetupArgvs } from "./hosted.ts";
import { processId, sendSignal } from "../../../test-support/process-signal.ts";

const hasTmux = spawnSync("tmux", ["-V"], { stdio: "ignore" }).status === 0;
const hasBun = spawnSync("bun", ["--version"], { stdio: "ignore" }).status === 0;
const repository = fileURLToPath(new URL("../../../../../", import.meta.url));
const productVersion = (
  JSON.parse(readFileSync(join(repository, "package.json"), "utf8")) as { version: string }
).version;

/** What every release from 2.9.0-beta.10 to 2.9.34 bound, word for word. */
const RELEASED_BINDING = [
  "if-shell",
  "-F",
  "#{==:#{session_name},_tmux-ide-app}",
  "if-shell -F '#{client_last_session}' 'switch-client -l' 'detach-client'",
  "send-keys C-q",
];

/** `tmux-ide app --detachable` from source, in a terminal, on a tmux that already runs (#1144). */
describe.skipIf(!hasTmux)("starting the hosted app on a running tmux", () => {
  vi.setConfig({ testTimeout: 60_000, hookTimeout: 30_000 });

  let root = "";
  let env: Record<string, string> = {};
  let daemon: Server;
  let terminal: IPty | null = null;
  let frozen: number | null = null;
  const waiting: Socket[] = [];

  const tmux = (...args: string[]) =>
    execFileSync("tmux", ["-f", "/dev/null", ...args], {
      encoding: "utf8",
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
  const rootKeys = () => tmux("list-keys", "-T", "root");
  const ctrlQ = () =>
    rootKeys()
      .split("\n")
      .filter((line) => /\sC-q\s/u.test(line));

  beforeEach(async () => {
    // Short: a tmux socket's path has a small limit. tmux gets its own directory.
    root = realpathSync(mkdtempSync("/tmp/tmux-ide-launch-"));
    const state = join(root, "state");
    mkdirSync(state, { mode: 0o700 });
    const app = join(root, "app");
    writeFileSync(app, "#!/bin/sh\nexec cat\n");
    chmodSync(app, 0o755);

    // A daemon that is already there, so that the command starts none.
    const identity = {
      pid: process.pid,
      protocolVersion: DAEMON_WIRE_PROTOCOL_VERSION,
      productVersion,
      instanceId: "9bcf33b0-c837-4a94-b5e8-c0977f54464f",
      startedAt: "2026-07-21T00:00:00.000Z",
    };
    daemon = createServer((request, response) => {
      const body =
        request.url === "/identity"
          ? { ok: true, ...identity }
          : request.url === "/health"
            ? {
                ok: true,
                protocolVersion: identity.protocolVersion,
                productVersion,
                uptime: 1,
              }
            : null;
      response.writeHead(body ? 200 : 404, { "content-type": "application/json" });
      response.end(body ? JSON.stringify(body) : "");
    });
    await new Promise<void>((resolve) => daemon.listen(0, "127.0.0.1", resolve));
    writeFileSync(
      join(state, "daemon.json"),
      JSON.stringify({
        ...identity,
        port: (daemon.address() as AddressInfo).port,
        bindHostname: "127.0.0.1",
        authToken: null,
      }),
      { mode: 0o600 },
    );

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
      TERM: "xterm-256color",
      TMUX_TMPDIR: root,
      TMUX_IDE_HOME: state,
      TMUX_IDE_CONFIG: join(state, "config.json"),
      TMUX_IDE_DAEMON_INFO_DIR: state,
      TMUX_IDE_REGISTRY_DIR: state,
      TMUX_IDE_SETTINGS_DIR: state,
      TMUX_IDE_TUI_BIN: app,
    });
    tmux("new-session", "-d", "-s", "work", "cat");
  });

  /** Let a stopped server go on, without the connections that waited for it. */
  function wake() {
    for (const socket of waiting.splice(0)) socket.destroy();
    if (frozen !== null) sendSignal(frozen, "SIGCONT");
    frozen = null;
  }

  afterEach(async () => {
    wake();
    // Not through a stand-in of the test.
    spawnSync("tmux", ["kill-server"], {
      env: { ...env, PATH: process.env.PATH },
      stdio: "ignore",
    });
    terminal?.kill("SIGKILL");
    terminal = null;
    await new Promise((resolve) => daemon.close(resolve));
    // The shells of an ended server can still write there.
    rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });

  const launch = (...command: string[]) => launchIn(repository, ...command);
  function launchIn(cwd: string, ...command: string[]) {
    if (command.length === 0) command = ["app", "--detachable"];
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
  /** The command shows the app in its terminal; then the terminal leaves it. */
  async function opensAndLeaves(run: ReturnType<typeof launch>) {
    await vi.waitFor(
      () => {
        expect(run.exitCode, run.output).toBeNull();
        expect(tmux("list-clients", "-F", "#{session_name}").trim()).toBe(APP_HOST_SESSION);
      },
      { timeout: 40_000, interval: 50 },
    );
    tmux("detach-client", "-s", `=${APP_HOST_SESSION}`);
    await vi.waitFor(() => expect(run.exitCode, run.output).toBe(0), { timeout: 10_000 });
  }

  it.each([
    ["has the Ctrl-Q binding of 2.9.33 and 2.9.34", RELEASED_BINDING, "outdated"],
    ["has no Ctrl-Q binding", null, "absent"],
  ] as const)(
    "opens, and binds Ctrl-Q as this release does, when tmux %s",
    async (_, bound, state) => {
      if (bound) tmux("bind-key", "-T", "root", "C-q", ...bound);
      expect(hostedPutAwayBindingState(rootKeys())).toBe(state);
      await opensAndLeaves(launch());
      expect(hostedPutAwayBindingState(rootKeys())).toBe("owned");
      expect(ctrlQ()).toHaveLength(1);
    },
  );

  it.each([
    ["another command", [], ["display-message", "mine"]],
    ["another command, with -r", ["-r"], ["display-message", "mine"]],
    ["another command, with a note", ["-N", "my note"], ["display-message", "mine"]],
    ["another command, with -r and a note", ["-r", "-N", "note"], ["display-message", "mine"]],
    ["the released command, with -r", ["-r"], RELEASED_BINDING],
    [
      "ours with something added",
      [],
      [...RELEASED_BINDING.slice(0, 4), "send-keys C-q ; display mine"],
    ],
  ])("refuses, and changes nothing, when a person bound Ctrl-Q to %s", async (_, flags, bound) => {
    tmux("bind-key", ...flags, "-T", "root", "C-q", ...bound);
    const before = ctrlQ();
    expect(before).toHaveLength(1);
    const run = launch();
    await vi.waitFor(() => expect(run.exitCode).not.toBeNull(), { timeout: 40_000 });
    expect(run.exitCode).toBe(1);
    expect(run.output).toContain("C-q key is already user-bound");
    expect(ctrlQ()).toEqual(before);
  });

  const serverPid = () => Number(tmux("display-message", "-p", "#{pid}"));
  const socketPath = () => tmux("display-message", "-p", "#{socket_path}").trim();
  const sessions = () => tmux("list-sessions", "-F", "#{session_name}").trim().split("\n");
  async function stops(run: ReturnType<typeof launch>) {
    await vi.waitFor(() => expect(run.exitCode).not.toBeNull(), { timeout: 40_000 });
    expect(run.exitCode, run.output).toBe(1);
  }

  /** Pause the server and fill its queue, so that it refuses connections. */
  async function makeRefuse(pid: number, socket: string) {
    sendSignal(pid, "SIGSTOP");
    frozen = pid;
    let refused = false;
    while (!refused && waiting.length <= 128) {
      const connection = createConnection(socket);
      refused = await new Promise<boolean>((resolve) => {
        connection.once("connect", () => resolve(false));
        connection.on("error", () => resolve(true));
      });
      if (!refused) waiting.push(connection);
    }
    expect(refused).toBe(true);
  }

  /** The command waits right before its first call of `command`, until `happens` is done. */
  async function justBefore(command: string, happens: () => Promise<void>) {
    const [reached, go] = [join(root, "reached"), join(root, "go")];
    pathTmux(
      `case " $* " in *" ${command} "*) : > '${reached}'; ` +
        `while [ ! -e '${go}' ]; do sleep 0.05; done;; esac`,
    );
    const run = launch();
    await vi.waitFor(() => expect(existsSync(reached), run.output).toBe(true), {
      timeout: 40_000,
      interval: 20,
    });
    await happens();
    writeFileSync(go, "");
    return run;
  }

  // Only macOS refuses a connection when the queue is full; Linux lets it wait.
  it.skipIf(process.platform !== "darwin").each([
    ["new-session", ["work"]],
    ["attach-session", [APP_HOST_SESSION, "work"]],
  ])(
    "leaves the sessions reachable when the server starts to refuse right before %s",
    async (command, left) => {
      const [pid, socket] = [serverPid(), socketPath()];
      const run = await justBefore(command, () => makeRefuse(pid, socket));
      await stops(run);
      expect(run.output).toContain(`process ${pid} (tmux) still has that socket`);
      wake();
      await vi.waitFor(() => expect(sessions().sort()).toEqual(left), { timeout: 10_000 });
      expect(serverPid()).toBe(pid);
    },
  );

  it("starts a server when the one that answered ends right before new-session", async () => {
    const pid = serverPid();
    const run = await justBefore("new-session", async () => {
      sendSignal(pid, "SIGKILL");
      await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow());
    });
    await opensAndLeaves(run);
    expect(sessions()).toEqual([APP_HOST_SESSION]);
  });

  it.skipIf(process.platform !== "darwin")(
    "starts on a socket that a crash left in a folder with an accent, beside a server that runs",
    async () => {
      env.TMUX_TMPDIR = join(root, "jos\u00e9 \\x");
      env.LC_ALL = "C";
      mkdirSync(env.TMUX_TMPDIR);
      spawnSync("tmux", ["-S", join(root, `tmux-${process.getuid!()}`, "default"), "kill-server"], {
        env,
        stdio: "ignore",
      });
      tmux("new-session", "-d", "-s", "work", "cat");
      const pid = serverPid();
      sendSignal(pid, "SIGKILL");
      await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow());
      const beside = ["-S", join(env.TMUX_TMPDIR, "beside")];
      tmux(...beside, "new-session", "-d", "cat");
      try {
        await opensAndLeaves(launch());
        expect(sessions()).toEqual([APP_HOST_SESSION]);
      } finally {
        spawnSync("tmux", [...beside, "kill-server"], { env, stdio: "ignore" });
      }
    },
  );

  it.skipIf(process.platform !== "darwin")(
    "stops, and leaves the sessions reachable, when a paused server refuses connections",
    async () => {
      const [pid, socket] = [serverPid(), socketPath()];
      await makeRefuse(pid, socket);

      const run = launch();
      await stops(run);
      expect(run.output).toContain(`process ${pid} (tmux) still has that socket`);
      expect(run.output).toContain(`kill -CONT ${pid}`);
      wake();
      await vi.waitFor(() => expect(sessions()).toEqual(["work"]), { timeout: 10_000 });
      expect(serverPid()).toBe(pid);
      // The same command works again after what the message says.
      await opensAndLeaves(launch());
      expect(sessions().sort()).toEqual([APP_HOST_SESSION, "work"]);
      expect(serverPid()).toBe(pid);
    },
  );

  it.skipIf(process.platform !== "darwin")(
    "says the same for `tmux-ide start`, without a stack trace",
    async () => {
      const project = join(root, "project");
      mkdirSync(project);
      writeFileSync(
        join(project, "ide.yml"),
        "name: project\nrows:\n  - panes:\n      - title: A\n",
      );
      const [pid, socket] = [serverPid(), socketPath()];
      await makeRefuse(pid, socket);
      const run = launch("start", project);
      await stops(run);
      expect(run.output).toContain(`process ${pid} (tmux) still has that socket`);
      expect(run.output).not.toMatch(/^\s+at /mu);
      wake();
      await vi.waitFor(() => expect(sessions()).toEqual(["work"]), { timeout: 10_000 });
      expect(serverPid()).toBe(pid);
      const again = launch("start", project);
      await vi.waitFor(
        () => expect(tmux("list-clients", "-F", "#{session_name}").trim()).toBe("project"),
        {
          timeout: 40_000,
        },
      );
      tmux("detach-client", "-s", "=project");
      await vi.waitFor(() => expect(again.exitCode, again.output).toBe(0), { timeout: 10_000 });
    },
  );

  it("stops, and starts nothing, when a paused server doesn't answer", async () => {
    const pid = serverPid();
    sendSignal(pid, "SIGSTOP");
    frozen = pid;
    const run = launch();
    await stops(run);
    expect(run.output).toContain("tmux has-session did not answer within 5 s");
    wake();
    expect(sessions()).toEqual(["work"]);
    expect(serverPid()).toBe(pid);
  });

  it("starts as usual on the socket file that a crashed server left", async () => {
    const [pid, socket] = [serverPid(), socketPath()];
    sendSignal(pid, "SIGKILL");
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow());
    expect(existsSync(socket)).toBe(true);
    await opensAndLeaves(launch());
    expect(sessions()).toEqual([APP_HOST_SESSION]);
  });

  /** From now on, the tmux on the PATH first runs `script`. */
  function pathTmux(script: string) {
    const bin = join(root, "bin");
    mkdirSync(bin);
    const real = execFileSync("/bin/sh", ["-c", "command -v tmux"], { encoding: "utf8", env });
    writeFileSync(
      join(bin, "tmux"),
      `#!/bin/sh\nreal='${real.trim()}'\n${script}\nexec "$real" "$@"\n`,
      {
        mode: 0o755,
      },
    );
    env.PATH = `${bin}:${env.PATH}`;
  }

  /** From now on, what the tmux on the PATH is asked, for the calls of the command itself. */
  function recordCalls(script = "") {
    const calls = join(root, "calls");
    writeFileSync(calls, "");
    pathTmux(`printf '%s\\n' "$*" >> '${calls}'\n${script}`);
    return () =>
      readFileSync(calls, "utf8")
        .split("\n")
        .filter((line) => line.startsWith("-L default -N "))
        .map((line) =>
          line
            .split(" ")
            .slice(3)
            .find((word) => word !== "-u"),
        );
  }

  it("makes no other call than before when the server answers", async () => {
    const calls = recordCalls();
    await opensAndLeaves(launch());
    expect(calls()).toEqual([
      "has-session",
      "new-session",
      ...hostSetupArgvs().map(([command]) => command),
      "list-keys",
      "bind-key",
      "attach-session",
    ]);
    // The version is looked up only after a tmux refused.
    expect(readFileSync(join(root, "calls"), "utf8").split(/\s/u)).not.toContain("-V");
  });

  /** A tmux on the PATH that rejects -N in the words of 3.1c. */
  const TOO_OLD =
    `[ "$1" = -V ] && { echo "tmux 3.1c"; exit; }\n` +
    `case " $* " in *" -N "*) echo "tmux: unknown option -- N" >&2; exit 1;; esac`;
  async function saysTooOld() {
    const run = launch();
    await stops(run);
    expect(run.output).toContain(
      `${join(root, "bin/tmux")} is tmux 3.1c, and tmux-ide needs tmux 3.7 or newer`,
    );
    expect(run.output).not.toContain("unknown option");
  }

  it("says what to do, and changes nothing, when the only tmux is too old", async () => {
    const pid = serverPid();
    recordCalls(TOO_OLD);
    await saysTooOld();
    expect(sessions()).toEqual(["work"]);
    expect(serverPid()).toBe(pid);
  });

  const chosen = process.env[LIVE_TMUX_CHOICE] ?? "";
  const ours = dirname(isAbsolute(chosen) ? chosen : checkoutBundle());
  /** The command finds the tmux that comes with tmux-ide. */
  function installOurs() {
    const installed = join(root, "installed");
    const bundles = join(installed, "packages/daemon/dist/native/tmux");
    mkdirSync(bundles, { recursive: true });
    symlinkSync(ours, join(bundles, `${process.platform}-${process.arch}`));
    env.TMUX_IDE_CLI = join(installed, "cli.js");
  }
  const withOurs = it.skipIf(!existsSync(join(ours, "manifest.json")));

  withOurs.each([
    ["", ""],
    [", also when that one is too old", TOO_OLD],
  ])(
    "starts a new server with the tmux that comes with tmux-ide, not the one on the PATH%s",
    async (_, script) => {
      installOurs();
      const calls = recordCalls(script);
      tmux("kill-server");
      await opensAndLeaves(launch());
      expect(calls()).toEqual(["has-session"]);
    },
  );

  /** One that a server from 3.6 on drops, in the words of a real 3.2a to 3.5a (#1246). */
  const DROPPED =
    `[ "$1" = -V ] && { echo "tmux 3.5a"; exit; }\n` +
    // The calls of this test itself start with -f. Without a server it is like any other.
    `[ "$1" != -f ] && "$real" -N list-sessions >/dev/null 2>&1 && { echo "server exited unexpectedly" >&2; exit 1; }`;

  withOurs.each([
    ["is too old", TOO_OLD],
    ["can't talk to that server", DROPPED],
  ])("starts and shows the app again with ours when the one on the PATH %s", async (_, script) => {
    installOurs();
    recordCalls(script);
    tmux("kill-server");
    await opensAndLeaves(launch());
    const pid = serverPid();
    await opensAndLeaves(launch());
    expect(serverPid()).toBe(pid);
    expect(sessions()).toEqual([APP_HOST_SESSION]);
  });

  withOurs("goes on with ours when the server ends right before new-session", async () => {
    installOurs();
    const calls = recordCalls(
      `case " $* " in *" new-session "*) kill -9 ${processId(serverPid())}; sleep 0.3;; esac`,
    );
    await opensAndLeaves(launch());
    expect(calls()).toEqual(["has-session", "new-session", "list-sessions"]);
    expect(sessions()).toEqual([APP_HOST_SESSION]);
  });

  it("gives tmux's own words, or says that there is none, in one message", async () => {
    pathTmux('echo "server exited unexpectedly" >&2; exit 1');
    const project = join(root, "project");
    mkdirSync(project);
    writeFileSync(join(project, "ide.yml"), "name: a\nrows:\n  - panes:\n      - title: A\n");
    const failed = launch("start", project);
    await stops(failed);
    expect(failed.output).toContain("server exited unexpectedly");
    expect(failed.output).not.toMatch(/^\s+at /mu);
    env.TMUX_IDE_TMUX_BIN = join(root, "none");
    for (const command of [
      ["start", project],
      ["attach", project],
      ["status", project],
      ["app"],
      ["app", "--detachable"],
    ]) {
      const run = launch(...command);
      await stops(run);
      expect(run.output).toContain("TMUX_IDE_TMUX_BIN names no tmux that can run");
      expect(run.output).not.toMatch(/^\s+at /mu);
    }
  });

  it.skipIf(process.platform !== "darwin")(
    "names the command that opens the session later when `worktree create` can't",
    async () => {
      const project = join(root, "project");
      mkdirSync(project);
      const git = ["-c", "user.name=t", "-c", "user.email=t@example.invalid"];
      const options = { cwd: project, env: { ...env, GIT_CONFIG_GLOBAL: "/dev/null" } };
      execFileSync("git", ["init", "-q", "-b", "main"], options);
      execFileSync("git", [...git, "commit", "-q", "--allow-empty", "-m", "x"], options);
      const pid = serverPid();
      await makeRefuse(pid, socketPath());
      const run = launchIn(project, "worktree", "create", "topic", "--plain");
      await stops(run);
      expect(run.output).toContain(`process ${pid} (tmux) still has that socket`);
      expect(run.output).toContain("tmux-ide worktree open 'topic' --plain");
      expect(run.output).not.toContain("run this command again");
      wake();
      await vi.waitFor(() => expect(sessions()).toEqual(["work"]), { timeout: 10_000 });
      const later = launchIn(project, "worktree", "open", "topic", "--plain");
      await vi.waitFor(() => expect(later.exitCode, later.output).toBe(0), { timeout: 30_000 });
      expect(sessions().filter((name) => name.endsWith("topic"))).toHaveLength(1);
    },
  );

  /** Showing a session, with a tmux on the PATH that rejects -N, and can't ask this server. */
  function attach() {
    const project = join(root, "work");
    mkdirSync(project);
    recordCalls(
      `${TOO_OLD}\ncase " $* " in *" has-session "*) echo "server exited unexpectedly" >&2; exit 1;; esac`,
    );
    return launch("attach", project);
  }

  withOurs("starts a project twice when the one on the PATH can't talk to the server", async () => {
    installOurs();
    recordCalls(DROPPED);
    const pid = serverPid();
    const project = join(root, "proj");
    mkdirSync(project);
    writeFileSync(join(project, "ide.yml"), "name: proj\nrows:\n  - panes:\n      - title: A\n");
    for (const command of [
      ["start", project],
      ["start", project],
      ["attach", project],
    ]) {
      const run = launch(...command);
      await vi.waitFor(
        () => expect(tmux("list-clients", "-F", "#{session_name}").trim(), run.output).toBe("proj"),
        { timeout: 40_000 },
      );
      tmux("detach-client", "-s", "=proj");
      await vi.waitFor(() => expect(run.exitCode, run.output).toBe(0), { timeout: 10_000 });
      expect(run.output).not.toContain("exited unexpectedly");
    }
    expect(sessions().filter((name) => !name.startsWith("_"))).toEqual(["proj", "work"]);
    expect(serverPid()).toBe(pid);
  });

  withOurs("attaches with ours when the one on the PATH is too old", async () => {
    installOurs();
    const run = attach();
    await vi.waitFor(
      () => expect(tmux("list-clients", "-F", "#{session_name}").trim(), run.output).toBe("work"),
      { timeout: 40_000 },
    );
    tmux("detach-client", "-s", "=work");
    await vi.waitFor(() => expect(run.exitCode, run.output).toBe(0), { timeout: 10_000 });
    expect(run.output).not.toContain("unknown option");
  });

  it("says that the tmux is too old when it can't attach, in its own words only", async () => {
    const run = attach();
    await stops(run);
    expect(run.output).toContain("is tmux 3.1c, and tmux-ide needs tmux 3.7 or newer");
    expect(run.output).not.toContain("unknown option");
  });

  it.skipIf(!hasBun)(
    "says on the team screen why a session can't be ended, made or shown",
    async () => {
      pathTmux(
        `case " $* " in *" kill-session "*|*" has-session "*|*" capture-pane "*) echo "lost server" >&2; exit 1;; esac`,
      );
      env.TMUX_IDE_TUI_SOURCE = "1";
      delete env.TMUX_IDE_TUI_BIN;
      const run = launch("team");
      /** The screen draws only what changed, so a text can come in pieces. */
      const shows = (text: string) =>
        vi.waitFor(() => expect(stripVTControlCharacters(run.output)).toContain(text), {
          timeout: 40_000,
        });
      await shows("work");
      await shows("can't read this pane: tmux command failed: lost server");
      expect(run.output).not.toContain("no live session");
      terminal!.write("n");
      await shows("tmux command failed: lost server");
      terminal!.write("x");
      await shows("kill work? (y/n)");
      terminal!.write("y");
      await shows("work was not ended: tmux command failed: lost server");
      expect(sessions()).toEqual(["work"]);
      terminal!.write("q");
      await vi.waitFor(() => expect(run.exitCode).toBe(0), { timeout: 10_000 });
    },
  );

  it.skipIf(process.platform !== "darwin" || !hasBun)(
    "opens a session from the team screen, and leaves a server alone that gets busy right then",
    async () => {
      const [at, go] = [join(root, "at"), join(root, "go")];
      pathTmux(
        `case " $* " in *" attach "*) : > '${at}'; while [ ! -e '${go}' ]; do sleep 0.05; done;; esac`,
      );
      env.TMUX_IDE_TUI_SOURCE = "1";
      delete env.TMUX_IDE_TUI_BIN;
      const [pid, socket] = [serverPid(), socketPath()];
      const run = launch("team");
      const shown = () => stripVTControlCharacters(run.output).replaceAll(/\s/gu, "");
      await vi.waitFor(() => expect(shown()).toContain("work"), { timeout: 40_000 });
      terminal!.write("\r");
      await vi.waitFor(() => expect(existsSync(at)).toBe(true), { timeout: 10_000 });
      await makeRefuse(pid, socket);
      writeFileSync(go, "");
      await vi.waitFor(() => expect(shown()).toContain(`process${pid}(tmux)still`), {
        timeout: 20_000,
      });
      wake();
      await vi.waitFor(() => expect(sessions()).toEqual(["work"]), { timeout: 10_000 });
      expect(serverPid()).toBe(pid);
      // The screen reads the sessions every two seconds; then Enter works again.
      await vi.waitFor(
        () => {
          terminal!.write("\r");
          expect(tmux("list-clients", "-F", "#{session_name}").trim()).toBe("work");
        },
        { timeout: 20_000, interval: 1_000 },
      );
      tmux("detach-client", "-s", "=work");
      expect(run.exitCode).toBeNull();
    },
  );

  it("asks only once more when new-session keeps being refused", async () => {
    const calls = recordCalls(
      `case " $* " in *" new-session "*) echo "no server running on ${socketPath()}" >&2; exit 1;; esac`,
    );
    await stops(launch());
    expect(calls()).toEqual(["has-session", "new-session", "list-sessions", "new-session"]);
  });

  it("reaches the server it runs in, and only outside of one the default server", async () => {
    const socket = join(root, "second");
    const second = (...args: string[]) => tmux("-S", socket, ...args);
    const run = (...args: string[]) =>
      execFileSync(process.execPath, ["--import", "tsx", join(repository, "bin/cli.ts"), ...args], {
        cwd: repository,
        env,
        encoding: "utf8",
        timeout: 40_000,
      });
    writeFileSync(join(root, "app"), '#!/bin/sh\necho "$@"\n');
    second("new-session", "-d", "-s", "inside", "cat");
    try {
      expect(run("popup", "explorer")).toContain("--session=work");
      env.TMUX = `${socket},${second("display-message", "-p", "#{pid}").trim()},0`;
      expect(run("popup", "explorer")).toContain("--session=inside");
      expect(run("adopt", "--all").trim()).toBe("adopted inside");
    } finally {
      spawnSync("tmux", ["-S", socket, "kill-server"], { env, stdio: "ignore" });
      delete env.TMUX;
    }
  });
});
