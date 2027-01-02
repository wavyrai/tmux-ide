import { execFileSync, spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildReport } from "../agent-explain.ts";
import { liveListableSessions } from "../doctor.ts";
import { unadoptSession } from "../tui/chrome/statusline.ts";
import { createStatusTracker } from "../tui/detect/classify.ts";
import { listTeamSessions } from "../tui/team/sessions.ts";
import { sendCommand } from "../widgets/lib/pane-comms.ts";

const REPO = fileURLToPath(new URL("../../../../", import.meta.url));
const CLI = [process.execPath, "--import", import.meta.resolve("tsx"), join(REPO, "bin/cli.ts")];
const real = spawnSync("which", ["tmux"], { encoding: "utf8" }).stdout.trim();
const hasBun = spawnSync("bun", ["--version"], { stdio: "ignore" }).status === 0;
/** Root can open a socket without permission as well. */
const isRoot = process.getuid?.() === 0;

/** What a person sees and what stays when tmux refuses, or doesn't answer (#1198, #1244). */
describe.skipIf(!real).sequential("a tmux that gives no answer", () => {
  vi.setConfig({ testTimeout: 60_000 });
  let root = "";
  let socket = "";
  const tmux = (...args: string[]) =>
    execFileSync(real, ["-S", socket, "-f", "/dev/null", ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  const screen = () => tmux("capture-pane", "-p", "-t", "%0");
  const calls = () => readFileSync(join(root, "calls"), "utf8").trim().split("\n");
  /** The tmux of the code under test: `script` runs before a call goes on. */
  function standIn(script: string) {
    const file = join(root, "tmux");
    writeFileSync(
      file,
      `#!/bin/sh\necho "$*" >> '${root}/calls'\n${script}\nexec '${real}' "$@"\n`,
      { mode: 0o755 },
    );
    vi.stubEnv("TMUX_IDE_TMUX_BIN", file);
    // For what still goes through runTmux.
    vi.stubEnv("PATH", `${root}:${process.env.PATH}`);
  }

  beforeEach(() => {
    root = mkdtempSync("/tmp/tmux-ide-silent-");
    socket = join(root, "s");
    tmux("new-session", "-d", "-s", "work", "cat");
    tmux("new-session", "-d", "-s", "second", "cat");
    vi.stubEnv("TMUX", `${socket},1,0`);
    vi.stubEnv("TMUX_PANE", undefined);
    vi.stubEnv("HOME", root);
    vi.stubEnv("TMUX_IDE_CONFIG", join(root, "config.json"));
    vi.stubEnv("TMUX_IDE_REGISTRY_DIR", root);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    if (existsSync(socket)) chmodSync(socket, 0o700);
    spawnSync(real, ["-S", socket, "kill-server"], { stdio: "ignore" });
    rmSync(root, { recursive: true, force: true });
  });

  const REFUSES = `echo "no server running on ${"$2"}" >&2; exit 1`;
  it.each([
    ["the text", "send-keys *-l", REFUSES, "PANE_INPUT_FAILED", "Nothing was sent to pane %0", ""],
    ["Enter", "Enter", REFUSES, "PANE_INPUT_FAILED", "but Enter was not sent", "hello"],
    ["the text", "send-keys *-l", "exec sleep 30", "PANE_INPUT_UNKNOWN", "whether the text", ""],
    ["Enter", "Enter", "exec sleep 30", "PANE_INPUT_UNKNOWN", "whether Enter arrived", "hello"],
  ])("a send says what arrived: no %s with %s, %s", async (_, call, does, code, says, typed) => {
    standIn(`case " $* " in *" "${call.replace(" *", '" "*')}" "*) ${does};; esac`);
    let error: unknown;
    try {
      sendCommand("work", "%0", "hello");
    } catch (thrown) {
      error = thrown;
    }
    expect(error).toMatchObject({ code, message: expect.stringContaining(says) });
    // Once, and Enter never follows a text that may not be there.
    expect(calls().filter((line) => line.includes("send-keys"))).toHaveLength(typed ? 2 : 1);
    await vi.waitFor(() => expect(screen()).toBe(typed));
  });

  it("a send doesn't say that nothing arrived when the server goes away during it", () => {
    standIn(
      `case " $* " in *" send-keys "*) '${real}' "$@"; echo "server exited unexpectedly" >&2; exit 1;; esac`,
    );
    expect(() => sendCommand("work", "%0", "hello")).toThrow(
      expect.objectContaining({
        code: "PANE_INPUT_UNKNOWN",
        message: expect.stringContaining("It isn't known whether the text arrived in pane %0"),
      }),
    );
    expect(calls().filter((line) => line.includes("send-keys"))).toHaveLength(1);
  });

  it("ends `unadopt` at the first call that takes too long", () => {
    tmux("split-window", "-t", "=work:", "cat");
    // The chip of each pane. `unadopt` ignores that one fails, and still makes no other call.
    standIn(`case " $* " in *" -upq "*) exec sleep 30;; esac`);
    expect(() => unadoptSession("work")).toThrow("did not answer within 10 s");
    const made = calls().filter((line) => !line.includes("list-sessions"));
    expect(made.findIndex((line) => line.includes(" -upq "))).toBe(made.length - 1);
  });

  it.skipIf(isRoot)("explains an agent only when tmux says whether the pane is there", () => {
    expect(() => buildReport("%99")).toThrow('No pane found for "%99"');
    chmodSync(socket, 0o000);
    expect(() => buildReport("%0")).toThrow("Permission denied");
  });

  it.skipIf(process.platform !== "darwin")("isn't a stopped server for doctor", () => {
    standIn(`case " $* " in *" list-sessions "*) ${REFUSES};; esac`);
    expect(liveListableSessions()).toBeNull();
    tmux("kill-server");
    expect(liveListableSessions()).toEqual([]);
  });

  it.skipIf(isRoot)("leaves the buttons in the status bar", () => {
    const [node, ...args] = CLI;
    const bar = () => execFileSync(node!, [...args, "statusline"], { encoding: "utf8" });
    const buttons = (text: string) =>
      text.match(/range=user\|\w+/gu)?.filter((b) => !b.endsWith("|sw"));
    const before = buttons(bar());
    expect(before?.length).toBeGreaterThan(0);
    chmodSync(socket, 0o000);
    expect(buttons(bar())).toEqual(before);
  });

  it("lists the sessions also when a pane can't be marked as seen", () => {
    tmux("set-option", "-p", "-t", "%0", "@agent_state", `done:${Math.floor(Date.now() / 1000)}`);
    standIn(`case " $* " in *" @agent_state idle:"*) exit 1;; esac`);
    const names = listTeamSessions(createStatusTracker(), { viewed: "work" }).map((s) => s.name);
    expect(names.sort()).toEqual(["second", "work"]);
    expect(calls().some((line) => line.includes("@agent_state idle:"))).toBe(true);
  });

  it.skipIf(isRoot)("keeps the updater while the server is there, and only then", async () => {
    writeFileSync(join(root, "config.json"), JSON.stringify({ updater: { tickMs: 200 } }));
    for (const option of ["@tmux_ide_adopted", "@tmux_ide_saved_status"])
      tmux("set-option", "-t", "=work:", option, "1");
    const [node, ...args] = CLI;
    const updater = spawn(node!, [...args, "chrome-updater"], { stdio: "ignore" });
    try {
      const bar = () => tmux("show-options", "-qv", "-t", "=work:", "@tmux_ide_status");
      await vi.waitFor(() => expect(bar()).toContain("second"), { timeout: 20_000 });
      chmodSync(socket, 0o000);
      // Many more looks than the five after which it takes the server for gone.
      await new Promise((resolve) => setTimeout(resolve, 6_000));
      chmodSync(socket, 0o700);
      expect(updater.exitCode).toBeNull();
      tmux("new-session", "-d", "-s", "late", "cat");
      await vi.waitFor(() => expect(bar()).toContain("late"), { timeout: 20_000 });
      tmux("kill-server");
      await vi.waitFor(() => expect(updater.exitCode).toBe(0), { timeout: 20_000 });
    } finally {
      updater.kill("SIGKILL");
    }
  });

  it.skipIf(isRoot || !hasBun).each([
    ["team screen", [...CLI, "team"]],
    ["sidebar", ["bun", "packages/daemon/src/widgets/sidebar/index.tsx", "--session", "work"]],
  ])("keeps the list in the %s and says why, until tmux answers again", async (_, command) => {
    const outer = (...args: string[]) =>
      execFileSync(real, ["-S", join(root, "outer"), "-f", "/dev/null", ...args], {
        encoding: "utf8",
        cwd: REPO,
        env: { ...process.env, TMUX_IDE_TUI_SOURCE: "1" },
      });
    outer("new-session", "-d", "-x", "110", "-y", "26", "-c", REPO, "cat");
    // tmux sets its own $TMUX in a pane.
    const line = ["env", "-u", "TMUX_PANE", `TMUX=${socket},1,0`, ...command];
    outer("respawn-pane", "-k", "-c", REPO, line.map((word) => `'${word}'`).join(" "));
    const shown = () => outer("capture-pane", "-p");
    try {
      await vi.waitFor(() => expect(shown()).toContain("second"), { timeout: 30_000 });
      chmodSync(socket, 0o000);
      await vi.waitFor(() => expect(shown()).toContain("Permission denied"), { timeout: 10_000 });
      expect(shown()).toContain("second");
      chmodSync(socket, 0o700);
      tmux("kill-session", "-t", "=second");
      tmux("new-session", "-d", "-s", "newcomer", "cat");
      await vi.waitFor(() => expect(shown()).toContain("newcomer"), { timeout: 10_000 });
      expect(shown()).not.toContain("second");
      expect(shown()).not.toContain("Permission denied");
    } finally {
      outer("kill-server");
    }
  });

  it.skipIf(!hasBun)(
    "the preview uses our tmux, not one that is first on the PATH (#1258)",
    async () => {
      writeFileSync(join(root, "note.txt"), "the text to preview\n");
      tmux("set-option", "-t", "=work:", "@preview_file", "note.txt");
      const other = `#!/bin/sh\necho used >> '${root}/other'\nexit 1\n`;
      writeFileSync(join(root, "tmux"), other, { mode: 0o755 });
      const outer = (...args: string[]) =>
        execFileSync(real, ["-S", join(root, "outer"), "-f", "/dev/null", ...args], {
          encoding: "utf8",
          cwd: REPO,
        });
      const environment = {
        TMUX: `${socket},1,0`,
        TMUX_IDE_TMUX_BIN: real,
        PATH: `${root}:${process.env.PATH}`,
      };
      const line = ["env", "-u", "TMUX_PANE"];
      line.push(...Object.entries(environment).map(([key, value]) => `${key}=${value}`));
      line.push("bun", "packages/daemon/src/widgets/preview/index.tsx");
      line.push("--session", "work", "--dir", root);
      outer("new-session", "-d", "-x", "110", "-y", "26", "-c", REPO, "cat");
      outer("respawn-pane", "-k", "-c", REPO, line.map((word) => `'${word}'`).join(" "));
      try {
        await vi.waitFor(
          () => expect(outer("capture-pane", "-p")).toContain("the text to preview"),
          { timeout: 30_000 },
        );
        expect(existsSync(join(root, "other"))).toBe(false);
      } finally {
        outer("kill-server");
      }
    },
  );
});
