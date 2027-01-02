/**
 * A restore on a tmux that doesn't say what runs (#1236): from the outside, the
 * built command next to a private server. Every session still runs, so nothing
 * may be rebuilt, and the command must say why it stopped.
 */
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  chmodSync,
  constants,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createConnection, type Socket } from "node:net";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { endTestServer, testServer, type TestServer } from "../test-support/end-server.ts";
import { sendSignal } from "../test-support/process-signal.ts";

const CLI = fileURLToPath(new URL("../../../bin/cli.js", import.meta.url));

let root = "";
let socket = "";
let serverPid = 0;
let server: TestServer | null = null;
let waiting: Socket[] = [];

const tmux = (...args: string[]) =>
  execFileSync("tmux", ["-S", socket, "-f", "/dev/null", ...args], {
    encoding: "utf8",
    timeout: 30_000,
  }).trim();
/** What runs, with ids: a session that was made again has another one. */
const running = () =>
  tmux("list-panes", "-a", "-F", "#{pid} #{session_id} #{session_name} #{pane_id}");

function restore(...args: string[]) {
  const { status, stdout, stderr } = spawnSync(
    process.execPath,
    [CLI, "restore", "--from", join(root, "snapshot.json"), "--json", ...args],
    {
      cwd: root,
      encoding: "utf8",
      timeout: 60_000,
      env: {
        PATH: process.env.PATH,
        HOME: join(root, "home"),
        LANG: "en_US.UTF-8",
        TMUX_IDE_HOME: join(root, "state"),
        TMUX_IDE_CLI_NO_AUTOSTART: "1",
        // Without --socket-path, this names the server.
        ...(args.includes("--socket-path") ? {} : { TMUX: `${socket},${serverPid},0` }),
      },
    },
  );
  return { status, output: stdout + stderr };
}

/** Connects until the system refuses, as it does once a frozen server's queue is full. */
async function fillQueue(): Promise<void> {
  for (let count = 0; count < 1_000; count += 1) {
    const client = createConnection({ path: socket });
    waiting.push(client);
    const connected = await new Promise<boolean>((resolve) => {
      client.once("connect", () => resolve(true));
      client.on("error", () => resolve(false));
    });
    if (!connected) return;
  }
  throw new Error("the server's queue has no end");
}

/**
 * A shell line for a program that is called `name` and opens these sockets in
 * the folder `elsewhere`. It is node: the tests let nobody start a tmux by a
 * relative path. Prints a line once it listens, and writes its pid to `pid`.
 */
function listener(name: string, sockets: readonly string[]): string {
  const elsewhere = join(root, "elsewhere");
  mkdirSync(elsewhere);
  // A copy: lsof gives the name of the real file, not of a link to it.
  copyFileSync(process.execPath, join(elsewhere, name), constants.COPYFILE_FICLONE);
  writeFileSync(
    join(elsewhere, "listen.cjs"),
    `const { createServer } = require("node:net");
const next = ([path, ...rest]) => {
  if (path !== undefined) return createServer().listen(path, () => next(rest));
  require("node:fs").writeFileSync("pid", String(process.pid));
  console.log("ready");
};
next(${JSON.stringify(sockets)});
`,
  );
  return `cd '${elsewhere}' && exec './${name}' listen.cjs`;
}

beforeEach(() => {
  root = realpathSync(mkdtempSync("/tmp/tmux-restore-unknown-"));
  // Its own name: these tests open a relative socket with it, and that makes every
  // left-over socket with the same name unclear, also in a test that runs beside this.
  socket = join(root, `s${root.slice(-6)}`);
  for (const name of ["home", "state"]) mkdirSync(join(root, name));
  const pane = {
    ...{ index: 0, cwd: root, command: null, title: "" },
    ...{ agent: null, agentSessionId: null, agentState: null },
  };
  const window = { index: 0, name: "code", active: true, layout: "", panes: [pane] };
  const session = (name: string) => ({ name, cwd: root, adopted: false, windows: [window] });
  // `gone` doesn't run: a restore that goes on makes it.
  const sessions = ["work", "gone"].map(session);
  const snapshot = { version: 1, savedAt: new Date().toISOString(), sessions };
  writeFileSync(join(root, "snapshot.json"), JSON.stringify(snapshot));
  tmux("new-session", "-d", "-s", "work", "cat");
  serverPid = Number(tmux("display-message", "-p", "#{pid}"));
  server = testServer(serverPid);
});

afterEach(async () => {
  for (const client of waiting) client.destroy();
  waiting = [];
  if (server) await endTestServer(server);
  server = null;
  spawnSync("tmux", ["-S", socket, "kill-server"], { timeout: 30_000 });
  // The shells of the ended server can still write to their home for a moment.
  rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});

const ways = [
  ["the server of this terminal", () => []],
  ["a chosen server", () => ["--socket-path", socket]],
  ["a plan only", () => ["--dry-run"]],
] as const;

it.each(ways)(
  "stops when tmux is frozen: %s",
  (_name, args) => {
    const before = running();
    sendSignal(serverPid, "SIGSTOP");
    const { status, output } = restore(...args());
    sendSignal(serverPid, "SIGCONT");
    expect(output).toContain("did not answer within 10 s");
    expect(output).toContain("Nothing was changed.");
    expect(status).toBe(1);
    expect(running()).toBe(before);
  },
  90_000,
);

// Linux lets a client wait instead, which the test above covers.
it.skipIf(process.platform !== "darwin").each(ways)(
  "stops when a frozen tmux refuses with the words of one that doesn't run: %s",
  async (_name, args) => {
    const before = running();
    sendSignal(serverPid, "SIGSTOP");
    await fillQueue();
    const { status, output } = restore(...args());
    for (const client of waiting) client.destroy();
    sendSignal(serverPid, "SIGCONT");
    expect(output).toContain("(tmux) still has that socket");
    expect(output).toContain("Nothing was changed.");
    expect(status).toBe(1);
    // It refuses until it has emptied its queue. Another server would have other ids.
    await vi.waitFor(() => expect(running()).toBe(before), { timeout: 30_000, interval: 200 });
  },
  90_000,
);

it.skipIf(process.getuid?.() === 0).each(ways)(
  "stops when the socket can't be read: %s",
  (_name, args) => {
    const before = running();
    chmodSync(socket, 0);
    const { status, output } = restore(...args());
    chmodSync(socket, 0o700);
    expect(output).toContain("Permission denied");
    expect(output).toContain("Nothing was changed.");
    expect(status).toBe(1);
    expect(running()).toBe(before);
  },
  90_000,
);

// Restore looks for this on macOS only, which cleans up /tmp.
it.skipIf(process.platform !== "darwin")(
  "stops when only the socket file is gone, and starts no second server",
  () => {
    const before = running();
    renameSync(socket, join(root, "moved"));
    const { status, output } = restore("--socket-path", socket);
    expect(output).toContain("a server still runs on");
    expect(status).toBe(1);
    expect(existsSync(socket)).toBe(false);
    renameSync(join(root, "moved"), socket);
    expect(running()).toBe(before);
  },
  90_000,
);

it.skipIf(process.platform !== "darwin")(
  "says how to go on when it can't tell whether a server runs, and that works",
  async () => {
    sendSignal(serverPid, "SIGKILL");
    rmSync(socket);
    // Another tmux with a socket of the same name, relative to a folder that nobody can be sure of.
    const other = spawn("/bin/sh", ["-c", listener("tmux", [basename(socket)])]);
    try {
      await once(other.stdout, "data");
      const stopped = restore("--socket-path", socket);
      expect(stopped.status).toBe(1);
      const { error } = JSON.parse(stopped.output) as { error: string };
      expect(error).toContain("it isn't clear whether a server still runs there");
      expect(existsSync(socket)).toBe(false);
      // The very line that it prints, in a shell.
      expect(error).toContain(
        `process ${other.pid} (tmux) has a socket called ${basename(socket)}`,
      );
      const list = /ps -axo .+/u.exec(error)![0];
      const servers = () =>
        execFileSync("/bin/sh", ["-c", list], { encoding: "utf8" })
          .split("\n")
          .map((row) => Number.parseInt(row, 10));
      expect(servers()).toContain(other.pid);
      const line = /'.+' -S .+ new-session .+/u.exec(error)![0];
      // No tmux on the PATH: the line names the one that restore uses.
      execFileSync("/bin/sh", ["-c", line], {
        ...{ cwd: root, timeout: 30_000 },
        env: { PATH: "/usr/bin:/bin", HOME: join(root, "home"), LANG: "en_US.UTF-8" },
      });
      expect(servers()).toContain(Number(tmux("display-message", "-p", "#{pid}")));
      const { status, output } = restore("--socket-path", socket);
      expect([status, output]).toEqual([0, expect.stringContaining('"problems": []')]);
      expect(tmux("list-sessions", "-F", "#{session_name}").split("\n").sort()).toEqual([
        "gone",
        "work",
      ]);
    } finally {
      other.kill("SIGKILL");
    }
  },
  90_000,
);

// The user's config ends the server that restore started, and from then on nobody
// can tell from the sockets who has this one.
it.skipIf(process.platform !== "darwin")(
  "knows that the server it started itself has ended",
  () => {
    tmux("kill-server");
    // Something called tmux with a relative name. The first load of the config starts it.
    const pid = join(root, "elsewhere", "pid");
    const line = listener("tmux", [basename(socket)]);
    writeFileSync(
      join(root, "other.sh"),
      `[ -e '${pid}' ] && exit\n(${line}) >/dev/null 2>&1 &\nwhile [ ! -s '${pid}' ]; do sleep 0.05; done\n`,
    );
    writeFileSync(
      join(root, "home", ".tmux.conf"),
      `run-shell "/bin/sh '${root}/other.sh'"\nset-hook -g session-created 'kill-server'\n`,
    );
    try {
      const { status, output } = restore("--socket-path", socket);
      expect([status, output]).toEqual([
        0,
        expect.stringContaining("the hook session-created runs kill-server"),
      ]);
      expect(tmux("list-sessions", "-F", "#{session_name}").split("\n").sort()).toEqual([
        "gone",
        "work",
      ]);
      // It was in the way all the time.
      process.kill(Number(readFileSync(pid, "utf8")), 0);
    } finally {
      sendSignal(readFileSync(pid, "utf8"), "SIGKILL");
    }
  },
  90_000,
);

// Not a tmux: a program with such a name, or one that is hard to print, blocked every start.
it.skipIf(process.platform !== "darwin")(
  "isn't stopped by the sockets of other programs",
  async () => {
    sendSignal(serverPid, "SIGKILL");
    const odd = join(root, "elsewhere", "a\u200b\nb");
    const other = spawn("/bin/sh", ["-c", listener("other", [basename(socket), odd])]);
    try {
      await once(other.stdout, "data");
      const { status, output } = restore("--socket-path", socket);
      expect([status, output]).toEqual([0, expect.stringContaining('"problems": []')]);
    } finally {
      other.kill("SIGKILL");
    }
  },
  90_000,
);

it("still rebuilds everything after the server was killed", () => {
  sendSignal(serverPid, "SIGKILL");
  const { status, output } = restore("--socket-path", socket);
  expect([status, output]).toEqual([0, expect.stringContaining('"gone"')]);
  expect(tmux("list-sessions", "-F", "#{session_name}").split("\n").sort()).toEqual([
    "gone",
    "work",
  ]);
}, 90_000);
