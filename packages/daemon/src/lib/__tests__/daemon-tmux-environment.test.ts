/**
 * `-L <name>` is looked up in TMUX_TMPDIR. A call of the daemon that passes its
 * own environment on can so reach another server of that name (#1150).
 */
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { buildReport } from "../../agent-explain.ts";
import { stopAgent } from "../../control/lifecycle.ts";
import { listTeamSessions } from "../../tui/team/sessions.ts";
import { sendText } from "../../widgets/lib/pane-comms.ts";
import { useDaemonTmuxServer } from "../daemon-tmux-server.ts";
import { NativeJournalControlConnection } from "../native-journal-control-connection.ts";
import { bindPlainTmux } from "../runtime-namespace.ts";
import { waitForBlockingTmuxClient } from "../tmux-external-interaction-observer.ts";
import { listTmuxSessionsForWorkspaceRegistry } from "../workspace-registry.ts";

let root = "";
let executable = "";
const saved = {
  PATH: process.env.PATH,
  TMUX: process.env.TMUX,
  TMUX_TMPDIR: process.env.TMUX_TMPDIR,
};

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "daemon-environment-")));
  executable = join(root, "tmux");
  writeFileSync(
    executable,
    `#!/bin/sh\necho "[$TMUX_TMPDIR][$TMUX] $*" | head -1 >> '${root}/calls'\n`,
  );
  chmodSync(executable, 0o755);
  process.env.PATH = `${root}${delimiter}${saved.PATH}`;
  process.env.TMUX = "/tmp/other/b.sock,1,0";
  process.env.TMUX_TMPDIR = "/tmp/other";
  useDaemonTmuxServer({
    executablePath: executable,
    socketSelector: { kind: "name", name: "own" },
  });
});
afterEach(() => {
  bindPlainTmux(null);
  for (const [key, value] of Object.entries(saved))
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  rmSync(root, { recursive: true, force: true });
});

const own = { executablePath: "", socketSelector: { kind: "name" as const, name: "own" } };
it.each<[string, () => unknown]>([
  ["an agent's report", () => buildReport("%1")],
  ["the end of an agent", () => stopAgent("%1")],
  ["the list of sessions", () => listTeamSessions()],
  ["the workspace registry", () => listTmuxSessionsForWorkspaceRegistry(execFileSync as never)],
  ["typing", () => sendText("", "%1", "x")],
  [
    "the wait for an interaction",
    () =>
      waitForBlockingTmuxClient(
        executable,
        ["-L", "own", "wait-for", "x"],
        new AbortController().signal,
      ),
  ],
  [
    "the journal's connection",
    () =>
      new NativeJournalControlConnection(
        { ...own, executablePath: executable },
        randomUUID(),
        500,
      ).start(new AbortController().signal),
  ],
])("%s goes to the daemon's server, wherever TMUX_TMPDIR points", async (_, call) => {
  try {
    await call();
  } catch {
    // This tmux answers nothing. Only how it was called matters.
  }
  const calls = readFileSync(join(root, "calls"), "utf8").trim().split("\n");
  for (const line of calls) expect(line).toMatch(/^\[\]\[\] (?:-\S+ )*-L own /u);
});
