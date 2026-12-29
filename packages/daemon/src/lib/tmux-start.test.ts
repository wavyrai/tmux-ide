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
import {
  askTmux,
  changeTmux,
  openTmux,
  readTmux,
  readTmuxAsync,
  type TmuxServer,
} from "@tmux-ide/tmux-bridge";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { writeSlowTmux } from "../../test-support/slow-tmux.ts";
import { resolveDevelopmentInstance } from "./development-instance.ts";
import { bindPlainTmux, developmentNamespaceEnvironment } from "./runtime-namespace.ts";
import { surroundingTmuxServer, tmuxServerToStart } from "./tmux-client-execution.ts";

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
      "new-window",
      "-n",
      "a\\;",
      "",
    ]);
  });

  it("that reaches its limit is a timeout, never an empty answer", async () => {
    const slow = server(writeSlowTmux(folder));
    const timeout = {
      code: "TMUX_TIMEOUT",
      message: "tmux list-sessions did not answer within 0.3 s",
    };
    expect(() => readTmux(slow, ["list-sessions"], { limitMs: 300 })).toThrow(
      expect.objectContaining(timeout),
    );
    await expect(readTmuxAsync(slow, ["list-sessions"], { limitMs: 300 })).rejects.toMatchObject(
      timeout,
    );
  });

  it("says that there was too much output, or no tmux", async () => {
    const loud = standIn("exec head -c 2000000 /dev/zero");
    expect(() => readTmux(loud, ["list-keys"])).toThrow(
      expect.objectContaining({ code: "TMUX_OUTPUT_TOO_LARGE" }),
    );
    await expect(readTmuxAsync(loud, ["list-keys"])).rejects.toMatchObject({
      code: "TMUX_OUTPUT_TOO_LARGE",
    });
    const none = server(join(folder, "none"));
    const missing = { code: "TMUX_NOT_FOUND" };
    expect(() => readTmux(none, ["list-keys"])).toThrow(expect.objectContaining(missing));
    await expect(readTmuxAsync(none, ["list-keys"])).rejects.toMatchObject(missing);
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

  it("can be stopped by its caller, which is no timeout", async () => {
    const stop = new AbortController();
    const read = readTmuxAsync(server(writeSlowTmux(folder)), ["list-sessions"], {
      signal: stop.signal,
    });
    stop.abort();
    await expect(read).rejects.toMatchObject({ name: "AbortError" });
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
        `echo "no server running on ${socket}" >&2; exit 1`,
    );
    return { tmux, socket, calls: () => readFileSync(calls, "utf8").split("\n").length - 1 };
  }
  const probe = (platform: NodeJS.Platform, listing: string | null) => ({
    platform,
    listSockets: vi.fn(() => listing),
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
    for (const name of [`${real}/s.sock`, `${folder}/link/s.sock`, "s.sock", "./real/s.sock"]) {
      const { tmux, calls } = refusing(9, `${real}/s.sock`);
      const mac = probe("darwin", held(name));
      const answer = askTmux(tmux, ["list-sessions"], mac);
      expect(answer, name).toMatchObject({
        answer: "unknown",
        error: { code: "TMUX_UNAVAILABLE", message: expect.stringContaining("kill -CONT 42") },
      });
      expect(calls()).toBe(1 + RETRIES);
      expect(mac.listSockets).toHaveBeenCalledTimes(1);
    }
  });

  it.each([
    ["is missing or slow", null],
    ["lists nothing at all", ""],
  ])("proves nothing on macOS when lsof %s, and says what to do", (_, listing) => {
    const { tmux, socket, calls } = refusing(9);
    const mac = probe("darwin", listing);
    const answer = askTmux(tmux, ["list-sessions"], mac);
    expect(answer).toMatchObject({ answer: "unknown", error: { code: "TMUX_UNAVAILABLE" } });
    const { message } = (answer as { error: Error }).error;
    expect(message).toContain(`rm '${socket}'`);
    expect(message).toContain("ps -axo pid,stat,command");
    expect(calls()).toBe(1 + RETRIES);
    const waited = mac.pause.mock.calls.reduce((sum, [ms]) => sum + ms, 0);
    expect(waited).toBeGreaterThanOrEqual(1_000);
    expect(waited).toBeLessThanOrEqual(1_500);
  });

  it("is forgotten when the server answers a moment later", () => {
    const { tmux, calls } = refusing(2);
    expect(askTmux(tmux, ["list-sessions"], probe("darwin", null))).toEqual({
      answer: "output",
      output: "",
    });
    expect(calls()).toBe(3);
  });

  it("proves nothing for a socket whose name lsof may write in another way", () => {
    const { tmux } = refusing(9, join(folder, "s\u00e9.sock"));
    expect(askTmux(tmux, ["list-sessions"], probe("darwin", OTHERS))).toMatchObject({
      answer: "unknown",
    });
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

it("shows every call with --verbose", () => {
  const print = vi.spyOn(console, "error").mockImplementation(() => {});
  vi.stubGlobal("__tmuxIdeVerbose", true);
  try {
    readTmux(standIn("exit 0"), ["list-sessions"]);
    expect(print).toHaveBeenCalledWith("  [tmux] -S /tmp/private/one.sock list-sessions");
  } finally {
    vi.unstubAllGlobals();
    print.mockRestore();
  }
});
