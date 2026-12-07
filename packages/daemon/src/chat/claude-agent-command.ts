import { execFile, spawn } from "node:child_process";
import { existsSync, readFileSync, realpathSync, renameSync, rmSync, mkdirSync } from "node:fs";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { z } from "zod";
import { ACP_PROTOCOL_VERSION } from "./acp-schema.js";
import type { AgentExit, AgentLaunch } from "./agent-process.js";
import { claudeCommands } from "./claude-login.js";

/**
 * Claude Code's chat agent (the ACP adapter), #933. tmux-ide doesn't ship it:
 * the daemon installs one pinned copy per machine into a shared directory
 * outside the release folders, without the adapter's own Claude Code binary
 * (`--omit=optional`), and runs it with the daemon's own Node. The adapter
 * then uses the user's own `claude` (CLAUDE_CODE_EXECUTABLE), which must be
 * new enough. When the shared copy is missing and can't be installed, a
 * `claude-agent-acp` on the PATH runs instead.
 */

export const CLAUDE_AGENT_PACKAGE = "@agentclientprotocol/claude-agent-acp";
export const CLAUDE_AGENT_VERSION = "0.114.0";
export const CLAUDE_AGENT_BIN = "claude-agent-acp";
/** The oldest `claude` the pinned adapter works with. */
export const MINIMUM_CLAUDE_VERSION = "2.1.328";
export const CLAUDE_AGENT_FIX = "tmux-ide doctor --agents --fix";
const CLAUDE_INSTALL = "curl -fsSL https://claude.ai/install.sh | bash";

export type ClaudeAgentCommand =
  | {
      readonly source: "shared";
      readonly command: string;
      readonly args: readonly [string];
      readonly version: string;
      readonly dir: string;
    }
  | { readonly source: "path"; readonly command: typeof CLAUDE_AGENT_BIN; readonly args: [] };

const PATH_COMMAND: ClaudeAgentCommand = { source: "path", command: CLAUDE_AGENT_BIN, args: [] };

/** PURE: the machine's one shared copy, `$XDG_DATA_HOME/tmux-ide/agents/claude-acp`. */
export function claudeAgentDir(env: NodeJS.ProcessEnv): string {
  const xdg = env.XDG_DATA_HOME?.trim();
  const data =
    xdg && isAbsolute(xdg) ? xdg : join(env.HOME?.trim() || "/nonexistent", ".local", "share");
  return join(data, "tmux-ide", "agents", "claude-acp");
}

const manifestSchema = z.object({
  version: z.string(),
  bin: z.union([z.string(), z.record(z.string(), z.string())]),
});

export interface ResolveClaudeAgentOptions {
  /** The shared copy's directory (`claudeAgentDir`). */
  readonly dir: string;
  /** The Node that runs the adapter. */
  readonly execPath?: string;
  /** Bun can't be trusted to be a Node; under it the PATH's adapter runs. */
  readonly runtimeIsNode?: boolean;
}

/** Which adapter a chat runs: the shared copy, else `claude-agent-acp` from the PATH. */
export function resolveClaudeAgentCommand(options: ResolveClaudeAgentOptions): ClaudeAgentCommand {
  if (!(options.runtimeIsNode ?? process.versions.bun === undefined)) return PATH_COMMAND;
  try {
    const manifestPath = join(options.dir, "node_modules", CLAUDE_AGENT_PACKAGE, "package.json");
    const manifest = manifestSchema.parse(JSON.parse(readFileSync(manifestPath, "utf8")));
    const bin = typeof manifest.bin === "string" ? manifest.bin : manifest.bin[CLAUDE_AGENT_BIN];
    if (bin === undefined) return PATH_COMMAND;
    const script = resolve(dirname(manifestPath), bin);
    if (!existsSync(script)) return PATH_COMMAND;
    return {
      source: "shared",
      command: options.execPath ?? process.execPath,
      args: [script],
      version: manifest.version,
      dir: options.dir,
    };
  } catch {
    return PATH_COMMAND;
  }
}

/** PURE: the first `x.y.z` in `claude --version`'s output. */
export function parseClaudeVersion(output: string): string | null {
  return /\b(\d+\.\d+\.\d+)\b/u.exec(output)?.[1] ?? null;
}

function versionAtLeast(version: string, minimum: string): boolean {
  const have = version.split(".").map(Number);
  const need = minimum.split(".").map(Number);
  for (let i = 0; i < need.length; i += 1) {
    if (have[i]! !== need[i]!) return have[i]! > need[i]!;
  }
  return true;
}

/** What `claude --version` said, for the first `claude` that runs. */
export type ClaudeFound =
  | { readonly kind: "found"; readonly path: string; readonly output: string }
  | { readonly kind: "missing" };

export type ClaudeCheck =
  | { readonly ok: true; readonly path: string; readonly version: string }
  | { readonly ok: false; readonly reason: string };

/** PURE: the version gate. Chat needs `claude` at MINIMUM_CLAUDE_VERSION or newer. */
export function checkClaudeVersion(found: ClaudeFound): ClaudeCheck {
  if (found.kind === "missing") {
    return {
      ok: false,
      reason: `Chat needs Claude Code ${MINIMUM_CLAUDE_VERSION} or newer, and no claude was found. Install it with: ${CLAUDE_INSTALL}`,
    };
  }
  const version = parseClaudeVersion(found.output);
  if (version === null) {
    const said = found.output.trim().split("\n")[0]?.slice(0, 200) || "nothing";
    return {
      ok: false,
      reason: `Chat needs Claude Code ${MINIMUM_CLAUDE_VERSION} or newer, and ${found.path} --version said: ${said}. Update it with: claude update`,
    };
  }
  if (!versionAtLeast(version, MINIMUM_CLAUDE_VERSION)) {
    return {
      ok: false,
      reason: `Chat needs Claude Code ${MINIMUM_CLAUDE_VERSION} or newer, and ${found.path} is ${version}. Update it with: claude update`,
    };
  }
  return { ok: true, path: found.path, version };
}

/** PURE: the adapter's environment, pointed at the user's own `claude`. */
export function claudeAgentEnv(env: NodeJS.ProcessEnv, claude: string): NodeJS.ProcessEnv {
  return { ...env, CLAUDE_CODE_EXECUTABLE: claude };
}

function onPath(name: string, env: NodeJS.ProcessEnv): string | null {
  for (const dir of (env.PATH ?? "").split(delimiter)) {
    if (dir === "") continue;
    const candidate = join(dir, name);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

/** PURE apart from looking at the disk: the `claude` candidates, as absolute paths, in order. */
export function claudeCandidates(env: NodeJS.ProcessEnv): string[] {
  const own = env.CLAUDE_CODE_EXECUTABLE?.trim();
  if (own) return [own];
  return claudeCommands(env).flatMap((command) => {
    if (isAbsolute(command)) return existsSync(command) ? [command] : [];
    const found = onPath(command, env);
    return found === null ? [] : [found];
  });
}

function runVersion(path: string, env: NodeJS.ProcessEnv): Promise<string | null> {
  return new Promise((settle) => {
    execFile(path, ["--version"], { env, timeout: 10_000 }, (error, stdout) => {
      settle(error && stdout === "" ? null : stdout);
    });
  });
}

/**
 * Runs `claude --version` for the first candidate that runs: the user's own
 * CLAUDE_CODE_EXECUTABLE when set, else the PATH's `claude`, then the places
 * Claude Code installs itself.
 */
export async function findClaude(env: NodeJS.ProcessEnv): Promise<ClaudeFound> {
  for (const path of claudeCandidates(env)) {
    const output = await runVersion(path, env);
    if (output !== null) return { kind: "found", path, output };
  }
  return { kind: "missing" };
}

export type InstallResult = { readonly ok: true } | { readonly ok: false; readonly reason: string };

export interface InstallClaudeAgentOptions {
  readonly dir: string;
  readonly env: NodeJS.ProcessEnv;
  /** npm's command line; defaults to the npm next to the daemon's Node. */
  readonly npm?: readonly string[];
  readonly timeoutMs?: number;
}

/** The npm that came with the daemon's Node, run by that Node; else `npm` from the PATH. */
function defaultNpm(): string[] {
  const beside = join(dirname(process.execPath), "npm");
  if (existsSync(beside)) {
    try {
      return [process.execPath, realpathSync(beside)];
    } catch {
      // A broken link: try the PATH's.
    }
  }
  return ["npm"];
}

/** The npm arguments that install the pinned adapter, without its Claude Code binary. */
export function installArgs(prefix: string): string[] {
  return [
    "install",
    "--prefix",
    prefix,
    "--omit=optional",
    "--ignore-scripts",
    "--save-exact",
    "--no-audit",
    "--no-fund",
    "--loglevel=error",
    `${CLAUDE_AGENT_PACKAGE}@${CLAUDE_AGENT_VERSION}`,
  ];
}

const installing = new Map<string, Promise<InstallResult>>();

/**
 * Installs the pinned adapter into `dir`: npm installs it beside `dir`, and
 * only a finished install replaces the old copy. One install per directory
 * at a time in this process.
 */
export function installClaudeAgent(options: InstallClaudeAgentOptions): Promise<InstallResult> {
  const held = installing.get(options.dir);
  if (held !== undefined) return held;
  const run = runInstall(options).finally(() => installing.delete(options.dir));
  installing.set(options.dir, run);
  return run;
}

async function runInstall(options: InstallClaudeAgentOptions): Promise<InstallResult> {
  const suffix = `${process.pid}-${Date.now().toString(36)}`;
  const partial = `${options.dir}.partial-${suffix}`;
  const fail = (why: string): InstallResult => {
    rmSync(partial, { recursive: true, force: true });
    return {
      ok: false,
      reason: `Couldn't install Claude Code's chat agent: ${why}. Run in a terminal: ${CLAUDE_AGENT_FIX}`,
    };
  };
  try {
    mkdirSync(partial, { recursive: true });
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  }
  const [command, ...head] = options.npm ?? defaultNpm();
  const env: NodeJS.ProcessEnv = {
    ...options.env,
    PATH: [dirname(process.execPath), options.env.PATH].filter(Boolean).join(delimiter),
    npm_config_update_notifier: "false",
  };
  const timeoutMs = options.timeoutMs ?? 45_000;
  const outcome = await new Promise<{ code: number | null; error: string | null; stderr: string }>(
    (settle) => {
      const child = spawn(command!, [...head, ...installArgs(partial)], {
        env,
        stdio: ["ignore", "ignore", "pipe"],
      });
      let stderr = "";
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk: string) => {
        stderr = (stderr + chunk).slice(-4000);
      });
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        settle({ code: null, error: `npm took longer than ${timeoutMs / 1000} s`, stderr });
      }, timeoutMs);
      child.once("error", (error) => {
        clearTimeout(timer);
        settle({ code: null, error: error.message, stderr });
      });
      child.once("exit", (code) => {
        clearTimeout(timer);
        settle({ code, error: null, stderr });
      });
    },
  );
  if (outcome.error !== null) return fail(outcome.error);
  if (outcome.code !== 0) {
    const last = outcome.stderr.trim().split("\n").at(-1)?.trim();
    return fail(`npm exited with code ${outcome.code}${last ? ` (${last})` : ""}`);
  }
  if (resolveClaudeAgentCommand({ dir: partial, runtimeIsNode: true }).source !== "shared") {
    return fail("npm finished, but the adapter isn't there");
  }
  const old = `${options.dir}.old-${suffix}`;
  try {
    if (existsSync(options.dir)) renameSync(options.dir, old);
    renameSync(partial, options.dir);
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  } finally {
    rmSync(old, { recursive: true, force: true });
  }
  return { ok: true };
}

export type PreparedClaudeAgent =
  | {
      readonly ok: true;
      readonly launch: AgentLaunch;
      readonly resolved: ClaudeAgentCommand;
      readonly claude: { readonly path: string; readonly version: string };
    }
  | { readonly ok: false; readonly reason: string };

export interface PrepareClaudeAgentOptions {
  /** The agent environment (`agentEnvironment`). */
  readonly env: NodeJS.ProcessEnv;
  readonly dir?: string;
  readonly execPath?: string;
  readonly runtimeIsNode?: boolean;
  /** Installs the shared copy; null never installs (the doctor without --fix). */
  readonly install?: ((dir: string) => Promise<InstallResult>) | null;
  /** Progress a person can see, such as a chat notice. */
  readonly note?: (text: string) => void;
}

export const INSTALLING_NOTICE = `Installing Claude Code's chat agent (${CLAUDE_AGENT_PACKAGE} ${CLAUDE_AGENT_VERSION}), once for this machine…`;

/**
 * What a chat needs before it starts the adapter: the user's `claude`, new
 * enough, and the shared copy at the pinned version, installed now when it is
 * missing or another version.
 */
export async function prepareClaudeAgent(
  options: PrepareClaudeAgentOptions,
): Promise<PreparedClaudeAgent> {
  const claude = checkClaudeVersion(await findClaude(options.env));
  if (!claude.ok) return claude;
  const dir = options.dir ?? claudeAgentDir(options.env);
  const resolveFrom = (): ClaudeAgentCommand =>
    resolveClaudeAgentCommand({
      dir,
      ...(options.execPath !== undefined && { execPath: options.execPath }),
      ...(options.runtimeIsNode !== undefined && { runtimeIsNode: options.runtimeIsNode }),
    });
  let resolved = resolveFrom();
  const runsShared = options.runtimeIsNode ?? process.versions.bun === undefined;
  const install =
    options.install === undefined
      ? (target: string) => installClaudeAgent({ dir: target, env: options.env })
      : options.install;
  const current = resolved.source === "shared" && resolved.version === CLAUDE_AGENT_VERSION;
  if (runsShared && !current && install !== null) {
    options.note?.(INSTALLING_NOTICE);
    const installed = await install(dir);
    resolved = resolveFrom();
    // A failed install leaves an older shared copy, or the PATH's adapter, to run.
    if (
      !installed.ok &&
      resolved.source === "path" &&
      onPath(CLAUDE_AGENT_BIN, options.env) === null
    ) {
      return installed;
    }
  }
  return {
    ok: true,
    launch: {
      command: resolved.command,
      args: resolved.args,
      env: claudeAgentEnv(options.env, claude.path),
    },
    resolved,
    claude: { path: claude.path, version: claude.version },
  };
}

/** How a chat names this agent, and the fix, when it doesn't start. */
export const CLAUDE_AGENT_START_HELP = {
  agent: "Claude Code's chat agent",
  install: CLAUDE_AGENT_FIX,
  signedOut:
    "Claude Code isn't logged in. Run claude in a terminal and log in, then send your message again.",
} as const;

/** How far the agent got: the doctor's check (#933). */
export type ClaudeAgentAnswer =
  | { readonly kind: "ready"; readonly agent: string | null }
  | { readonly kind: "session_refused"; readonly agent: string | null; readonly message: string }
  | { readonly kind: "not_started"; readonly exit: AgentExit; readonly stderr: string | null }
  | { readonly kind: "silent"; readonly afterMs: number; readonly step: "initialize" | "session" };

const initializeAnswerSchema = z.object({
  id: z.literal(0),
  result: z.looseObject({
    agentInfo: z.looseObject({ name: z.string(), version: z.string() }).optional(),
  }),
});

const sessionAnswerSchema = z.union([
  z.object({ id: z.literal(1), result: z.looseObject({ sessionId: z.string() }) }),
  z.object({
    id: z.literal(1),
    error: z.looseObject({ message: z.string(), data: z.unknown().optional() }),
  }),
]);

function refusal(error: { message: string; data?: unknown }): string {
  const data = error.data;
  if (data !== null && typeof data === "object" && "details" in data) {
    const details = (data as { details: unknown }).details;
    if (typeof details === "string" && details.length > 0) return details;
  }
  return error.message;
}

/**
 * Starts the agent, sends ACP `initialize` and then `session/new`, and stops
 * it once the session answers. `initialize` passes even without a usable
 * `claude`; `session/new` starts it. Nothing is sent to Claude.
 */
export function probeClaudeAgent(
  launch: AgentLaunch,
  options: { readonly cwd: string; readonly timeoutMs?: number },
): Promise<ClaudeAgentAnswer> {
  const timeoutMs = options.timeoutMs ?? 15_000;
  return new Promise((settle) => {
    // Its own process group: session/new starts `claude`, which goes with it.
    const child = spawn(launch.command, [...launch.args], {
      cwd: options.cwd,
      env: launch.env,
      stdio: ["pipe", "pipe", "pipe"],
      detached: true,
    });
    let stdout = "";
    let stderr = "";
    let done = false;
    let agent: string | null = null;
    let step: "initialize" | "session" = "initialize";
    const send = (message: object): void => {
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
    };
    const finish = (answer: ClaudeAgentAnswer): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (child.pid !== undefined) {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {
          // The group is gone already.
        }
      }
      settle(answer);
    };
    const timer = setTimeout(() => finish({ kind: "silent", afterMs: timeoutMs, step }), timeoutMs);
    child.stdin.on("error", () => {});
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderr = (stderr + chunk).slice(-2000);
    });
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
      for (let at = stdout.indexOf("\n"); at >= 0; at = stdout.indexOf("\n")) {
        const line = stdout.slice(0, at);
        stdout = stdout.slice(at + 1);
        let parsed: unknown;
        try {
          parsed = JSON.parse(line);
        } catch {
          continue;
        }
        const initialized = initializeAnswerSchema.safeParse(parsed);
        if (initialized.success && step === "initialize") {
          const info = initialized.data.result.agentInfo;
          agent = info ? `${info.name} ${info.version}` : null;
          step = "session";
          send({ id: 1, method: "session/new", params: { cwd: options.cwd, mcpServers: [] } });
          continue;
        }
        const session = sessionAnswerSchema.safeParse(parsed);
        if (session.success && step === "session") {
          finish(
            "result" in session.data
              ? { kind: "ready", agent }
              : { kind: "session_refused", agent, message: refusal(session.data.error) },
          );
        }
      }
    });
    child.once("error", (error) => {
      if (child.pid === undefined) {
        finish({
          kind: "not_started",
          exit: { kind: "spawn_failed", message: error.message },
          stderr: null,
        });
      }
    });
    child.once("exit", (code, signal) => {
      const tail = stderr.trim().split("\n").at(-1) ?? "";
      finish({ kind: "not_started", exit: { kind: "exited", code, signal }, stderr: tail || null });
    });
    send({
      id: 0,
      method: "initialize",
      params: {
        protocolVersion: ACP_PROTOCOL_VERSION,
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
        },
      },
    });
  });
}
