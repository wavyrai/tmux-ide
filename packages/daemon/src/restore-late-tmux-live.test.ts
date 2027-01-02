/**
 * A tmux that stops answering while restore rebuilds (#1198): the built command
 * next to a private server. tmux can carry out the last step later. The same
 * command, run again, must then finish the work and make no session twice.
 */
import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { HOLD_SESSION } from "./restore-server.ts";
import { endTestServer, testServer, type TestServer } from "../test-support/end-server.ts";
import { sendSignal } from "../test-support/process-signal.ts";

const CLI = fileURLToPath(new URL("../../../bin/cli.js", import.meta.url));
const REAL = execFileSync("/bin/sh", ["-c", "command -v tmux"], { encoding: "utf8" }).trim();

let root = "";
let socket = "";
let pids: number[] = [];
let servers: TestServer[] = [];
/** Remembers a server that the end of the test has to end. */
function watch(server: number) {
  pids.push(server);
  servers.push(testServer(server));
}

const tmux = (...args: string[]) =>
  execFileSync("tmux", ["-S", socket, "-f", "/dev/null", ...args], {
    encoding: "utf8",
    timeout: 30_000,
  }).trim();
const pid = () => Number(tmux("display-message", "-p", "#{pid}"));
/** The sessions with their windows and panes. */
const shape = () =>
  tmux("list-panes", "-a", "-F", "#{session_name} #{window_name} #{pane_index}").split("\n").sort();
const REBUILT = ["gone code 0", "gone code 1", "gone logs 0", "work code 0"];

/**
 * The client of the restore: right before the first call with these words it
 * stops the server. With `arrives`, the call is still sent. tmux sends its
 * environment first, and a stopped server on macOS takes only some 8 KB.
 */
function stopsBefore(words: string, arrives: boolean): string {
  const path = join(root, "tmux-stops");
  const once = join(root, "stopped");
  const send = arrives
    ? `exec /usr/bin/env -i TMUX="$TMUX" PATH=/usr/bin:/bin HOME='${root}/home' TERM=xterm-256color '${REAL}' "$@"`
    : "exec sleep 60";
  writeFileSync(
    path,
    `#!/bin/sh
case "$*" in
  *"${words}"*)
    if [ ! -e '${once}' ]; then
      kill -STOP "$('${REAL}' -S '${socket}' display-message -p '#{pid}' | tee '${once}')"
      ${send}
    fi;;
esac
exec '${REAL}' "$@"
`,
    { mode: 0o755 },
  );
  return path;
}

const restore = (client: string, args: string[]) =>
  cli(client, ["restore", "--from", join(root, "snapshot.json"), ...args]);
function cli(client: string, args: string[]) {
  const started = Date.now();
  const { status, stdout, stderr } = spawnSync(process.execPath, [CLI, ...args], {
    cwd: root,
    encoding: "utf8",
    timeout: 90_000,
    env: {
      PATH: process.env.PATH,
      HOME: join(root, "home"),
      LANG: "en_US.UTF-8",
      TMUX_IDE_HOME: join(root, "state"),
      TMUX_IDE_CLI_NO_AUTOSTART: "1",
      TMUX_IDE_TMUX_BIN: client,
      // Without --socket-path, this names the server.
      ...(args.includes("--socket-path") ? {} : { TMUX: `${socket},1,0` }),
    },
  });
  return { status, output: stdout + stderr, ms: Date.now() - started };
}

beforeEach(() => {
  root = realpathSync(mkdtempSync("/tmp/tmux-restore-late-"));
  socket = join(root, `s${root.slice(-6)}`);
  pids = [];
  servers = [];
  for (const name of ["home", "state"]) mkdirSync(join(root, name));
  const pane = (index: number) => ({
    ...{ index, cwd: root, command: null, title: "" },
    ...{ agent: null, agentSessionId: null, agentState: null },
  });
  const window = (index: number, name: string, panes: number) => ({
    ...{ index, name, active: index === 0, layout: "" },
    panes: Array.from({ length: panes }, (_, at) => pane(at)),
  });
  const session = (name: string, windows: unknown[]) => ({
    ...{ name, cwd: root, adopted: false },
    windows,
  });
  const sessions = [
    session("work", [window(0, "code", 1)]),
    session("gone", [window(0, "code", 2), window(1, "logs", 1)]),
  ];
  const snapshot = { version: 1, savedAt: new Date(Date.now() + 5_000).toISOString(), sessions };
  writeFileSync(join(root, "snapshot.json"), JSON.stringify(snapshot));
  tmux("new-session", "-d", "-s", "work", "-n", "code", "cat");
  watch(pid());
});

afterEach(async () => {
  for (const server of servers) await endTestServer(server);
  spawnSync("tmux", ["-S", socket, "kill-server"], { timeout: 30_000 });
  rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});

function expectStopped({ status, output, ms }: ReturnType<typeof restore>, step: string) {
  expect(output).toContain("Some sessions may already be back.");
  expect(output).toContain(
    `tmux ${step} did not answer within 10 s. Nobody knows whether tmux still does this step.`,
  );
  expect(output).toContain("run the same command again");
  expect(status).toBe(1);
  // One limit, and not one for each step that is left.
  expect(ms).toBeLessThan(19_000);
}

const TARGETS: [string, () => string[]][] = [
  ["the server of this terminal", () => []],
  ["a chosen server", () => ["--socket-path", socket]],
];
for (const [target, args] of TARGETS)
  for (const [step, words, arrives] of [
    ["new-session", "-s gone", true],
    ["new-session", "-s gone", false],
    ["split-window", "split-window", true],
    ["new-window", "new-window", true],
  ] as const)
    it(`stops at ${step}, which tmux ${arrives ? "does later" : "never gets"}, and finishes when it runs again: ${target}`, async () => {
      const work = tmux("list-panes", "-t", "work", "-F", "#{session_id} #{pane_id} #{pane_pid}");
      const client = stopsBefore(words, arrives);
      expectStopped(restore(client, args()), step);

      sendSignal(pids[0], "SIGCONT");
      const made = () => tmux("list-sessions", "-F", "#{session_name}").split("\n").sort();
      if (step !== "new-session" || arrives)
        await vi.waitFor(() => expect(made()).toEqual(["gone", "work"]), { timeout: 20_000 });
      const again = restore(client, args());
      expect([again.status, again.output]).toEqual([0, expect.any(String)]);
      expect(shape()).toEqual(REBUILT);
      expect(tmux("list-panes", "-t", "work", "-F", "#{session_id} #{pane_id} #{pane_pid}")).toBe(
        work,
      );
      expect(pid()).toBe(pids[0]);
      // Complete now: a third time changes nothing.
      const panes = tmux("list-panes", "-a", "-F", "#{pane_id}");
      expect(restore(client, args()).status).toBe(0);
      expect(tmux("list-panes", "-a", "-F", "#{pane_id}")).toBe(panes);
    }, 120_000);

it("stops when a project's session gets no answer, and says how to build that one again", async () => {
  const project = join(root, "gone");
  mkdirSync(project);
  writeFileSync(
    join(project, "ide.yml"),
    "name: gone\nrows:\n  - panes: [{ title: A }, { title: B }, { title: C }]\n",
  );
  const known = {
    ...{ name: "gone", dir: project, hasIdeYml: true, configKind: "legacy" },
    ...{ ideConfigPath: join(project, "ide.yml"), gitOrigin: null, gitBranch: null },
    registeredAt: new Date().toISOString(),
  };
  const registry = JSON.stringify({ version: 1, projects: [known] });
  writeFileSync(join(root, "state", "projects.json"), registry);
  const client = stopsBefore("split-window", true);
  const first = restore(client, []);
  expectStopped(first, "split-window");
  expect(first.output).toContain("run this first: tmux-ide stop gone");

  sendSignal(pids[0], "SIGCONT");
  const panes = () => shape().filter((line) => line.startsWith("gone ")).length;
  await vi.waitFor(() => expect(panes()).toBeGreaterThan(0), { timeout: 20_000 });
  expect(panes()).toBeLessThan(3);
  expect(cli(client, ["stop", "gone"])).toMatchObject({ status: 0 });
  const again = restore(client, []);
  expect([again.status, again.output]).toEqual([0, expect.any(String)]);
  expect(panes()).toBe(3);
  expect(pid()).toBe(pids[0]);
}, 120_000);

interface Saved {
  name: string;
  group?: string;
  adopted: boolean;
  windows: { layout: string; panes: { command: string | null }[] }[];
}
/** Changes the saved session "gone". */
function change(work: (gone: Saved, sessions: Saved[]) => void) {
  const file = join(root, "snapshot.json");
  const snapshot = JSON.parse(readFileSync(file, "utf8"));
  work(snapshot.sessions[1], snapshot.sessions);
  writeFileSync(file, JSON.stringify(snapshot));
}
/** Every pane of "gone" gets a command that writes its number here. */
const ran = () => {
  const file = join(root, "ran");
  return existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").sort() : [];
};
function withCommands(gone: Saved) {
  gone.windows
    .flatMap(({ panes }) => panes)
    .forEach((pane, at) => (pane.command = `echo ${at} >> '${join(root, "ran")}'`));
}
const RAN = ["0", "1", "2"];

// Whether tmux still does that step, and whether all commands ran in the end.
for (const [where, words, arrives, all] of [
  ["at the status bar", "@tmux_ide_adopted", true, true],
  ["before the first command", ":started-", true, false],
  ["at a command", "send-keys", true, false],
  ["after the last command", ":done", false, true],
] as const)
  it(`runs no command twice when it stopped ${where}`, async () => {
    change((gone) => {
      withCommands(gone);
      gone.adopted = true;
    });
    const args = ["--run-commands"];
    const client = stopsBefore(words, arrives);
    const first = restore(client, args);
    sendSignal(pids[0], "SIGCONT");
    // What was typed has ended by now, so the panes look unused.
    await new Promise((resolve) => setTimeout(resolve, 2_000));

    const again = restore(client, args);
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    expect(new Set(ran()).size, String(ran())).toBe(ran().length);
    const rebuilt = where === "at the status bar";
    expect(again.status, again.output).toBe(rebuilt ? 0 : 1);
    if (!rebuilt) expect(again.output).toContain("see in its panes which ones ran");
    if (all) await vi.waitFor(() => expect(ran()).toEqual(RAN), { timeout: 20_000 });
    expect(shape()).toEqual(expect.arrayContaining(REBUILT));

    const third = restore(client, args);
    expect(third.status, third.output).toBe(0);
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    expect(new Set(ran()).size).toBe(ran().length);
    expect(first.output).toContain("types no command twice");
  }, 120_000);

it("leaves a session alone that came back with a problem, and what was made in it", () => {
  change((gone) => (gone.windows[0].layout = "0000,1x1,0,0,9"));
  const first = restore(REAL, []);
  expect(first.status, first.output).toBe(1);
  expect(first.output).toContain("lost its layout");
  tmux("new-window", "-d", "-t", "=gone:", "-n", "mine");
  const before = tmux("list-panes", "-a", "-F", "#{pane_id} #{window_name}");
  const again = restore(REAL, []);
  expect(again.status, again.output).toBe(0);
  expect(tmux("list-panes", "-a", "-F", "#{pane_id} #{window_name}")).toBe(before);
}, 90_000);

it("says in a dry run what it would build again, and leaves it there", async () => {
  const client = stopsBefore("new-window", false);
  expectStopped(restore(client, []), "new-window");
  sendSignal(pids[0], "SIGCONT");
  const before = tmux("list-panes", "-a", "-F", "#{pane_id}");
  const dry = restore(client, ["--dry-run", "--json"]);
  expect(JSON.parse(dry.output)).toMatchObject({ restored: ["gone"], skipped: ["work"] });
  expect(tmux("list-panes", "-a", "-F", "#{pane_id}")).toBe(before);
}, 90_000);

it("builds only the second session of a group again, not the first with its commands", async () => {
  change((gone, sessions) => {
    withCommands(gone);
    gone.group = "g";
    sessions.push({ ...gone, name: "view" });
  });
  const args = ["--socket-path", socket, "--run-commands"];
  // The look at the windows of the new session: it has only its first mark.
  const client = stopsBefore("list-windows -t =view:", false);
  expectStopped(restore(client, args), "list-windows");
  sendSignal(pids[0], "SIGCONT");
  await vi.waitFor(() => expect(ran()).toEqual(RAN), { timeout: 20_000 });
  const ids = () => tmux("list-sessions", "-F", "#{session_name} #{session_id}").split("\n");
  const first = ids().find((line) => line.startsWith("gone "));
  const again = restore(client, args);
  expect(again.status, again.output).toBe(0);
  expect(ids()).toContain(first);
  expect(shape().filter((line) => line.startsWith("view "))).toHaveLength(3);
  await new Promise((resolve) => setTimeout(resolve, 1_000));
  expect(ran()).toEqual(RAN);
}, 120_000);

it("runs no command twice when the first session of a group ended after the second joined it", async () => {
  change((gone, sessions) => {
    withCommands(gone);
    gone.group = "g";
    gone.adopted = true;
    // Shows the second window, which the stopped restore had not selected yet.
    const windows = gone.windows.map((window, at) => ({ ...window, active: at === 1 }));
    sessions.push({ ...gone, name: "view", windows });
  });
  const args = ["--run-commands"];
  const client = stopsBefore("list-windows -t =view:", false);
  expectStopped(restore(client, args), "list-windows");
  sendSignal(pids[0], "SIGCONT");
  await vi.waitFor(() => expect(ran()).toEqual(RAN), { timeout: 20_000 });
  tmux("kill-session", "-t", "=gone:");
  // What was typed has ended by now, so the panes look unused.
  await new Promise((resolve) => setTimeout(resolve, 2_000));
  const view = () => tmux("list-panes", "-s", "-t", "=view:", "-F", "#{session_id} #{pane_id}");
  const before = view();

  const again = restore(client, args);
  expect(again.status, again.output).toBe(0);
  await new Promise((resolve) => setTimeout(resolve, 1_000));
  expect(ran()).toEqual(RAN);
  expect(view()).toBe(before);
  expect(shape().filter((line) => line.startsWith("gone "))).toHaveLength(3);
  // The steps that were left for the second session are done now.
  expect(tmux("display-message", "-p", "-t", "=view:", "#{window_name}")).toBe("logs");
  expect(tmux("show-options", "-qv", "-t", "=view:", "@tmux_ide_adopted")).toBe("1");
  expect(tmux("show-options", "-qv", "-t", "=view:", "@tmux_ide_restore")).toMatch(/:done$/u);
}, 120_000);

it.each([["done"], ["partial"]])(
  "leaves a finished session of a group alone when an earlier one that joined it is %s",
  async (joined) => {
    change((gone, sessions) => {
      withCommands(gone);
      gone.group = "g";
      sessions.push({ ...gone, name: "view" });
    });
    const args = ["--socket-path", socket, "--run-commands"];
    expect(restore(REAL, args).status).toBe(0);
    await vi.waitFor(() => expect(ran()).toEqual(RAN), { timeout: 20_000 });
    tmux("new-window", "-d", "-t", "=view:", "-n", "mine");
    tmux("kill-session", "-t", "=gone:");
    // "gone" is first in the snapshot, and now joins the windows of "view".
    const client = stopsBefore("list-windows -t =gone:", false);
    expectStopped(restore(client, args), "list-windows");
    sendSignal(pids[0], "SIGCONT");
    if (joined === "partial") {
      const mark = tmux("show-options", "-qv", "-t", "=gone:", "@tmux_ide_restore");
      const partial = mark.replace(/:.*/u, ":partial");
      tmux("set-option", "-t", "=gone:", "@tmux_ide_restore", partial);
    }
    const view = () => tmux("list-panes", "-s", "-t", "=view:", "-F", "#{session_id} #{pane_id}");
    const before = view();
    restore(client, args);
    expect(view()).toBe(before);
    expect(shape()).toContain("gone mine 0");
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    expect(ran()).toEqual(RAN);
  },
  120_000,
);

it("makes no session twice when it runs again before tmux did the last step", () => {
  const client = stopsBefore("-s gone", true);
  expectStopped(restore(client, ["--socket-path", socket]), "new-session");
  // Still silent: nothing is changed, and it says so.
  const silent = restore(client, ["--socket-path", socket]);
  expect(silent.output).toContain("Nothing was changed.");
  expect(silent.status).toBe(1);
  sendSignal(pids[0], "SIGCONT");
  const again = restore(client, ["--socket-path", socket]);
  expect([again.status, again.output]).toEqual([0, expect.any(String)]);
  expect(shape()).toEqual(REBUILT);
}, 120_000);

it("starts one server, also when it stops before its hidden session ends", async () => {
  tmux("kill-server");
  const client = stopsBefore(`kill-session -t =${HOLD_SESSION}`, true);
  const args = ["--socket-path", socket];
  const first = restore(client, args);
  watch(Number(execFileSync("/bin/cat", [join(root, "stopped")], { encoding: "utf8" })));
  expectStopped(first, "kill-session");
  sendSignal(pids[1], "SIGCONT");
  await vi.waitFor(() => expect(shape()).toEqual(REBUILT), { timeout: 20_000 });
  const panes = tmux("list-panes", "-a", "-F", "#{pane_id}");
  const again = restore(client, args);
  expect([again.status, again.output]).toEqual([0, expect.any(String)]);
  expect(tmux("list-panes", "-a", "-F", "#{pane_id}")).toBe(panes);
  expect(pid()).toBe(pids[1]);
}, 120_000);

it("doesn't start the server again and again when the config ends it halfway", () => {
  tmux("kill-server");
  const starts = join(root, "starts");
  writeFileSync(
    join(root, "home", ".tmux.conf"),
    `run-shell "echo start >> '${starts}'"\nset-hook -g window-linked 'if-shell -F "#{==:#{session_name},work}" kill-server'\n`,
  );
  const { status, output } = restore(REAL, ["--socket-path", socket]);
  watch(pid());
  expect([status, output]).toEqual([0, expect.stringContaining("Your tmux config is not loaded")]);
  expect(shape()).toEqual(REBUILT);
  // Once to restore, and once to see what is wrong with the config.
  const count = execFileSync("/bin/cat", [starts], { encoding: "utf8" }).trim().split("\n").length;
  expect(count).toBe(2);
}, 90_000);
