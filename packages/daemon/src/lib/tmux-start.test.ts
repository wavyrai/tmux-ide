import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
import { surroundingTmuxServer } from "./tmux-client-execution.ts";

vi.mock("./bundled-tmux.ts", async (original) => ({
  ...(await original<typeof import("./bundled-tmux.ts")>()),
  // Null, so that the tmux on the PATH is the one; a development build has its own.
  resolveBundledTmux: () =>
    process.env.TMUX_IDE_RUNTIME_MODE === "development" ? "/build/tmux" : null,
}));

let folder = "";
beforeEach(() => (folder = mkdtempSync(join(tmpdir(), "tmux-start-"))));
afterEach(() => {
  vi.unstubAllEnvs();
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
    expect(surroundingTmuxServer()).toMatchObject({
      executable: "/build/tmux",
      select: ["-S", join(instance.runtimeDir, "tmux.sock")],
    });
  });

  it("is refused in the daemon, which has its own", () => {
    bindPlainTmux({ kind: "name", name: "own" });
    expect(() => surroundingTmuxServer()).toThrow(/its own tmux server/u);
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
