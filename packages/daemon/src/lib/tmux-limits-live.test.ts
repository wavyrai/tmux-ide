/**
 * The synchronous tmux calls with a time limit end when it is over (#1267). On
 * Linux a tmux that waits for a full queue stays there after SIGTERM, and Node
 * then waits for it without end. A stand-in that ignores SIGTERM shows the same
 * on every system.
 */
import { execFile, execFileSync, spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createConnection, type Socket } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { endTestServer, testServer, type TestServer } from "../../test-support/end-server.ts";
import { sendSignal } from "../../test-support/process-signal.ts";

const hasTmux = spawnSync("tmux", ["-V"], { stdio: "ignore" }).status === 0;
const program = (name: string) =>
  fileURLToPath(new URL(`../../test-support/${name}.ts`, import.meta.url));
const CALL = program("limited-tmux-call");
const OPEN = program("open-terminal-on-silent-tmux");

/** What our code says of a tmux that gave no answer. */
const SAID = {
  fence: /^"-L default"$/u,
  restore: /^"Restore stopped: tmux kill-session did not answer within 10 s\. Nobody knows /u,
  // Where the full queue refuses the connection, it takes that for "no server".
  upgrade:
    process.platform === "darwin"
      ? /^null$|^"Could not read the server at /u
      : /^"Could not read the server at /u,
  views: /^"Daemon-owned terminal view startup reconciliation failed\."$/u,
  attach: /"failed"|"timeout"/u,
};

describe.skipIf(!hasTmux)("a synchronous tmux call with a time limit", () => {
  vi.setConfig({ testTimeout: 90_000, hookTimeout: 30_000 });

  let root = "";
  let pid = 0;
  let server: TestServer | null = null;
  let socket = "";
  let env: Record<string, string> = {};
  const waiting: Socket[] = [];
  const tmux = (...args: string[]) =>
    execFileSync("tmux", ["-f", "/dev/null", ...args], { encoding: "utf8", env }).trim();

  beforeEach(() => {
    // Short: a tmux socket's path has a small limit.
    root = realpathSync(mkdtempSync("/tmp/tmux-ide-limit-"));
    const state = join(root, "state");
    mkdirSync(state, { mode: 0o700 });
    env = Object.fromEntries(
      Object.entries(process.env).filter(
        (entry): entry is [string, string] =>
          entry[1] !== undefined &&
          !entry[0].startsWith("TMUX_IDE_") &&
          !["TMUX", "TMUX_PANE", "NODE_OPTIONS"].includes(entry[0]),
      ),
    );
    Object.assign(env, { HOME: root, TERM: "xterm-256color", TMUX_TMPDIR: root });
    env.TMUX_IDE_HOME = state;
    tmux("new-session", "-d", "-s", "work", "cat");
    [pid, socket] = [
      Number(tmux("display-message", "-p", "#{pid}")),
      tmux("display-message", "-p", "#{socket_path}"),
    ];
    server = testServer(pid);
  });
  afterEach(async () => {
    for (const connection of waiting.splice(0)) connection.destroy();
    if (server) await endTestServer(server);
    server = null;
    rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });

  /** All of them at once, each in its own process. */
  async function allEnd(executable: string, said: Partial<typeof SAID> = {}) {
    const results = await Promise.all(
      Object.entries({ ...SAID, ...said }).map(
        ([which, expected]) =>
          new Promise<{ which: string; expected: RegExp; ended: boolean; said: string }>((done) => {
            const args = ["--import", import.meta.resolve("tsx"), CALL, which, executable, socket];
            const options = { cwd: root, env, timeout: 60_000, killSignal: "SIGKILL" as const };
            execFile(process.execPath, args, options, (error, out, err) =>
              done({ which, expected, ended: !error?.killed, said: out || err }),
            );
          }),
      ),
    );
    expect(results.filter(({ ended }) => !ended).map(({ which }) => which)).toEqual([]);
    for (const { which, expected, said } of results) expect(said, which).toMatch(expected);
  }

  it("ends when tmux ignores SIGTERM", async () => {
    const path = join(root, "stand-in");
    writeFileSync(path, "#!/bin/sh\ntrap '' TERM\nexec sleep 80\n", { mode: 0o755 });
    await allEnd(path);
  });

  const realTmux = () =>
    realpathSync(execFileSync("/bin/sh", ["-c", "command -v tmux"], { encoding: "utf8" }).trim());

  // macOS refuses a connection when the queue is full. Linux lets tmux wait in connect().
  async function freezeWithFullQueue() {
    sendSignal(pid, "SIGSTOP");
    for (let refused = false; !refused && waiting.length <= 300; ) {
      const connection = createConnection(socket);
      refused = await new Promise<boolean>((resolve) => {
        connection.once("connect", () => resolve(false));
        connection.on("error", () => resolve(true));
      });
      if (!refused) waiting.push(connection);
    }
    expect(waiting.length).toBeLessThan(300);
  }

  it("ends when tmux is frozen and its queue is full", async () => {
    await freezeWithFullQueue();
    // A refused connection is no timeout: this step takes it for a session that is gone.
    await allEnd(realTmux(), process.platform === "darwin" ? { restore: /^"nothing"$/u } : {});
  });

  /** What became of a terminal that was opened while tmux fell silent. */
  async function openTerminal(executable: string, silence: () => unknown) {
    tmux("set-option", "-p", "-t", "=work:", "@tmux_ide_pane_id", "pane.silent");
    const args = ["--import", import.meta.resolve("tsx"), OPEN, executable];
    const child = spawn(process.execPath, args, { cwd: root, env });
    const limit = setTimeout(() => child.kill("SIGKILL"), 60_000);
    let [out, err] = ["", ""];
    child.stderr.on("data", (text) => (err += text));
    child.stdout.on("data", (text) => (out += text));
    const ended = new Promise((resolve) => child.once("close", resolve));
    await vi.waitFor(() => expect(out, err).toContain("issued\n"), { timeout: 30_000 });
    await silence();
    child.stdin.write("go\n");
    await ended;
    clearTimeout(limit);
    expect(out, err).toMatch(/\}$/u);
    return JSON.parse(out.trim().split("\n").at(-1)!) as { code: number; longestMs: number };
  }

  // The view of a terminal is made with synchronous calls, so the daemon still
  // stands still for the limit of one (#1267). Without the limit it is for good.
  it("opens no terminal, and goes on, when tmux falls silent and ignores SIGTERM", async () => {
    const [path, silent] = [join(root, "stand-in"), join(root, "silent")];
    writeFileSync(
      path,
      `#!/bin/sh\n[ -e '${silent}' ] && { trap '' TERM; exec sleep 80; }\nexec '${realTmux()}' "$@"\n`,
      { mode: 0o755 },
    );
    const { code, longestMs } = await openTerminal(path, () => writeFileSync(silent, ""));
    expect(code).toBeGreaterThan(1000);
    expect(longestMs).toBeLessThan(9_000);
  });

  it("opens no terminal, and goes on, when tmux is frozen and its queue is full", async () => {
    const { code, longestMs } = await openTerminal(realTmux(), freezeWithFullQueue);
    expect(code).toBeGreaterThan(1000);
    expect(longestMs).toBeLessThan(9_000);
  });
});
