/**
 * The environment an ACP agent and its login probe get: the daemon's own
 * environment minus three groups of names, plus optional per-agent variables.
 *
 * It starts from the host environment rather than an allowlist, because the
 * CLI's login depends on variables an allowlist easily misses, and HOME must
 * stay as it is (the macOS Keychain login is found through it). This follows
 * the reference app's behaviour.
 */

/** The daemon's own authority and internals: never handed to a child that runs model-directed commands. */
const DAEMON_PRIVATE_PREFIXES = ["TMUX_IDE_", "JWT_"];
const DAEMON_PRIVATE_NAMES = new Set(["TMUX", "TMUX_PANE"]);

/**
 * Set by a Claude Code session that started the daemon (a daemon started from
 * a Claude Code pane inherits them). A `claude` started with them acts as part
 * of that session: its id, messaging socket and token, and effort.
 */
const CLAUDE_HOST_SESSION_NAMES = new Set([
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
]);

/** An Electron app the agent starts would run as plain Node and exit. */
const OTHER_STRIPPED_NAMES = new Set(["ELECTRON_RUN_AS_NODE"]);

function isDaemonPrivate(name: string): boolean {
  return (
    DAEMON_PRIVATE_NAMES.has(name) ||
    DAEMON_PRIVATE_PREFIXES.some((prefix) => name.startsWith(prefix))
  );
}

function isStripped(name: string): boolean {
  return (
    isDaemonPrivate(name) || CLAUDE_HOST_SESSION_NAMES.has(name) || OTHER_STRIPPED_NAMES.has(name)
  );
}

/**
 * `extra` is the per-agent environment from config. It is applied last, so a
 * user can set or override any variable, except the daemon's private ones.
 */
export function agentEnvironment(
  host: NodeJS.ProcessEnv,
  extra: Readonly<Record<string, string>> = {},
): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(host)) {
    if (value === undefined || isStripped(name)) continue;
    out[name] = value;
  }
  for (const [name, value] of Object.entries(extra)) {
    if (!isDaemonPrivate(name)) out[name] = value;
  }
  return out;
}
