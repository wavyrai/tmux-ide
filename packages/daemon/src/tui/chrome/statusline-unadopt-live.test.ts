/**
 * Unadopting one session must not take the server-wide chrome binds from the
 * other adopted sessions on the same tmux server (bug sweep, group I). Real
 * tmux on a private -S socket: TMUX names it, so runTmux reaches only it.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("./updater.ts", async (importActual) => ({
  ...(await importActual<typeof import("./updater.ts")>()),
  seedSessionStatus: () => {},
  startUpdaterIfNeeded: () => {},
}));
const beforeOverride = vi.hoisted(() => ({ run: (): void => {} }));
vi.mock("./saved-options.ts", async (importActual) => {
  const actual = await importActual<typeof import("./saved-options.ts")>();
  return {
    ...actual,
    overrideWindowOptions: (...args: Parameters<typeof actual.overrideWindowOptions>) => {
      beforeOverride.run();
      actual.overrideWindowOptions(...args);
    },
  };
});
vi.mock("./welcome.ts", () => ({ maybeShowWelcomePopup: () => {} }));
vi.mock("../../lib/app-config.ts", async (importActual) => {
  const actual = await importActual<typeof import("../../lib/app-config.ts")>();
  return { ...actual, getAppConfig: () => ({ keys: actual.DEFAULT_KEYS }) };
});

// Adopting takes some 60 tmux commands; a loaded machine needs more than 5 s.
vi.setConfig({ testTimeout: 30_000 });

const { adoptSession, unadoptSession, STATUS_CLICK_KEY } = await import("./statusline.ts");
const { ADOPTED_OPTION, enforcePaneChromeWindows, UPDATER_SESSION } = await import("./updater.ts");
const { overrideWindowOptions, restoreWindowOptions } = await import("./saved-options.ts");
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

  it("removes them with the last adopted session, whatever the app has open", () => {
    const clickKey = new RegExp(`-T root\\s+${STATUS_CLICK_KEY}\\s`, "u");
    tmux("new-session", "-d", "-s", "app-opened", "exec sleep 600");
    tmux("set-option", "-t", "app-opened", ADOPTED_OPTION, "1");
    adoptSession("web");
    adoptSession("api");
    tmux("new-session", "-d", "-s", UPDATER_SESSION, "exec sleep 600");
    // Adopted all the same when the user put a row of their own in place.
    tmux("set-option", "-t", "api", "status-format[1]", "MY CLOCK");
    unadoptSession("web");
    expect(rootKeys()).toMatch(clickKey);

    unadoptSession("api");
    expect(rootKeys()).not.toMatch(clickKey);
    // The updater goes on for `app-opened`, and stops with it.
    const updater = () => tmux("list-sessions", "-F", "#{session_name}").includes(UPDATER_SESSION);
    expect(updater()).toBe(true);
    expect(tmux("show-options", "-t", "app-opened")).toBe(`${ADOPTED_OPTION} 1\n`);
    unadoptSession("app-opened");
    expect(updater()).toBe(true);
    expect(tmux("show-options", "-t", "app-opened")).toBe(`${ADOPTED_OPTION} 1\n`);
    tmux("kill-session", "-t", "app-opened");
    unadoptSession("api");
    expect(updater()).toBe(false);
    tmux("set-option", "-u", "-t", "api", "status-format");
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
    expect(tmux("show-options", "-qv", "-t", "opened", ADOPTED_OPTION)).toBe("1\n");
    tmux("set-option", "-u", "-t", "opened", ADOPTED_OPTION);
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

  it("draws in every window at once, also where the user had turned that off", () => {
    const ids = start("all", 3);
    const drawn = () =>
      ids.map((id) => tmux("display-message", "-p", "-t", id, "#{pane-border-status}").trim());
    adoptSession("all");
    expect(drawn()).toEqual(["top", "top", "top"]);
    tmux("set-option", "-w", "-t", ids[1]!, "pane-border-status", "off");
    adoptSession("all");
    expect(drawn()).toEqual(["top", "top", "top"]);
    unadoptSession("all");
    expect(drawn()).toEqual(["off", "off", "off"]);
  });

  it("adopts no other session for a name that only resembles one", () => {
    const [window] = start("resembled", 1) as [string];
    tmux("rename-window", "-t", window, "zsh");
    const before = [tmux("show-options", "-t", "resembled"), rootKeys()];
    for (const act of [adoptSession, unadoptSession])
      for (const name of ["z", "resemb", "=resembled"]) expect(() => act(name)).toThrow(name);
    expect([tmux("show-options", "-t", "resembled"), rootKeys()]).toEqual(before);
  });

  it.each(["a.b", "c:d", "=eq", "$0", "$x"])("adopts and unadopts a session named %s", (name) => {
    tmux("new-session", "-d", "-s", name, "exec sleep 600");
    const id = tmux("list-sessions", "-F", "#{session_id} #{session_name}")
      .split("\n")
      .find((line) => line.endsWith(` ${name}`))!
      .split(" ")[0]!;
    const others = () =>
      lines(tmux("list-sessions", "-F", "#{session_id}"))
        .filter((other) => other !== id)
        .map((other) => options(`${other}:`));
    const [own, rest] = [options(`${id}:`), others()];
    adoptSession(name);
    expect(tmux("show-options", "-v", "-t", `${id}:`, "status")).toBe("2\n");
    expect(tmux("display-message", "-p", "-t", `${id}:`, "#{pane-border-status}")).toBe("top\n");
    unadoptSession(name);
    expect(options(`${id}:`)).toEqual(own);
    expect(others()).toEqual(rest);
    tmux("kill-session", "-t", `${id}:`);
  });

  it("saves what the user changed between two adopts", () => {
    start("again", 1);
    tmux("set-option", "-t", "again", "mouse", "on");
    adoptSession("again");
    tmux("set-option", "-t", "again", "status", "off");
    tmux("set-option", "-t", "again", "mouse", "off");
    tmux("set-option", "-t", "again", "status-interval", "30");
    adoptSession("again");
    adoptSession("again");
    expect(tmux("show-options", "-v", "-t", "again", "status")).toBe("2\n");
    unadoptSession("again");
    expect(lines(tmux("show-options", "-t", "again")).sort()).toEqual([
      "mouse off",
      "status off",
      "status-interval 30",
    ]);
  });

  it("saves nothing of its own for a session an older release adopted", () => {
    const [window] = start("older", 1) as [string];
    for (const [option, value] of [
      ["status", "2"],
      ["status-interval", "2"],
      ["status-format[1]", "#[align=left]#{@tmux_ide_status}"],
      ["mouse", "on"],
      [ADOPTED_OPTION, "1"],
    ] as const)
      tmux("set-option", "-t", "older", option, value);
    tmux("set-option", "-w", "-t", window, "pane-border-status", "top");
    tmux("set-option", "-w", "-t", window, "pane-border-format", PANE_CHROME_BORDER_FORMAT);
    adoptSession("older");
    unadoptSession("older");
    expect(options("older")).toEqual({ session: "", windows: [""], panes: [""] });
  });

  it("puts back empty values, outer spaces, tabs and other scripts in any locale", () => {
    const [window] = start("odd", 1) as [string];
    const other = start("odd2", 1)[0]!;
    tmux("set-option", "-t", "odd", "status-format[1]", "  ▶ tab\tzażółć  ");
    tmux("set-option", "-w", "-t", window, "pane-border-format", "");
    tmux("set-option", "-w", "-t", other, "pane-border-format", " ▶ tab\tx ");
    const before = [options("odd"), options("odd2")];
    const saved = { TMUX: process.env.TMUX, PATH: process.env.PATH };
    const chosen = process.env.TMUX_IDE_TMUX_BIN;
    const locale = ["LANG", "LC_ALL", "LC_CTYPE"].map((name) => [name, process.env[name]] as const);
    // Outside tmux nothing but the locale tells a tmux client to print UTF-8:
    // $TMUX does too, so reach the private server by a wrapper instead.
    const bin = join(root, "bin");
    mkdirSync(bin, { recursive: true });
    const real = execFileSync("/bin/sh", ["-c", "command -v tmux"], { encoding: "utf8" }).trim();
    writeFileSync(join(bin, "tmux"), `#!/bin/sh\nexec '${real}' -S '${socket}' "$@"\n`, {
      mode: 0o755,
    });
    try {
      for (const [name] of locale) delete process.env[name];
      delete process.env.TMUX;
      process.env.PATH = `${bin}:${saved.PATH}`;
      process.env.TMUX_IDE_TMUX_BIN = join(bin, "tmux");
      adoptSession("odd");
      adoptSession("odd2");
      const added = tmux(
        "new-window",
        "-dP",
        "-F",
        "#{window_id}",
        "-t",
        "odd",
        "sleep 600",
      ).trim();
      enforcePaneChromeWindows(["odd"]);
      expect(tmux("display-message", "-p", "-t", added, "#{pane-border-status}")).toBe("top\n");
      tmux("set-option", "-p", "-t", window, "@tmux_ide_chip", "claude");
      unadoptSession("odd");
      // `odd2` is still adopted, so the server-wide keys stay.
      expect(rootKeys()).toContain("tmux-ide switcher");
      expect(tmux("show-options", "-w", "-t", added)).toBe("");
      tmux("kill-window", "-t", added);
      unadoptSession("odd2");
    } finally {
      process.env.TMUX = saved.TMUX;
      process.env.PATH = saved.PATH;
      if (chosen === undefined) delete process.env.TMUX_IDE_TMUX_BIN;
      else process.env.TMUX_IDE_TMUX_BIN = chosen;
      for (const [name, value] of locale) if (value !== undefined) process.env[name] = value;
    }
    expect([options("odd"), options("odd2")]).toEqual(before);
  });

  it("leaves borders alone that the user turned off after adopting", () => {
    const [first, second] = start("quiet", 2) as [string, string];
    adoptSession("quiet");
    for (const id of [first, second])
      tmux("set-option", "-w", "-t", id, "pane-border-status", "off");
    enforcePaneChromeWindows(["quiet"]);
    for (const id of [first, second])
      expect(tmux("show-options", "-wv", "-t", id, "pane-border-status")).toBe("off\n");
    unadoptSession("quiet");
    for (const id of [first, second])
      expect(tmux("show-options", "-w", "-t", id)).toBe("pane-border-status off\n");

    // Adopting again draws in every window, and keeps those values for later.
    adoptSession("quiet");
    for (const id of [first, second])
      expect(tmux("show-options", "-wv", "-t", id, "pane-border-status")).toBe("top\n");
    unadoptSession("quiet");
    for (const id of [first, second])
      expect(tmux("show-options", "-w", "-t", id)).toBe("pane-border-status off\n");
  });

  it("leaves borders alone that were turned off after an older release drew them", () => {
    const [window] = start("older-off", 1) as [string];
    tmux("set-option", "-t", "older-off", "status-format[1]", "#[align=left]#{@tmux_ide_status}");
    tmux("set-option", "-t", "older-off", ADOPTED_OPTION, "1");
    tmux("set-option", "-w", "-t", window, "pane-border-status", "off");
    tmux("set-option", "-w", "-t", window, "pane-border-format", PANE_CHROME_BORDER_FORMAT);
    const added = tmux("new-window", "-dP", "-F", "#{window_id}", "-t", "older-off").trim();
    enforcePaneChromeWindows(["older-off"]);
    expect(tmux("show-options", "-wv", "-t", window, "pane-border-status")).toBe("off\n");
    expect(tmux("show-options", "-wv", "-t", added, "pane-border-status")).toBe("top\n");
  });

  it("keeps the user's formats that only mention tmux-ide's options", () => {
    const [window] = start("custom", 1) as [string];
    const row = "#{@tmux_ide_status} MY CLOCK";
    const border = "#{@tmux_ide_chip} #{pane_index}";
    adoptSession("custom");
    tmux("set-option", "-t", "custom", "status-format[1]", row);
    tmux("set-option", "-w", "-t", window, "pane-border-format", border);
    adoptSession("custom");
    unadoptSession("custom");
    expect(tmux("show-options", "-v", "-t", "custom", "status-format[1]")).toBe(`${row}\n`);
    expect(tmux("show-options", "-wv", "-t", window, "pane-border-format")).toBe(`${border}\n`);
    expect(tmux("show-options", "-t", "custom")).not.toMatch(/^(status|status-interval|mouse) /mu);
    expect(tmux("show-options", "-w", "-t", window)).not.toContain("pane-border-status");

    adoptSession("custom");
    tmux("set-option", "-t", "custom", "status-format[1]", row);
    tmux("set-option", "-w", "-t", window, "pane-border-format", border);
    unadoptSession("custom");
    expect(tmux("show-options", "-v", "-t", "custom", "status-format[1]")).toBe(`${row}\n`);
    expect(tmux("show-options", "-wv", "-t", window, "pane-border-format")).toBe(`${border}\n`);
  });

  describe("the first status row", () => {
    const first = (session: string) =>
      tmux("display-message", "-p", "-t", session, "#{status-format[0]}").replace(/\n$/u, "");
    const adoptedRow = "#[align=left]#{@tmux_ide_status}";

    it("stays the one the session inherits, and follows it when adopting again", () => {
      start("rows", 1);
      const before = first("rows");
      expect(before).not.toBe("");
      adoptSession("rows");
      expect(first("rows")).toBe(before);
      tmux("set-option", "-g", "status-format[0]", "#{session_name} ▶ mine");
      try {
        adoptSession("rows");
        expect(first("rows")).toBe("#{session_name} ▶ mine");
      } finally {
        tmux("set-option", "-gu", "status-format");
      }
      unadoptSession("rows");
      expect(tmux("show-options", "-t", "rows")).toBe("");
      expect(first("rows")).toBe(before);
    });

    it("stays the session's own", () => {
      start("own-row", 1);
      tmux("set-option", "-t", "own-row", "status-format[0]", "own");
      const before = options("own-row");
      adoptSession("own-row");
      adoptSession("own-row");
      expect(first("own-row")).toBe("own");
      unadoptSession("own-row");
      expect(options("own-row")).toEqual(before);
    });

    it("stays blank where the session's own rows leave it blank", () => {
      for (const own of ["status-format[1]", "status-format[2]"]) {
        start("blank-row", 1);
        tmux("set-option", "-t", "blank-row", own, "mine");
        adoptSession("blank-row");
        adoptSession("blank-row");
        expect(first("blank-row")).toBe("");
        unadoptSession("blank-row");
        expect(tmux("show-options", "-t", "blank-row")).toBe(`${own} mine\n`);
        tmux("kill-session", "-t", "blank-row");
      }
    });

    it("comes back in a session an older release adopted", () => {
      start("older-row", 1);
      const inherited = first("older-row");
      tmux("set-option", "-t", "older-row", "status-format[1]", adoptedRow);
      expect(first("older-row")).toBe("");
      adoptSession("older-row");
      expect(first("older-row")).toBe(inherited);
      unadoptSession("older-row");
      expect(tmux("show-options", "-t", "older-row")).toBe("");
    });

    it("keeps what the user set there, or beside it, after adopting", () => {
      start("later-row", 1);
      const inherited = first("later-row");
      adoptSession("later-row");
      tmux("set-option", "-t", "later-row", "status-format[0]", "later");
      adoptSession("later-row");
      unadoptSession("later-row");
      expect(tmux("show-options", "-t", "later-row")).toBe("status-format[0] later\n");

      start("third-row", 1);
      adoptSession("third-row");
      tmux("set-option", "-t", "third-row", "status-format[2]", "third");
      unadoptSession("third-row");
      expect(first("third-row")).toBe(inherited);
      expect(tmux("show-options", "-t", "third-row")).toContain("status-format[2] third");
    });
  });

  it("keeps borders another process drew, or put back, in between", () => {
    const [id] = start("race", 1) as [string];
    tmux("set-option", "-w", "-t", "race", "pane-border-status", "bottom");
    tmux("set-option", "-w", "-t", "race", "pane-border-format", 'it\'s; #{x} "q" $H ~ \\ ;');
    const before = options("race");
    adoptSession("race");
    unadoptSession("race");
    expect(options("race")).toEqual(before);

    // Adopted, with this window not drawn yet and two processes about to.
    tmux("set-option", "-t", "race", ADOPTED_OPTION, "1");
    tmux("set-option", "-t", "race", "@tmux_ide_saved_status", "inherited");
    const target = `race:${id}`;
    const direct = (args: string[]) => tmux(...args);
    const drawWhile = (other: () => void) =>
      overrideWindowOptions((args) => {
        if (args[0] === "if-shell") other();
        return direct(args);
      }, target);
    drawWhile(() => overrideWindowOptions(direct, target));
    expect(tmux("show-options", "-wv", "-t", id, "pane-border-status")).toBe("top\n");
    // Read as drawn, and put back before the write: nothing to put back later.
    drawWhile(() => restoreWindowOptions(direct, id));
    unadoptSession("race");
    expect(options("race")).toEqual(before);
  });

  it("leaves nothing behind of an updater tick that began before", async () => {
    start("tick", 1);
    const before = options("tick");
    adoptSession("tick");
    tmux("new-window", "-d", "-t", "tick", "exec sleep 600");
    beforeOverride.run = () => {
      beforeOverride.run = () => {};
      unadoptSession("tick");
    };
    enforcePaneChromeWindows(["tick"]);
    const { seedSessionStatus } =
      await vi.importActual<typeof import("./updater.ts")>("./updater.ts");
    seedSessionStatus("tick");
    expect(tmux("show-options", "-w", "-t", "tick:$")).toBe("");
    tmux("kill-window", "-t", "tick:$");
    expect(options("tick")).toEqual(before);

    adoptSession("tick");
    seedSessionStatus("tick");
    expect(tmux("show-options", "-t", "tick")).toContain("@tmux_ide_status ");
    unadoptSession("tick");
  });
});
