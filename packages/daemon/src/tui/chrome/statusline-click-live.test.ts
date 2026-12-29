/** Real clicks on the projects in the status bar, by a client on a private tmux server. */
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn, type IPty } from "node-pty";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createStatusTracker } from "../detect/classify.ts";
import { listTeamSessions } from "../team/sessions.ts";
import {
  adoptOptionCommands,
  buildStatusline,
  SESSION_GONE,
  statusClickBindCommand,
} from "./statusline.ts";
import { STATUS_OPTION } from "./updater.ts";

vi.setConfig({ testTimeout: 60_000 });
const WAIT = { timeout: 20_000, interval: 50 };
const ROWS = 20;

let root = "";
let socket = "";
let client: IPty | null = null;
let screen = "";
const previousTmux = process.env.TMUX;
const tmux = (...args: string[]) =>
  execFileSync("tmux", ["-S", socket, ...args], {
    encoding: "utf8",
    env: { ...process.env, TMUX: "" },
  }).trim();
const shown = () => tmux("list-clients", "-F", "#{client_session}");

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "tmux-ide-click-"));
  socket = join(root, "s");
  tmux("-f", "/dev/null", "new-session", "-d", "-s", "_start", "exec sleep 600");
  process.env.TMUX = `${socket},0,0`;
  for (const command of adoptOptionCommands("_start")) tmux(...command);
  tmux(...statusClickBindCommand());
  client = spawn("tmux", ["-S", socket, "attach-session", "-t", "=_start"], {
    cols: 200,
    rows: ROWS,
    env: { ...process.env, TMUX: "", TERM: "xterm-256color" } as Record<string, string>,
  });
  screen = "";
  client.onData((data) => void (screen += data));
  await vi.waitFor(() => expect(shown()).toBe("_start"), WAIT);
});

afterEach(() => {
  if (previousTmux === undefined) delete process.env.TMUX;
  else process.env.TMUX = previousTmux;
  client?.kill();
  client = null;
  try {
    tmux("kill-server");
  } catch {
    // already gone
  }
  rmSync(root, { recursive: true, force: true });
});

/** Draws the bar for what runs now, and returns the column of each project's name. */
function draw(): (name: string) => number {
  const projects = listTeamSessions(createStatusTracker()).map((session) => ({
    name: `[${session.name}]`,
    dir: "/p",
    hasIdeYml: false,
    gitBranch: null,
    registered: true,
    running: true,
    status: session.status,
    sessions: [session],
  }));
  const bar = buildStatusline(projects, null);
  tmux("set-option", "-t", "=_start:", STATUS_OPTION, bar);
  tmux("refresh-client", "-t", tmux("list-clients", "-F", "#{client_name}"));
  const text = bar.replace(/#\[[^\]]*\]/gu, "");
  return (name) => text.indexOf(`[${name}]`) + 3;
}

const click = (column: number) =>
  client!.write(`\x1b[<0;${column};${ROWS}M\x1b[<0;${column};${ROWS}m`);

it.each([
  [["api", "web"], "web"],
  [["customer-portal"], "customer-portal"],
  // The same 13 characters, all that a range has room for after `sw`.
  [["customer-portal-api", "customer-portal-web"], "customer-portal-web"],
  [["customer-port", "customer-portal-web"], "customer-portal-web"],
  // `sw` and this name are the name of the button that opens the switcher.
  [["itcher", "web"], "itcher"],
])("with %j, a click on %s goes to it", async (names, name) => {
  for (const each of names) tmux("new-session", "-d", "-s", each, "exec sleep 600");
  const column = draw()(name);
  await vi.waitFor(() => {
    click(column);
    expect(shown()).not.toBe("_start");
  }, WAIT);
  expect(shown()).toBe(name);
});

it.each(["has ended", "has ended and came back"])(
  "a click on a session that %s says so and leaves the pane alone",
  async (what) => {
    tmux("new-session", "-d", "-s", "web", "exec sleep 600");
    const column = draw()("web");
    tmux("kill-session", "-t", "=web");
    if (what.includes("back")) tmux("new-session", "-d", "-s", "web", "exec sleep 600");
    const mode = () => tmux("display-message", "-p", "-t", "=_start:", "#{pane_mode}");
    await vi.waitFor(() => {
      click(column);
      expect(screen + mode()).toMatch(/This session has ended|view-mode/u);
    }, WAIT);
    expect(mode()).toBe("");
    expect(screen).toContain(SESSION_GONE);
    expect(shown()).toBe("_start");
  },
);
