/**
 * `tmux-ide config` changes the project it runs in, whatever folder the daemon
 * was started in. The built command and a real daemon, with a home, a state
 * folder and a tmux server of their own.
 */
import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import yaml from "js-yaml";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";

const CLI = resolve(import.meta.dirname, "../../../../../bin/cli.js");
const CONFIG = (name: string) =>
  `version: 1\nname: ${name}\nterminal:\n  rows:\n    - panes:\n        - title: Shell\n        - title: Second\n`;

let root = "";
let env: NodeJS.ProcessEnv = {};
let daemon: ChildProcess | null = null;
const at = (...path: string[]) => join(root, ...path);
const file = (project: string) => at(project, ".tmux-ide", "workspace.yml");
const daemonInfo = () => JSON.parse(readFileSync(at("home/state/daemon.json"), "utf8"));
const tmux = (...args: string[]) =>
  execFileSync("tmux", ["-S", at("s"), "-f", "/dev/null", ...args], { encoding: "utf8" }).trim();

const config = (cwd: string, ...args: string[]) => {
  const run = spawnSync(process.execPath, [CLI, "config", ...args, "--json"], {
    ...{ cwd, env, encoding: "utf8", timeout: 20_000 },
  });
  return { status: run.status, out: run.stdout, err: run.stderr };
};
const rows = (project: string) => {
  const saved = yaml.load(readFileSync(file(project), "utf8")) as {
    name: string;
    terminal: { rows: { size?: string; panes: { title?: string }[] }[] };
  };
  return { name: saved.name, rows: saved.terminal.rows };
};

async function startDaemon(cwd: string): Promise<void> {
  daemon = spawn(process.execPath, [CLI, "--headless"], { cwd, env, stdio: "ignore" });
  await vi.waitFor(
    async () => {
      const { port, pid } = daemonInfo();
      expect(pid).toBe(daemon!.pid);
      expect((await fetch(`http://127.0.0.1:${port}/health`)).ok).toBe(true);
    },
    { timeout: 20_000, interval: 100 },
  );
}

beforeAll(() => {
  root = realpathSync(mkdtempSync("/tmp/tmux-ide-config-"));
  mkdirSync(at("home"));
  tmux("new-session", "-d", "-s", "boot", "cat");
  env = {
    PATH: process.env.PATH,
    HOME: at("home"),
    TMUX_IDE_HOME: at("home/state"),
    TMUX: `${at("s")},${tmux("display-message", "-p", "#{pid}")},0`,
  };
});
beforeEach(() => {
  for (const project of ["mine", "other"]) {
    mkdirSync(at(project, ".tmux-ide"), { recursive: true });
    mkdirSync(at(project, "src/deep"), { recursive: true });
    writeFileSync(file(project), CONFIG(project));
  }
  if (!existsSync(at("link"))) symlinkSync(at("mine"), at("link"));
});
afterEach(async () => {
  const ending = daemon;
  daemon = null;
  if (ending && ending.exitCode === null) {
    const ended = new Promise((done) => ending.once("exit", done));
    ending.kill("SIGTERM");
    await ended;
  }
  rmSync(at("home/state"), { recursive: true, force: true });
});
afterAll(() => {
  tmux("kill-server");
  rmSync(root, { recursive: true, force: true });
});

describe.each([
  ["no daemon", null],
  ["a daemon started in another project", "other"],
  ["a daemon started in the home folder", "home"],
])("tmux-ide config with %s", (_, folder) => {
  beforeEach(async () => {
    if (folder) await startDaemon(at(folder));
  }, 30_000);

  it.each(["mine", "mine/src/deep", "link"])(
    "changes the project it runs in, from %s",
    (cwd) => {
      const run = (...args: string[]) => {
        const { status, out, err } = config(at(cwd), ...args);
        expect({ args, status, err }).toMatchObject({ args, status: 0 });
        return JSON.parse(out) as unknown;
      };
      expect(run("set", "name", "changed")).toEqual({ ok: true, path: "name", value: "changed" });
      expect(rows("mine").name).toBe("changed");
      run("add-pane", "--row", "0", "--title", "Third");
      run("add-row", "--size", "30%");
      expect(run("remove-pane", "--row", "0", "--pane", "1")).toMatchObject({
        removed: { title: "Second" },
      });
      run("disable-team");
      expect(rows("mine").rows.map(({ panes }) => panes.map(({ title }) => title))).toEqual([
        ["Shell", "Third"],
        ["Shell"],
      ]);

      // A workspace file has no place for a team: refused, and nothing written.
      const before = readFileSync(file("mine"), "utf8");
      expect(config(at(cwd), "enable-team").status).not.toBe(0);
      expect(config(at(cwd), "add-pane", "--row", "9", "--title", "x").status).not.toBe(0);
      expect(readFileSync(file("mine"), "utf8")).toBe(before);

      expect(readFileSync(file("other"), "utf8")).toBe(CONFIG("other"));
      expect(existsSync(at("home/.tmux-ide"))).toBe(false);
      // A change of a file is no reason to start a daemon.
      if (!folder) expect(existsSync(at("home/state/daemon.json"))).toBe(false);
    },
    60_000,
  );
});

it("tells an open app that the config changed", async () => {
  await startDaemon(at("home"));
  const { port, authToken } = daemonInfo();
  const socket = new WebSocket(`ws://127.0.0.1:${port}/ws/events`, {
    headers: { Authorization: `Bearer ${authToken}` },
  });
  const frames: unknown[] = [];
  socket.on("message", (data) => frames.push(JSON.parse(String(data))));
  await new Promise((open, fail) => socket.once("open", open).once("error", fail));
  try {
    expect(config(at("mine"), "add-row").status).toBe(0);
    await vi.waitFor(
      () => expect(frames).toContainEqual({ type: "config.changed", sessionName: "mine" }),
      5_000,
    );
  } finally {
    socket.terminate();
  }
}, 60_000);

describe("config changes at the same moment", () => {
  const TITLES = Array.from({ length: 10 }, (_, index) => `at-once-${index}`);
  const LOCKS = () => at("home/state/config-locks");
  /** The lock as a config command takes it, held by the process `pid`. */
  const hold = (pid: number) => {
    const name = createHash("sha256").update(at("mine", ".tmux-ide")).digest("hex");
    mkdirSync(join(LOCKS(), name), { recursive: true, mode: 0o700 });
    const owner = `owner-${crypto.randomUUID()}`;
    writeFileSync(join(LOCKS(), name, owner), `${pid}\n`, { mode: 0o600 });
  };
  /** True, or why it was refused. */
  const command = (cwd: string, title: string) =>
    new Promise<true | string>((done, fail) => {
      const args = [CLI, "config", "add-pane", "--row", "0", "--title", title, "--json"];
      const stdio: ["ignore", "ignore", "pipe"] = ["ignore", "ignore", "pipe"];
      const run = spawn(process.execPath, args, { cwd: at(cwd), env, stdio });
      let error = "";
      run.stderr.on("data", (text) => (error += text));
      run.once("error", fail).once("close", (code) => done(code === 0 || `${code}: ${error}`));
    });
  /** As the command up to 2.9.35 did it: by the daemon, in the daemon's folder. */
  const action = async (title: string) => {
    const { status, text } = await post("/api/v2/action/config.addPane", { rowIndex: 0, title });
    // A refused action answers 200 too, with `ok: false`.
    return (status === 200 && JSON.parse(text).ok === true) || `${status}: ${text}`;
  };
  const post = async (path: string, body: object) => {
    const { port, authToken } = daemonInfo();
    const answer = await fetch(`http://127.0.0.1:${port}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${authToken}` },
      body: JSON.stringify(body),
    });
    return { status: answer.status, text: await answer.text() };
  };

  it("keeps all of them: commands, through a link, and the daemon's own actions", async () => {
    await startDaemon(at("mine"));
    for (let round = 0; round < 10; round++) {
      writeFileSync(file("mine"), CONFIG("mine"));
      const done = await Promise.all(
        TITLES.map(async (title, index) => {
          if (index % 3 < 2) return command(index % 3 ? "link" : "mine", title);
          // A command takes a moment to begin; the action must meet it.
          await new Promise((wait) => setTimeout(wait, 150 + 60 * index));
          return action(title);
        }),
      );
      expect(done).toEqual(TITLES.map(() => true));
      const saved = rows("mine").rows[0]!.panes.map(({ title }) => title);
      expect({ round, saved: saved.toSorted() }).toEqual({
        round,
        saved: ["Shell", "Second", ...TITLES].toSorted(),
      });
    }
    expect(readdirSync(at("mine", ".tmux-ide"))).toEqual(["workspace.yml"]);
    expect(readdirSync(LOCKS())).toEqual([]);
  }, 180_000);

  it("takes over the lock of a process that was killed", async () => {
    const killed = spawn("/bin/sleep", ["60"]);
    const ended = new Promise((done) => killed.once("exit", done));
    hold(killed.pid!);
    killed.kill("SIGKILL");
    await ended;
    expect(await command("mine", "after")).toBe(true);
    expect(rows("mine").rows[0]!.panes).toHaveLength(3);
    expect(readdirSync(LOCKS())).toEqual([]);
  }, 30_000);

  it("gives up after a few seconds, with a clear text and without writing", () => {
    hold(process.pid);
    const from = performance.now();
    const { status, err } = config(at("mine"), "add-row");
    expect(status).toBe(1);
    expect(JSON.parse(err)).toMatchObject({
      code: "CONFIG_BUSY",
      error: expect.stringContaining("still changing this project's config"),
    });
    expect(performance.now() - from).toBeLessThan(12_000);
    expect(readFileSync(file("mine"), "utf8")).toBe(CONFIG("mine"));
  }, 30_000);

  it.each([
    ["/api/v2/action/config.addPane", { rowIndex: 0, title: "late" }],
    ["/api/project/mine/config", { name: "late", rows: [{ panes: [{ title: "late" }] }] }],
  ])(
    "%s waits for a command that changes the config",
    async (path, body) => {
      tmux("new-session", "-d", "-s", "mine", "-c", at("mine"), "cat");
      try {
        await startDaemon(at("mine"));
        const project = { name: "mine", projectDir: at("mine") };
        expect((await post("/api/workspaces", project)).status).toBeLessThan(300);
        hold(process.pid);
        expect((await post(path, body)).text).toContain("still changing this project's config");
        expect(readFileSync(file("mine"), "utf8")).toBe(CONFIG("mine"));
        rmSync(LOCKS(), { recursive: true });
        expect(await post(path, body)).toMatchObject({ status: 200 });
        expect(readFileSync(file("mine"), "utf8")).toContain("late");
      } finally {
        tmux("kill-session", "-t", "=mine");
      }
    },
    60_000,
  );
});

it.each(["__proto__.x", "a..b"])("refuses config set %s with a clear message", (path) => {
  const { status, err } = config(at("mine"), "set", path, "1");
  expect(status).toBe(1);
  expect(JSON.parse(err)).toMatchObject({ code: "USAGE", error: `Invalid config path "${path}"` });
  expect(readFileSync(file("mine"), "utf8")).toBe(CONFIG("mine"));
});
