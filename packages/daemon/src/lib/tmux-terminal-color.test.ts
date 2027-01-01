import { describe, expect, it, vi } from "vitest";

import {
  prepareTmuxTruecolorEnvironmentAsync,
  TMUX_TRUECOLOR_ENVIRONMENT_ARGS,
  TMUX_TRUECOLOR_INTERACTIVE_SHELL_COMMAND,
  tmuxTruecolorEnvironmentCommands,
  truecolorShellCommand,
} from "./tmux-terminal-color.ts";

describe("tmux terminal color authority", () => {
  it("uses a removal tombstone instead of the invalid new-session -e removal spelling", async () => {
    expect(TMUX_TRUECOLOR_ENVIRONMENT_ARGS).toEqual([
      "-e",
      "COLORTERM=truecolor",
      "-e",
      "COLORFGBG=15;0",
    ]);
    expect(tmuxTruecolorEnvironmentCommands("=demo:")).toEqual([
      ["set-environment", "-r", "-t", "=demo:", "NO_COLOR"],
      ["set-environment", "-t", "=demo:", "COLORTERM", "truecolor"],
      ["set-environment", "-t", "=demo:", "COLORFGBG", "15;0"],
    ]);

    const runTmux = vi.fn(async () => "");
    await prepareTmuxTruecolorEnvironmentAsync(runTmux, "demo");
    expect(runTmux.mock.calls.map(([args]) => args)).toEqual(
      tmuxTruecolorEnvironmentCommands("=demo:"),
    );
  });

  it("clears NO_COLOR in both explicit commands and a fresh session's first shell", () => {
    expect(truecolorShellCommand("claude --resume")).toBe(
      "env -u NO_COLOR COLORTERM=truecolor COLORFGBG='15;0' claude --resume",
    );
    expect(TMUX_TRUECOLOR_INTERACTIVE_SHELL_COMMAND).toBe(
      "exec env -u NO_COLOR COLORTERM=truecolor COLORFGBG='15;0' \"${SHELL:-/bin/sh}\" -l",
    );
  });
});
