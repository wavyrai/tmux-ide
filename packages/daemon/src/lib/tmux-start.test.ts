import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { askTmux, changeTmux, openTmux, readTmux, type TmuxServer } from "@tmux-ide/tmux-bridge";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HOLD_SESSION } from "../restore-server.ts";
import { writeSlowTmux } from "../../test-support/slow-tmux.ts";
import { resolveDevelopmentInstance } from "./development-instance.ts";
import { bindPlainTmux, developmentNamespaceEnvironment } from "./runtime-namespace.ts";
import {
  onSurroundingTmux,
  surroundingTmuxServer,
  tmuxServerToStart,
} from "./tmux-client-execution.ts";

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
      "new-window",
      "-n",
      "a\\;",
      "",
    ]);
  });

  it("lets tmux start a server only when its caller says so", () => {
    const calls = join(folder, "calls");
    const tmux = standIn(`echo "$3 $4" >> '${calls}'`);
    readTmux(tmux, ["list-keys"]);
    askTmux(tmux, ["has-session"]);
    openTmux(tmux, ["attach-session"], { terminal: true });
    changeTmux(tmux, ["new-session"]);
    changeTmux(tmux, ["new-session", "-d"], { mayStartServer: true });
    expect(readFileSync(calls, "utf8").trim().split("\n")).toEqual([
      "-N list-keys",
      "-N has-session",
      "-N attach-session",
      "-N new-session",
      "new-session -d",
    ]);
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
      expect(ask(held(socket))).toContain("42");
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
    expect(message).not.toContain("kill");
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

  it("runs once when another call fails", () => {
    setUp("echo 3.7c");
    standIn('echo "can\'t find session: a" >&2; exit 1');
    const run = vi.fn((server: TmuxServer) => readTmux(server, ["has-session"]));
    expect(() => onSurroundingTmux(run)).toThrow("can't find session");
    expect(run).toHaveBeenCalledTimes(1);
  });
});

it("shows every call with --verbose", () => {
  const print = vi.spyOn(console, "error").mockImplementation(() => {});
  vi.stubGlobal("__tmuxIdeVerbose", true);
  try {
    readTmux(standIn("exit 0"), ["list-sessions"]);
    expect(print).toHaveBeenCalledWith("  [tmux] -S /tmp/private/one.sock -N list-sessions");
  } finally {
    vi.unstubAllGlobals();
    print.mockRestore();
  }
});
