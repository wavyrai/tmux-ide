/**
 * Unadopting one session must not take the server-wide chrome binds from the
 * other adopted sessions on the same tmux server (bug sweep, group I). Real
 * tmux on a private -S socket: TMUX names it, so runTmux reaches only it.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("./updater.ts", async (importActual) => ({
  ...(await importActual<typeof import("./updater.ts")>()),
  seedSessionStatus: () => {},
  startUpdaterIfNeeded: () => {},
  stopUpdater: () => {},
}));
vi.mock("./welcome.ts", () => ({ maybeShowWelcomePopup: () => {} }));
vi.mock("../../lib/app-config.ts", async (importActual) => {
  const actual = await importActual<typeof import("../../lib/app-config.ts")>();
  return { ...actual, getAppConfig: () => ({ keys: actual.DEFAULT_KEYS }) };
});

// Adopting takes some 60 tmux commands; a loaded machine needs more than 5 s.
vi.setConfig({ testTimeout: 30_000 });

const { adoptSession, unadoptSession, STATUS_CLICK_KEY } = await import("./statusline.ts");
const { ADOPTED_OPTION, enforcePaneChromeWindows } = await import("./updater.ts");
const { PANE_CHROME_BORDER_FORMAT } = await import("../../lib/pane-chrome.ts");

const root = mkdtempSync(join(tmpdir(), "tmux-ide-unadopt-"));
const socket = join(root, "s");
const tmux = (...args: string[]) =>
  execFileSync("tmux", ["-S", socket, ...args], {
    encoding: "utf8",
    env: { ...process.env, TMUX: "" },
  });
const rootKeys = () => tmux("list-keys", "-T", "root");
const previousTmux = process.env.TMUX;

beforeAll(() => {
  tmux("-f", "/dev/null", "new-session", "-d", "-s", "web", "exec sleep 600");
  tmux("new-session", "-d", "-s", "api", "exec sleep 600");
  process.env.TMUX = `${socket},0,0`;
});
afterAll(() => {
  if (previousTmux === undefined) delete process.env.TMUX;
  else process.env.TMUX = previousTmux;
  try {
    tmux("kill-server");
  } catch {
    // already gone
  }
  rmSync(root, { recursive: true, force: true });
});

describe("unadopting one of two adopted sessions on a server", () => {
  it("keeps the server-wide binds until the last adopted session goes", () => {
    // The key alone: tmux also has MouseDown1StatusLeft/Right by default.
    const clickKey = new RegExp(`-T root\\s+${STATUS_CLICK_KEY}\\s`, "u");
    adoptSession("web");
    adoptSession("api");
    expect(rootKeys()).toMatch(clickKey);
    const before = rootKeys().split("\n").length;

    unadoptSession("web");
    expect(tmux("show-options", "-t", "web")).not.toContain(ADOPTED_OPTION);
    expect(tmux("show-options", "-t", "api")).toContain(ADOPTED_OPTION);
    expect(rootKeys()).toMatch(clickKey);
    expect(rootKeys().split("\n").length).toBe(before);

    unadoptSession("api");
    expect(rootKeys()).not.toMatch(clickKey);
  });
});

describe("unadopting a session whose options were the user's own (#548)", () => {
  const lines = (text: string) => text.split("\n").filter(Boolean);
  const options = (session: string) => ({
    session: tmux("show-options", "-t", session),
    windows: lines(tmux("list-windows", "-t", session, "-F", "#{window_id}")).map((id) =>
      tmux("show-options", "-w", "-t", id),
    ),
    panes: lines(tmux("list-panes", "-s", "-t", session, "-F", "#{pane_id}")).map((id) =>
      tmux("show-options", "-p", "-t", id),
    ),
  });
  const start = (session: string, windows: number) => {
    tmux("new-session", "-d", "-s", session, "exec sleep 600");
    for (let i = 1; i < windows; i += 1) tmux("new-window", "-d", "-t", session, "exec sleep 600");
    return lines(tmux("list-windows", "-t", session, "-F", "#{window_id}"));
  };

  it("puts back session, window and pane options, set or inherited", () => {
    const [current, titled, plain] = start("mine", 3) as [string, string, string];
    tmux("set-option", "-t", "mine", "status", "off");
    tmux("set-option", "-t", "mine", "mouse", "on");
    tmux("set-option", "-t", "mine", "status-format[1]", "#{session_name} a\\;");
    tmux("set-option", "-w", "-t", current, "pane-border-status", "bottom");
    tmux("set-option", "-w", "-t", titled, "pane-border-status", "top");
    tmux("set-option", "-w", "-t", titled, "pane-border-format", "#{pane_index} mine");
    const before = options("mine");

    adoptSession("mine");
    adoptSession("mine");
    expect(tmux("show-options", "-v", "-t", "mine", "status")).toBe("2\n");
    for (const id of [current, titled, plain])
      expect(tmux("display-message", "-p", "-t", id, "#{pane-border-status}")).toBe("top\n");
    tmux("set-option", "-p", "-t", current, "@tmux_ide_chip", "claude");

    unadoptSession("mine");
    expect(options("mine")).toEqual(before);
  });

  it("leaves no empty status-format behind, which would blank the status bar", () => {
    start("plain", 1);
    adoptSession("plain");
    unadoptSession("plain");
    expect(tmux("show-options", "-t", "plain")).toBe("");
    expect(tmux("display-message", "-p", "-t", "plain", "#{status-format[0]}").trim()).not.toBe("");
  });

  it("keeps an option the user changed after adopting", () => {
    const [current] = start("changed", 1) as [string];
    adoptSession("changed");
    tmux("set-option", "-t", "changed", "status", "off");
    tmux("set-option", "-w", "-t", current, "pane-border-format", "later");
    unadoptSession("changed");
    expect(tmux("show-options", "-v", "-t", "changed", "status")).toBe("off\n");
    expect(tmux("show-options", "-wv", "-t", current, "pane-border-format")).toBe("later\n");
    expect(tmux("show-options", "-w", "-t", current)).not.toContain("pane-border-status");
  });

  it("clears what 2.9.32 left on a session the app only opened, and nothing else", () => {
    const [first, second] = start("opened", 2) as [string, string];
    tmux("set-option", "-t", "opened", "status", "off");
    const before = options("opened");
    for (const id of [first, second]) {
      tmux("set-option", "-w", "-t", id, "pane-border-status", "top");
      tmux("set-option", "-w", "-t", id, "pane-border-format", PANE_CHROME_BORDER_FORMAT);
    }
    tmux("set-option", "-t", "opened", ADOPTED_OPTION, "1");
    unadoptSession("opened");
    expect(options("opened")).toEqual(before);
  });

  it("draws borders only where the status bar is", () => {
    const [watched] = start("watched", 1) as [string];
    tmux("set-option", "-t", "watched", ADOPTED_OPTION, "1");
    enforcePaneChromeWindows(["watched"]);
    expect(tmux("show-options", "-w", "-t", watched)).not.toContain("pane-border");
    adoptSession("watched");
    const added = tmux(
      "new-window",
      "-dP",
      "-F",
      "#{window_id}",
      "-t",
      "watched",
      "exec sleep 600",
    ).trim();
    enforcePaneChromeWindows(["watched"]);
    expect(tmux("display-message", "-p", "-t", added, "#{pane-border-status}")).toBe("top\n");
    unadoptSession("watched");
    expect(tmux("show-options", "-w", "-t", added)).not.toContain("pane-border");
  });
});
