/**
 * What the panes of a restored session get, from the outside: the built
 * command, next to a private tmux server on which each pane notes its input.
 */
import { execFileSync } from "node:child_process";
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
