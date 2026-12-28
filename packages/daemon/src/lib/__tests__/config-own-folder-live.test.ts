/**
 * `tmux-ide config` changes the project it runs in, whatever folder the daemon
 * was started in. The built command and a real daemon, with a home, a state
 * folder and a tmux server of their own.
 */
import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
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
  root = realpathSync(mkdtempSync("/private/tmp/tmux-ide-config-"));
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
