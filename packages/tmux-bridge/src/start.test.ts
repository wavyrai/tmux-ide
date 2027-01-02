import { afterEach, beforeEach, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { changeTmuxAsync, openTmux, readTmux, type TmuxServer } from "./index.ts";

// The panels run in Bun, which has its own version of these Node functions. The
// rest of the entry is tested in the daemon package, on Node: tmux-start.test.ts.
let folder = "";
let tmux: TmuxServer;
const script = (body: string) =>
  writeFileSync(join(folder, "tmux"), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "tmux-start-bun-"));
  tmux = { executable: join(folder, "tmux"), environment: process.env, select: ["-L", "own"] };
});
afterEach(() => rmSync(folder, { recursive: true, force: true }));

const codeOf = async (run: () => unknown) => {
  try {
    await run();
    return "no error";
  } catch (error) {
    return (error as { code?: string }).code;
  }
};

it("a call that reaches its limit is a timeout, never an empty answer", async () => {
  // Like tmux, this ends with status 0 when it is asked to stop.
  script("trap 'exit 0' TERM\nwhile :; do sleep 0.05; done");
  const limit = { limitMs: 300 };
  expect(await codeOf(() => readTmux(tmux, ["list-sessions"], limit))).toBe("TMUX_TIMEOUT");
  expect(await codeOf(() => changeTmuxAsync(tmux, ["set"], limit))).toBe("TMUX_TIMEOUT");
  expect(await codeOf(() => openTmux(tmux, ["display-menu"], limit))).toBe("no error");
  // It ended in time, but its output didn't.
  script("echo %1\nsleep 2 &");
  expect(await codeOf(() => changeTmuxAsync(tmux, ["list-panes"], limit))).toBe("TMUX_TIMEOUT");
});

it("too much output, a missing session and no tmux are errors of their own", async () => {
  script("exec head -c 2000000 /dev/zero");
  expect(await codeOf(() => readTmux(tmux, ["list-keys"]))).toBe("TMUX_OUTPUT_TOO_LARGE");
  script(`echo "can't find session: a" >&2; exit 1`);
  expect(await codeOf(() => readTmux(tmux, ["has-session"]))).toBe("SESSION_NOT_FOUND");
  expect(await codeOf(() => changeTmuxAsync(tmux, ["set"]))).toBe("SESSION_NOT_FOUND");
  rmSync(join(folder, "tmux"));
  expect(await codeOf(() => readTmux(tmux, ["list-keys"]))).toBe("TMUX_NOT_FOUND");
});

it("a file that isn't a program fails with an error of ours", async () => {
  writeFileSync(join(folder, "tmux"), "\0not a program", { mode: 0o755 });
  expect(await codeOf(() => readTmux(tmux, ["list-keys"]))).toBe("TMUX_ERROR");
  expect(await codeOf(() => changeTmuxAsync(tmux, ["set"]))).toBe("TMUX_ERROR");
});
