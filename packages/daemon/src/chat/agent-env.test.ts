import { describe, expect, it } from "vitest";
import { agentEnvironment } from "./agent-env.js";

describe("agentEnvironment", () => {
  it("keeps what a shell and the adapters' login need", () => {
    const env = agentEnvironment({
      PATH: "/bin",
      HOME: "/home/u",
      USER: "u",
      LANG: "en_US.UTF-8",
      LC_ALL: "C",
      TERM: "xterm",
      SHELL: "/bin/zsh",
      TMPDIR: "/tmp",
      ANTHROPIC_API_KEY: "a",
      CLAUDE_CONFIG_DIR: "/c",
      OPENAI_API_KEY: "o",
      CODEX_HOME: "/x",
    });
    expect(Object.keys(env).sort()).toEqual([
      "ANTHROPIC_API_KEY",
      "CLAUDE_CONFIG_DIR",
      "CODEX_HOME",
      "HOME",
      "LANG",
      "LC_ALL",
      "OPENAI_API_KEY",
      "PATH",
      "SHELL",
      "TERM",
      "TMPDIR",
      "USER",
    ]);
  });

  it("drops the daemon's authority and anything not allowed", () => {
    const env = agentEnvironment({
      PATH: "/bin",
      TMUX_IDE_CLEANUP_TOKEN: "t",
      TMUX_IDE_HOME: "/h",
      JWT_SECRET: "j",
      TMUX: "/tmp/tmux-501/default,1,0",
      TMUX_PANE: "%1",
      GITHUB_TOKEN: "g",
      NODE_OPTIONS: "--require /x.js",
    });
    expect(env).toEqual({ PATH: "/bin" });
  });
});
