import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TmuxError } from "@tmux-ide/tmux-bridge";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { listTmuxHere } from "./tmux-here.ts";

let code = "";
let folder = "";
vi.mock("./tmux-client-execution.ts", () => ({
  onSurroundingTmux: () => {
    throw new TmuxError("says why", code);
  },
  surroundingTmuxServer: () => ({
    executable: join(folder, "tmux"),
    environment: process.env,
    select: ["-S", join(folder, "s")],
  }),
}));
beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "tmux-here-"));
  vi.stubEnv("TMUX_IDE_TMUX_BIN", undefined);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(folder, { recursive: true, force: true });
});
const list = (anyTmux?: boolean) => () => listTmuxHere(["list-sessions"], { anyTmux });

it("is an empty list without any tmux, only for a command that asks for that", () => {
  code = "TMUX_NOT_FOUND";
  expect(list(true)()).toBe("");
  expect(list()).toThrow("says why");
  vi.stubEnv("TMUX_IDE_TMUX_BIN", "/none");
  expect(list(true)).toThrow("says why");
});

it("asks a tmux from before -N without it, only for such a command", () => {
  code = "TMUX_TOO_OLD";
  const old = (answer: string) => {
    const refuses = `case " $* " in *" -N "*) echo "tmux: unknown option -- N" >&2; exit 1;; esac`;
    writeFileSync(join(folder, "tmux"), `#!/bin/sh\n${refuses}\n${answer}\n`);
    chmodSync(join(folder, "tmux"), 0o755);
  };
  old("echo a");
  expect(list(true)()).toBe("a\n");
  expect(list()).toThrow("says why");
  old(`echo "error connecting to ${folder}/s (No such file or directory)" >&2; exit 1`);
  expect(list(true)()).toBe("");
  // It can't talk to a newer server.
  old('echo "server exited unexpectedly" >&2; exit 1');
  expect(list(true)).toThrow("says why");
});
