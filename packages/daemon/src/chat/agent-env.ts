/**
 * The environment an ACP agent gets. The agent runs model-directed commands,
 * so it gets only what a shell and the adapters' own login need, never the
 * daemon's authority (TMUX_IDE_*, JWT_*, TMUX*). Denied names win over allowed
 * ones.
 */

const ALLOWED_NAMES = new Set([
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "TERM",
  "TMPDIR",
  "LANG",
  "TZ",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
  "NODE_EXTRA_CA_CERTS",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "OPENAI_API_KEY",
  "OPENAI_BASE_URL",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "CLOUD_ML_REGION",
]);

const ALLOWED_PREFIXES = ["LC_", "XDG_", "ANTHROPIC_", "CLAUDE_", "CODEX_", "AWS_"];
const DENIED_PREFIXES = ["TMUX", "JWT_"];

export function agentEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined) continue;
    if (DENIED_PREFIXES.some((prefix) => name.startsWith(prefix))) continue;
    if (ALLOWED_NAMES.has(name) || ALLOWED_PREFIXES.some((prefix) => name.startsWith(prefix))) {
      out[name] = value;
    }
  }
  return out;
}
