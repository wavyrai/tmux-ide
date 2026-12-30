import { TmuxError } from "@tmux-ide/tmux-bridge";
import { afterEach, expect, it, vi } from "vitest";
import { listTmuxHere } from "./tmux-here.ts";

let code = "TMUX_NOT_FOUND";
vi.mock("./tmux-client-execution.ts", () => ({
  onSurroundingTmux: () => {
    throw new TmuxError("no", code);
  },
}));
afterEach(() => vi.unstubAllEnvs());

it("is an empty list without any tmux, only for a command that asks for that", () => {
  const list = (emptyWithoutTmux?: boolean) => () =>
    listTmuxHere(["list-sessions"], { emptyWithoutTmux });
  vi.stubEnv("TMUX_IDE_TMUX_BIN", undefined);
  expect(list(true)()).toBe("");
  expect(list()).toThrow("no");
  // One that a person chose, and one that is too old.
  vi.stubEnv("TMUX_IDE_TMUX_BIN", "/none");
  expect(list(true)).toThrow("no");
  vi.stubEnv("TMUX_IDE_TMUX_BIN", undefined);
  code = "TMUX_TOO_OLD";
  expect(list(true)).toThrow("no");
});
