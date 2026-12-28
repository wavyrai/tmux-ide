/**
 * Each way to send a text, from the outside: the built command and its daemon,
 * next to a private tmux server. A pane notes the bytes that arrive.
 */
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const CLI = fileURLToPath(new URL("../../../../../bin/cli.js", import.meta.url));
const TEXTS = [
  "a;",
  ";",
  ";;;",
  "a\\;",
  "\\;",
  "-a",
  "-a;",
  "--",
  "--;",
  "-- ;",
  "a;b",
  "x\n;",
  "a; ",
];
const SLOW = 120_000;

describe("a text that is sent", () => {
  let root = "";
  let pane = "";
  let session = "";
  let endpoint: unknown;
  let daemon: ChildProcess | null = null;
  let info = { port: 0, authToken: "", instanceId: "" };
  let environment: NodeJS.ProcessEnv = {};
  const input = () => join(root, "input");
  const tmux = (...args: string[]) =>
    execFileSync("tmux", ["-S", join(root, "s"), "-f", "/dev/null", ...args], {
      encoding: "utf8",
    }).trim();

  const post = async (path: string, body: unknown) => {
    const answer = await fetch(`http://127.0.0.1:${info.port}${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${info.authToken}`,
        "x-tmux-ide-host-client-id": "sent-text",
        "x-tmux-ide-operation-id": randomUUID(),
      },
      body: JSON.stringify(body),
    });
    const text = await answer.text();
    if (!answer.ok) throw new Error(`${answer.status} ${text}`);
    return JSON.parse(text) as Record<string, unknown>;
  };
  const cli = (args: string[], stdin = "") =>
    new Promise<string>((resolve, reject) => {
      const child = spawn(process.execPath, [CLI, ...args], {
        env: environment,
        cwd: join(root, "demo"),
      });
      let out = "";
      child.stdout.on("data", (chunk) => (out += chunk));
      child.stderr.on("data", (chunk) => (out += chunk));
      child.on("error", reject);
      child.on("close", (code) =>
        code === 0 ? resolve(out) : reject(new Error(`${code} ${out}`)),
      );
      child.stdin.end(stdin);
    });
  const daemonInfo = () => {
    for (const file of readdirSync(join(root, "state"), { recursive: true, encoding: "utf8" })) {
      if (!file.endsWith("daemon.json")) continue;
      const found = JSON.parse(readFileSync(join(root, "state", file), "utf8"));
      if (found.authToken) return found as typeof info;
    }
    throw new Error(`no daemon: ${readFileSync(join(root, "daemon.log"), "utf8").slice(-800)}`);
  };

  beforeAll(async () => {
    root = realpathSync(mkdtempSync("/private/tmp/tmux-sent-text-"));
    for (const name of ["home", "state", "demo"]) mkdirSync(join(root, name));
    writeFileSync(join(root, "daemon.log"), "");
    tmux("new-session", "-d", "-s", "boot", "cat");
    environment = {
      ...process.env,
      HOME: join(root, "home"),
      TMUX: `${join(root, "s")},${tmux("display-message", "-p", "#{pid}")},0`,
      TMUX_IDE_HOME: join(root, "state"),
      TMUX_IDE_RUNTIME_MODE: "test",
      TMUX_IDE_CLEANUP_TOKEN: `sent-text-${process.pid}`,
      TMUX_IDE_TMUX_SOCKET_PATH: join(root, "s"),
      TMUX_IDE_PORT_FORWARD: "off",
      NODE_NO_WARNINGS: "1",
    };
    delete environment.TMUX_PANE;
    daemon = spawn(process.execPath, [CLI, "--headless"], {
      env: environment,
      cwd: join(root, "demo"),
      stdio: ["ignore", "ignore", "pipe"],
    });
    daemon.stderr!.on("data", (chunk) =>
      writeFileSync(join(root, "daemon.log"), chunk, { flag: "a" }),
    );
    info = await vi.waitFor(daemonInfo, { timeout: 60_000, interval: 200 });
    const made = (await post("/api/v2/action/workspace.session.create", {
      displayName: "demo",
      expectedDaemonInstanceId: info.instanceId,
      cwd: join(root, "demo"),
    })) as { result: { workspaceName: string } };
    session = made.result.workspaceName;
    // The command finds the daemon's session through the project's file.
    mkdirSync(join(root, "demo", ".tmux-ide"));
    writeFileSync(
      join(root, "demo", ".tmux-ide", "workspace.yml"),
      `version: 1\nname: ${session}\nterminal:\n  rows:\n    - panes:\n        - title: Target\n`,
    );
    pane = tmux("list-panes", "-t", `=${session}:`, "-F", "#{pane_id}").split("\n")[0]!;
    tmux("set-option", "-p", "-t", pane, "@tmux_ide_pane_id", "pane.target");
    tmux(
      "respawn-pane",
      "-k",
      "-t",
      pane,
      `stty raw -echo; : > '${input()}'; exec cat >> '${input()}'`,
    );
    await post("/api/v1/tmux-servers", {
      label: "sent text",
      selector: { kind: "path", path: join(root, "s") },
    });
    endpoint = await vi.waitFor(
      async () => {
        const panes = JSON.parse(await cli(["automation", "panes", "--json"])).panes;
        expect(panes[0]?.endpoint).toBeTruthy();
        return panes[0].endpoint;
      },
      { timeout: 60_000, interval: 500 },
    );
    await vi.waitFor(() => readFileSync(input()), 5_000);
  }, SLOW);

  const stopDaemon = async () => {
    const child = daemon;
    daemon = null;
    if (!child || child.exitCode !== null) return;
    const ended = new Promise((resolve) => child.once("exit", resolve));
    child.kill("SIGTERM");
    await ended;
  };
  afterAll(async () => {
    await stopDaemon();
    tmux("kill-server");
    rmSync(root, { recursive: true, force: true });
  }, SLOW);

  const arrives = async (send: (text: string, enter: boolean) => Promise<unknown>) => {
    const wrong: unknown[] = [];
    for (const enter of [true, false])
      for (const text of TEXTS) {
        writeFileSync(input(), "");
        const said = await send(text, enter).catch((error: Error) => error.message.slice(0, 200));
        // A mark after it: what is missing by then does not come.
        tmux("send-keys", "-t", pane, "-l", "<end>");
        await vi.waitFor(() => expect(readFileSync(input(), "utf8")).toContain("<end>"), 5_000);
        // A pasted line break is a return, a typed one is a line feed.
        const got = readFileSync(input(), "utf8").replaceAll("\n", "\r");
        const wanted = `${text.replaceAll("\n", "\r")}${enter ? "\r" : ""}<end>`;
        if (got !== wanted) wrong.push({ text, enter, got, said });
      }
    expect(wrong).toEqual([]);
  };
  const command = (text: string, enter: boolean) =>
    cli(["send", pane, "--json", ...(enter ? [] : ["--no-enter"]), "--", text]);

  it(
    "arrives as written through /inject",
    () =>
      arrives((text, sendEnter) =>
        post(`/api/project/${session}/inject`, { paneId: pane, text, sendEnter }),
      ),
    SLOW,
  );

  it(
    "arrives as written through /send",
    () =>
      arrives((message, enter) =>
        post(`/api/project/${session}/send`, { target: pane, message, noEnter: !enter }),
      ),
    SLOW,
  );

  it(
    "arrives as written through automation",
    () =>
      arrives((text, enter) =>
        cli(
          ["automation", "send", "--json"],
          JSON.stringify({ kind: "send", target: endpoint, source: null, text, enter }),
        ),
      ),
    SLOW,
  );

  it("arrives as written through the command with a daemon", () => arrives(command), SLOW);

  // The last one: the daemon is gone after this.
  it(
    "arrives as written through the command without a daemon",
    async () => {
      await stopDaemon();
      await arrives(command);
    },
    SLOW,
  );
});
