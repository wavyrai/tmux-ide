import { requireSupportedTmuxVersion } from "./lib/tmux-version.ts";
import { resolveTmuxExecutable } from "./lib/tmux-client-execution.ts";
import { TMUX_SOCKET_PATH_ENV } from "./lib/runtime-namespace.ts";
import { execSync, execFileSync } from "node:child_process";
import { accessSync, constants, existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, resolve, dirname, join } from "node:path";
import { resolveBundledTmux, validateBundledTmux } from "./lib/bundled-tmux.ts";
import { readSnapshot, snapshotIsRestorePoint } from "./tui/chrome/snapshot.ts";
import { isListableSession } from "./tui/team/sessions.ts";
import { nativeCommands, type NativeAnswer, type TmuxProbe } from "./lib/tmux-server-features.ts";
import { fileURLToPath } from "node:url";
import { getCurrentVersion, getUpdateStatus } from "./lib/update-check.ts";
import { installedSkillVersion } from "./lib/skill-sync.ts";
import { discoverAgents, presentAgents, type DiscoveredAgent } from "./lib/agent-discovery.ts";
import { findCompiledTui, hasDevelopmentTuiSource, isBunAvailable } from "./tui/compiled.ts";
import { claudeSettingsPath } from "./tui/integrations/claude.ts";
import { readNotificationPrefs, resolveNativeMacosNotifierPath } from "./tui/chrome/notify.ts";
import { resolveConfig } from "./lib/resolved-config.ts";
import { MINIMUM_NODE_MAJOR, isSupportedNodeVersion } from "./lib/node-requirement.ts";
import {
  CLAUDE_AGENT_FIX,
  CLAUDE_AGENT_START_HELP,
  CLAUDE_AGENT_VERSION,
  checkClaudeVersion,
  claudeAgentDir,
  claudeAgentEnv,
  findClaude,
  installClaudeAgent,
  probeClaudeAgent,
  resolveClaudeAgentCommand,
  type ClaudeAgentAnswer,
  type ClaudeAgentCommand,
  type ClaudeCheck,
  type InstallResult,
} from "./chat/claude-agent-command.ts";
import { startFailureText } from "./chat/chat-session.ts";
import { agentEnvironment } from "./chat/agent-env.ts";
import type { AgentLaunch } from "./chat/agent-process.ts";
import { probeClaudeLogin, type LoginReport } from "./chat/claude-login.ts";
import {
  collectDaemonProvenanceReport,
  type DaemonProvenanceReport,
} from "./lib/daemon-provenance.ts";

interface CheckResult {
  label: string;
  pass: boolean;
  detail: string;
  optional: boolean;
}

/**
 * PURE — the "agent integrations" doctor rows, one per DISCOVERED agent (absent
 * agents produce nothing — no noise). All rows are optional (informational, they
 * never fail the overall check):
 *   - `claude` + integration installed → a passing ✓ "integration installed ✓".
 *   - `claude` on PATH but NOT installed → a ○ hint pointing at the installer.
 *   - any other agent on PATH → a passing ✓ noting screen-manifest detection is
 *     active but there's no lifecycle integration yet.
 */
export function agentIntegrationRows(agents: DiscoveredAgent[]): CheckResult[] {
  return presentAgents(agents).map((agent) => {
    const label = `agent: ${agent.id}`;
    if (agent.integration) {
      // What installing actually buys, honestly per mechanism: claude's hooks
      // give ground-truth status (and record resume ids); opencode's plugin
      // records resume ids only.
      const benefit =
        agent.capture === "hooks"
          ? "for ground-truth status"
          : "to record session ids for restore --resume-agents";
      return agent.installed
        ? { label, pass: true, detail: "integration installed ✓", optional: true }
        : {
            label,
            pass: false,
            detail: `found on PATH — run \`tmux-ide integration install ${agent.id}\` ${benefit}`,
            optional: true,
          };
    }
    return {
      label,
      pass: true,
      detail: "found — screen-manifest detection active (no lifecycle integration yet)",
      optional: true,
    };
  });
}

/**
 * PURE — the Claude Code row (#933): chat runs the user's own `claude`, and
 * the adapter needs a recent one. Optional: chat is a preview.
 */
export function claudeCodeRow(check: ClaudeCheck): CheckResult {
  const label = "Claude Code for chat";
  return check.ok
    ? { label, pass: true, detail: `${check.path} ${check.version}`, optional: true }
    : { label, pass: false, detail: check.reason, optional: true };
}

/**
 * PURE — the chat agent row (#933): which adapter a chat runs, and how far it
 * got: `session/new` answered, or why not. `answer` is null when there is no
 * usable `claude` to check it with; `install` is what --fix did.
 */
export function chatAgentRow(
  resolved: ClaudeAgentCommand,
  answer: ClaudeAgentAnswer | null,
  install: InstallResult | null = null,
): CheckResult {
  const label = "chat agent (Claude Code)";
  const fail = (detail: string): CheckResult => ({ label, pass: false, detail, optional: true });
  if (install !== null && !install.ok) return fail(install.reason);
  const which =
    resolved.source === "shared"
      ? `claude-agent-acp ${resolved.version} (${resolved.dir})`
      : "claude-agent-acp from the PATH";
  const stale =
    resolved.source === "shared" && resolved.version !== CLAUDE_AGENT_VERSION
      ? `; ${CLAUDE_AGENT_FIX} installs ${CLAUDE_AGENT_VERSION}`
      : "";
  if (answer === null) return fail(`${which} — not checked: chat needs Claude Code first${stale}`);
  switch (answer.kind) {
    case "ready":
      return {
        label,
        pass: true,
        detail: `${which} — starts a session${stale}`,
        optional: true,
      };
    case "session_refused":
      return fail(`${which} — started, but refused a session: ${answer.message}${stale}`);
    case "silent":
      return fail(
        `${which} — didn't answer ${answer.step === "initialize" ? "initialize" : "session/new"} in ${Math.round(answer.afterMs / 1000)} s${stale}`,
      );
    case "not_started": {
      const failure = startFailureText(CLAUDE_AGENT_START_HELP, answer.exit);
      return fail(answer.stderr ? `${failure} It said: ${answer.stderr}` : failure);
    }
  }
}

/**
 * PURE — the Claude login row: chats use the login of the user's own
 * `claude`. Optional: chat is a preview.
 */
export function claudeLoginRow(report: LoginReport): CheckResult {
  const label = "Claude login for chat";
  switch (report.kind) {
    case "signed_out":
      return {
        label,
        pass: false,
        detail: "signed out — run claude and log in, then start a new chat",
        optional: true,
      };
    case "unknown":
      return {
        label,
        pass: false,
        detail: `${report.reason} — chats need Claude Code installed and logged in`,
        optional: true,
      };
    default:
      return { label, pass: true, detail: report.label, optional: true };
  }
}

export interface ChatAgentRowsOptions {
  /** Install or update the shared copy first. */
  readonly fix: boolean;
  /** The agent environment (`agentEnvironment`). */
  readonly env: NodeJS.ProcessEnv;
  readonly dir?: string;
  readonly install?: (dir: string) => Promise<InstallResult>;
  readonly probe?: (launch: AgentLaunch) => Promise<ClaudeAgentAnswer>;
  readonly probeLogin?: (env: NodeJS.ProcessEnv) => Promise<LoginReport>;
}

/**
 * The chat rows: the user's `claude`, the adapter (installed first with
 * `fix` when it is missing or another version), and the login. The probe
 * runs the adapter as a chat would: with CLAUDE_CODE_EXECUTABLE set.
 */
export async function chatAgentRows(options: ChatAgentRowsOptions): Promise<CheckResult[]> {
  const { env } = options;
  const dir = options.dir ?? claudeAgentDir(env);
  const install = options.install ?? ((target: string) => installClaudeAgent({ dir: target, env }));
  const probe =
    options.probe ?? ((launch: AgentLaunch) => probeClaudeAgent(launch, { cwd: tmpdir() }));
  const before = resolveClaudeAgentCommand({ dir });
  const current = before.source === "shared" && before.version === CLAUDE_AGENT_VERSION;
  const installed = options.fix && !current ? await install(dir) : null;
  const claude = checkClaudeVersion(await findClaude(env));
  const resolved = resolveClaudeAgentCommand({ dir });
  const [answer, login] = await Promise.all([
    claude.ok
      ? probe({
          command: resolved.command,
          args: resolved.args,
          env: claudeAgentEnv(env, claude.path),
        })
      : Promise.resolve(null),
    (options.probeLogin ?? ((loginEnv) => probeClaudeLogin({ env: loginEnv })))(env),
  ]);
  return [claudeCodeRow(claude), chatAgentRow(resolved, answer, installed), claudeLoginRow(login)];
}

/**
 * PURE — the "Claude hooks target writable" row from observed facts. Both
 * `integration install claude` and the npm postinstall write the settings
 * file; surface a permissions problem BEFORE an install fails halfway.
 * Optional: a machine without Claude Code shouldn't fail doctor over this.
 */
export function hooksTargetRow(facts: {
  settingsPath: string;
  fileExists: boolean;
  writable: boolean;
}): CheckResult {
  const label = "Claude hooks target writable";
  if (facts.writable) {
    return {
      label,
      pass: true,
      detail: facts.fileExists ? facts.settingsPath : `${facts.settingsPath} (will be created)`,
      optional: true,
    };
  }
  return {
    label,
    pass: false,
    detail: `cannot write ${facts.settingsPath} — fix its permissions (chown/chmod), or point TMUX_IDE_CLAUDE_SETTINGS at a writable path`,
    optional: true,
  };
}

/**
 * PURE — native notifier health, shown only when macOS notifications are ON.
 * Release packages always include the helper; absence means an incomplete or
 * old installation, which can still fall back to the unbranded AppleScript path.
 * Optional — informational, never fails doctor.
 */
export function notifierRow(present: boolean): CheckResult {
  const label = "native macOS notifications";
  if (present) {
    return {
      label,
      pass: true,
      detail: "bundled — branded banners and click-to-jump are ready",
      optional: true,
    };
  }
  return {
    label,
    pass: false,
    detail:
      "native helper missing — reinstall tmux-ide; unbranded AppleScript banners remain available",
    optional: true,
  };
}

/**
 * PURE — the "canonical daemon" row from a provenance report. Optional: a
 * machine without a running daemon is healthy; the row exists so triage sees
 * identity, supervisor and the real log destination without a second command.
 */
export function daemonProvenanceRow(report: DaemonProvenanceReport): CheckResult {
  const label = "canonical daemon";
  const historical = report.logFiles.filter((f) => f.status === "historical").length;
  const suffix = historical
    ? ` — ${historical} historical log file${historical === 1 ? "" : "s"} (see \`tmux-ide daemon info\`)`
    : "";
  const d = report.daemon;
  switch (report.status) {
    case "running":
      return {
        label,
        pass: true,
        detail:
          `running v${d!.productVersion} pid ${d!.pid} (${d!.supervisor ?? "unknown supervisor"}) · ` +
          `logs → ${d!.logDestination}${suffix}`,
        optional: true,
      };
    case "stale-record":
      return {
        label,
        pass: false,
        detail: `record names pid ${d!.pid} (v${d!.productVersion}) but it is not running${suffix}`,
        optional: true,
      };
    case "record-invalid":
      return {
        label,
        pass: false,
        detail: `record invalid (${report.record.status === "invalid" ? report.record.reason : "unknown"})${suffix}`,
        optional: true,
      };
    default:
      return {
        label,
        pass: true,
        detail:
          report.record.status === "reserved"
            ? `not running (reserved for supervisor ${report.record.supervisionId})${suffix}`
            : `not running${suffix}`,
        optional: true,
      };
  }
}

function check(
  label: string,
  fn: () => string,
  { optional = false }: { optional?: boolean } = {},
): CheckResult {
  try {
    const result = fn();
    return { label, pass: true, detail: result, optional };
  } catch (e) {
    return { label, pass: false, detail: (e as Error).message, optional };
  }
}

/** Reads the server a session would use. With none running, a throwaway private
 * server shows what the resolved binary would start. */
export function tmuxFeaturesRow(probeServer: TmuxProbe, probeBinary: TmuxProbe): CheckResult {
  let answer = nativeCommands(probeServer);
  const running = answer !== "no-server";
  if (!running) answer = nativeCommands(probeBinary);
  // Only a running server can be moved; the command restarts it and restores its sessions.
  const upgrade = running
    ? "; run `tmux-ide servers upgrade` to move it to tmux-ide's own tmux"
    : "";
  const details: Record<NativeAnswer, string> = {
    full: "bundled tmux: full features",
    stock: `stock tmux: reduced features (tab positions in saved output are reconstructed)${upgrade}`,
    older: `older tmux-ide tmux: reduced features${upgrade}`,
    partial: "this tmux has only some tmux-ide commands: no pane dividers",
    "no-server": "could not read the tmux server's features",
    unknown: "could not read the tmux server's features",
  };
  return {
    label: "tmux features",
    pass: answer === "full" || answer === "stock" || answer === "older",
    detail: details[answer],
    optional: true,
  };
}

/**
 * PURE — what a plain `tmux` typed in a shell runs. Informational: when it is
 * not tmux-ide's own tmux and it starts the server, features drop (#766).
 */
export function plainTmuxRow(pathTmux: string | null, bundled: string | null): CheckResult {
  const label = "plain `tmux` in your shell";
  if (!pathTmux)
    return {
      label,
      pass: true,
      detail: "not on PATH (tmux-ide uses its own tmux)",
      optional: true,
    };
  if (bundled && pathTmux === bundled)
    return { label, pass: true, detail: `tmux-ide's own tmux (${pathTmux})`, optional: true };
  return {
    label,
    pass: true,
    detail: `${pathTmux}; if it starts the server, features drop (see docs: tmux upgrade)`,
    optional: true,
  };
}

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * PURE — is the crash snapshot fresh enough to restore from? It fails when it
 * is missing a live session, or is over a day old while sessions run. The
 * chrome updater writes it while a session is adopted; otherwise the background
 * service does, for its default server (lib/daemon-crash-snapshot.ts).
 */
export function snapshotRow(
  snapshot: { savedAt: string; sessions: readonly { name: string }[] } | null,
  liveSessions: readonly string[] | null,
  nowMs: number,
  /** When the running tmux server started, if known. */
  serverStartMs: number | null = null,
): CheckResult {
  const label = "crash snapshot (restore)";
  const hint =
    "The background service writes it within a minute while it runs; without the service, `tmux-ide adopt --all` starts a writer";
  if (!snapshot) {
    return liveSessions?.length
      ? { label, pass: false, detail: `none yet. ${hint}`, optional: true }
      : { label, pass: true, detail: "none yet (no sessions running)", optional: true };
  }
  const ageMs = nowMs - Date.parse(snapshot.savedAt);
  const age =
    ageMs >= DAY_MS
      ? `${Math.floor(ageMs / DAY_MS)} days old`
      : `${Math.max(0, Math.round(ageMs / 60_000))} min old`;
  if (
    liveSessions &&
    serverStartMs !== null &&
    snapshotIsRestorePoint(snapshot, { serverStartMs, sessions: liveSessions })
  ) {
    // No writer replaces this file: it is the only record of the server that died.
    const gone = snapshot.sessions
      .map((session) => session.name)
      .filter((name) => !liveSessions.includes(name));
    return {
      label,
      pass: false,
      detail: `restore point kept: saved ${age}, before this tmux server started; ${gone.length} of its sessions ${gone.length === 1 ? "is" : "are"} not running (${gone.slice(0, 5).join(", ")}${gone.length > 5 ? ", …" : ""}). \`tmux-ide restore\` brings them back; delete snapshot.json to let a new snapshot replace it`,
      optional: true,
    };
  }
  const saved = new Set(snapshot.sessions.map((session) => session.name));
  const missing = (liveSessions ?? []).filter((name) => !saved.has(name));
  if (missing.length)
    return {
      label,
      pass: false,
      detail: `${age}; misses ${missing.length} running session${missing.length === 1 ? "" : "s"} (${missing.slice(0, 5).join(", ")}${missing.length > 5 ? ", …" : ""}). ${hint}`,
      optional: true,
    };
  return { label, pass: true, detail: `${age}, covers every running session`, optional: true };
}

function firstOnPath(name: string): string | null {
  for (const directory of (process.env.PATH ?? "").split(delimiter)) {
    if (!directory) continue;
    const candidate = join(directory, name);
    try {
      accessSync(candidate, constants.X_OK);
      return realpathSync(candidate);
    } catch {
      // Try the next PATH entry.
    }
  }
  return null;
}

function safeBundledTmux(): string | null {
  try {
    const bundled = resolveBundledTmux();
    return bundled ? realpathSync(bundled) : null;
  } catch {
    return null;
  }
}

/**
 * The daemon trusts a check that passed as long as the files look the same;
 * this reads every one. Null when this install has no tmux of its own.
 */
export function bundledTmuxFilesRow(anchors?: readonly string[]): CheckResult | null {
  const label = "tmux-ide's own tmux is intact";
  try {
    const executable = resolveBundledTmux(anchors, undefined, validateBundledTmux);
    return executable ? { label, pass: true, detail: executable, optional: false } : null;
  } catch (error) {
    const detail = `damaged (${(error as Error).message}); reinstall tmux-ide`;
    return { label, pass: false, detail, optional: false };
  }
}

/** The `-S`/`-L` arguments that name the server doctor reads. */
function doctorTmuxServer(): string[] {
  const socketPath = process.env[TMUX_SOCKET_PATH_ENV];
  const socketName = process.env.TMUX_IDE_TMUX_SOCKET_NAME;
  return socketPath ? ["-S", socketPath] : socketName ? ["-L", socketName] : [];
}

/** `#{start_time}` of the server doctor reads, or null when it cannot be asked. */
function liveServerStartMs(): number | null {
  try {
    const server = doctorTmuxServer();
    const seconds = Number(
      execFileSync(resolveTmuxExecutable(), [...server, "display-message", "-p", "#{start_time}"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 3000,
      }).trim(),
    );
    return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : null;
  } catch {
    return null;
  }
}

/** The sessions the snapshot should hold, on the server doctor reads; null when unreadable. */
function liveListableSessions(): string[] | null {
  try {
    const server = doctorTmuxServer();
    return execFileSync(
      resolveTmuxExecutable(),
      [...server, "list-sessions", "-F", "#{session_name}"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 3000 },
    )
      .split("\n")
      .filter((name) => name && isListableSession(name));
  } catch (error) {
    const text = String((error as { stderr?: unknown }).stderr ?? "");
    return /no server running|error connecting/u.test(text) ? [] : null;
  }
}

function runTmuxFeatureProbes(executable: string): CheckResult {
  const run =
    (prefix: readonly string[]): TmuxProbe =>
    (args) =>
      execFileSync(executable, [...prefix, ...args], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 3000,
      });
  const socketPath = process.env[TMUX_SOCKET_PATH_ENV];
  const socketName = process.env.TMUX_IDE_TMUX_SOCKET_NAME;
  const server = socketPath ? ["-S", socketPath] : socketName ? ["-L", socketName] : [];
  const cleanups: (() => void)[] = [];
  const probeBinary: TmuxProbe = (() => {
    let scratch: { dir: string; prefix: readonly string[] } | null = null;
    return (args) => {
      scratch ??= (() => {
        const dir = mkdtempSync(join(tmpdir(), "tmi-doctor-"));
        const prefix = ["-S", join(dir, "s"), "-f", "/dev/null"];
        cleanups.push(() => {
          try {
            run(prefix)(["kill-server"]);
          } catch {
            // The server is already gone.
          }
          rmSync(dir, { recursive: true, force: true });
        });
        run(prefix)(["new-session", "-d", "-s", "probe"]);
        return { dir, prefix };
      })();
      return run(scratch.prefix)(args);
    };
  })();
  try {
    return tmuxFeaturesRow(run(server), probeBinary);
  } finally {
    for (const cleanup of cleanups) cleanup();
  }
}

/**
 * PURE — which tmux server the daemon uses, and whether this shell's `tmux`
 * means the same one.
 *
 * A daemon started outside tmux (launchd, systemd, `--headless` from a plain
 * shell) addresses the socket named "default" and gives its tmux clients a
 * scrubbed environment, so it always looks in /tmp/tmux-<uid>/ and ignores
 * TMUX_TMPDIR. A shell that exports TMUX_TMPDIR, or sits in a tmux started
 * with -S or -L, is then on a server that daemon cannot see. The explicit
 * TMUX_IDE_TMUX_SOCKET_PATH / TMUX_IDE_TMUX_SOCKET_NAME settings apply to both.
 */
export function tmuxServerSocketRow(environment: NodeJS.ProcessEnv, uid: number): CheckResult {
  const defaultDirectory = join("/tmp", `tmux-${String(uid)}`);
  const explicitPath = environment[TMUX_SOCKET_PATH_ENV];
  const explicitName = environment.TMUX_IDE_TMUX_SOCKET_NAME;
  const daemonSocket = explicitPath
    ? explicitPath
    : join(defaultDirectory, explicitName ? explicitName : "default");
  const insideTmux = /^(.*),[0-9]+,[0-9]+$/u.exec(environment.TMUX ?? "")?.[1];
  const shellSocket =
    insideTmux ?? join(environment.TMUX_TMPDIR || "/tmp", `tmux-${String(uid)}`, "default");
  const same = (left: string, right: string): boolean =>
    left.replace(/^\/private\/tmp\//u, "/tmp/") === right.replace(/^\/private\/tmp\//u, "/tmp/");
  if (explicitPath || explicitName || same(shellSocket, daemonSocket))
    return {
      label: "tmux server",
      pass: true,
      detail: `the daemon uses ${daemonSocket}${explicitPath || explicitName ? " (set explicitly)" : ""}`,
      optional: true,
    };
  const why = insideTmux
    ? "this shell is inside a tmux on another socket"
    : "TMUX_TMPDIR is set, and the daemon ignores it";
  return {
    label: "tmux server",
    pass: false,
    detail:
      `this shell's tmux uses ${shellSocket}, a background daemon uses ${daemonSocket} (${why}): ` +
      `it will not see this shell's sessions. Set ${TMUX_SOCKET_PATH_ENV}=${shellSocket} in the daemon's environment` +
      (insideTmux ? "" : ", or unset TMUX_TMPDIR"),
    optional: true,
  };
}

export function nodeVersionRow(version: string): CheckResult {
  const pass = isSupportedNodeVersion(version);
  return {
    label: `Node.js ≥ ${MINIMUM_NODE_MAJOR}`,
    pass,
    detail: pass ? `v${version}` : `Node ${version} (need ≥ ${MINIMUM_NODE_MAJOR})`,
    optional: false,
  };
}

export async function workspaceConfigRow(projectDir: string): Promise<CheckResult> {
  try {
    const config = await resolveConfig(projectDir);
    return {
      label: "workspace config",
      pass: true,
      detail:
        config.kind === "none"
          ? "absent (optional; configless mode)"
          : config.kind === "legacy"
            ? "legacy ide.yml compatibility"
            : "found",
      optional: false,
    };
  } catch (error) {
    return {
      label: "workspace config",
      pass: false,
      detail: (error as Error).message,
      optional: false,
    };
  }
}

export async function doctor({
  json,
  agents,
  fix,
}: {
  json?: boolean;
  /** Only the agent checks: Claude Code, the chat agent, the login and the integrations. */
  agents?: boolean;
  /** With `agents`: install the chat agent's shared copy when it is missing or out of date. */
  fix?: boolean;
} = {}): Promise<void> {
  const checks: CheckResult[] = [];
  if (agents) {
    checks.push(
      ...(await chatAgentRows({ fix: fix === true, env: agentEnvironment(process.env) })),
      ...agentIntegrationRows(discoverAgents()),
    );
    report(checks, json);
    return;
  }

  checks.push(
    check("tmux version ≥ 3.7", () => {
      const executable = resolveTmuxExecutable();
      const version = execFileSync(executable, ["-V"], { encoding: "utf8", timeout: 3000 }).trim();
      requireSupportedTmuxVersion(version);
      return `${version} (${executable})`;
    }),
  );

  try {
    checks.push(runTmuxFeatureProbes(resolveTmuxExecutable()));
  } catch {
    // The tmux version row above already reports a missing executable.
  }
  const bundledRow = bundledTmuxFilesRow();
  if (bundledRow) checks.push(bundledRow);
  checks.push(plainTmuxRow(firstOnPath("tmux"), safeBundledTmux()));
  checks.push(snapshotRow(readSnapshot(), liveListableSessions(), Date.now(), liveServerStartMs()));

  checks.push(nodeVersionRow(process.versions.node));

  checks.push(
    check(
      "256-color terminal",
      () => {
        const term = process.env.TERM ?? "";
        if (
          !term.includes("256color") &&
          !term.includes("ghostty") &&
          !term.includes("kitty") &&
          term !== "tmux-256color"
        ) {
          throw new Error(`$TERM is "${term}"`);
        }
        return term;
      },
      { optional: true },
    ),
  );

  checks.push(await workspaceConfigRow(resolve(".")));

  checks.push(
    check(
      "TUI surfaces (cockpit / widgets)",
      () => {
        // The OpenTUI/Solid surfaces run either from a dev checkout (bun + the
        // `.tsx` sources) or, when installed, from the compiled `tmux-ide-tui`
        // binary. Report which path is live so a "nothing renders" install is
        // diagnosable instead of silent. Mirrors resolveTuiLaunch's order.
        const here = dirname(fileURLToPath(import.meta.url));
        const checkoutEntry = [
          resolve(here, "../packages/daemon/src/tui/team/index.tsx"),
          resolve(here, "tui/team/index.tsx"),
        ].find(existsSync);
        const binary = findCompiledTui();
        if (checkoutEntry && hasDevelopmentTuiSource(checkoutEntry) && isBunAvailable()) {
          return "dev checkout (bun)";
        }
        if (binary) return `compiled binary (${binary})`;
        throw new Error(
          "no dev checkout+bun and no compiled binary — build one with `pnpm build:tui` or install a release that ships it",
        );
      },
      { optional: true },
    ),
  );

  checks.push(
    check(
      "Claude Code agent teams",
      () => {
        if (process.env.CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS !== "1") {
          throw new Error("not set (enable with CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS=1)");
        }
        return "enabled";
      },
      { optional: true },
    ),
  );

  // Optional tunnel CLIs: probe quietly (a missing binary must not leak
  // "command not found" stderr into doctor's own output) and fail with a
  // plain hint rather than execSync's raw error.
  const tunnelCli = (label: string, cmd: string): CheckResult =>
    check(
      label,
      () => {
        try {
          return execSync(cmd, { encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] })
            .trim()
            .split("\n")[0]!;
        } catch {
          throw new Error("not found (optional — used for remote access tunnels)");
        }
      },
      { optional: true },
    );
  checks.push(tunnelCli("tailscale CLI", "tailscale version"));
  checks.push(tunnelCli("ngrok CLI", "ngrok version"));
  checks.push(tunnelCli("cloudflared CLI", "cloudflared --version"));

  checks.push(
    (() => {
      // Claude hooks target: the settings file `integration install claude`
      // (and the npm postinstall) will write. Writability of the file itself
      // when it exists, else of its nearest existing ancestor directory.
      const settingsPath = claudeSettingsPath();
      const fileExists = existsSync(settingsPath);
      let probe = fileExists ? settingsPath : dirname(settingsPath);
      while (!existsSync(probe)) {
        const parent = dirname(probe);
        if (parent === probe) break;
        probe = parent;
      }
      let writable = false;
      try {
        accessSync(probe, constants.W_OK);
        writable = true;
      } catch {
        // leave writable=false — the row explains the fix
      }
      return hooksTargetRow({ settingsPath, fileExists, writable });
    })(),
  );

  checks.push(
    check(
      "tmux-ide up to date",
      () => {
        const current = getCurrentVersion();
        const { latest, updateAvailable } = getUpdateStatus({ currentVersion: current });
        if (updateAvailable) {
          throw new Error(`v${current} — v${latest} available (run \`tmux-ide update\`)`);
        }
        return latest ? `v${current} (latest)` : `v${current} (latest unknown)`;
      },
      { optional: true },
    ),
  );

  checks.push(
    check(
      "Claude Code skill",
      () => {
        // The managed skill copy under ~/.claude/skills/tmux-ide should track the
        // CLI version. Stale/missing → point at the one-command fix; installs and
        // `tmux-ide update` refresh it automatically, so this is only a nudge.
        const installed = installedSkillVersion();
        const current = getCurrentVersion();
        if (installed === null) {
          throw new Error("not installed — run `tmux-ide skill-sync`");
        }
        if (installed !== current) {
          throw new Error(`v${installed} (CLI v${current}) — run \`tmux-ide skill-sync\``);
        }
        return `in sync (v${installed})`;
      },
      { optional: true },
    ),
  );

  checks.push(tmuxServerSocketRow(process.env, process.getuid?.() ?? 0));

  // Canonical daemon identity + log provenance (credential-free), so a triage
  // never chases a stale, manually redirected log file.
  checks.push(
    (() => {
      try {
        return daemonProvenanceRow(collectDaemonProvenanceReport());
      } catch (e) {
        return {
          label: "canonical daemon",
          pass: false,
          detail: `provenance unavailable: ${(e as Error).message}`,
          optional: true,
        };
      }
    })(),
  );

  // Native branded sender: only when the macOS channel is actually on.
  if (process.platform === "darwin" && readNotificationPrefs().macos) {
    checks.push(notifierRow(resolveNativeMacosNotifierPath() !== null));
  }

  checks.push(...(await chatAgentRows({ fix: false, env: agentEnvironment(process.env) })));

  // Agent integrations: one row per agent discovered on PATH (absent → no row).
  checks.push(...agentIntegrationRows(discoverAgents()));

  report(checks, json);
}

function report(checks: CheckResult[], json: boolean | undefined): void {
  const allPass = checks.every((c) => c.pass || c.optional);

  if (json) {
    console.log(JSON.stringify({ ok: allPass, checks }, null, 2));
    return;
  }

  for (const c of checks) {
    const icon = c.pass ? "✓" : c.optional ? "○" : "✗";
    const color = c.pass ? "\x1b[32m" : c.optional ? "\x1b[33m" : "\x1b[31m";
    console.log(`${color}${icon}\x1b[0m ${c.label} — ${c.detail}`);
  }

  if (!allPass) process.exitCode = 1;
}
