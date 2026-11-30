import { describe, expect, it } from "vitest";
import { agentEnvironment } from "./agent-env.js";

const HOST_SESSION = [
  "CLAUDECODE",
  "CLAUDE_CODE_SESSION_ID",
  "CLAUDE_CODE_HOST_SESSION_ID",
  "CLAUDE_CODE_CHILD_SESSION",
  "CLAUDE_CODE_SESSION_ATTENDED",
  "CLAUDE_CODE_MESSAGING_SOCKET",
  "CLAUDE_CODE_MESSAGING_TOKEN",
  "CLAUDE_CODE_EXECPATH",
  "CLAUDE_CODE_DESKTOP_APP_VERSION",
  "CLAUDE_EFFORT",
  "CLAUDE_PID",
  "CLAUDE_AGENT_SDK_VERSION",
];

describe("agentEnvironment", () => {
  it("keeps the host environment, HOME and the CLI's login variables included", () => {
    const host = {
      PATH: "/bin",
      HOME: "/Users/u",
      USER: "u",
      ANTHROPIC_API_KEY: "a",
      CLAUDE_CONFIG_DIR: "/c",
      CLAUDE_CODE_USE_BEDROCK: "1",
      SSH_AUTH_SOCK: "/tmp/ssh",
      SOME_TOOL_SETTING: "x",
      TMUX_TMPDIR: "/tmp/t",
    };
    expect(agentEnvironment(host)).toEqual(host);
  });

  it("drops the daemon's secrets and internals", () => {
    expect(
      agentEnvironment({
        PATH: "/bin",
        TMUX_IDE_CLEANUP_TOKEN: "t",
        TMUX_IDE_HOME: "/h",
        JWT_SECRET: "j",
        JWT_ISSUER: "i",
        TMUX: "/tmp/tmux-501/default,1,0",
        TMUX_PANE: "%1",
      }),
    ).toEqual({ PATH: "/bin" });
  });

  it("drops every Claude Code host-session variable and ELECTRON_RUN_AS_NODE", () => {
    const host: NodeJS.ProcessEnv = { PATH: "/bin", ELECTRON_RUN_AS_NODE: "1" };
    for (const name of HOST_SESSION) host[name] = "set";
    expect(agentEnvironment(host)).toEqual({ PATH: "/bin" });
  });

  it("applies per-agent variables last, but never a daemon-private one", () => {
    expect(
      agentEnvironment(
        { PATH: "/bin", HOME: "/Users/u" },
        {
          CLAUDE_CONFIG_DIR: "/work/.claude",
          PATH: "/opt/bin:/bin",
          TMUX_IDE_X: "1",
          JWT_SECRET: "s",
          TMUX: "t",
        },
      ),
    ).toEqual({ PATH: "/opt/bin:/bin", HOME: "/Users/u", CLAUDE_CONFIG_DIR: "/work/.claude" });
  });
});
