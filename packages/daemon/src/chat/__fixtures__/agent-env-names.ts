/** Environment names the agent-env tests plant: what the filter drops and what it keeps. */
export const DAEMON_PRIVATE = [
  "TMUX",
  "TMUX_PANE",
  "TMUX_TMPDIR",
  "TMUX_IDE_CLEANUP_TOKEN",
  "TMUX_IDE_HOME",
  "TMUX_IDE_PORT",
  "JWT_SECRET",
  "JWT_ISSUER",
];

export const CLAUDE_HOST_SESSION = [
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

export const OTHER_HOST = [
  "CLAUDE_CODE_ENTRYPOINT",
  "CLAUDE_CODE_SSE_PORT",
  "ELECTRON_RUN_AS_NODE",
];

export const KEPT = {
  HOME: "/Users/u",
  USER: "u",
  LOGNAME: "u",
  SHELL: "/bin/zsh",
  TMPDIR: "/var/folders/t/",
  PATH: "/usr/bin:/bin",
  SSH_AUTH_SOCK: "/tmp/ssh-agent.sock",
  EDITOR: "vim",
  GIT_AUTHOR_NAME: "U",
  GIT_SSH_COMMAND: "ssh -o BatchMode=yes",
  LANG: "en_US.UTF-8",
  ANTHROPIC_API_KEY: "sk-test",
  CLAUDE_CONFIG_DIR: "/Users/u/.claude",
  CLAUDE_CODE_USE_BEDROCK: "1",
  SOME_TOOL_SETTING: "x",
};
