import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  getSessionCwd,
  getSessionState,
  getSessionVariable,
  hasSession,
  killSession,
  listPanes,
  setSessionEnvironment,
  setSessionVariable,
  stopSessionMonitor,
} from "@tmux-ide/tmux-bridge";
import { projectStopHandler } from "../command-center/actions/handlers/project-stop.ts";
import type { RegisteredProject } from "../schemas/registry.ts";
import { spawnAgent } from "../control/lifecycle.ts";
import { PaneSourceCredentialAuthority } from "./pane-source-credentials.ts";
import { deliverMessage } from "../send.ts";
import { stop } from "../stop.ts";
import { findSidebarPane, openSidebarPane } from "../tui/chrome/sidebar.ts";
import { listSessionPanes } from "../widgets/lib/pane-comms.ts";

const hasTmux = spawnSync("tmux", ["-V"], { stdio: "ignore" }).status === 0;

/**
 * tmux reads a bare session name also as the start of one and as a pattern.
 * Here `twin` does not run and `twin-long` does: nothing asked of `twin` may
 * reach it.
 */
describe.skipIf(!hasTmux).sequential("a session that does not run", () => {
  const saved = { ...process.env };
  let root = "";
  let monitor: ChildProcess;
  const tmux = (...args: string[]) =>
    execFileSync("tmux", ["-u", ...args], { encoding: "utf8", timeout: 5000 }).trim();
  const start = (name: string) => tmux("new-session", "-d", "-s", name, "-c", root, "exec cat");
  const names = () => tmux("list-sessions", "-F", "#{session_name}").split("\n").sort();
  /** All that a call could have changed. */
  const state = () => [
    names(),
    tmux("list-panes", "-a", "-F", "#{session_name} #{window_id} #{pane_id} #{pane_title}"),
    tmux("show-options", "-t", "=twin-long:"),
    tmux("show-environment", "-t", "=twin-long:"),
    tmux("list-panes", "-s", "-t", "=twin-long:", "-F", "#{@tmux_ide_source_credential_v1}"),
    tmux("capture-pane", "-p", "-t", "=twin-long:"),
  ];

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "exact-"));
    process.env.TMUX_TMPDIR = root;
    delete process.env.TMUX;
    delete process.env.TMUX_PANE;
    tmux("-f", "/dev/null", "new-session", "-d", "-s", "other", "exec cat");
    start("twin-long");
    monitor = spawn("sleep", ["60"], { detached: true, stdio: "ignore" });
    tmux("set-option", "-t", "=twin-long:", "@monitor_pid", String(monitor.pid));
    tmux("set-option", "-p", "-t", "=twin-long:", "@tmux_ide_pane_id", "pane.twin.long");
    tmux("select-pane", "-t", "=twin-long:", "-T", "Agent");
  });
  afterEach(() => {
    monitor.kill("SIGKILL");
    spawnSync("tmux", ["kill-server"], { stdio: "ignore" });
    for (const key of ["TMUX_TMPDIR", "TMUX", "TMUX_PANE"])
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    rmSync(root, { recursive: true, force: true });
  });

  /** A signal takes a moment to arrive. */
  const monitorLives = async () => {
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect([monitor.exitCode, monitor.signalCode]).toEqual([null, null]);
  };
  const credentials = () => new PaneSourceCredentialAuthority({ run: (args) => tmux(...args) });
  const calls: [string, () => unknown][] = [
    ["kill", () => expect(killSession("twin")).toMatchObject({ stopped: false })],
    ["the monitor", () => stopSessionMonitor("twin")],
    ["the state", () => expect(getSessionState("twin")).toMatchObject({ running: false })],
    ["has", () => expect(hasSession("twin")).toBe(false)],
    ["the directory", () => expect(getSessionCwd("twin")).toBeNull()],
    ["an option", () => expect(getSessionVariable("twin", "@monitor_pid")).toBeNull()],
    ["setting an option", () => expect(() => setSessionVariable("twin", "@x", "1")).toThrow()],
    ["the environment", () => expect(() => setSessionEnvironment("twin", "X", "1")).toThrow()],
    ["its panes", () => expect(() => listPanes("twin")).toThrow()],
    ["its panes, to send to", () => expect(listSessionPanes("twin")).toEqual([])],
    [
      "send",
      () =>
        expect(() =>
          deliverMessage({ session: "twin", target: "Agent", message: "hello" }),
        ).toThrow(/not running/u),
    ],
    [
      "a new agent",
      () => expect(spawnAgent({ command: "cat", session: "twin" })).rejects.toThrow(),
    ],
    [
      "finding the sidebar",
      () => {
        tmux("set-option", "-p", "-t", "=twin-long:", "@tmux_ide_sidebar", "1");
        expect(findSidebarPane("twin-long")).toMatch(/^%/u);
        expect(findSidebarPane("twin")).toBeNull();
      },
    ],
    [
      "project.stop",
      async () => {
        const getProject = () => ({ name: "twin", dir: root }) as RegisteredProject;
        expect(await projectStopHandler({ name: "twin" }, { getProject })).toEqual({
          sessionName: "twin",
          stopped: false,
        });
      },
    ],
    ["opening the sidebar", () => expect(() => openSidebarPane("twin", root, 20, null)).toThrow()],
    ["pane credentials", () => expect(credentials().reconcileSession("twin")).rejects.toThrow()],
  ];
  it.each(calls)("%s", async (_name, call) => {
    const before = state();
    await call();
    expect(state()).toEqual(before);
    await monitorLives();
  });

  it("is not running for `tmux-ide stop`", async () => {
    writeFileSync(join(root, "ide.yml"), "name: twin\nrows:\n  - panes:\n      - title: A\n");
    const before = state();
    await stop(root, { json: true }).catch(() => undefined);
    expect(state()).toEqual(before);
    await monitorLives();
  });

  it("is told apart by every character tmux gives a meaning", () => {
    const odd = ["a*", "a?", "[ab]", "a.b", "a:b", "=a", "$a", "$0", "@1", "%1", "!", "a b"];
    for (const name of ["a", "b", "ab", ...odd]) {
      const made = tmux("new-session", "-d", "-P", "-F", "#{session_name}", "-s", name, "exec cat");
      expect(made).toBe(name);
    }
    for (const name of odd) {
      const left = names().filter((other) => other !== name);
      expect(hasSession(name), name).toBe(true);
      setSessionVariable(name, "@who", name);
      expect(getSessionVariable(name, "@who")).toBe(name);
      expect(killSession(name), name).toMatchObject({ stopped: true });
      expect(names(), name).toEqual(left);
      expect(killSession(name), name).toMatchObject({ stopped: false });
      expect(names(), name).toEqual(left);
    }
    expect(killSession("")).toMatchObject({ stopped: false });
    expect(names()).toEqual(["a", "ab", "b", "other", "twin-long"]);
  });
});
