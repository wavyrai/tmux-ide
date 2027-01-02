import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  askTmux,
  askTmuxAsync,
  changeTmux,
  changeTmuxAsync,
  configureTmuxClientResolver,
  openTmux,
  openTmuxAside,
  openTmuxPipes,
  readTmux,
  readTmuxVersion,
  readTmuxVersionAsync,
  runTmux,
  TmuxError,
  tmuxProgramVersion,
  waitForTmux,
  type TmuxServer,
} from "@tmux-ide/tmux-bridge";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HOLD_SESSION } from "../restore-server.ts";
import { writeSlowTmux } from "../../test-support/slow-tmux.ts";
import { resolveDevelopmentInstance } from "./development-instance.ts";
import { bindPlainTmux, developmentNamespaceEnvironment } from "./runtime-namespace.ts";
import {
  insteadOfOrdinaryClient,
  newSession,
  newSessionAsync,
  onSurroundingTmux,
  onSurroundingTmuxAsync,
  resolveOrdinaryTmuxClient,
  serverAnswers,
  surroundingTmuxServer,
  tmuxServerToStart,
} from "./tmux-client-execution.ts";
import {
  attachSession,
  createDetachedSession,
  howToEnd,
  sessionRuns,
  sessionRunsOrStop,
  unfinishedSession,
} from "./tmux-session-start.ts";
import { spawnAgent } from "../control/lifecycle.ts";

/** The tmux that comes with tmux-ide; null for none. */
const bundled = vi.hoisted(() => vi.fn((): string | null => null));
vi.mock("./bundled-tmux.ts", async (original) => ({
  ...(await original<typeof import("./bundled-tmux.ts")>()),
  resolveBundledTmux: bundled,
}));

let folder = "";
beforeEach(() => (folder = mkdtempSync(join(tmpdir(), "tmux-start-"))));
afterEach(() => {
  vi.unstubAllEnvs();
  bundled.mockReset().mockReturnValue(null);
  bindPlainTmux(null);
  rmSync(folder, { recursive: true, force: true });
});

const server = (executable: string): TmuxServer => ({
  executable,
  environment: process.env,
  select: ["-S", "/tmp/private/one.sock"],
});
/** A program in the place of tmux. */
function standIn(script: string): TmuxServer {
  const path = join(folder, "tmux");
  writeFileSync(path, `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  return server(path);
}
const says = (stderr: string) => standIn(`cat >&2 <<'END'\n${stderr}\nEND\nexit 1`);

describe("a call of the one entry", () => {
  it("names its server and passes text that ends in ; as text", () => {
    const tmux = standIn('printf "%s\\n" "$@"');
    expect(readTmux(tmux, ["new-window", "-n", "a;"]).split("\n")).toEqual([
      "-S",
      "/tmp/private/one.sock",
      "-N",
      "-u",
      "new-window",
      "-n",
      "a\\;",
      "",
    ]);
  });

  it("lets tmux start a server only when its caller says so", () => {
    const calls = join(folder, "calls");
    const tmux = standIn(`echo "$3 $4 $5" >> '${calls}'`);
    readTmux(tmux, ["list-keys"]);
    askTmux(tmux, ["has-session"]);
    openTmux(tmux, ["attach-session"], { terminal: true });
    changeTmux(tmux, ["new-session"]);
    changeTmux(tmux, ["new-session", "-d"], { mayStartServer: true });
    expect(readFileSync(calls, "utf8").trim().split(/ *\n/u)).toEqual([
      "-N -u list-keys",
      "-N -u has-session",
      // What draws on a terminal leaves UTF-8 to the locale.
      "-N attach-session",
      "-N -u new-session",
      "-u new-session -d",
    ]);
  });

  it("opens a menu without waiting, and lives when there is no tmux to open it (#1258)", async () => {
    const calls = join(folder, "calls");
    openTmuxAside(standIn(`echo "$3 $4 $5" > '${calls}'; exec sleep 1`), ["display-popup", "-E"]);
    await vi.waitFor(() => expect(readFileSync(calls, "utf8")).toBe("-N display-popup -E\n"));
    // A start that fails without a listener ends the process, and this test run.
    openTmuxAside({ ...standIn(""), executable: join(folder, "none") }, ["display-popup"]);
    await new Promise((resolve) => setTimeout(resolve, 100));
  });

  /** As 3.1c does. `words` is what it says to an option it doesn't know. */
  const old = (words = "tmux: unknown option -- N", version = "echo tmux 3.1c") =>
    standIn(
      `[ "$1" = -V ] && { ${version}; exit; }\n` +
        `cat >&2 <<'END'\n${words}\nusage: tmux [-2CluvV]\nEND\nexit 1`,
    );

  it("names a tmux without -N, its version and what to do, not the option", () => {
    const calls: ((tmux: TmuxServer) => unknown)[] = [
      (tmux) => readTmux(tmux, ["list-keys"]),
      (tmux) => changeTmux(tmux, ["set-option"]),
      (tmux) => openTmux(tmux, ["display-menu"], { limitMs: 2_000 }),
    ];
    for (const words of ["tmux: unknown option -- N", "tmux: invalid option -- 'N'"])
      for (const call of calls) {
        const tmux = old(words);
        let error: { code?: string; message?: string } = {};
        try {
          call(tmux);
        } catch (thrown) {
          error = thrown as typeof error;
        }
        expect(error.code).toBe("TMUX_TOO_OLD");
        expect(error.message).toContain(
          `${tmux.executable} is tmux 3.1c, and tmux-ide needs tmux 3.7 or newer`,
        );
        // Whose server runs is not known here.
        expect(error.message).not.toContain("kill-server");
        expect(error.message).toContain("TMUX_IDE_TMUX_BIN");
        expect(error.message).not.toContain("option --");
      }
  });

  it("names a tmux without -N also when it doesn't give its version", () => {
    const tmux = old(undefined, "exit 1");
    expect(() => readTmux(tmux, ["list-keys"])).toThrow(`${tmux.executable} is an old tmux, and`);
  });

  it("leaves the environment as it is, so that tmux sees the terminal's own colours", () => {
    const seen = join(folder, "seen");
    const colours = `echo "\${COLORTERM-none} \${COLORFGBG-none} \${NO_COLOR-none}" >> '${seen}'`;
    const inside = (environment: NodeJS.ProcessEnv) => ({ ...standIn(colours), environment });
    for (const tmux of [inside({}), inside({ COLORTERM: "24bit", NO_COLOR: "1" })]) {
      readTmux(tmux, ["list-keys"]);
      changeTmux(tmux, ["new-session"], { mayStartServer: true });
      openTmux(tmux, ["attach-session"], { terminal: true });
    }
    const [none, own] = ["none none none", "24bit none 1"];
    expect(readFileSync(seen, "utf8").trim().split("\n")).toEqual([
      none,
      none,
      none,
      own,
      own,
      own,
    ]);
  });

  it("that reaches its limit is a timeout, never an empty answer", () => {
    const slow = server(writeSlowTmux(folder));
    const timeout = {
      code: "TMUX_TIMEOUT",
      message: "tmux list-sessions did not answer within 0.3 s",
    };
    expect(() => readTmux(slow, ["list-sessions"], { limitMs: 300 })).toThrow(
      expect.objectContaining(timeout),
    );
  });

  it("ends at its limit when tmux ignores the request to stop", () => {
    const deaf = standIn("trap '' TERM\nfor i in 1 2 3 4 5 6; do sleep 0.5; done");
    const begun = Date.now();
    expect(() => readTmux(deaf, ["list-sessions"], { limitMs: 300 })).toThrow("did not answer");
    expect(Date.now() - begun).toBeLessThan(2_000);
  });

  it("says that there was too much output, or no tmux", () => {
    const loud = standIn("exec head -c 2000000 /dev/zero");
    expect(() => readTmux(loud, ["list-keys"])).toThrow(
      expect.objectContaining({ code: "TMUX_OUTPUT_TOO_LARGE" }),
    );
    const none = server(join(folder, "none"));
    const missing = { code: "TMUX_NOT_FOUND" };
    expect(() => readTmux(none, ["list-keys"])).toThrow(expect.objectContaining(missing));
  });

  it("says which command failed and why, without its arguments", () => {
    const failed = expect.objectContaining({
      code: "SESSION_NOT_FOUND",
      message: "tmux set-option failed: can't find session: a",
    });
    expect(() => changeTmux(says("can't find session: a"), ["set-option", "secret"])).toThrow(
      failed,
    );
    // An argument may hold the words of a failure. Only tmux's own words count.
    expect(() => changeTmux(standIn("exit 1"), ["new-session", "no such session"])).toThrow(
      expect.objectContaining({ code: "TMUX_ERROR", message: "tmux new-session failed" }),
    );
  });

  it("that stays open may end by its limit, but still says that it failed", () => {
    expect(() =>
      openTmux(server(writeSlowTmux(folder)), ["display-menu"], { limitMs: 300 }),
    ).not.toThrow();
    expect(() => openTmux(standIn("exit 1"), ["display-menu"], { limitMs: 300 })).toThrow(
      expect.objectContaining({ code: "TMUX_ERROR" }),
    );
  });
});

describe("a question to tmux", () => {
  const ask = (tmux: TmuxServer) => askTmux(tmux, ["list-sessions"]);

  it("tells a server without sessions, no server and no such session apart", () => {
    expect(ask(standIn("exit 0"))).toEqual({ answer: "output", output: "" });
    expect(ask(says(`error connecting to ${folder}/s (No such file or directory)`))).toEqual({
      answer: "no-server",
    });
    expect(ask(says("can't find session: a"))).toEqual({ answer: "no-session" });
  });

  it.each([
    ["no access", "error connecting to /tmp/s (Permission denied)"],
    ["a lost server", "server exited unexpectedly"],
    ["another version", "open terminal failed: protocol version mismatch"],
    ["no words", ""],
  ])("proves nothing after %s", (_, stderr) => {
    expect(ask(says(stderr))).toMatchObject({ answer: "unknown" });
  });

  it("proves nothing without a tmux", () => {
    expect(ask(server(join(folder, "none")))).toMatchObject({
      answer: "unknown",
      error: { code: "TMUX_NOT_FOUND" },
    });
  });
});

describe("a refused connection", () => {
  const RETRIES = 3;
  /** Answers `refused` times that nobody listens, then as a server without sessions. */
  function refusing(refused: number, socket = join(folder, "s.sock")) {
    writeFileSync(socket, "");
    const calls = join(folder, "calls");
    writeFileSync(calls, "");
    const tmux = standIn(
      `echo call >> '${calls}'\n` +
        `[ $(wc -l < '${calls}') -gt ${refused} ] && exit 0\n` +
        `printf '%s\\n' 'no server running on ${socket}' >&2; exit 1`,
    );
    return { tmux, socket, calls: () => readFileSync(calls, "utf8").split("\n").length - 1 };
  }
  /** Without a listing, lsof fails. */
  const probe = (
    platform: NodeJS.Platform,
    listing: string | null,
    folderOf: string | null = null,
  ) => ({
    platform,
    listSockets: vi.fn((): string => {
      if (listing === null) throw new Error("lsof did not answer within 2 s");
      return listing;
    }),
    folderOf: vi.fn((_pid: number) => folderOf),
    pause: vi.fn(),
  });
  const held = (name: string) => `p1\ncother\nn/tmp/other\np42\nctmux\nf6\nn${name}\n`;
  const OTHERS = "p1\ncother\nn/tmp/other\nn->0x1\n";

  it("means no server on Linux, without another call or question", () => {
    const { tmux, calls } = refusing(9);
    const linux = probe("linux", null);
    expect(askTmux(tmux, ["list-sessions"], linux)).toEqual({ answer: "no-server" });
    expect(calls()).toBe(1);
    expect(linux.listSockets).not.toHaveBeenCalled();
    expect(linux.pause).not.toHaveBeenCalled();
  });

  it("means no server on macOS when no process has the socket", () => {
    const { tmux, calls } = refusing(9);
    const mac = probe("darwin", OTHERS);
    expect(askTmux(tmux, ["list-sessions"], mac)).toEqual({ answer: "no-server" });
    expect(calls()).toBe(1);
    expect(mac.listSockets).toHaveBeenCalledTimes(1);
    expect(mac.pause).not.toHaveBeenCalled();
  });

  it("proves nothing on macOS while a process has the socket, by any spelling of it", () => {
    const real = join(folder, "real");
    mkdirSync(real);
    symlinkSync(real, join(folder, "link"));
    for (const name of [`${real}/s.sock`, `${folder}/link/s.sock`]) {
      const { tmux, calls } = refusing(9, `${real}/s.sock`);
      const mac = probe("darwin", held(name));
      const answer = askTmux(tmux, ["list-sessions"], mac);
      expect(answer, name).toMatchObject({
        answer: "unknown",
        error: { code: "TMUX_UNAVAILABLE", message: expect.stringContaining("kill -USR1 42") },
      });
      expect(calls()).toBe(1 + RETRIES);
      // At first, and once more after the last refusal.
      expect(mac.listSockets).toHaveBeenCalledTimes(2);
    }
  });

  it("is explained to a caller that only reads, with tmux's own words as the cause", () => {
    const { tmux } = refusing(9, join(folder, "s.sock"));
    writeFileSync(join(folder, "s.sock"), "");
    const options = { probe: probe("darwin", held(join(folder, "s.sock"))) };
    expect(() => readTmux(tmux, ["list-sessions"], options)).toThrow(
      expect.objectContaining({
        message: expect.stringContaining("process 42 "),
        cause: expect.objectContaining({ stderr: expect.stringContaining("no server running") }),
      }),
    );
  });

  it.each([
    ["is missing or slow", null, "lsof did not answer within 2 s"],
    ["lists nothing at all", "", "lsof listed no socket at all"],
  ])("proves nothing on macOS when lsof %s, and says what to do", (_, listing, why) => {
    const { tmux, socket, calls } = refusing(9);
    const mac = probe("darwin", listing);
    const answer = askTmux(tmux, ["list-sessions"], mac);
    expect(answer).toMatchObject({ answer: "unknown", error: { code: "TMUX_UNAVAILABLE" } });
    const { message } = (answer as { error: Error }).error;
    expect(message).toContain(`whether a server still runs there: ${why}.\n`);
    expect(message).toContain(`rm '${socket}'`);
    expect(message).toContain("Run this command again: that can be enough");
    expect(message).toContain("ps -axo pid,ppid,stat,comm | awk");
    expect(calls()).toBe(1 + RETRIES);
    const waited = mac.pause.mock.calls.reduce((sum, [ms]) => sum + ms, 0);
    expect(waited).toBeGreaterThanOrEqual(1_000);
    expect(waited).toBeLessThanOrEqual(1_500);
  });

  // tmux's own names on Linux: proc_start in proc.c, compat/setproctitle.c.
  it.each([
    [
      "Linux, whatever its parent is",
      ["  41   900 Ss   tmux: server", "  44     7 Ss   tmux: server", "  47     1 Ss   tmux-3.7:"],
      ["  42   300 S+   tmux: client", "  43     1 S    tmux-ide", "  45     1 S    systemd"],
    ],
    [
      "macOS, also one with another parent",
      [
        "  41     1 Ss   /opt/my tools/bin/tmux",
        "  44     1 T    tmux",
        "  46   300 S+   tmux",
        "  47     1 Ss   /opt/tmux-ide/bin/tmux-3.7",
      ],
      [
        "  43     1 S    /opt/tmux-ide/bin/node",
        "  48     1 S    /opt/bin/tmux-ide",
        "  45     1 S    /opt/tmux/bin/zsh",
      ],
    ],
  ])("lists every server of %s, and no other program", (_, servers, others) => {
    const { message } = (
      askTmux(refusing(9).tmux, ["list-sessions"], probe("darwin", null)) as { error: Error }
    ).error;
    const line = /ps -axo .+/u.exec(message)![0];
    const table = ["  PID  PPID STAT COMM", ...others, ...servers].join("\n");
    writeFileSync(join(folder, "ps"), `#!/bin/sh\ncat <<'END'\n${table}\nEND\n`, { mode: 0o755 });
    const env = { PATH: `${folder}:/usr/bin:/bin` };
    const shown = execFileSync("/bin/sh", ["-c", line], { env, encoding: "utf8" });
    expect(shown.trimEnd().split("\n").sort()).toEqual([...servers].sort());
  });

  it("means no server when that is clear a moment later", () => {
    // At first lsof fails, or lists nothing, or the server is just ending.
    for (const first of [null, "", "own"]) {
      const { tmux, socket } = refusing(9);
      const mac = probe("darwin", OTHERS);
      if (first === null) mac.listSockets.mockImplementationOnce(probe("darwin", null).listSockets);
      else mac.listSockets.mockReturnValueOnce(first && held(socket));
      expect(askTmux(tmux, ["list-sessions"], mac), String(first)).toEqual({ answer: "no-server" });
      expect(mac.listSockets).toHaveBeenCalledTimes(2);
    }
  });

  it("is forgotten when the server answers a moment later", () => {
    const { tmux, calls } = refusing(2);
    expect(askTmux(tmux, ["list-sessions"], probe("darwin", null))).toEqual({
      answer: "output",
      output: "",
    });
    expect(calls()).toBe(3);
  });

  const answerTo = (socket: string, listing: string) =>
    askTmux(refusing(9, socket).tmux, ["list-sessions"], probe("darwin", listing));
  const messageOf = (answer: ReturnType<typeof askTmux>) =>
    answer.answer === "unknown" ? answer.error.message : answer.answer;

  // As lsof writes them on macOS: measured with real sockets.
  it.each([
    ["s\u00e9.sock", "s\u00e9.sock"],
    ["s\\x41.sock", "s\\\\x41.sock"],
    ["s\u200b.sock", "s\\xe2\\x80\\x8b.sock"],
  ])("is understood for a path with an odd character: %j", (name, written) => {
    const socket = join(folder, name);
    expect(answerTo(socket, OTHERS)).toEqual({ answer: "no-server" });
    expect(messageOf(answerTo(socket, held(join(folder, written))))).toContain("kill -USR1 42");
    // The odd name of another program says nothing about this socket.
    expect(answerTo(join(folder, "s.sock"), held(join(folder, written)))).toEqual({
      answer: "no-server",
    });
  });

  it("is unclear for a code that lsof isn't known to write", () => {
    const answer = messageOf(answerTo(join(folder, "s.sock"), held("/tmp/a\\q")));
    expect(answer).toContain("process 42 (tmux) has a socket with an unreadable name, /tmp/a\\q.");
  });

  it("a relative name is ours or not by the folder of its process", () => {
    const node = held("s.sock").replace("ctmux", "cnode");
    const look = (listing: string, folderOf: string | null) => {
      const system = probe("darwin", listing, folderOf);
      return messageOf(askTmux(refusing(9).tmux, ["list-sessions"], system));
    };
    expect(look(node, "/tmp")).toBe("no-server");
    expect(look(node, folder)).toContain("process 42 (node) has that socket");
    expect(look(held("s.sock"), folder)).toContain("process 42 (tmux) still has that socket");
    // A tmux can be somewhere else now, and a process without a folder can be anywhere.
    expect(look(held("s.sock"), "/tmp")).toContain("process 42 (tmux) has a socket called s.sock");
    expect(look(node, null)).toContain("process 42 (node) has a socket called s.sock");
    // Another name can't be this socket, so nobody asks for its folder.
    const other = probe("darwin", held("t.sock"));
    expect(askTmux(refusing(9).tmux, ["list-sessions"], other)).toEqual({ answer: "no-server" });
    expect(other.folderOf).not.toHaveBeenCalled();
  });

  it("means the same to the daemon, which isn't held up by the question", async () => {
    const socket = join(folder, "s.sock");
    const both = async (tmux: () => TmuxServer, listing: string | null, folderOf?: string) => {
      const now = askTmux(tmux(), ["list-sessions"], probe("darwin", listing, folderOf));
      const mac = probe("darwin", listing, folderOf);
      const later = await askTmuxAsync(tmux(), ["list-sessions"], {
        platform: mac.platform,
        listSockets: async () => mac.listSockets(),
        folderOf: async (pid) => mac.folderOf(pid),
        pause: async () => mac.pause(),
      });
      expect(messageOf(later)).toBe(messageOf(now));
      return later.answer;
    };
    const refuses = (times: number) => () => refusing(times).tmux;
    expect(await both(refuses(0), OTHERS)).toBe("output");
    expect(await both(refuses(9), OTHERS)).toBe("no-server");
    expect(await both(refuses(2), held(socket))).toBe("output");
    expect(await both(refuses(9), held(socket))).toBe("unknown");
    expect(await both(refuses(9), held("s.sock"), folder)).toBe("unknown");
    expect(await both(refuses(9), null)).toBe("unknown");
    expect(await both(() => says("can't find session: a"), OTHERS)).toBe("no-session");

    let turns = 0;
    const clock = setInterval(() => (turns += 1), 10);
    const slow = await askTmuxAsync(standIn("sleep 5"), ["list-sessions"], undefined, {
      limitMs: 300,
    });
    clearInterval(clock);
    expect(slow).toMatchObject({ answer: "unknown", error: { code: "TMUX_TIMEOUT" } });
    expect(turns).toBeGreaterThan(3);
  });

  it("says when the socket file went away between the refusal and the look", () => {
    const { tmux, socket } = refusing(9);
    rmSync(socket);
    const answer = askTmux(tmux, ["list-sessions"], probe("darwin", OTHERS));
    expect(messageOf(answer)).toContain("the socket file is gone.");
  });

  it("a server whose socket file is gone is looked for only when asked, on macOS", () => {
    const socket = join(folder, "gone.sock");
    const tmux = says(`error connecting to ${socket} (No such file or directory)`);
    const look = (platform: NodeJS.Platform, listing: string | null, deletedSocket?: boolean) => {
      const system = probe(platform, listing);
      const answer = messageOf(askTmux(tmux, ["list-sessions"], system, { deletedSocket }));
      return [answer, system.listSockets.mock.calls.length];
    };
    // A new start must not wait for lsof.
    expect(look("darwin", held(socket))).toEqual(["no-server", 0]);
    expect(look("linux", held(socket), true)).toEqual(["no-server", 0]);
    expect(look("darwin", OTHERS, true)).toEqual(["no-server", 1]);
    // Nobody has the socket, or nobody can tell: there is no file to remove, so it says how to go on.
    for (const listing of [null, held("./gone.sock"), held("/tmp/\\q.sock")]) {
      const [message, looks] = look("darwin", listing, true);
      expect(message).toContain("it isn't clear");
      expect(message).toContain("kill -USR1 <pid>");
      expect(message).toContain("Run this command again: that can be enough");
      // The session that restore ends by itself, and the tmux that restore uses.
      expect(message).toContain(
        `'${tmux.executable}' -S '${socket}' new-session -d -s ${HOLD_SESSION} sleep 600\n`,
      );
      expect(String(message).split("\n")).toHaveLength(7);
      expect(looks).toBe(1);
    }
    // lsof names the real folder, or the one the server was given.
    for (const name of [socket, join(realpathSync(folder), "gone.sock")])
      expect(look("darwin", held(name), true)).toEqual([
        expect.stringMatching(/a server still runs on [^]*kill -USR1 42/u),
        1,
      ]);
  });

  it("before a new start, only a process with exactly that path counts", () => {
    const socket = join(folder, "gone.sock");
    const tmux = says(`error connecting to ${socket} (No such file or directory)`);
    const look = (listing: string | null, folderOf: string | null = null) =>
      messageOf(
        askTmux(tmux, ["list-sessions"], probe("darwin", listing, folderOf), {
          deletedSocket: "certain",
        }),
      );
    expect(look(held(socket))).toContain('run "kill -USR1 42" in a terminal');
    // Forgotten servers elsewhere, and a listing that says nothing, don't block a start (#1251).
    for (const listing of [
      null,
      OTHERS,
      held("./gone.sock"),
      held("/tmp/\\q.sock"),
      held("/tmp/elsewhere/gone.sock"),
    ])
      expect(look(listing)).toBe("no-server");
    // No answer in time is no such doubt: a server can run there.
    const listSockets = (): never => {
      throw Object.assign(new Error("lsof did not answer within 2 s"), { late: true });
    };
    const late = { ...probe("darwin", null), listSockets };
    const options = { deletedSocket: "certain" } as const;
    const message = messageOf(askTmux(tmux, ["list-sessions"], late, options));
    expect(message).toContain("it isn't clear whether a server still runs there: lsof did not");
    // That takes a second question, which a start doesn't wait for.
    expect(look(held("./gone.sock"), folder)).toBe("no-server");
  });

  it("a socket file that is gone is found by a name with an accent, never by an unreadable one", () => {
    const look = (name: string, listed: string) => {
      const socket = join(folder, name);
      const tmux = says(`error connecting to ${socket} (No such file or directory)`);
      const system = probe("darwin", held(join(folder, listed)));
      return messageOf(askTmux(tmux, ["list-sessions"], system, { deletedSocket: true }));
    };
    // One letter, and a letter with a separate accent.
    expect(look("s\u00e9.sock", "se\u0301.sock")).toContain("kill -USR1 42");
    expect(look("s\u0001.sock", "s^A.sock")).toContain("it isn't clear");
  });

  it("looks for a server without its file also when it asks again", () => {
    const socket = join(folder, "s.sock");
    writeFileSync(socket, "");
    const once = join(folder, "once");
    const tmux = standIn(
      `[ -e '${once}' ] && { echo "error connecting to ${socket} (No such file or directory)" >&2; exit 1; }\n` +
        `: > '${once}'\necho "no server running on ${socket}" >&2; exit 1`,
    );
    const answer = askTmux(tmux, ["list-sessions"], probe("darwin", held(socket)), {
      deletedSocket: true,
    });
    expect(messageOf(answer)).toContain("the file of its socket is gone");
  });

  it("means no server when the caller saw it end and lsof can't tell, unless a process has it", () => {
    const socket = join(folder, "s.sock");
    const ended = { deletedSocket: true, serverEnded: () => true };
    const missing = `error connecting to ${socket} (No such file or directory)`;
    // One at a time: both write the same program.
    for (const make of [() => refusing(9, socket).tmux, () => says(missing)]) {
      const tmux = make();
      const ask = (listing: string | null) =>
        messageOf(askTmux(tmux, ["list-sessions"], probe("darwin", listing), ended));
      expect(ask(null)).toBe("no-server");
      expect(ask(held(socket))).toContain("process 42 (tmux)");
    }
    // One that only was busy answers in the end.
    const busy = askTmux(refusing(2, socket).tmux, ["list-sessions"], probe("darwin", null), ended);
    expect(busy).toEqual({ answer: "output", output: "" });
  });

  it("the time limit of a question can be longer or shorter, also when it asks again", () => {
    const timeout = { answer: "unknown", error: { code: "TMUX_TIMEOUT" } };
    const limit = { limitMs: 500 };
    const asked = (tmux: TmuxServer) =>
      askTmux(tmux, ["list-sessions"], probe("darwin", null), limit);
    expect(asked(standIn("exec sleep 30"))).toMatchObject(timeout);
    const once = join(folder, "once");
    const socket = join(folder, "s.sock");
    writeFileSync(socket, "");
    const refusesOnce = `[ -e '${once}' ] && exec sleep 30\n: > '${once}'\n`;
    const words = `echo "no server running on ${socket}" >&2; exit 1`;
    expect(asked(standIn(refusesOnce + words))).toMatchObject(timeout);
  });

  it("asks a tmux from before -N without it only when told to", () => {
    const old = standIn(
      '[ "$3" = -N ] && { echo "tmux: unknown option -- N" >&2; exit 1; }\necho a',
    );
    const tooOld = { answer: "unknown", error: { code: "TMUX_TOO_OLD" } };
    expect(askTmux(old, ["list-sessions"])).toMatchObject(tooOld);
    expect(askTmux(old, ["list-sessions"], undefined, { beforeNoStart: true })).toEqual({
      answer: "output",
      output: "a\n",
    });
  });

  it("means no server when a program has another socket that is there", () => {
    const other = join(folder, "other.sock");
    writeFileSync(other, "");
    expect(answerTo(join(folder, "s.sock"), held(other))).toEqual({ answer: "no-server" });
  });

  it("proves nothing for a path with a control character, which lsof writes as other text", () => {
    const socket = join(folder, "s\u0001.sock");
    const listed = held(join(folder, "s^A.sock"));
    expect(messageOf(answerTo(socket, listed))).toContain("it isn't clear");
  });

  it.each([
    ["the socket belongs to another user", OTHERS, true],
    ["lsof lists only connections without a name", "p1\ncother\nn->0x1\nn->0x2\n", false],
    ["a program has a relative path with the same name", held("./s.sock"), false],
  ])("proves nothing, and says to signal no process, when %s", (_, listing, someoneElses) => {
    const own = process.getuid!();
    const user = vi.spyOn(process, "getuid").mockReturnValue(someoneElses ? own + 1 : own);
    try {
      const message = messageOf(answerTo(join(folder, "s.sock"), listing));
      expect(message).toContain("it isn't clear whether a server still runs there");
      expect(message).not.toContain("kill -USR1 42");
    } finally {
      user.mockRestore();
    }
  });

  it("gives no advice to signal a program that isn't tmux", () => {
    const socket = join(folder, "s.sock");
    const message = messageOf(answerTo(socket, held(socket).replace("ctmux", "ctmux-ide")));
    expect(message).toContain("process 42 (tmux-ide) has that socket");
    expect(message).not.toMatch(/\bkill\b/u);
  });

  it("is explained when it comes at a change or at the attach itself", () => {
    const socket = join(folder, "s.sock");
    const busy = { probe: probe("darwin", held(socket)) };
    const change = (options: object) => () =>
      changeTmux(refusing(9, socket).tmux, ["set-option"], options);
    expect(change(busy)).toThrow("kill -USR1 42");
    expect(change({ probe: probe("darwin", OTHERS) })).toThrow(
      `tmux set-option failed: no server running on ${socket}`,
    );
    const attach = (options: object) => () =>
      openTmux(refusing(9, socket).tmux, ["attach-session"], { terminal: true, ...options });
    expect(attach(busy)).toThrow("kill -USR1 42");
    expect(attach({ probe: probe("darwin", OTHERS) })).toThrow("tmux attach-session failed");
  });

  it.each([
    ["an answer", "exit 0"],
    ["no such session", 'echo "can\'t find session: a" >&2; exit 1'],
    ["no socket", "echo 'error connecting to /tmp/x (No such file or directory)' >&2; exit 1"],
    ["no access", "echo 'error connecting to /tmp/x (Permission denied)' >&2; exit 1"],
  ])("is the only thing that is looked into: %s takes one call", (_, script) => {
    const calls = join(folder, "calls");
    const tmux = standIn(`echo call >> '${calls}'\n${script}`);
    const mac = probe("darwin", null);
    askTmux(tmux, ["has-session"], mac);
    expect(readFileSync(calls, "utf8")).toBe("call\n");
    expect(mac.listSockets).not.toHaveBeenCalled();
    expect(mac.pause).not.toHaveBeenCalled();
  });
});

/** As a command inside a development instance. */
function inDevelopment() {
  const tree = join(folder, "tree");
  mkdirSync(tree);
  const instance = resolveDevelopmentInstance({
    worktree: tree,
    store: join(folder, "store"),
    userHome: folder,
  });
  const env = developmentNamespaceEnvironment(instance, "development:fixture:capability");
  for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
  vi.stubEnv("TMUX", "");
  bundled.mockReturnValue("/build/tmux");
  return instance;
}

describe("the server around a command", () => {
  beforeEach(() => {
    vi.stubEnv("TMUX_IDE_TMUX_BIN", "");
    vi.stubEnv("PATH", folder);
    standIn("exit 0");
  });

  it("is the one of $TMUX, else the default one", () => {
    vi.stubEnv("TMUX", "/tmp/a;b.sock,12,0");
    expect(surroundingTmuxServer()).toMatchObject({ select: ["-S", "/tmp/a;b.sock"] });
    vi.stubEnv("TMUX", undefined);
    expect(surroundingTmuxServer()).toMatchObject({ select: ["-L", "default"] });
  });

  it("is a development instance's own one, with its own tmux", () => {
    const instance = inDevelopment();
    expect(surroundingTmuxServer()).toMatchObject({
      executable: "/build/tmux",
      select: ["-S", join(instance.runtimeDir, "tmux.sock")],
    });
  });

  it("is asked with the tmux on the PATH, and started with the bundled one", () => {
    vi.stubEnv("TMUX", undefined);
    vi.stubEnv("TMUX_TMPDIR", folder); // No server runs here.
    bundled.mockReturnValue("/bundle/tmux");
    expect(surroundingTmuxServer().executable).toBe(realpathSync(join(folder, "tmux")));
    // Looking for the bundled one checks all its files.
    expect(bundled).not.toHaveBeenCalled();
    expect(tmuxServerToStart()).toMatchObject({
      executable: "/bundle/tmux",
      select: ["-L", "default"],
    });
    rmSync(join(folder, "tmux"));
    expect(surroundingTmuxServer().executable).toBe("/bundle/tmux");
  });

  it("is refused in the daemon, which has its own", () => {
    bindPlainTmux({ kind: "name", name: "own" });
    expect(() => surroundingTmuxServer()).toThrow(/its own tmux server/u);
    expect(() => tmuxServerToStart()).toThrow(/its own tmux server/u);
    bindPlainTmux("unknown");
    expect(() => surroundingTmuxServer()).toThrow(/not known yet/u);
  });

  it("says what to do without a tmux", () => {
    rmSync(join(folder, "tmux"));
    expect(() => surroundingTmuxServer()).toThrow(
      expect.objectContaining({
        code: "TMUX_NOT_FOUND",
        message: expect.stringContaining("TMUX_IDE_TMUX_BIN"),
      }),
    );
  });
});

describe("a command on a tmux that is too old", () => {
  const ours = () => join(folder, "ours");
  /** Our tmux: `answers` says what the server that runs tells it. */
  function setUp(answers: string) {
    vi.stubEnv("TMUX_IDE_TMUX_BIN", "");
    vi.stubEnv("TMUX", `${folder}/s.sock,1,0`);
    vi.stubEnv("PATH", folder);
    standIn('echo "tmux: unknown option -- N" >&2; exit 1');
    writeFileSync(ours(), `#!/bin/sh\ncase "$*" in *version*) ${answers};; *) echo done;; esac\n`, {
      mode: 0o755,
    });
    bundled.mockReturnValue(ours());
  }
  const NO_SERVER = "echo 'error connecting to /tmp/s (No such file or directory)' >&2; exit 1";
  const list = () => onSurroundingTmux((server) => readTmux(server, ["list-sessions"]));

  it.each([
    ["a server that is new enough runs", "echo 3.7c"],
    ["no server runs", NO_SERVER],
  ])("runs again with ours when %s, and may start only that one", (_, answers) => {
    setUp(answers);
    expect(list()).toBe("done\n");
    const starter = onSurroundingTmux((server, toStart) => {
      readTmux(server, ["list-sessions"]);
      return toStart();
    });
    expect(starter).toMatchObject({ executable: ours(), select: ["-S", `${folder}/s.sock`] });
  });

  it("does so as well for a call that doesn't hold up the process", async () => {
    const call = (server: TmuxServer) => changeTmuxAsync(server, ["list-sessions"]);
    setUp("echo 3.1c");
    await expect(onSurroundingTmuxAsync(call)).rejects.toThrow("is version 3.1c");
    setUp("echo 3.7c");
    expect(await onSurroundingTmuxAsync(call)).toBe("done\n");
  });

  it("names the server and how to end it only when that is too old itself", () => {
    setUp("echo 3.1c");
    expect(list).toThrow(/^The tmux server that runs is version 3\.1c, and tmux-ide needs 3\.7/u);
    expect(list).toThrow(
      `'${realpathSync(join(folder, "tmux"))}' -S '${folder}/s.sock' kill-server`,
    );
  });

  it("doesn't call a server old that gives no answer", () => {
    setUp("echo 'error connecting to /tmp/s (Permission denied)' >&2; exit 1");
    expect(list).toThrow(expect.objectContaining({ code: "TMUX_UNAVAILABLE" }));
  });

  it("keeps the tmux that a person chose, and stops without ours", () => {
    setUp("echo 3.7c");
    bundled.mockReturnValue(null);
    expect(list).toThrow("tmux-ide needs tmux 3.7 or newer");
    bundled.mockReturnValue(ours());
    vi.stubEnv("TMUX_IDE_TMUX_BIN", join(folder, "tmux"));
    expect(list).toThrow("tmux-ide needs tmux 3.7 or newer");
  });

  it("attaches with ours, unless the server is too old itself", () => {
    setUp("echo 3.1c");
    expect(() => attachSession("a")).toThrow(/^The tmux server that runs is version 3\.1c/u);
    setUp("echo 3.7c");
    // The name in the stand-in's list.
    expect(sessionRuns("done")).toBe(true);
    attachSession("a");
  });

  it("runs once when another call fails", () => {
    setUp("echo 3.7c");
    standIn('echo "can\'t find session: a" >&2; exit 1');
    const run = vi.fn((server: TmuxServer) => readTmux(server, ["has-session"]));
    expect(() => onSurroundingTmux(run)).toThrow("can't find session");
    expect(run).toHaveBeenCalledTimes(1);
  });
});

/** A server from 3.6 on drops an older client before it gets the command (#1246). */
describe("a command that lost the server", () => {
  const ours = () => join(folder, "ours");
  const old = () => join(folder, "tmux");
  const made = (name: string) => {
    const file = join(folder, `${name}.calls`);
    return existsSync(file) ? readFileSync(file, "utf8").trim().split("\n") : [];
  };
  /** `program` is what the tmux on the PATH says to -V, `running` what our tmux hears from the server. */
  function setUp(program: string, running: string) {
    vi.stubEnv("TMUX_IDE_TMUX_BIN", "");
    vi.stubEnv("TMUX", `${folder}/s.sock,1,0`);
    vi.stubEnv("PATH", folder);
    standIn(
      `echo "$*" >> '${folder}/old.calls'\n[ "$1" = -V ] && { ${program}; exit; }\necho "server exited unexpectedly" >&2; exit 1`,
    );
    writeFileSync(
      ours(),
      `#!/bin/sh\necho "$*" >> '${folder}/ours.calls'\ncase "$*" in *version*) ${running};; *) echo done;; esac\n`,
      { mode: 0o755 },
    );
    bundled.mockReturnValue(ours());
    undo = configureTmuxClientResolver(resolveOrdinaryTmuxClient, insteadOfOrdinaryClient);
  }
  let undo = () => {};
  afterEach(() => undo());
  const GONE = "echo 'error connecting to /tmp/s (No such file or directory)' >&2; exit 1";
  const change = ["set-option", "@a", "1"];
  const ways: [string, () => unknown][] = [
    ["the entry", () => onSurroundingTmux((server) => changeTmux(server, change))],
    ["runTmux", () => String(runTmux(change))],
  ];
  const changes = () => [...made("old"), ...made("ours")].filter((line) => line.includes("@a"));

  describe.each(ways)("through %s", (_, run) => {
    it.each([
      ["tmux 3.2a", "3.7c"],
      ["tmux 3.5a", "3.6"],
      ["tmux-3.4 3.4", "3.10"],
    ])("runs again with ours when it is %s and the server %s", (program, running) => {
      setUp(`echo ${program}`, `echo ${running}`);
      expect(run()).toBe("done\n");
      expect(changes()).toHaveLength(2);
      // From then on ours goes first, for every way.
      for (const [, again] of ways) expect(again()).toBe("done\n");
      expect(made("old")).toHaveLength(2);
      expect(made("ours").filter((line) => line.includes("version"))).toHaveLength(1);
    });

    it.each([
      ["both are new", "echo tmux 3.6", "echo 3.7c"],
      ["both are old", "echo tmux 3.5a", "echo 3.5a"],
      ["the server is gone", "echo tmux 3.5a", GONE],
      ["the program doesn't say its version", "exit 1", "echo 3.7c"],
      ["the program's version can't be read", "echo tmux next-3.6", "echo 3.7c"],
      ["the server's version can't be read", "echo tmux 3.5a", "echo master"],
      ["the server gives no answer", "echo tmux 3.5a", "echo 'lost server' >&2; exit 1"],
    ])("never runs again when %s", (_case, program, running) => {
      setUp(program, running);
      expect(run).toThrow();
      expect(changes()).toHaveLength(1);
    });

    // Then the server died, and advice about versions would be wrong.
    it.each([
      ["both are new", "echo tmux 3.6", "echo 3.7c"],
      ["both are old", "echo tmux 3.5a", "echo 3.5a"],
      ["the server is gone", "echo tmux 3.5a", GONE],
    ])("says nothing about versions when %s", (_case, program, running) => {
      setUp(program, running);
      expect(run).toThrow(
        expect.objectContaining({ message: expect.not.stringContaining("older than 3.6") }),
      );
    });
  });

  it("names both programs when a version is unknown", () => {
    setUp("exit 1", "echo 3.7c");
    const message = expect.stringMatching(
      new RegExp(`${old()} \\(version unknown\\)[^]*exited unexpectedly[^]*not repeated`, "u"),
    );
    expect(ways[0]![1]).toThrow(expect.objectContaining({ message }));
    setUp("echo tmux 3.5a", "echo master");
    expect(ways[1]![1]).toThrow(`${ours()} could not read the version`);
    bundled.mockReturnValue(null);
    expect(ways[1]![1]).toThrow("There is no other tmux to read the version of that server with");
  });

  it.each(ways)("never replaces a tmux that a person chose, through %s", (_, run) => {
    setUp("echo tmux 3.4", "echo 3.7c");
    vi.stubEnv("TMUX_IDE_TMUX_BIN", old());
    expect(run).toThrow(
      "is tmux 3.4. It can't talk to the tmux server that runs, which is version 3.7c.",
    );
    expect(changes()).toHaveLength(1);
  });

  it("asks for no version after another failure, and none when all is well", () => {
    setUp("echo tmux 3.5a", "echo 3.7c");
    for (const answer of ["echo fine", "echo 'unknown option: @a' >&2; exit 1"]) {
      standIn(`echo "$*" >> '${folder}/old.calls'\n${answer}`);
      for (const [, run] of ways)
        if (answer === "echo fine") expect(run()).toBe("fine\n");
        else expect(run).toThrow();
    }
    expect(made("old")).toHaveLength(4);
    expect(made("ours")).toEqual([]);
  });
});

describe("a tmux that can't attach to an old server", () => {
  const attach = () =>
    onSurroundingTmux((server) => openTmux(server, ["attach-session"], { terminal: true }));
  it.each([
    ["3.5a", "tmux 3.7c", "The tmux server that runs is version 3.5a"],
    ["3.7c", "tmux 3.7c", "open terminal failed: not a terminal"],
    ["3.5a", "tmux 3.5a", "open terminal failed: not a terminal"],
  ])("says why on a server of %s with %s: %s", (running, program, says) => {
    standIn(
      `[ "$1" = -V ] && { echo ${program}; exit; }\ncase "$*" in *version*) echo ${running};; *) echo "open terminal failed: not a terminal" >&2; exit 1;; esac`,
    );
    vi.stubEnv("TMUX_IDE_TMUX_BIN", "");
    vi.stubEnv("TMUX", `${folder}/s.sock,1,0`);
    vi.stubEnv("PATH", folder);
    expect(attach).toThrow(says);
  });
});

describe("a call that doesn't hold up the process", () => {
  it("fails in the same words as one that does", async () => {
    const call = (tmux: TmuxServer) => changeTmuxAsync(tmux, ["set-option", "secret"]);
    expect(await call(standIn("echo %1"))).toBe("%1\n");
    await expect(call(says("can't find session: a"))).rejects.toMatchObject({
      code: "SESSION_NOT_FOUND",
      message: "tmux set-option failed: can't find session: a",
    });
    await expect(call(standIn("exec head -c 2000000 /dev/zero"))).rejects.toMatchObject({
      code: "TMUX_OUTPUT_TOO_LARGE",
    });
    await expect(call(server(join(folder, "none")))).rejects.toMatchObject({
      code: "TMUX_NOT_FOUND",
    });
  });

  it("ends at its limit, also when tmux ignores the request to stop", async () => {
    const deaf = standIn("trap '' TERM\nfor i in 1 2 3 4 5 6; do sleep 0.5; done");
    const begun = Date.now();
    await expect(changeTmuxAsync(deaf, ["set-option"], { limitMs: 300 })).rejects.toMatchObject({
      code: "TMUX_TIMEOUT",
    });
    expect(Date.now() - begun).toBeLessThan(2_000);
  });

  // Else a list that came too late looks empty, and the daemon closes what isn't on it.
  it("never takes an answer that came at its limit for an empty one", async () => {
    const asked = changeTmuxAsync(standIn("echo %1"), ["list-panes"], { limitMs: 200 });
    // The client answers and ends while this process is busy. After that, the end of the
    // limit comes before the answer is read: timers go first, and this isn't one.
    setImmediate(() => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1_500));
    await expect(asked).rejects.toMatchObject({
      code: "TMUX_TIMEOUT",
      message: "tmux list-panes did not answer within 0.2 s",
    });
  });

  it("fails at its limit, also when tmux itself ended well before the end of its output", async () => {
    await expect(
      changeTmuxAsync(standIn("echo %1\nsleep 3 &"), ["list-panes"], { limitMs: 500 }),
    ).rejects.toMatchObject({ code: "TMUX_TIMEOUT", cause: { stdout: "%1\n" } });
  });

  it("runs in the folder that its caller names", async () => {
    const [here, there] = [standIn("pwd -P"), realpathSync(folder)];
    expect(await changeTmuxAsync(here, ["new-session"], { cwd: there })).toBe(`${there}\n`);
  });

  it("leaves nothing behind on a signal that is used again", async () => {
    const { signal } = new AbortController();
    const added = vi.spyOn(signal, "addEventListener");
    const removed = vi.spyOn(signal, "removeEventListener");
    await changeTmuxAsync(standIn("exit 0"), ["set-option"], { signal });
    await changeTmuxAsync(standIn("exit 1"), ["set-option"], { signal }).catch(() => undefined);
    const listeners = (calls: unknown[][]) => calls.map(([event, listener]) => [event, listener]);
    expect(added).toHaveBeenCalledTimes(2);
    expect(listeners(removed.mock.calls)).toEqual(listeners(added.mock.calls));
  });

  it("lives when tmux ends without reading its input", async () => {
    // More than a pipe holds, so writing it fails after the client is gone.
    const input = "x".repeat(3 * 1024 * 1024);
    const outcome = (body: string) =>
      changeTmuxAsync(standIn(body), ["load-buffer", "-"], { input });
    await expect(outcome("exit 0")).resolves.toBe("");
    await expect(outcome("echo no >&2; exit 1")).rejects.toThrow("tmux load-buffer failed: no");
  });
});

describe("a wait without a limit", () => {
  const live = () => new AbortController().signal;

  it("ends when tmux ends it, and fails when tmux does", async () => {
    const calls = join(folder, "calls");
    await waitForTmux(standIn(`echo "$*" > '${calls}'`), ["wait-for", "a;"], live());
    expect(readFileSync(calls, "utf8")).toBe("-S /tmp/private/one.sock -N -u wait-for a\\;\n");
    await expect(
      waitForTmux(says("no server running on /a"), ["wait-for", "a"], live()),
    ).rejects.toMatchObject({ message: "tmux wait-for failed: no server running on /a" });
    await expect(
      waitForTmux(server(join(folder, "none")), ["wait-for", "a"], live()),
    ).rejects.toMatchObject({ code: "TMUX_NOT_FOUND" });
  });

  it("starts no timer, so no limit of any length can end it", async () => {
    const timers = () => process.getActiveResourcesInfo().filter((kind) => kind === "Timeout");
    /** How many it starts, counted before anything else can run. */
    const startedBy = async (call: (signal: AbortSignal) => Promise<unknown>) => {
      const abort = new AbortController();
      const before = timers().length;
      const calling = call(abort.signal).catch(() => undefined);
      const more = timers().length - before;
      abort.abort();
      await calling;
      return more;
    };
    const tmux = standIn("exec sleep 5");
    expect(await startedBy((signal) => changeTmuxAsync(tmux, ["a"], { signal }))).toBe(1);
    expect(await startedBy((signal) => waitForTmux(tmux, ["wait-for", "a"], signal))).toBe(0);
  });

  // #839: every stop of the daemon waits for this.
  it("is over at the signal, with the client gone, whatever tmux does with SIGTERM", async () => {
    const pid = join(folder, "pid");
    const deaf = standIn(`trap '' TERM\necho $$ > '${pid}'\nwhile :; do sleep 0.05; done`);
    const abort = new AbortController();
    const waiting = waitForTmux(deaf, ["wait-for", "a"], abort.signal);
    await vi.waitFor(() => expect(readFileSync(pid, "utf8")).toMatch(/\n/u), 5_000);
    const begun = Date.now();
    abort.abort();
    await waiting;
    expect(Date.now() - begun).toBeLessThan(2_000);
    expect(() => process.kill(Number(readFileSync(pid, "utf8")), 0)).toThrow("ESRCH");
  });

  it("is over at the signal while another program still has the output open", async () => {
    const ready = join(folder, "ready");
    const abort = new AbortController();
    const waiting = waitForTmux(
      standIn(`sleep 4 &\necho > '${ready}'`),
      ["wait-for", "a"],
      abort.signal,
    );
    await vi.waitFor(() => expect(existsSync(ready)).toBe(true), 5_000);
    const begun = Date.now();
    abort.abort();
    await waiting;
    expect(Date.now() - begun).toBeLessThan(2_000);
  });

  it("starts nothing after the signal", async () => {
    const calls = join(folder, "calls");
    await waitForTmux(standIn(`echo > '${calls}'`), ["wait-for", "a"], AbortSignal.abort());
    expect(existsSync(calls)).toBe(false);
  });
});

/** What is left of the system's reason. Linux gives a file that isn't a program to a shell, which fails. */
const notAProgram = process.platform === "darwin" ? "the system could not start it (ENOEXEC)" : "";

describe("a client that talks through its pipes", () => {
  it("is there at once, and says and hears everything until its input ends", async () => {
    const tmux = standIn(
      'echo "$* $TERM_PROGRAM"\necho problem >&2\nwhile read -r line; do echo "heard $line"; done\nexit 3',
    );
    const child = openTmuxPipes(
      { ...tmux, environment: { ...process.env, TERM_PROGRAM: "mine" } },
      ["-C", "attach-session", "-t", "a;"],
    );
    const said = { out: "", error: "" };
    child.stdout.on("data", (chunk) => (said.out += String(chunk)));
    child.stderr.on("data", (chunk) => (said.error += String(chunk)));
    const closed = new Promise((resolve) => child.once("close", resolve));
    child.stdin.write("one\n");
    await vi.waitFor(() => expect(said.out).toContain("heard one\n"), 5_000);
    child.stdin.end("two\n");
    expect(await closed).toBe(3);
    expect(said).toEqual({
      out: "-S /tmp/private/one.sock -N -u -C attach-session -t a\\; mine\nheard one\nheard two\n",
      error: "problem\n",
    });
  });

  it("says that there is no tmux through its process, and that a file is no program", async () => {
    const child = openTmuxPipes(server(join(folder, "none")), ["-C", "attach-session"]);
    const error = await new Promise((resolve) => child.once("error", resolve));
    expect(error).toMatchObject({ code: "ENOENT" });

    writeFileSync(join(folder, "tmux"), "\0not a program", { mode: 0o755 });
    const open = () => openTmuxPipes(server(join(folder, "tmux")), ["-C", "attach-session"]);
    if (process.platform === "darwin")
      expect(open).toThrow(
        new TmuxError(`tmux attach-session failed: ${notAProgram}`, "TMUX_ERROR"),
      );
    // Linux gives it to a shell, which fails.
    else expect(await new Promise((resolve) => open().once("exit", resolve))).not.toBe(0);
  });
});

describe("the version of the program", () => {
  const ways: [string, typeof readTmuxVersionAsync][] = [
    ["", async (...given) => readTmuxVersion(...given)],
    [", without holding up the process", readTmuxVersionAsync],
  ];

  it.each(ways)("is asked without a server%s", async (_, version) => {
    expect(await version(standIn('echo "tmux 9.9 [$*] $OWN"'))).toBe("tmux 9.9 [-V]");
    const environment = { ...process.env, OWN: "set" };
    const { executable } = standIn('echo "tmux 9.9 [$*] $OWN"');
    expect(await version({ executable, environment })).toBe("tmux 9.9 [-V] set");
  });

  it.each(ways)("ends at its limit, or says why there is none%s", async (_, version) => {
    const deaf = standIn("trap '' TERM\nfor i in 1 2 3 4 5 6; do sleep 0.5; done");
    const begun = Date.now();
    await expect(version(deaf, { limitMs: 300 })).rejects.toMatchObject({
      code: "TMUX_TIMEOUT",
      message: `${deaf.executable} -V did not answer within 0.3 s`,
    });
    expect(Date.now() - begun).toBeLessThan(2_000);
    await expect(version(says("wrong system"))).rejects.toMatchObject({
      message: `${deaf.executable} -V failed: wrong system`,
    });
    const none = server(join(folder, "none"));
    await expect(version(none)).rejects.toMatchObject({ code: "TMUX_NOT_FOUND" });
    expect(tmuxProgramVersion(none)).toBeNull();
  });

  it.each(ways)("says which program the system can't start, and why%s", async (_, version) => {
    const path = join(folder, "tmux");
    const { executable } = standIn("exit 0");
    writeFileSync(path, "\0not a program");
    await expect(version(server(executable))).rejects.toMatchObject({
      name: "TmuxError",
      code: "TMUX_ERROR",
      message: expect.stringContaining(`${path} -V failed: ${notAProgram}`),
    });
    chmodSync(path, 0o644);
    await expect(version(server(executable))).rejects.toMatchObject({
      message: `${path} -V failed: the system could not start it (EACCES)`,
    });
    chmodSync(path, 0o755);
    writeFileSync(path, "#!/no/such/shell\n");
    await expect(version(server(executable))).rejects.toMatchObject({
      code: "TMUX_NOT_FOUND",
      message: expect.stringContaining(`${path} was not found, or it is a script`),
    });
    await expect(version(standIn("kill -9 $$"))).rejects.toMatchObject({
      message: `${path} -V failed: SIGKILL ended it`,
    });
  });

  it("fails with a TmuxError in any call to a file that isn't a program", async () => {
    const broken = standIn("exit 0");
    writeFileSync(broken.executable, "\0not a program");
    const message = expect.stringContaining(`tmux list-sessions failed: ${notAProgram}`);
    const failure = { name: "TmuxError", code: "TMUX_ERROR", message };
    await expect(changeTmuxAsync(broken, ["list-sessions"])).rejects.toMatchObject(failure);
    expect(() => readTmux(broken, ["list-sessions"])).toThrow(expect.objectContaining(failure));
  });

  it.each(ways)("is asked once of a program that refuses that as well%s", async (_, version) => {
    const calls = join(folder, "calls");
    const refuses = standIn(`echo call >> '${calls}'\necho 'unknown option -- N' >&2; exit 1`);
    await expect(version(refuses)).rejects.toMatchObject({ code: "TMUX_ERROR" });
    expect(readFileSync(calls, "utf8")).toBe("call\n");
  });
});

describe("a new session", () => {
  /** Runs `script` for new-session, `answer` for the question after it; both are noted. */
  function tmuxThat(script: string, answer = "exit 0") {
    const calls = join(folder, "calls");
    writeFileSync(calls, "");
    const tmux = standIn(
      `echo "$2 $3 $4 $5" >> '${calls}'\ncase "$*" in *new-session*) ${script};; *) ${answer};; esac`,
    );
    return { tmux, calls: () => readFileSync(calls, "utf8").trim().split("\n") };
  }
  const GONE = "echo 'error connecting to /tmp/s (No such file or directory)' >&2; exit 1";
  const AROUND = "/tmp/private/one.sock ";
  const args = ["new-session", "-d"];
  const starter = () => ({ ...server(join(folder, "tmux")), select: ["-L", "start"] as const });
  const both = [
    ["", (tmux: TmuxServer) => newSession(tmux, starter, args).output],
    [", without holding up the process", (tmux) => newSessionAsync(tmux, starter, args)],
  ] satisfies [string, (tmux: TmuxServer) => string | Promise<string>][];

  it.each(both)("takes one call on a server that runs%s", async (_, create) => {
    const { tmux, calls } = tmuxThat("echo %1");
    expect(await create(tmux)).toBe("%1\n");
    expect(calls()).toEqual([AROUND + "-N -u new-session"]);
  });

  it.each(both)("starts a server only after tmux said that there is none%s", async (_, create) => {
    const { tmux, calls } = tmuxThat(`[ "$3" = -N ] || { echo %1; exit; }; ${GONE}`, GONE);
    expect(await create(tmux)).toBe("%1\n");
    expect(calls()).toEqual([
      AROUND + "-N -u new-session",
      AROUND + "-N -u list-sessions",
      "start -u new-session -d",
    ]);
  });

  it.each(both)("starts none when tmux only didn't answer%s", async (_, create) => {
    const { tmux, calls } = tmuxThat(GONE, "echo 'server exited unexpectedly' >&2; exit 1");
    await expect((async () => create(tmux))()).rejects.toThrow("server exited unexpectedly");
    expect(calls()).toEqual([AROUND + "-N -u new-session", AROUND + "-N -u list-sessions"]);
  });

  it.each(both)(
    "is tried again, but may start nothing, when tmux answers after all%s",
    async (_, create) => {
      const { tmux, calls } = tmuxThat(
        `[ -e '${folder}/again' ] && { echo %1; exit; }; : > '${folder}/again'; ${GONE}`,
      );
      expect(await create(tmux)).toBe("%1\n");
      expect(calls()).toEqual(
        ["-N -u new-session", "-N -u list-sessions", "-N -u new-session"].map(
          (call) => AROUND + call,
        ),
      );
    },
  );

  it.each(both)("isn't tried again after another failure%s", async (_, create) => {
    const { tmux, calls } = tmuxThat("echo 'duplicate session: a' >&2; exit 1");
    await expect((async () => create(tmux))()).rejects.toThrow("duplicate session: a");
    expect(calls()).toEqual([AROUND + "-N -u new-session"]);
  });
});

describe("a session of a command", () => {
  /** Notes each call with the colours that tmux gets. */
  function around() {
    vi.stubEnv("TMUX_IDE_TMUX_BIN", "");
    vi.stubEnv("TMUX", `${folder}/s.sock,1,0`);
    vi.stubEnv("PATH", folder);
    vi.stubEnv("COLORTERM", undefined);
    vi.stubEnv("NO_COLOR", "1");
    const calls = join(folder, "calls");
    standIn(`echo "$COLORTERM/$NO_COLOR $*" >> '${calls}'\necho ' %0 '`);
    const prefix = `truecolor/ -S ${folder}/s.sock -N -u `;
    return () =>
      readFileSync(calls, "utf8")
        .trim()
        .split("\n")
        .map((line) => (line.startsWith(prefix) ? line.slice(prefix.length) : `other: ${line}`));
  }
  const SHELL = `exec env -u NO_COLOR COLORTERM=truecolor COLORFGBG='15;0' "\${SHELL:-/bin/sh}" -l`;

  it("is made with its size and colours, and gives its pane", () => {
    const calls = around();
    expect(createDetachedSession("proj", "/work", { cols: 300, lines: 80 })).toBe("%0");
    expect(calls()).toEqual([
      `new-session -d -P -F #{pane_id} -s proj -c /work -x 300 -y 80 ${SHELL}`,
      "set-environment -r -t =proj: NO_COLOR",
      "set-environment -t =proj: COLORTERM truecolor",
      "set-environment -t =proj: COLORFGBG 15;0",
    ]);
    createDetachedSession("proj", "/work");
    expect(calls()[4]).toContain("-x 200 -y 50");
  });

  it("is made on a new server with the tmux that started it, in the same colours", () => {
    const calls = around();
    vi.stubEnv("TMUX", undefined);
    vi.stubEnv("TMUX_TMPDIR", folder);
    const gone = `echo "error connecting to ${folder}/s.sock (No such file or directory)" >&2; exit 1`;
    standIn(gone);
    const ours = join(folder, "ours");
    const log = `echo "ours $COLORTERM/$NO_COLOR $*" >> '${folder}/calls'`;
    // It answers from the start on, which is the only call without -N.
    writeFileSync(
      ours,
      `#!/bin/sh\ncase "$4" in new-session) : > '${folder}/up';; esac\n[ -e '${folder}/up' ] || { ${gone}; }\n${log}\necho %0\n`,
      { mode: 0o755 },
    );
    bundled.mockReturnValue(ours);
    expect(createDetachedSession("proj", "/work")).toBe("%0");
    const at = `other: ours truecolor/ -L default`;
    expect(calls().map((line) => line.split(" ").slice(0, 8).join(" "))).toEqual([
      `${at} -u new-session -d`,
      ...Array.from({ length: 3 }, () => `${at} -N -u set-environment`),
    ]);
  });

  it("isn't made or attached in development, where the calls after it don't work", () => {
    around();
    inDevelopment();
    const refused = "explicitly pinned namespace runner";
    expect(() => createDetachedSession("proj", "/work")).toThrow(refused);
    expect(() => attachSession("proj")).toThrow(refused);
    expect(() => sessionRunsOrStop("proj", { anyTmux: true })).toThrow(refused);
    expect(existsSync(join(folder, "calls"))).toBe(false);
  });

  it("doesn't run where no tmux is installed, for a command that needs none", () => {
    // `bundled` gives none here. In a checkout with our own tmux, the built command has one.
    vi.stubEnv("PATH", folder);
    vi.stubEnv("TMUX", undefined);
    vi.stubEnv("TMUX_IDE_TMUX_BIN", undefined);
    expect(sessionRunsOrStop("proj", { anyTmux: true })).toBe(false);
    expect(() => sessionRunsOrStop("proj")).toThrow(/tmux/u);
  });

  it("is ended by a line that a shell reads as this very name", () => {
    const line = howToEnd("it's $HOME").trim();
    const words = execFileSync("/bin/sh", ["-c", `tmux() { printf '%s\\n' "$@"; }; ${line}`]);
    expect(String(words).split("\n")).toEqual(["kill-session", "-t", "=it's $HOME:", ""]);
  });

  it("can be there after a step without an answer, but not after one that tmux refused", () => {
    const late = new TmuxError("no answer", "TMUX_TIMEOUT");
    const refused = new TmuxError("duplicate session", "TMUX_ERROR");
    const say = (error: Error, made?: boolean) =>
      (unfinishedSession(error, { session: "proj", made }) as Error).message;
    expect(say(late)).toContain('Session "proj" can be there');
    expect(say(refused)).toBe(refused.message);
    expect(say(refused, true)).toContain('Session "proj" is there');
  });

  it("gets an agent of `tmux-ide serve` in the same colours", async () => {
    const calls = around();
    await spawnAgent({ command: "cat", sessionName: "agent" });
    expect(calls()[0]).toMatch(/^new-session /u);
    expect(calls().filter((line) => line.startsWith("other"))).toEqual([]);
  });

  it("runs, doesn't, or nobody can tell", () => {
    around();
    standIn("printf 'other\\nproj\\n'");
    expect(sessionRuns("proj")).toBe(true);
    // Not by the start of a name.
    expect(sessionRuns("pro")).toBe(false);
    const say = (text: string) => standIn(`echo "${text}" >&2; exit 1`);
    say("error connecting to /tmp/s (No such file or directory)");
    expect(sessionRuns("proj")).toBe(false);
    say("error connecting to /tmp/s (Permission denied)");
    expect(() => sessionRuns("proj")).toThrow("Permission denied");
  });

  it("is attached by its exact name", () => {
    const calls = around();
    attachSession("proj");
    // It draws on this terminal, so without -u.
    expect(calls()).toEqual([`other: truecolor/ -S ${folder}/s.sock -N attach -t =proj:`]);
  });
});

it("doesn't wait longer for a tmux that SIGTERM doesn't end, and takes it for a server", async () => {
  const socket = join(folder, "s");
  const listening = createServer().listen(socket);
  await new Promise((resolve) => listening.once("listening", resolve));
  try {
    const started = Date.now();
    expect(serverAnswers(socket, standIn("trap '' TERM; exec sleep 20").executable)).toBe(true);
    expect(Date.now() - started).toBeLessThan(15_000);
  } finally {
    listening.close();
  }
}, 30_000);

it("takes a socket for a server's unless tmux and the system agree that nobody has it", async () => {
  const socket = join(folder, "s");
  const says = (words: string) => standIn(`cat >&2 <<'END'\n${words}\nEND\nexit 1`).executable;
  const refused = `no server running on ${socket}`;
  // Left behind by a process that was killed.
  const leave =
    "require('net').createServer().listen(process.argv[1], () => process.kill(process.pid, 9))";
  spawnSync(process.execPath, ["-e", leave, socket]);
  expect(statSync(socket).isSocket()).toBe(true);
  expect(serverAnswers(socket, says(refused))).toBe(false);
  // A tmux from before -N refuses that, and is asked without it.
  const old = `case " $* " in *" -N "*) echo "tmux: unknown option -- N";; *) echo "${refused}";; esac >&2`;
  expect(serverAnswers(socket, standIn(`${old}\nexit 1`).executable)).toBe(false);
  rmSync(socket);
  const listening = createServer().listen(socket);
  await new Promise((resolve) => listening.once("listening", resolve));
  try {
    // On Linux a full queue makes tmux wait, so there a refusal is certain.
    expect(serverAnswers(socket, says(refused))).toBe(process.platform === "darwin");
  } finally {
    listening.close();
  }
}, 30_000);

it("shows every call with --verbose", () => {
  const print = vi.spyOn(console, "error").mockImplementation(() => {});
  vi.stubGlobal("__tmuxIdeVerbose", true);
  try {
    readTmux(standIn("exit 0"), ["list-sessions"]);
    expect(print).toHaveBeenCalledWith("  [tmux] -S /tmp/private/one.sock -N -u list-sessions");
  } finally {
    vi.unstubAllGlobals();
    print.mockRestore();
  }
});
