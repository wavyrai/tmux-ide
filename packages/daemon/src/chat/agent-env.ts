/**
 * The environment an ACP agent and its login probe get: the daemon's own
 * environment minus three groups of names.
 *
 * It starts from the host environment rather than an allowlist, because the
 * CLI's login depends on variables an allowlist easily misses, and HOME must
 * stay as it is (the macOS Keychain login is found through it). This follows
 * the reference app's behaviour.
 */

/**
 * The daemon's own authority and internals: never handed to a child that runs
 * model-directed commands. TMUX covers TMUX, TMUX_PANE, TMUX_TMPDIR and every
 * TMUX_IDE_* name, among them the cleanup token. JWT_ covers JWT_SECRET.
 */
const DAEMON_PRIVATE_PREFIXES = ["TMUX", "JWT_"];

/**
 * Set by a Claude Code session that started the daemon (a daemon started from
 * a Claude Code pane inherits them). A `claude` started with them acts as part
 * of that session: its id, messaging socket and token, and effort.
 */
const CLAUDE_HOST_SESSION_NAMES = [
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

/**
 * The host's entrypoint and its IDE connection port describe the session that
 * started the daemon, not this agent. An Electron app the agent starts would
 * run as plain Node with ELECTRON_RUN_AS_NODE and exit.
 */
const OTHER_HOST_NAMES = ["CLAUDE_CODE_ENTRYPOINT", "CLAUDE_CODE_SSE_PORT", "ELECTRON_RUN_AS_NODE"];

const STRIPPED_NAMES = new Set([...CLAUDE_HOST_SESSION_NAMES, ...OTHER_HOST_NAMES]);

function isStripped(name: string): boolean {
  return (
    STRIPPED_NAMES.has(name) || DAEMON_PRIVATE_PREFIXES.some((prefix) => name.startsWith(prefix))
  );
}

export function agentEnvironment(host: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(host)) {
    if (value === undefined || isStripped(name)) continue;
    out[name] = value;
  }
  return out;
}
