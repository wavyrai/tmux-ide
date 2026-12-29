/**
 * What the panes of a restored session get, from the outside: the built
 * command, next to a private tmux server on which each pane notes its input.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it, vi } from "vitest";

const CLI = fileURLToPath(new URL("../../../bin/cli.js", import.meta.url));
const COMMANDS = ["echo a;", "echo b\\;", ";", "echo c; echo d"];

it("types each saved command once and complete, also with a ; at its end", async () => {
  const root = realpathSync(mkdtempSync("/tmp/tmux-restore-commands-"));
  const tmux = (...args: string[]) =>
    execFileSync("tmux", ["-S", join(root, "s"), "-f", "/dev/null", ...args], {
      encoding: "utf8",
    }).trim();
  try {
    for (const name of ["home", "state", "input"]) mkdirSync(join(root, name));
    tmux("new-session", "-d", "-x", "200", "-y", "60", "-s", "boot", "cat");
    tmux("set-option", "-g", "default-command", `exec cat >> '${root}/input/'$TMUX_PANE`);
    const pane = (command: string, index: number) => ({
      ...{ index, cwd: root, command, title: `pane ${index}` },
      ...{ agent: null, agentSessionId: null, agentState: null },
    });
    const window = { index: 0, name: "code", active: true, layout: "", panes: COMMANDS.map(pane) };
    const session = { name: "saved", cwd: root, adopted: false, windows: [window] };
    const snapshot = { version: 1, savedAt: new Date().toISOString(), sessions: [session] };
    writeFileSync(join(root, "snapshot.json"), JSON.stringify(snapshot));

    const args = ["restore", "--from", join(root, "snapshot.json"), "--run-commands", "--json"];
    execFileSync(process.execPath, [CLI, ...args], {
      cwd: root,
      env: {
        PATH: process.env.PATH,
        HOME: join(root, "home"),
        TMUX_IDE_HOME: join(root, "state"),
        TMUX: `${join(root, "s")},${tmux("display-message", "-p", "#{pid}")},0`,
        TMUX_IDE_CLI_NO_AUTOSTART: "1",
      },
    });

    const panes = tmux("list-panes", "-t", "=saved:", "-F", "#{pane_id}").split("\n");
    // A mark after it: what is missing by then does not come.
    for (const id of panes) tmux("send-keys", "-t", id, "<end>", "Enter");
    await vi.waitFor(
      () =>
        expect(panes.map((id) => readFileSync(join(root, "input", id), "utf8"))).toEqual(
          panes.map(() => expect.stringContaining("<end>\n")),
        ),
      5_000,
    );
    expect(panes.map((id) => readFileSync(join(root, "input", id), "utf8"))).toEqual(
      COMMANDS.map((command) => `${command}\n<end>\n`),
    );
  } finally {
    tmux("kill-server");
    rmSync(root, { recursive: true, force: true });
  }
}, 60_000);

/** What `restore --run-commands` makes of `sessions`, on a private tmux server. */
async function restored(
  check: (
    tmux: (...args: string[]) => string,
    run: (sessions: object[]) => { status: number; report: { problems: string[] } },
    root: string,
  ) => Promise<void>,
) {
  const root = realpathSync(mkdtempSync("/tmp/tmux-restore-names-"));
  const tmux = (...args: string[]) =>
    execFileSync("tmux", ["-S", join(root, "s"), "-f", "/dev/null", ...args], {
      encoding: "utf8",
    }).trim();
  try {
    for (const name of ["home", "state"]) mkdirSync(join(root, name));
    tmux("new-session", "-d", "-x", "200", "-y", "60", "-s", "boot", "cat");
    tmux("set-option", "-g", "default-command", "exec /bin/sh");
    tmux("set-environment", "-g", "HOME", join(root, "home"));
    const run = (sessions: object[]) => {
      const snapshot = { version: 1, savedAt: new Date().toISOString(), sessions };
      writeFileSync(join(root, "snapshot.json"), JSON.stringify(snapshot));
      const args = ["restore", "--from", join(root, "snapshot.json"), "--run-commands", "--json"];
      const { status, stdout } = spawnSync(process.execPath, [CLI, ...args], {
        encoding: "utf8",
        cwd: root,
        env: {
          PATH: process.env.PATH,
          HOME: join(root, "home"),
          TMUX_IDE_HOME: join(root, "state"),
          TMUX: `${join(root, "s")},${tmux("display-message", "-p", "#{pid}")},0`,
          TMUX_IDE_CLI_NO_AUTOSTART: "1",
        },
      });
      return { status: status!, report: JSON.parse(stdout) };
    };
    await check(tmux, run, root);
  } finally {
    tmux("kill-server");
    rmSync(root, { recursive: true, force: true });
  }
}

const saved = (name: string, cwd: string, panes: object[], windowName = "code") => ({
  ...{ name, cwd, adopted: false },
  windows: [{ index: 0, name: windowName, active: true, layout: "", panes }],
});
const savedPane = (index: number, cwd: string, command: string | null, title: string) => ({
  ...{ index, cwd, command, title },
  ...{ agent: null, agentSessionId: null, agentState: null },
});

it("keeps a ; at the end of a session, window, title and folder", async () => {
  await restored(async (tmux, run, root) => {
    const folder = join(root, "work;");
    const other = join(root, "other;");
    for (const path of [folder, other]) mkdirSync(path);
    // A session with the same name but for the `;` is another one.
    tmux("new-session", "-d", "-s", "api", "cat");
    const panes = [
      savedPane(0, folder, "pwd > here", "left;"),
      savedPane(1, other, "pwd > here", "right;"),
    ];
    const { status, report } = run([saved("api;", folder, panes, "build;")]);
    expect(report.problems).toEqual([]);
    expect(status).toBe(0);
    const format = "#{session_name} #{window_name} #{pane_title}";
    expect(tmux("list-panes", "-t", "=api;:", "-F", format).split("\n")).toEqual([
      "api; build; left;",
      "api; build; right;",
    ]);
    for (const path of [folder, other])
      await vi.waitFor(
        () => expect(readFileSync(join(path, "here"), "utf8")).toBe(`${path}\n`),
        5_000,
      );
    expect(tmux("list-panes", "-t", "=api:", "-F", "#{pane_id}").split("\n")).toHaveLength(1);
  });
}, 60_000);

it("does not start a saved command when its folder is gone", async () => {
  await restored(async (tmux, run, root) => {
    const there = join(root, "there");
    const gone = join(root, "gone");
    mkdirSync(there);
    const command = `echo ran >> '${root}/ran-'$TMUX_PANE`;
    const panes = [savedPane(0, gone, command, "gone"), savedPane(1, there, command, "there")];
    const { status, report } = run([saved("project", there, panes)]);
    expect(report.problems).toEqual([
      `window project:0 did not start ${command} in pane 0 (its folder ${gone} can't be opened)`,
    ]);
    expect(status).not.toBe(0);
    const ids = tmux("list-panes", "-t", "=project:", "-F", "#{pane_id}").split("\n");
    expect(ids).toHaveLength(2);
    await vi.waitFor(() => readFileSync(join(root, `ran-${ids[1]}`)), 5_000);
    // A mark after it: what is missing by then does not come.
    tmux("send-keys", "-t", ids[0]!, `echo end > '${root}/end'`, "Enter");
    await vi.waitFor(() => expect(readFileSync(join(root, "end"), "utf8")).toBe("end\n"), 5_000);
    expect(() => readFileSync(join(root, `ran-${ids[0]}`))).toThrow("ENOENT");
  });
}, 60_000);
