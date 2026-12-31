// No shebang in source. The published bin is the compiled `bin/cli.js`
// (see scripts/build-cli.mjs) which adds `#!/usr/bin/env node` via the
// esbuild banner. Dev iteration uses `bun bin/cli.ts` directly, which
// doesn't need a shebang.
// First, so an unsupported Node.js stops with a clear message (Node 24+).
import "../packages/daemon/src/lib/require-supported-node.ts";
import { parseArgs } from "node:util";
import { resolve, dirname, join } from "node:path";
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import {
  askTmux,
  changeTmux,
  configureTmuxClientResolver,
  openTmux,
  quoted,
  readTmux,
  TmuxError,
  withTmuxLimit,
  type TmuxServer,
} from "../packages/tmux-bridge/src/index.ts";
import {
  insteadOfOrdinaryClient,
  resolveOrdinaryTmuxClient,
  newSession,
  onSurroundingTmux,
  surroundingTmuxServer,
} from "../packages/daemon/src/lib/tmux-client-execution.ts";

// Resolve only when an ordinary bridge command executes; help/version stay inert.
configureTmuxClientResolver(resolveOrdinaryTmuxClient, insteadOfOrdinaryClient);

// The plugin host process the daemon supervises (packages/daemon/src/plugins).
// Handled before anything else so it starts fast and prints nothing.
if (process.argv[2] === "__plugin-host") {
  await (await import("../packages/daemon/src/plugins/host/main.ts")).runPluginHost();
  // The host lives on its stdin; never fall through to the command dispatch.
  await new Promise<never>(() => {});
}

const __dirname = dirname(fileURLToPath(import.meta.url));
// The node-runnable CLI path that spawned TUI surfaces shell back to (the app's
// async fleet poll + `detect --write`). When we're the published `bin/cli.js`
// this file IS it; under dev (`bun bin/cli.ts`) it's the built sibling
// `bin/cli.js`. Forwarded to surfaces as TMUX_IDE_CLI so the COMPILED TUI binary
// — whose own `import.meta.url` is a virtual bunfs path with no real cli.js next
// to it — can still find the CLI to run its subprocesses.
const selfPath = fileURLToPath(import.meta.url);
const nodeCliPath = selfPath.endsWith(".js") ? selfPath : resolve(__dirname, "cli.js");
import { resolveEntry } from "../packages/daemon/src/tui/team/entry.ts";
import {
  ensureCompiledTuiRuntimeDir,
  ensureTuiLaunchAvailable,
  hasDevelopmentTuiSource,
  resolveTuiLaunch,
  findCompiledTui,
  isBunAvailable,
  openTuiLaunchEnvironment,
} from "../packages/daemon/src/tui/compiled.ts";
import { IdeError } from "../packages/daemon/src/lib/errors.ts";
import { printCommandError } from "../packages/daemon/src/lib/output.ts";
import { stateHome } from "../packages/daemon/src/lib/state-home.ts";
import { invocationDirectory } from "../packages/daemon/src/lib/invocation-directory.ts";
import {
  wantsHostedApp,
  hostedEnvVars,
  hostedCommandLine,
  hostExistsArgv,
  hostCreateArgv,
  hostSetupArgvs,
  hostAttachArgv,
  hostRootBindingsArgv,
  hostPutAwayBindingArgv,
  hostedPutAwayBindingState,
  HOSTED_ENV,
} from "../packages/daemon/src/tui/mirror/hosted.ts";

// Command implementations load only after dispatch; help/version and the daemon
// must not initialize unrelated workspace commands or their schema graphs.
const { positionals, values } = parseArgs({
  allowPositionals: true,
  strict: false,
  options: {
    json: { type: "boolean" },
    agents: { type: "boolean" },
    fix: { type: "boolean" },
    headless: { type: "boolean" },
    supervised: { type: "string" },
    yes: { type: "boolean" },
    "development-owner": { type: "boolean" },
    "development-capabilities": { type: "boolean" },
    daemon: { type: "boolean" },
    "if-running": { type: "boolean" },
    ssh: { type: "string", multiple: true },
    server: { type: "string" },
    "socket-name": { type: "string" },
    "session-name": { type: "string" },
    "socket-path": { type: "string" },
    row: { type: "string" },
    pane: { type: "string" },
    title: { type: "string" },
    command: { type: "string" },
    size: { type: "string" },
    split: { type: "string" },
    window: { type: "boolean" },
    write: { type: "boolean" },
    template: { type: "string" },
    name: { type: "string" },
    verbose: { type: "boolean", default: false },
    help: { type: "boolean", short: "h" },
    version: { type: "boolean", short: "v" },
    port: { type: "string" },
    // command-center: the bind host (loopback only)
    host: { type: "string" },
    // server: gone, but a script that still passes this flag gets the reason
    "allow-deprecated": { type: "boolean" },
    // setup command flags
    edit: { type: "boolean" },
    wizard: { type: "boolean" },
    // send command flags
    to: { type: "string" },
    "no-enter": { type: "boolean" },
    // wait command flags
    status: { type: "string" },
    timeout: { type: "string" },
    match: { type: "string" },
    // events command flag
    follow: { type: "boolean" },
    // force the team cockpit instead of launching a project
    team: { type: "boolean" },
    // adopt every live (non-internal) session at once
    all: { type: "boolean" },
    // restore: print the plan without touching tmux
    "dry-run": { type: "boolean" },
    // restore: replay recorded pane commands (off by default for safety)
    "run-commands": { type: "boolean" },
    // restore: revive agent conversations via `claude --resume <id>`
    "resume-agents": { type: "boolean" },
    // servers upgrade: keep agents ended, end agents mid-turn, the detached worker's state file
    "no-resume-agents": { type: "boolean" },
    "end-running-agents": { type: "boolean" },
    continue: { type: "string" },
    // statusline: the session whose bar is being rendered
    active: { type: "string" },
    // switcher: the tmux client the popup was invoked on (see `switcher` case)
    client: { type: "string" },
    // team --popup: run the home cockpit as a popup over a tmux client (M-h)
    popup: { type: "boolean" },
    // sidebar-toggle: the session whose nav column is toggled (see `sidebar-toggle`)
    session: { type: "string" },
    // menu: the click position (mouse binds forward #{mouse_x}/#{mouse_y}) so the
    // actions menu opens at the pointer instead of centered (see `menu` case)
    x: { type: "string" },
    y: { type: "string" },
    // app: host the cockpit in the internal `_tmux-ide-app` session and attach
    // to it (M23.2) — `--detachable` is the primary name, `--hosted` the alias
    detachable: { type: "boolean" },
    hosted: { type: "boolean" },
    // worktree: base ref for a new branch, the worktree checkout dir override,
    // skip creating a session, and force-remove a dirty worktree (see `worktree`)
    from: { type: "string" },
    dir: { type: "string" },
    "no-session": { type: "boolean" },
    force: { type: "boolean" },
    // worktree: open a plain session, never the worktree's own layout (whose
    // commands come from that branch), and fail instead of falling back to
    // the current directory when --session cannot be resolved. The daemon's
    // ide.worktree passes both.
    plain: { type: "boolean" },
    "require-session": { type: "boolean" },
    // worktree: run git with hooks off (the daemon's ide.worktree passes it,
    // so no hook from the repository or from a branch runs for a plugin).
    "no-git-hooks": { type: "boolean" },
  },
});

const knownCommands = new Set([
  "daemon",
  "machines",
  "servers",
  "start",
  "init",
  "stop",
  "attach",
  "restart",
  "restore",
  "ls",
  "doctor",
  "remote-daemon-info",
  "status",
  "inspect",
  "validate",
  "detect",
  "migrate",
  "config",
  "setup",
  "send",
  "automation",
  "lua",
  "plugin",
  "action",
  "mcp",
  "settings",
  "team",
  "app",
  "open",
  "switcher",
  "wait",
  "events",
  "statusline",
  "adopt",
  "unadopt",
  "agent",
  "integration",
  "chrome-updater",
  "cheatsheet",
  "welcome",
  "menu",
  "show",
  "popup",
  "sidebar-toggle",
  "worktree",
  "update",
  "skill-sync",
  "widget",
  "web",
  "serve",
  "chat",
  "command-center",
  "server",
  "help",
]);

// --version / -v
if (values["development-capabilities"]) {
  console.log(
    JSON.stringify({
      version: 1,
      capabilities: ["managed-development-owner-v1", "container-suspension-v1"],
    }),
  );
  process.exit(0);
}

if (values.version) {
  const pkg = await import("../package.json");
  console.log(`tmux-ide v${pkg.version}`);
  process.exit(0);
}

if (values.verbose) {
  globalThis.__tmuxIdeVerbose = true;
}

const firstPositional = positionals[0];
const resolved = firstPositional;
const hasKnownCommand = resolved ? knownCommands.has(resolved) : false;
const command = hasKnownCommand ? resolved : "start";
const startTargetDir = hasKnownCommand ? positionals[1] : firstPositional;
const json = values.json ?? false;

const noColor = "NO_COLOR" in process.env;
const bold = (s: string) => (noColor ? s : `\x1b[1m${s}\x1b[22m`);
const cyan = (s: string) => (noColor ? s : `\x1b[36m${s}\x1b[39m`);
const dim = (s: string) => (noColor ? s : `\x1b[2m${s}\x1b[22m`);

if (
  values.help &&
  command !== "automation" &&
  command !== "lua" &&
  command !== "plugin" &&
  command !== "action"
) {
  if (
    command === "daemon" &&
    ["reserve-supervisor", "release-supervisor"].includes(positionals[1] ?? "")
  ) {
    const release = positionals[1] === "release-supervisor";
    console.log(`Usage: tmux-ide daemon ${release ? "release-supervisor <id> --yes" : "reserve-supervisor <id>"} [--json]

${release ? "Release the exact supervisor reservation after removing its service and stopping its owners." : "Reserve the current daemon namespace for an external supervisor after stopping its existing owner."}
IDs: 1–128 characters; start with a letter or digit, then letters, digits, periods, underscores or hyphens.
Inspect ownership: tmux-ide daemon info --json
Managed service setup: tmux-ide daemon service install <absolute-stable-launcher>`);
  } else if (command === "open") {
    console.log(`Usage: tmux-ide open [url|file.md] [--session NAME] [--pane %ID] [--split right|down] [--size 10..90] [--window] [--json]

Open terminal-browser in a new pane beside the current pane, or in a new window with --window.
Without a URL, open the browser's start page. URLs, localhost addresses and HTML files are accepted.
A .md or .markdown file opens in a reader pane: the Mac app shows it in its native reader, and other
clients see the terminal rendering of tmux-ide show. A missing Markdown file is an error.
Outside tmux, select a running session with --session. Native-capable browser builds connect to the GUI automatically; other viewers use Kitty.
Set TMUX_IDE_TERMINAL_BROWSER_BIN to an absolute launcher path to use a separate browser build.`);
  } else printHelp();
  process.exit(0);
}

function printHelp() {
  console.log(`${bold("tmux-ide")} — Terminal IDE powered by tmux

${bold("Usage:")}
  ${cyan("tmux-ide")}                    ${dim("Open the visual tmux app (workspace config is optional)")}
  ${cyan("tmux-ide start")} [path]       ${dim("Explicitly launch the declarative project layout")}
  ${cyan("tmux-ide --headless")}         ${dim("Run the canonical daemon in this foreground process")}
  ${cyan("tmux-ide <path>")}             ${dim("Open a configured workspace, or visually manage tmux from that folder")}
  ${cyan("tmux-ide setup")}              ${dim("Interactive TUI setup wizard")}
  ${cyan("tmux-ide setup --edit")}       ${dim("Open config tree editor")}
  ${cyan("tmux-ide settings")}           ${dim("Interactive TUI config manager")}
  ${cyan("tmux-ide init")} [--template]  ${dim("Scaffold .tmux-ide/workspace.yml (auto-detects stack)")}
  ${cyan("tmux-ide stop")}               ${dim("Kill the current IDE session")}
  ${cyan("tmux-ide daemon reserve-supervisor <id>")} ${dim("Reserve this namespace before installing a supervisor")}
  ${cyan("tmux-ide daemon service install <absolute-launcher>")} ${dim("Install an opt-in user service using a stable CLI launcher")}
  ${cyan("tmux-ide daemon service <status|restart|remove>")} ${dim("Manage the owned user service; remove requires --yes")}
  ${cyan("tmux-ide daemon release-supervisor <id> --yes")} ${dim("Release after removing the stopped service")}
  ${cyan("tmux-ide daemon restart")}     ${dim("Reset the daemon runtime; preserve its process and tmux sessions")}
  ${cyan("tmux-ide daemon info")} [--json] ${dim("Daemon identity, supervisor and actual log destination (credential-free)")}
  ${cyan("tmux-ide restart")}            ${dim("Stop and relaunch the IDE session")}
  ${cyan("tmux-ide restore")} [--from FILE] [--socket-path PATH|--socket-name NAME] [--dry-run] [--run-commands] [--resume-agents] [--json]
                              ${dim("Rebuild the fleet from the last snapshot after a tmux crash")}
                              ${dim("(--resume-agents resumes Claude Code, Codex, opencode and Cursor sessions by their captured ids, Copilot by a self-reported id)")}
  ${cyan("tmux-ide open")} [url|file.md]  ${dim("Open a URL in terminal-browser, or a Markdown file in a reader pane")}
  ${cyan("tmux-ide attach")}             ${dim("Reattach to a running session")}
  ${cyan("tmux-ide team assign")} %PANE TEAM ${dim("Group a pane; unassign removes membership")}
  ${cyan("tmux-ide team")} [--json]      ${dim("TUI over all tmux sessions (--json prints fleet state)")}
  ${cyan("tmux-ide app")} [session]      ${dim("Unified app: fleet home + live session mirror (bare = home)")}
  ${cyan("tmux-ide app --ssh <host>")}   ${dim("Open an existing remote daemon through your SSH configuration")}
  ${cyan("tmux-ide app --detachable")}   ${dim("Host the app in tmux and attach — survives the terminal, ^q detaches")}
  ${cyan("tmux-ide app --hosted")}       ${dim("Alias for --detachable")}
  ${cyan("tmux-ide switcher")}           ${dim("Compact session picker (opens in the M-p popup on adopted sessions)")}
  ${cyan("tmux-ide wait agent-status")} <session> --status <s> [--timeout <ms>]
                              ${dim("Block until a session reaches a status (exit 0 match / 1 timeout)")}
  ${cyan("tmux-ide wait output")} <pane|session> --match <regex> [--timeout <ms>]
                              ${dim("Block until a pane's output matches a regex (exit 0 match / 1 timeout)")}
  ${cyan("tmux-ide events")} [--follow] [--json] [--socket]  ${dim("Stream agent-status transitions (--socket: push from a running serve)")}
  ${cyan("tmux-ide serve")} [--socket <path>]  ${dim("Local control socket: NDJSON verbs + pushed events (~/.tmux-ide/control.sock)")}
  ${cyan("tmux-ide adopt")} <session>    ${dim("Add the live tmux-ide status bar to a session")}
  ${cyan("tmux-ide adopt --all")}        ${dim("Adopt every live (non-internal) session")}
  ${cyan("tmux-ide unadopt")} <session>  ${dim("Remove the status bar")}
  ${cyan("tmux-ide integration install claude")}  ${dim("Claude Code lifecycle hooks + managed tmux-ide skill")}
  ${cyan("tmux-ide integration install opencode")} ${dim("Capture opencode session ids for restore --resume-agents")}
  ${cyan("tmux-ide integration uninstall")} <claude|opencode> ${dim("Remove tmux-ide's integration entries")}
  ${cyan("tmux-ide integration status")} [--json]  ${dim("Show discovered agents, integration state, and resume-id capture")}
  ${cyan("tmux-ide integration agent-teams")} [enable|disable|status] [--json] ${dim("Claude Code agent teams (installer enables; opt-out respected)")}
  ${cyan("tmux-ide agent explain")} <pane> [--json]  ${dim("Debug how a pane's agent state is detected")}
  ${cyan("tmux-ide cheatsheet")}         ${dim("Print the key cheat sheet (⌥k / [ ? keys ] popup)")}
  ${cyan("tmux-ide menu")} [--client N]  ${dim("Open the right-click actions menu (⌥m / right-click any pane or the bar)")}
  ${cyan("tmux-ide popup")} <widget>     ${dim("Open a widget as a floating panel (explorer/changes/config; ⌥e/⌥g/⌥,)")}
  ${cyan("tmux-ide widget")} <markdown|image|card> [file]  ${dim("Render rich live content in the current pane")}
  ${cyan("tmux-ide show")} <file>          ${dim("Show Markdown, images, GIFs, or cards by file type")}
  ${cyan("tmux-ide sidebar-toggle")} [--session S]  ${dim("Toggle the tmux chrome sidebar column (prefix b / ⌥b in adopted sessions)")}
  ${cyan("tmux-ide worktree create")} <branch> [--from <ref>] [--dir <path>] [--no-session] [--plain]
                              ${dim("Add a git worktree (new branch) + open a session in it")}
  ${cyan("tmux-ide worktree open")} <branch>    ${dim("Open (or switch to) the session for an existing worktree")}
  ${cyan("tmux-ide worktree list")} [--json]    ${dim("List worktrees joined with their session status")}
  ${cyan("tmux-ide worktree remove")} <branch> [--force]  ${dim("Kill the worktree's session + remove the worktree")}
  ${cyan("tmux-ide ls")}                 ${dim("List all tmux sessions")}
  ${cyan("tmux-ide status")} [--json]    ${dim("Show session status")}
  ${cyan("tmux-ide inspect")} [--json]   ${dim("Show effective config and runtime state")}
  ${cyan("tmux-ide doctor")}             ${dim("Check system requirements")}
  ${cyan("tmux-ide doctor --agents")} [--fix] ${dim("Check Claude Code, the chat agent and the login; --fix installs the chat agent")}
  ${cyan("tmux-ide app --server <id>")} [session] [--ssh HOST] ${dim("Select an exact registered tmux server")}
  ${cyan("tmux-ide servers")} list|sessions <id>|remove <id> [--ssh HOST] [--json]
  ${cyan("tmux-ide servers create <id>")} --session-name NAME [--dir PATH] [--ssh HOST] [--json]
  ${cyan("tmux-ide servers upgrade")} [--ssh HOST] [--yes] [--end-running-agents] [--no-resume-agents] [--dry-run] [--json]
                              ${dim("Move a running tmux server onto tmux-ide's own tmux: snapshot, restart, restore")}
  ${cyan("tmux-ide servers add")} --socket-name NAME|--socket-path /PATH [--name LABEL] [--ssh HOST]
  ${cyan("tmux-ide machines")} ls|export|import <file>|add <alias> [--write] [--json]
  ${cyan("tmux-ide machines")} edit <id-or-label> [--name <label>] [--ssh <alias>] [--write]
  ${cyan("tmux-ide machines")} enable|disable|remove <id-or-label> [--write] [--json]
  ${cyan("tmux-ide machines start <alias> --write")} ${dim("Start the installed remote daemon explicitly")}
  ${cyan("tmux-ide update")} [--dry-run] ${dim("Update tmux-ide (detects dev checkout vs npm/pnpm/bun global)")}
  ${cyan("tmux-ide update --daemon")}     ${dim("Upgrade the local daemon while preserving tmux sessions")}
  ${cyan("tmux-ide update --tui-binary")} ${dim("Download and verify this version's compiled OpenTUI runtime")}
  ${cyan("tmux-ide update --manifests")} ${dim("Fetch the latest agent-detection manifest pack (your overrides still win)")}
  ${cyan("tmux-ide skill-sync")}         ${dim("Refresh the bundled Claude Code skill in ~/.claude/skills/tmux-ide")}
  ${cyan("tmux-ide validate")} [--json]  ${dim("Validate workspace config")}
  ${cyan("tmux-ide detect")} [--json]    ${dim("Detect project stack")}
  ${cyan("tmux-ide detect --write")}     ${dim("Detect and write .tmux-ide/workspace.yml")}
  ${cyan("tmux-ide migrate --dry-run")} [--json]  ${dim("Preview ide.yml migration")}
  ${cyan("tmux-ide migrate --write")} [--json]    ${dim("Create .tmux-ide/workspace.yml")}
  ${cyan("tmux-ide config")} [--json]    ${dim("Dump config as JSON")}
  ${cyan("tmux-ide config set")} <path> <value>
  ${cyan("tmux-ide config add-pane")} --row <N> --title <T> [--command <C>]
  ${cyan("tmux-ide config remove-pane")} --row <N> --pane <M>
  ${cyan("tmux-ide config add-row")} [--size <percent>]

${bold("Pane Messaging:")}
  ${cyan("tmux-ide send")} <target> <message>     ${dim("Send message to a pane")}
  ${cyan("tmux-ide send")} --to <name> <message>   ${dim("Target by name, title, role, or ID")}
  ${cyan("tmux-ide send")} <target> --no-enter msg  ${dim("Send text without pressing Enter")}
  ${cyan("tmux-ide automation")} <command> --json  ${dim("Scoped pane discovery, reads, sends, status and events")}
  ${cyan("tmux-ide lua")} run|api|describe          ${dim("Run Lua against the daemon; list and describe the Lua API")}
  ${cyan("tmux-ide plugin")} list|reload|logs        ${dim("Plugins from ~/.tmux-ide/init.lua and ~/.tmux-ide/plugins/")}
  ${cyan("tmux-ide plugin")} consent|revoke <name>  ${dim("Review and allow a plugin, or withdraw that")}
  ${cyan("tmux-ide plugin example")} [name]       ${dim("List the example plugins, or copy one in")}
  ${cyan("tmux-ide action")} list|run <id>          ${dim("The command catalog: built-in and plugin commands")}
  ${cyan("tmux-ide mcp")}                         ${dim("Serve scoped automation tools over MCP stdio")}

${bold("Server:")}
  ${cyan("tmux-ide serve")} [socket-path]         ${dim("Foreground owner-only local NDJSON control socket")}
  ${cyan("tmux-ide command-center")} [--port N] [--host H]  ${dim("Command-center HTTP API; this machine only; token required")}

${bold("Discover (in the TUI):")}
  ${dim("Bare")} ${cyan("tmux-ide")} ${dim("with no project config opens the HOME cockpit — the fleet home screen.")}
  ${dim("Once a session is adopted, the whole UI is one keystroke away:")}
  ${cyan("⌥h")}  ${dim("home cockpit from anywhere    ")}${cyan("⌥p")}  ${dim("switch session")}
  ${cyan("⌥k")}  ${dim("cheat sheet (all keys)        ")}${cyan("⌥m")}  ${dim("actions menu (or right-click any pane / the bar)")}
  ${cyan("⌥e ⌥g ⌥,")}  ${dim("file / changes / config panels   ")}${cyan("⌥b")}  ${dim("sidebar")}
  ${dim("A first-run welcome card names these keys once. Run")} ${cyan("tmux-ide cheatsheet")} ${dim("to see the full sheet.")}

${bold("Flags:")}
  ${cyan("--json")}                      ${dim("Structured output on commands that advertise JSON support")}
  ${cyan("--headless")}                  ${dim("Canonical daemon only; no tmux workspace or TUI")}
  ${cyan("--supervised <id>")}           ${dim("Require a matching preinstalled supervisor reservation")}
  ${cyan("--template <name>")}           ${dim("Use specific template for init")}
  ${cyan("--write")}                     ${dim("Write detected config to .tmux-ide/workspace.yml")}
  ${cyan("--dry-run")}                   ${dim("Preview migration/restore without writing")}
  ${cyan("--verbose")}                   ${dim("Log all tmux commands (or set TMUX_IDE_DEBUG=1)")}
  ${cyan("-h, --help")}                  ${dim("Show usage")}
  ${cyan("-v, --version")}               ${dim("Show version number")}`);
}

// The TUI surfaces are OpenTUI/Solid `.tsx` that need the `bun` runtime and the
// checkout sources. On a clean `npm i -g tmux-ide` neither is present, so we
// fall back to the compiled `tmux-ide-tui` binary (see scripts/build-tui.mjs).
// `resolveTuiLaunch` encodes the "checkout first, binary second" order; when
// nothing is available it hands back an actionable reason set for an IdeError.
async function execBunWidget(
  surface: string,
  scriptPath: string,
  args: string[],
  commandLabel: string,
  extraEnv: Record<string, string> = {},
): Promise<void> {
  const launch = await ensureTuiLaunchAvailable(
    {
      surface,
      scriptPath,
      args,
      checkoutExists: hasDevelopmentTuiSource(scriptPath),
      bunAvailable: isBunAvailable(),
      compiledBinary: findCompiledTui(),
      preferSource: process.env.TMUX_IDE_TUI_SOURCE === "1",
    },
    { log: (message) => process.stderr.write(`[tmux-ide] ${message}\n`) },
  );

  if (launch.mode === "unavailable") {
    throw new IdeError(
      `\`tmux-ide ${commandLabel}\` is unavailable because ${launch.reasons.join(" and ")}.\n` +
        `Install bun (https://bun.sh) — the TUI surfaces run on it. Sources ship with the npm package since v2.6.1.`,
      { code: "USAGE", exitCode: 1 },
    );
  }

  const launchEpochMs = Date.now();
  let automaticDiagnosticLog: string | undefined;
  if (surface === "app" && !process.env.TMUX_IDE_TUI_PERF_LOG && !process.env.TMUX_IDE_TUI_LOG) {
    try {
      const logDirectory = join(stateHome(), "logs");
      mkdirSync(logDirectory, { recursive: true, mode: 0o700 });
      automaticDiagnosticLog = join(logDirectory, "tui-latest.jsonl");
      writeFileSync(
        automaticDiagnosticLog,
        `${JSON.stringify({
          phase: "launcher-start",
          elapsedMs: 0,
          at: new Date(launchEpochMs).toISOString(),
          surface,
          launchMode: launch.mode,
        })}\n`,
        { mode: 0o600 },
      );
    } catch {
      // Diagnostics must never prevent the product from launching.
      automaticDiagnosticLog = undefined;
    }
  }
  const env = openTuiLaunchEnvironment(process.env, {
    TMUX_IDE_CWD: invocationDirectory(),
    TMUX_IDE_CLI: nodeCliPath,
    ...(automaticDiagnosticLog
      ? {
          TMUX_IDE_TUI_LOG: automaticDiagnosticLog,
          TMUX_IDE_TUI_LAUNCH_EPOCH_MS: String(launchEpochMs),
        }
      : {}),
    ...extraEnv,
  });
  const markChildExited = () => {
    if (!automaticDiagnosticLog) return;
    try {
      appendFileSync(
        automaticDiagnosticLog,
        `${JSON.stringify({
          phase: "launcher-child-exited",
          elapsedMs: Date.now() - launchEpochMs,
          at: new Date().toISOString(),
          status: 0,
          signal: null,
        })}\n`,
      );
    } catch {
      // Diagnostics must never change successful process semantics.
    }
  };
  try {
    if (launch.mode === "bun") {
      // Spawn from the repo root so bun finds `bunfig.toml` (the @opentui/solid
      // JSX preload). Without this, running from any other cwd — e.g. bare
      // `tmux-ide` in a project dir — falls back to the React JSX runtime and the
      // widget fails to load. The real invocation dir rides in env so in-widget
      // prompts (register / new session) still default to where the user is.
      execFileSync(launch.bin, launch.argv, {
        stdio: "inherit",
        cwd: resolve(__dirname, ".."),
        env,
      });
      markChildExited();
      return;
    }

    // A compiled Bun executable still reads bunfig.toml from its cwd before the
    // embedded app starts. Isolate it from the project checkout; TMUX_IDE_CWD
    // preserves the user's real project directory for every app action.
    execFileSync(launch.bin, launch.argv, {
      stdio: "inherit",
      cwd: ensureCompiledTuiRuntimeDir(),
      env,
    });
    markChildExited();
  } catch (error) {
    if (automaticDiagnosticLog) {
      try {
        const childError = error as { status?: unknown; signal?: unknown };
        appendFileSync(
          automaticDiagnosticLog,
          `${JSON.stringify({
            phase: "launcher-child-failed",
            elapsedMs: Date.now() - launchEpochMs,
            at: new Date().toISOString(),
            status: childError.status ?? null,
            signal: childError.signal ?? null,
          })}\n`,
        );
      } catch {
        // Preserve the original child failure.
      }
    }
    throw error;
  }
}

/** For a key or menu, which otherwise does nothing when tmux fails: tmux shows this message. */
const isTooOldTmux = (error: unknown): boolean =>
  error instanceof TmuxError && error.code === "TMUX_TOO_OLD";

/** tmux gave no answer, so nothing is known about its sessions. */
const nobodyKnows = (error: unknown): boolean =>
  error instanceof TmuxError && ["TMUX_TIMEOUT", "TMUX_UNAVAILABLE"].includes(error.code);

/** A command that stops when tmux doesn't answer one of its calls for 10 s. The slowest take 0.03 s. */
const limited = <T>(work: () => T): T => withTmuxLimit(10_000, work);

// The detachable cockpit (M23.2): instead of running the app in THIS terminal,
// ensure the internal `_tmux-ide-app` session exists running it full-screen
// (status off, window-size latest — see hostSetupArgvs), then attach here.
// Re-invocation from any terminal reattaches the SAME cockpit; tmux handles ^q
// with the exact invoking client as context while the resident app stays alive.
// Inside tmux the client switch-clients instead of nesting an attach.
function launchHostedApp(scriptPath: string, appArgs: string[]): void {
  const launch = resolveTuiLaunch({
    surface: "app",
    scriptPath,
    args: appArgs,
    checkoutExists: hasDevelopmentTuiSource(scriptPath),
    bunAvailable: isBunAvailable(),
    compiledBinary: findCompiledTui(),
    preferSource: process.env.TMUX_IDE_TUI_SOURCE === "1",
  });
  if (launch.mode === "unavailable") {
    throw new IdeError(
      `\`tmux-ide app --detachable\` is unavailable because ${launch.reasons.join(" and ")}.\n` +
        `Install bun (https://bun.sh) — the TUI surfaces run on it. Sources ship with the npm package since v2.6.1.`,
      { code: "USAGE", exitCode: 1 },
    );
  }

  onSurroundingTmux((around, toStart) => showHostedApp(around, toStart, launch));
}

function showHostedApp(
  around: TmuxServer,
  toStart: () => TmuxServer,
  launch: Exclude<ReturnType<typeof resolveTuiLaunch>, { mode: "unavailable" }>,
): void {
  let server = around;
  const host = askTmux(server, hostExistsArgv());
  // After a timeout the host can still run.
  if (host.answer === "unknown") throw host.error;
  if (host.answer !== "output") {
    // Same cwd rule as execBunWidget: bun needs the repo root (bunfig preload),
    // the compiled binary must NOT run from it. The app's real env travels on
    // the pane command line — the tmux server's environment is not ours.
    const cwd = launch.mode === "bun" ? resolve(__dirname, "..") : ensureCompiledTuiRuntimeDir();
    const commandLine = hostedCommandLine(
      launch.bin,
      launch.argv,
      hostedEnvVars({
        cwd: invocationDirectory(),
        cli: nodeCliPath,
        path: process.env.PATH,
        home: process.env.TMUX_IDE_HOME,
        config: process.env.TMUX_IDE_CONFIG,
        tuiBin: process.env.TMUX_IDE_TUI_BIN,
      }),
    );
    const args = hostCreateArgv({ cwd, commandLine });
    if (host.answer === "no-server") {
      server = toStart();
      changeTmux(server, args, { mayStartServer: true });
    } else ({ server } = newSession(server, toStart, args));
  }
  // Setup runs on EVERY ensure, not just create (M25.5): the list is
  // idempotent, so this upgrades a host created by an older tmux-ide (no
  // resize hooks yet) and re-asserts `window-size latest` on a host a stray
  // `resize-window` flipped to manual — the measured way a cockpit gets stuck
  // at a departed client's size.
  for (const args of hostSetupArgvs()) changeTmux(server, args);
  // Ctrl-Q must be resolved by tmux while the exact input client is still the
  // command context. The shared renderer pane cannot identify which of several
  // attached terminals supplied a key. Never replace a user-owned root bind:
  // tmux 3.0 has no single-key/formatted list-keys query, so classify its
  // bounded canonical root-table listing in-process.
  const rootBindings = readTmux(server, hostRootBindingsArgv(), { limitMs: 1_500 });
  const putAwayBinding = hostedPutAwayBindingState(rootBindings);
  if (putAwayBinding === "conflict") {
    throw new IdeError(
      "Cannot enable hosted Ctrl-Q because tmux's root C-q key is already user-bound. " +
        "tmux-ide left that binding unchanged. Unbind or remap it, then run the app again; " +
        "tmux prefix+d remains available for detaching.",
      { code: "USAGE", exitCode: 1 },
    );
  }
  if (putAwayBinding !== "owned") {
    changeTmux(server, hostPutAwayBindingArgv());
  }
  openTmux(server, hostAttachArgv(Boolean(process.env.TMUX)), { terminal: true });
}

// The scriptable control surface for the cockpit: print the fleet state as JSON
// and exit without spawning the (bun/OpenTUI) TUI. Shared by `tmux-ide team
// --json` and bare `tmux-ide --json` when there's no project config to launch. Dynamic
// imports keep the interactive path free of the data-layer modules.
async function printFleetJson(): Promise<void> {
  const { createStatusTracker } = await import("../packages/daemon/src/tui/detect/classify.ts");
  const { listTeamProjects } = await import("../packages/daemon/src/tui/team/projects.ts");
  const { toFleetJson } = await import("../packages/daemon/src/tui/team/report.ts");
  const projects = listTeamProjects(createStatusTracker(), { anyTmux: true });
  console.log(JSON.stringify(toFleetJson(projects), null, 2));
}

// The `--socket[=path]` opt-in (undeclared in parseArgs on purpose: bare
// `--socket` parses to `true`, `--socket=/path` to the path — strict:false
// gives optional-value semantics parseArgs can't declare). `true | string |
// undefined`; string overrides the default socket path.
const socketFlag = values.socket as string | boolean | undefined;

// Run a `wait` on a live `tmux-ide serve` (connect once, the server holds the
// wait — no local polling). Returns null when the flag is off, no server
// answers, or the connection drops mid-wait — callers fall back SILENTLY to
// the local polling implementation (same shared logic, tui/team/wait.ts).
async function waitOverSocket(
  params: Record<string, unknown>,
): Promise<{ timedOut: boolean; data?: unknown } | null> {
  if (!socketFlag) return null;
  const { connectControl, ControlRequestError } =
    await import("../packages/daemon/src/control/client.ts");
  let client: Awaited<ReturnType<typeof connectControl>>;
  try {
    client = await connectControl({
      socketPath: typeof socketFlag === "string" ? socketFlag : undefined,
    });
  } catch {
    return null; // no server listening — poll locally instead
  }
  try {
    const data = await client.request("wait", params);
    return { timedOut: false, data };
  } catch (err) {
    if (err instanceof ControlRequestError && err.code === "timeout") return { timedOut: true };
    return null; // dropped/errored mid-wait — fall back to polling
  } finally {
    client.close();
  }
}

const teamScriptPath = resolve(__dirname, "../packages/daemon/src/tui/team/index.tsx");
const appScriptPath = resolve(__dirname, "../packages/daemon/src/tui/mirror/app.tsx");

// `tmux-ide team` runs the standalone full-screen cockpit (the OpenTUI app owns
// the whole terminal). The floating switcher popup (M-p on adopted sessions)
// supersedes the old nested `[ switcher | main ]` host shell.
async function launchTeamCockpit(): Promise<void> {
  await execBunWidget("team", teamScriptPath, [], "team");
}

// The one entry for the unified app: `--detachable`/`--hosted` (or
// `app.detachable` in config) route through the hosted launcher, everything
// else runs the app in this terminal as before. The HOSTED_ENV guard keeps the
// app INSIDE the host session from re-hosting itself.
async function runApp(appArgs: string[]): Promise<void> {
  const ssh = values.ssh;
  if (values.server !== undefined) {
    const { TmuxServerIdSchemaZ } = await import("../packages/contracts/src/tmux-server-scope.ts");
    if (!TmuxServerIdSchemaZ.safeParse(values.server).success || (ssh?.length ?? 0) > 1)
      throw new IdeError(
        "--server requires an opaque server ID and at most one --ssh destination",
        { code: "USAGE", exitCode: 2 },
      );
    if (values.hosted === true || values.detachable === true)
      throw new IdeError(
        "Explicit server selection currently runs in the foreground; omit --hosted and --detachable",
        { code: "USAGE", exitCode: 2 },
      );
    appArgs = [...appArgs, `--server=${values.server}`];
  }
  if (ssh !== undefined) {
    const { SavedMachineSchema } = await import("../packages/contracts/src/saved-machines.ts");
    if (ssh.some((alias) => !SavedMachineSchema.shape.sshTarget.safeParse(alias).success))
      throw new IdeError("--ssh requires an SSH alias or user@host", {
        code: "USAGE",
        exitCode: 2,
      });
    if (values.hosted === true || values.detachable === true)
      throw new IdeError(
        "SSH app connections currently run in the foreground; omit --hosted and --detachable",
        { code: "USAGE", exitCode: 2 },
      );
    appArgs = [...appArgs, ...ssh.map((alias) => `--ssh=${alias}`)];
  }
  // Without a tmux the app has nothing to show, and the daemon says so only
  // after 15 s. Ask before the download below.
  if (ssh === undefined && values.server === undefined) surroundingTmuxServer();
  // A clean npm install has neither a checkout runtime nor Bun. Acquire the
  // exact-version OpenTUI release artifact on the first explicit app launch so
  // users never need a hidden setup command. This must complete before daemon
  // election: a failed/offline download must not leave a persistent background
  // process behind. Existing binaries and Bun-backed development checkouts
  // return without network work.
  await ensureTuiLaunchAvailable(
    {
      surface: "app",
      scriptPath: appScriptPath,
      args: appArgs,
      checkoutExists: hasDevelopmentTuiSource(appScriptPath),
      bunAvailable: isBunAvailable(),
      compiledBinary: findCompiledTui(),
      preferSource: process.env.TMUX_IDE_TUI_SOURCE === "1",
    },
    { log: (message) => process.stderr.write(`[tmux-ide] ${message}\n`) },
  );
  // The app is a thin client. Establish the one persistent daemon generation
  // only after its renderer is known-runnable, then mount against that owner.
  try {
    await (
      await import("../packages/daemon/src/lib/canonical-daemon-bootstrap.ts")
    ).ensureCanonicalDaemon({
      entryPath: nodeCliPath,
      ...(values.server !== undefined ? { tmuxServerIntent: null } : {}),
      expectedProductVersion: (await import("../package.json")).version,
    });
  } catch (error) {
    if (ssh === undefined) throw error;
    process.stderr.write(
      "[tmux-ide] Local sessions are unavailable; continuing with SSH machines. Run tmux-ide doctor locally to investigate.\n",
    );
  }
  await showRemoteAccessNotice();
  const hosted =
    values.server === undefined &&
    ssh === undefined &&
    wantsHostedApp({
      flagDetachable: values.detachable === true,
      flagHosted: values.hosted === true,
      configDetachable: (await import("../packages/daemon/src/lib/app-config.ts")).loadAppConfig()
        .app.detachable,
      hostedEnv: process.env[HOSTED_ENV] === "1",
    });
  if (hosted) launchHostedApp(appScriptPath, appArgs);
  else await execBunWidget("app", appScriptPath, appArgs, "app");
}

// The unified app as the front door (M22.6): bare `tmux-ide` opens `tmux-ide
// app`'s HOME panel when `app.frontDoor` is on and there's nothing else to
// launch. Same entry as the explicit `app` command with no session positional
// — including the hosted flip when `app.detachable` is set (M23.2).
function launchApp(): Promise<void> {
  return runApp([]);
}

// Commands a person types at a prompt. The rest run in tmux popups, status
// lines and scripts, where the notice would be lost or in the way.
const NOTICE_COMMANDS = new Set(
  "start app attach daemon doctor ls machines restart status stop team update".split(" "),
);

// Attaching needs a terminal. A script or the daemon has none: the project
// starts, and that is all.
const canAttach = (): boolean => process.stdin.isTTY === true;

// Told once: the daemon found the removed remote-access switch on (#1014).
async function showRemoteAccessNotice(): Promise<void> {
  if (json || !process.stderr.isTTY) return;
  const { takeRemoteAccessNotice } =
    await import("../packages/daemon/src/lib/remote-access-removal.ts");
  const notice = takeRemoteAccessNotice();
  if (notice) process.stderr.write(notice);
}

try {
  if (values["session-name"] !== undefined && command !== "servers")
    throw new IdeError("--session-name requires tmux-ide servers create", {
      code: "USAGE",
      exitCode: 2,
    });
  if (values.server !== undefined && (command !== "app" || values.headless))
    throw new IdeError("--server is supported only by tmux-ide app", {
      code: "USAGE",
      exitCode: 2,
    });
  if (
    (values["socket-name"] !== undefined || values["socket-path"] !== undefined) &&
    command !== "servers" &&
    command !== "restore" &&
    !(command === "team" && ["assign", "unassign"].includes(positionals[1] ?? ""))
  )
    throw new IdeError("Socket selector flags require servers, restore or team assign/unassign", {
      code: "USAGE",
      exitCode: 2,
    });
  if (values.supervised !== undefined && !values.headless)
    throw new IdeError("--supervised requires --headless", { code: "USAGE", exitCode: 2 });
  const acceptsSshTarget =
    ["app", "servers"].includes(command ?? "") ||
    (command === "machines" && positionals[1] === "edit");
  if (values.ssh !== undefined && (!acceptsSshTarget || values.headless))
    throw new IdeError("--ssh is supported only by tmux-ide app, servers or machines edit", {
      code: "USAGE",
      exitCode: 2,
    });
  if ((values.daemon || values["if-running"]) && command !== "update")
    throw new IdeError("--daemon and --if-running are supported only by tmux-ide update", {
      code: "USAGE",
      exitCode: 2,
    });
  if (values["if-running"] && !values.daemon)
    throw new IdeError("--if-running requires --daemon", { code: "USAGE", exitCode: 2 });
  if (values["development-owner"]) {
    if (positionals.length || values.headless)
      throw new IdeError("Invalid managed development entry", { code: "USAGE", exitCode: 2 });
    await (
      await import("../packages/daemon/src/lib/development-owner.ts")
    ).runManagedDevelopmentOwner();
    process.exit(0);
  }
  if (values.headless) {
    if (positionals.length > 0) {
      throw new IdeError("--headless cannot be combined with a command or project path", {
        code: "USAGE",
        exitCode: 2,
      });
    }
    if (values.supervised !== undefined) {
      const { assertCanonicalDaemonSupervision } =
        await import("../packages/daemon/src/lib/canonical-daemon.ts");
      try {
        assertCanonicalDaemonSupervision(values.supervised);
      } catch {
        throw new IdeError(
          "Matching supervisor reservation required before startup; run daemon reserve-supervisor <id> in this namespace first.",
          { code: "DAEMON_SUPERVISOR_RESERVATION_REQUIRED", exitCode: 1 },
        );
      }
    }
    const pkg = await import("../package.json");
    const { retireOutdatedCanonicalDaemon } =
      await import("../packages/daemon/src/lib/canonical-daemon-bootstrap.ts");
    await retireOutdatedCanonicalDaemon({
      entryPath: nodeCliPath,
      expectedProductVersion: pkg.version,
      supervisionId: values.supervised,
    });
    await (
      await import("../packages/daemon/src/lib/headless-daemon.ts")
    ).runHeadlessDaemon({
      port: values.port,
      json,
      expectedVersion: pkg.version,
      supervisionId: values.supervised,
      // The crash snapshot's file and builder live in the chrome adapter,
      // which the daemon engine may not import (#783).
      crashSnapshotSource: (await import("../packages/daemon/src/tui/chrome/snapshot.ts"))
        .fleetCrashSnapshotSource,
    });
    // The daemon cleanup is complete here. Exit explicitly because stores and
    // native adapters may retain harmless timers/handles that must not turn a
    // stopped desktop-owned daemon into a zombie process.
    // Flush a piped JSON/human status before the explicit owner exit.
    await new Promise<void>((resolveFlush) => process.stdout.write("", resolveFlush));
    process.exit(0);
  }
  if (NOTICE_COMMANDS.has(command)) await showRemoteAccessNotice();
  switch (command) {
    case "start": {
      // npm-style staleness nudge: one dim stderr line when a newer version is
      // cached (never on --json, never blocking — best-effort, and stderr so it
      // can't corrupt piped stdout). The dock is the primary surface; this is the
      // hint for the moment you actually run the command.
      if (!json) {
        try {
          const { getUpdateStatus } = await import("../packages/daemon/src/lib/update-check.ts");
          const { latest, updateAvailable } = getUpdateStatus();
          if (updateAvailable && latest) {
            process.stderr.write(
              dim(`⬆ tmux-ide v${latest} available — run \`tmux-ide update\`\n`),
            );
          }
        } catch {
          // never let the update hint interfere with launching
        }
      }
      const targetDir = resolve(startTargetDir || ".");
      if (startTargetDir && !existsSync(targetDir)) {
        throw new IdeError(
          `No workspace config found in ${targetDir}. Run "tmux-ide init" or "tmux-ide detect --write" to create one.`,
          { code: "CONFIG_NOT_FOUND", exitCode: 1 },
        );
      }
      const configContext = await (
        await import("../packages/daemon/src/lib/config-context.ts")
      ).resolveProjectConfigContext(targetDir);
      // M22.6 — the front-door decision. `--team` always means the classic
      // cockpit; a present project config still auto-launches the project; otherwise
      // `app.frontDoor` flips the default no-project entry to the unified app.
      const entry = resolveEntry({
        bareInvocation: firstPositional === undefined,
        configKind: configContext.configKind,
        hasWorkspaceConfig: configContext.hasWorkspaceConfig,
        hasIdeYml: configContext.hasIdeYml,
        teamFlag: values.team === true,
        frontDoor: (await import("../packages/daemon/src/lib/app-config.ts")).loadAppConfig().app
          .frontDoor,
      });
      if (entry !== "project") {
        // No project to launch here. `--json` is a scripting surface — it always
        // prints the fleet, whichever interactive front door is configured.
        if (json) {
          await printFleetJson();
          break;
        }
        if (entry === "app") await launchApp();
        else await launchTeamCockpit();
        break;
      }
      const { launch } = await import("../packages/daemon/src/launch.ts");
      await limited(() => launch(startTargetDir, { json, attach: canAttach() }));
      break;
    }

    case "init":
      await (
        await import("../packages/daemon/src/init.ts")
      ).init({ template: values.template, json });
      break;

    case "stop": {
      const { stop } = await import("../packages/daemon/src/stop.ts");
      await limited(() => stop(positionals[1], { json }));
      break;
    }

    case "open": {
      const allowed = new Set(["json", "verbose", "session", "pane", "split", "size", "window"]);
      const unsupported = Object.keys(values).find((key) => !allowed.has(key));
      if (unsupported)
        throw new IdeError(`tmux-ide open does not support --${unsupported}.`, {
          code: "USAGE",
          exitCode: 2,
        });
      if (positionals.length > 2)
        throw new IdeError("tmux-ide open accepts at most one URL or Markdown file.", {
          code: "USAGE",
          exitCode: 2,
        });
      const openOptions = {
        session: values.session,
        pane: values.pane,
        split: values.split,
        size: values.size,
        window: values.window,
      };
      const { classifyOpenTarget, openReader } =
        await import("../packages/daemon/src/open-reader.ts");
      const openTarget = classifyOpenTarget(positionals[1], process.cwd());
      if (openTarget.kind === "reader") {
        const result = await openReader(openTarget, openOptions);
        console.log(
          json
            ? JSON.stringify(result)
            : `Opened ${openTarget.display} in a reader pane (${result.pane})`,
        );
        break;
      }
      const { openBrowser } = await import("../packages/daemon/src/open-browser.ts");
      const result = await openBrowser(positionals[1], openOptions);
      console.log(json ? JSON.stringify(result) : `Created browser pane ${result.pane}.`);
      break;
    }

    case "attach":
      await (await import("../packages/daemon/src/attach.ts")).attach(positionals[1], { json });
      break;

    case "daemon": {
      if (positionals[1] === "service") {
        const action = positionals[2];
        if (
          !["install", "status", "restart", "remove"].includes(action ?? "") ||
          positionals.length !== (action === "install" ? 4 : 3) ||
          (action === "remove" && values.yes !== true)
        )
          throw new IdeError(
            "Usage: tmux-ide daemon service install <absolute-stable-launcher> | status | restart | remove --yes [--json]",
            { code: "USAGE", exitCode: 2 },
          );
        const { manageDaemonService } =
          await import("../packages/daemon/src/lib/daemon-service.ts");
        const result = await manageDaemonService(
          action as "install" | "status" | "restart" | "remove",
          positionals[3],
        );
        console.log(json ? JSON.stringify(result) : `Daemon service: ${result.status}`);
        break;
      }
      if (positionals[1] === "reserve-supervisor" || positionals[1] === "release-supervisor") {
        const release = positionals[1] === "release-supervisor";
        if (positionals.length !== 3 || (release && values.yes !== true))
          throw new IdeError(
            "Usage: tmux-ide daemon reserve-supervisor <id> [--json] | daemon release-supervisor <id> --yes [--json]",
            { code: "USAGE", exitCode: 2 },
          );
        const {
          reserveCanonicalDaemonSupervision,
          releaseCanonicalDaemonSupervision,
          CanonicalDaemonReservationError,
        } = await import("../packages/daemon/src/lib/canonical-daemon.ts");
        try {
          if (release) releaseCanonicalDaemonSupervision(positionals[2]!);
          else reserveCanonicalDaemonSupervision(positionals[2]!);
        } catch (error) {
          throw new IdeError(
            error instanceof CanonicalDaemonReservationError
              ? error.message
              : release
                ? "Supervisor release refused: remove the service first and verify its exact ID and stopped owners."
                : "Supervisor reservation refused: use a valid ID and a private namespace without a live or unknown owner.",
            { code: "DAEMON_SUPERVISION_REFUSED", exitCode: 1 },
          );
        }
        console.log(
          json
            ? JSON.stringify({
                ok: true,
                status: release ? "released" : "reserved",
                supervisionId: positionals[2],
              })
            : `Supervisor namespace ${release ? "released" : "reserved"}: ${positionals[2]}`,
        );
        break;
      }
      if (positionals[1] === "info") {
        if (positionals.length !== 2)
          throw new IdeError("Usage: tmux-ide daemon info [--json]", {
            code: "USAGE",
            exitCode: 2,
          });
        // Credential-free: the report is built from the daemon record with the
        // auth token stripped and never reads token material from log files.
        const { collectDaemonProvenanceReport, formatDaemonProvenanceReport } =
          await import("../packages/daemon/src/lib/daemon-provenance.ts");
        const report = collectDaemonProvenanceReport();
        if (json) console.log(JSON.stringify(report, null, 2));
        else for (const line of formatDaemonProvenanceReport(report)) console.log(line);
        break;
      }
      if (positionals[1] !== "restart" || positionals.length !== 2)
        throw new IdeError("Usage: tmux-ide daemon restart [--json]", {
          code: "USAGE",
          exitCode: 2,
        });
      const result = await (
        await import("../packages/daemon/src/lib/restart-canonical-daemon.ts")
      ).restartCanonicalDaemon();
      console.log(
        json
          ? JSON.stringify(result)
          : `Daemon runtime restarted (${result.instanceId}, pid ${result.pid}). Installed code was not reloaded.`,
      );
      break;
    }
    case "restart": {
      const { restart } = await import("../packages/daemon/src/restart.ts");
      await limited(() => restart(positionals[1], { json, attach: canAttach() }));
      break;
    }

    case "restore":
      await (
        await import("../packages/daemon/src/restore.ts")
      ).restore({
        json,
        dryRun: values["dry-run"] === true,
        runCommands: values["run-commands"] === true,
        resumeAgents: values["resume-agents"] === true,
        from: values.from,
        socket:
          values["socket-path"] || values["socket-name"]
            ? (await import("../packages/daemon/src/tmux-upgrade/io.ts")).targetSocket({
                socketPath: values["socket-path"],
                socketName: values["socket-name"],
              })
            : undefined,
      });
      break;

    case "ls":
      await (await import("../packages/daemon/src/ls.ts")).ls({ json });
      break;

    case "doctor":
      await (
        await import("../packages/daemon/src/doctor.ts")
      ).doctor({
        json,
        agents: values.agents === true,
        fix: values.fix === true,
      });
      break;

    case "remote-daemon-info": {
      if (!json || positionals.length !== 1)
        throw new IdeError("remote-daemon-info requires --json and no arguments");
      const { readRemoteDaemonHandshakeResult } =
        await import("../packages/daemon/src/lib/remote-daemon-info.ts");
      process.stdout.write(`${JSON.stringify(await readRemoteDaemonHandshakeResult())}\n`);
      break;
    }

    case "servers": {
      if (positionals[1] === "upgrade") {
        if (positionals.length > 2 || (values.ssh?.length ?? 0) > 1)
          throw new IdeError(
            "Usage: tmux-ide servers upgrade [--socket-path PATH|--socket-name NAME] [--ssh HOST] [--yes] [--end-running-agents] [--no-resume-agents] [--dry-run] [--json]",
            { code: "USAGE", exitCode: 2 },
          );
        await (
          await import("../packages/daemon/src/tmux-upgrade/cli.ts")
        ).runUpgradeCli({
          yes: values.yes === true,
          endRunningAgents: values["end-running-agents"] === true,
          resumeAgents: values["no-resume-agents"] !== true,
          dryRun: values["dry-run"] === true,
          json,
          socketPath: values["socket-path"],
          socketName: values["socket-name"],
          ssh: values.ssh?.[0],
          continueFrom: values.continue,
          cliEntry: nodeCliPath,
        });
        break;
      }
      const { runTmuxServersCli, connectTmuxServersCli } =
        await import("../packages/daemon/src/lib/tmux-servers-cli.ts");
      if (positionals.length > 3 || (values.ssh?.length ?? 0) > 1)
        throw new IdeError("servers accepts at most one server ID and one --ssh destination", {
          code: "USAGE",
          exitCode: 2,
        });
      const ssh = values.ssh?.[0];
      const result = await runTmuxServersCli(
        {
          command: positionals[1],
          serverId: positionals[2],
          ssh,
          socketName: values["socket-name"],
          socketPath: values["socket-path"],
          label: values.name,
          sessionName: values["session-name"],
          cwd: values.dir,
        },
        () => connectTmuxServersCli({ ssh, entryPath: nodeCliPath }),
      );
      process.stdout.write(`${JSON.stringify(result, null, json ? undefined : 2)}\n`);
      break;
    }

    case "machines": {
      if (positionals[1] === "edit" && (values.ssh?.length ?? 0) > 1)
        throw new IdeError("Machine edits accept one --ssh target.", {
          code: "USAGE",
          exitCode: 2,
        });
      const { machines } = await import("../packages/daemon/src/machines.ts");
      const result = await machines(positionals[1], positionals[2], {
        write: values.write === true,
        label: typeof values.name === "string" ? values.name : undefined,
        sshTarget: values.ssh?.[0],
      });
      process.stdout.write(`${JSON.stringify(result, null, json ? undefined : 2)}\n`);
      break;
    }

    case "status": {
      const { status } = await import("../packages/daemon/src/status.ts");
      await limited(() => status(positionals[1], { json }));
      break;
    }

    case "inspect": {
      const { inspect } = await import("../packages/daemon/src/inspect.ts");
      await limited(() => inspect(positionals[1], { json }));
      break;
    }

    case "validate":
      await (await import("../packages/daemon/src/validate.ts")).validate(positionals[1], { json });
      break;

    case "detect":
      await (
        await import("../packages/daemon/src/detect.ts")
      ).detect(positionals[1], { json, write: values.write });
      break;

    case "migrate":
      await (
        await import("../packages/daemon/src/migrate.ts")
      ).migrate(positionals[1], { json, dryRun: values["dry-run"], write: values.write });
      break;

    case "config": {
      const sub = positionals[1];
      let action = "dump";
      let configArgs: string[] = [];

      if (sub === "set") {
        action = "set";
        configArgs = positionals.slice(2);
      } else if (sub === "add-pane") {
        action = "add-pane";
        configArgs = [];
        if (values.row !== undefined) configArgs.push("--row", values.row);
        if (values.title !== undefined) configArgs.push("--title", values.title);
        if (values.command !== undefined) configArgs.push("--command", values.command);
        if (values.size !== undefined) configArgs.push("--size", values.size);
      } else if (sub === "remove-pane") {
        action = "remove-pane";
        configArgs = [];
        if (values.row !== undefined) configArgs.push("--row", values.row);
        if (values.pane !== undefined) configArgs.push("--pane", values.pane);
      } else if (sub === "add-row") {
        action = "add-row";
        configArgs = [];
        if (values.size !== undefined) configArgs.push("--size", values.size);
      } else if (sub === "enable-team") {
        action = "enable-team";
        configArgs = [];
        if (values.name !== undefined) configArgs.push("--name", values.name);
      } else if (sub === "disable-team") {
        action = "disable-team";
        configArgs = [];
      } else if (sub === "edit") {
        const scriptPath = resolve(__dirname, "../packages/daemon/src/widgets/setup/index.tsx");
        await execBunWidget(
          "setup",
          scriptPath,
          ["--dir=" + resolve(startTargetDir || "."), "--edit"],
          "config edit",
        );
        break;
      }

      await (
        await import("../packages/daemon/src/config.ts")
      ).config(null, { json, action, args: configArgs });
      break;
    }

    case "setup": {
      const scriptPath = resolve(__dirname, "../packages/daemon/src/widgets/setup/index.tsx");
      const setupArgs = ["--dir=" + resolve(startTargetDir || ".")];
      if (positionals[1] === "--edit" || values.edit) setupArgs.push("--edit");
      if (positionals[1] === "--wizard" || values.wizard) setupArgs.push("--wizard");
      await execBunWidget("setup", scriptPath, setupArgs, "setup");
      break;
    }

    case "automation":
      await (
        await import("../packages/daemon/src/automation.ts")
      ).runAutomationCli(process.argv.slice(3));
      break;
    case "action": {
      const { defaultPluginCliIo } = await import("../packages/daemon/src/plugins/cli.ts");
      const { runActionCli } = await import("../packages/daemon/src/plugins/action-cli.ts");
      process.exitCode = await runActionCli(process.argv.slice(3), await defaultPluginCliIo());
      break;
    }
    case "lua":
    case "plugin": {
      const { runPluginCommandLine, defaultPluginCliIo } =
        await import("../packages/daemon/src/plugins/cli.ts");
      process.exitCode = await runPluginCommandLine(
        command,
        process.argv.slice(3),
        await defaultPluginCliIo(),
      );
      break;
    }
    case "mcp":
      await (await import("../packages/daemon/src/mcp.ts")).runMcp();
      break;
    case "send": {
      const target = values.to ?? positionals[1];
      const messageStart = values.to ? 1 : 2;
      let message = positionals.slice(messageStart).join(" ");
      if (!message && !process.stdin.isTTY) {
        const { readFileSync } = await import("node:fs");
        message = readFileSync(0, "utf-8").trim();
      }
      await (
        await import("../packages/daemon/src/send.ts")
      ).send(null, { json, to: target, message, noEnter: values["no-enter"] });
      break;
    }

    case "settings": {
      const scriptPath = resolve(__dirname, "../packages/daemon/src/widgets/config/index.tsx");
      await execBunWidget(
        "config",
        scriptPath,
        ["--dir=" + resolve(startTargetDir || ".")],
        "settings",
      );
      break;
    }

    case "team": {
      if (positionals[1] === "assign" || positionals[1] === "unassign") {
        const assign = positionals[1] === "assign";
        if (positionals.length !== (assign ? 4 : 3))
          throw new IdeError(
            "Usage: tmux-ide team assign %PANE TEAM | team unassign %PANE [--socket-path PATH | --socket-name NAME]",
            { code: "USAGE", exitCode: 2 },
          );
        const { assignPaneTeam } = await import("../packages/daemon/src/pane-team.ts");
        const result = assignPaneTeam({
          paneId: positionals[2]!,
          name: assign ? positionals[3]! : null,
          socketPath: values["socket-path"],
          socketName: values["socket-name"],
        });
        console.log(
          json
            ? JSON.stringify(result)
            : assign
              ? `Assigned ${result.paneId} to ${result.team}`
              : `Removed explicit team from ${result.paneId}`,
        );
        break;
      }
      // `--json` is the scriptable control surface: print the fleet state and
      // exit without spawning the (bun/OpenTUI) TUI.
      if (json) {
        await printFleetJson();
        break;
      }
      // `--popup` runs the FULL home cockpit inside a tmux `display-popup` (bound
      // to `M-h` on adopt / the dock's `[ ⌂ home ⌥h ]` trigger). Like the
      // switcher, `TMUX_IDE_POPUP_CLIENT` flips popup mode (Enter switch-clients
      // the invoking client + closes) and carries an optional explicit client;
      // empty means "resolve it yourself from inside the popup". Unlike the
      // switcher it keeps the full two-column layout, not the compact picker.
      if (values.popup === true) {
        const clientArg = typeof values.client === "string" ? values.client : "";
        await execBunWidget("team", teamScriptPath, [], "team --popup", {
          TMUX_IDE_POPUP_CLIENT: clientArg,
        });
        break;
      }
      await launchTeamCockpit();
      break;
    }

    case "app": {
      // The unified app (M18.1): sidebar fleet + a live tmux-session mirror.
      // Bare `tmux-ide app` opens the HOME panel (fleet cards); an optional
      // session positional boots straight into that session's mirror. With
      // `--detachable` (alias `--hosted`, or `app.detachable` in config) the
      // app runs in the internal `_tmux-ide-app` session instead and this
      // terminal attaches to it (M23.2) — the positional only shapes the
      // cockpit at CREATE time; a reattach finds the app exactly as left.
      const session = positionals[1];
      const appArgs = session ? [`--target=${session}`] : [];
      await runApp(appArgs);
      break;
    }

    case "switcher": {
      // Runs the team app in PICKER mode inside a tmux `display-popup` (bound to
      // `M-p` on adopt). Picking a session `switch-client`s the invoking client
      // there and the app exits, closing the popup. `TMUX_IDE_PICKER_CLIENT`
      // both flips the app into picker mode and carries an optional explicit
      // client name; empty means "resolve it yourself from inside the popup".
      const clientArg = typeof values.client === "string" ? values.client : "";
      await execBunWidget("team", teamScriptPath, [], "switcher", {
        TMUX_IDE_PICKER_CLIENT: clientArg,
      });
      break;
    }

    case "wait": {
      const sub = positionals[1];

      // `wait output <pane|session> --match <regex>` — block until a pane's
      // captured text matches. The target may be a pane id (%N) or a session
      // name; tmux resolves both (a session targets its active pane).
      if (sub === "output") {
        const target = positionals[2];
        const pattern = values.match;
        if (!target || typeof pattern !== "string" || pattern.length === 0) {
          console.error(
            "Usage: tmux-ide wait output <pane|session> --match <regex> [--timeout <ms>] [--socket[=path]]",
          );
          process.exit(1);
        }
        try {
          new RegExp(pattern!); // validate up front; a bad pattern is a usage error
        } catch (err) {
          console.error(`Invalid --match regex: ${(err as Error).message}`);
          process.exit(1);
        }
        const outTimeout = Number(values.timeout ?? "60000");

        // `--socket` fast path: let a running `tmux-ide serve` hold the wait
        // (one process, no spawn-per-poll). Falls back silently when no server
        // is listening — the polling below is exactly the same implementation.
        const viaSocket = await waitOverSocket({
          kind: "output",
          target,
          match: pattern,
          timeoutMs: outTimeout,
        });
        if (viaSocket) {
          if (viaSocket.timedOut) {
            console.error(
              `Timed out after ${outTimeout}ms waiting for ${target} output to match /${pattern}/`,
            );
            process.exit(1);
          }
          const hit = (viaSocket.data as { matched: string }).matched;
          if (json) console.log(JSON.stringify({ matched: hit }));
          else console.log(hit);
          process.exit(0);
        }

        const { waitForOutputMatch } = await import("../packages/daemon/src/tui/team/wait.ts");
        const result = await waitForOutputMatch(target!, pattern!, { timeoutMs: outTimeout });
        if (!result.ok) {
          console.error(
            `Timed out after ${outTimeout}ms waiting for ${target} output to match /${pattern}/`,
          );
          process.exit(1);
        }
        if (json) console.log(JSON.stringify({ matched: result.matched }));
        else console.log(result.matched);
        process.exit(0);
      }

      const VALID = new Set(["blocked", "working", "done", "idle", "unknown"]);
      const sessionName = positionals[2];
      const want = values.status;

      if (sub !== "agent-status" || !sessionName || typeof want !== "string" || !VALID.has(want)) {
        console.error(
          "Usage: tmux-ide wait agent-status <session> --status <blocked|working|done|idle|unknown> [--timeout <ms>] [--socket[=path]]",
        );
        process.exit(1);
      }

      const timeout = Number(values.timeout ?? "60000");

      const viaSocket = await waitOverSocket({
        kind: "agent-status",
        session: sessionName,
        status: want,
        timeoutMs: timeout,
      });
      if (viaSocket) {
        if (viaSocket.timedOut) {
          console.error(
            `Timed out after ${timeout}ms waiting for ${sessionName} to reach status "${want}"`,
          );
          process.exit(1);
        }
        if (json) console.log(JSON.stringify({ session: sessionName, status: want, ok: true }));
        else console.log(`${sessionName} reached status: ${want}`);
        process.exit(0);
      }

      // Receipt fast path: a running daemon pushes a typed `agent.turn-completed`
      // receipt on /ws/events the moment its watcher observes the transition —
      // one idle socket instead of re-scraping the fleet every poll. Only
      // `done`/`idle` are receipt-covered; anything it cannot answer (no
      // daemon, connect failure, socket drop, other target status) returns
      // null and the polling below takes over. A receipt-path timeout is a
      // real timeout, not a fallback.
      const { waitForAgentStatusViaReceipts } =
        await import("../packages/daemon/src/tui/team/wait-receipts.ts");
      const viaReceipts = await waitForAgentStatusViaReceipts(
        sessionName!,
        want as import("../packages/daemon/src/tui/detect/classify.ts").AgentStatus,
        { timeoutMs: timeout },
      );
      if (viaReceipts) {
        if (!viaReceipts.ok) {
          console.error(
            `Timed out after ${timeout}ms waiting for ${sessionName} to reach status "${want}" (last: ${viaReceipts.status ?? "absent"})`,
          );
          process.exit(1);
        }
        if (json) {
          console.log(
            JSON.stringify({ session: sessionName, status: viaReceipts.status, ok: true }),
          );
        } else {
          console.log(`${sessionName} reached status: ${viaReceipts.status}`);
        }
        process.exit(0);
      }

      const { waitForAgentStatus } = await import("../packages/daemon/src/tui/team/wait.ts");
      const result = await waitForAgentStatus(
        sessionName!,
        want as import("../packages/daemon/src/tui/detect/classify.ts").AgentStatus,
        { timeoutMs: timeout },
      );
      if (!result.ok) {
        console.error(
          `Timed out after ${timeout}ms waiting for ${sessionName} to reach status "${want}" (last: ${result.status ?? "absent"})`,
        );
        process.exit(1);
      }
      if (json) {
        console.log(JSON.stringify({ session: sessionName, status: result.status, ok: true }));
      } else {
        console.log(`${sessionName} reached status: ${result.status}`);
      }
      process.exit(0);
      break;
    }

    case "events": {
      // Stream agent-status transitions from the log the chrome updater writes.
      const { readFileSync, existsSync, statSync, openSync, readSync, closeSync } =
        await import("node:fs");
      const { eventsPath, formatEventLine } =
        await import("../packages/daemon/src/tui/chrome/events.ts");
      type Status = "blocked" | "working" | "done" | "idle" | "unknown";
      type EventLike = { ts: string; session: string; from: Status | null; to: Status };

      const path = eventsPath();

      // Status → ANSI color, matching the chrome bar's palette in spirit.
      const paintStatus = (status: Status | null, text: string): string => {
        if (noColor || status === null) return text;
        const code =
          status === "blocked"
            ? "203"
            : status === "working"
              ? "221"
              : status === "done"
                ? "111"
                : status === "idle"
                  ? "114"
                  : "244";
        return `\x1b[38;5;${code}m${text}\x1b[39m`;
      };
      const printLine = (raw: string): void => {
        if (json) {
          console.log(raw);
          return;
        }
        try {
          const ev = JSON.parse(raw) as EventLike;
          console.log(formatEventLine(ev, paintStatus));
        } catch {
          // skip malformed line
        }
      };

      // `--follow --socket` fast path: a running `tmux-ide serve` PUSHES
      // transitions the moment its detection tick sees them — no file polling.
      // The last-50 backlog still comes from the log (the server has no
      // history); falls back silently to the polling path when no server is up.
      if (values.follow && socketFlag) {
        const { connectControl } = await import("../packages/daemon/src/control/client.ts");
        const client = await connectControl({
          socketPath: typeof socketFlag === "string" ? socketFlag : undefined,
        }).catch(() => null);
        if (client) {
          if (existsSync(path)) {
            const backlog = readFileSync(path, "utf8")
              .split("\n")
              .filter((l) => l.trim().length > 0);
            for (const line of backlog.slice(-50)) printLine(line);
          }
          await client.subscribe((frame) => {
            if (frame.event === "agent-status") printLine(JSON.stringify(frame.data));
          });
          process.on("SIGINT", () => {
            client.close();
            process.exit(0);
          });
          // Ends when the server shuts down (EOF) — exit cleanly then.
          await client.done;
          break;
        }
      }

      if (!existsSync(path)) {
        console.log("no events yet — is a session adopted? (the chrome updater writes events)");
        break;
      }

      const allLines = readFileSync(path, "utf8")
        .split("\n")
        .filter((l) => l.trim().length > 0);
      for (const line of allLines.slice(-50)) printLine(line);

      if (!values.follow) break;

      // Follow: poll the file for appended bytes and stream complete new lines.
      let offset = statSync(path).size;
      let leftover = "";
      const timer = setInterval(() => {
        let size: number;
        try {
          size = statSync(path).size;
        } catch {
          return;
        }
        if (size < offset) {
          // rotated/truncated — restart from the top of the new file
          offset = 0;
          leftover = "";
        }
        if (size <= offset) return;
        const fd = openSync(path, "r");
        try {
          const buf = Buffer.alloc(size - offset);
          readSync(fd, buf, 0, buf.length, offset);
          offset = size;
          const parts = (leftover + buf.toString("utf8")).split("\n");
          leftover = parts.pop() ?? "";
          for (const line of parts) if (line.trim().length > 0) printLine(line);
        } finally {
          closeSync(fd);
        }
      }, 500);
      process.on("SIGINT", () => {
        clearInterval(timer);
        process.exit(0);
      });
      // Keep the process alive; the interval + SIGINT handler own the lifecycle.
      await new Promise(() => {});
      break;
    }

    case "statusline": {
      // Called by tmux via #() every status-interval — keep it lean and never
      // let an error corrupt the bar (print a minimal brand instead).
      try {
        const { createStatusTracker } =
          await import("../packages/daemon/src/tui/detect/classify.ts");
        const { listTeamProjects } = await import("../packages/daemon/src/tui/team/projects.ts");
        const { buildStatusline } = await import("../packages/daemon/src/tui/chrome/statusline.ts");
        const { getAppConfig } = await import("../packages/daemon/src/lib/app-config.ts");
        let projects: ReturnType<typeof listTeamProjects> = [];
        try {
          projects = listTeamProjects(createStatusTracker());
        } catch {
          // The buttons work without the sessions.
        }
        console.log(buildStatusline(projects, values.active ?? null, 12, getAppConfig().theme));
      } catch {
        console.log("#[fg=colour75,bold] tmux-ide #[default]");
      }
      break;
    }

    case "adopt": {
      const { adoptSession, adoptableSessionNames } =
        await import("../packages/daemon/src/tui/chrome/statusline.ts");
      if (values.all) {
        // Adopt every live session that isn't internal (`_`-prefixed plumbing).
        const raw = onSurroundingTmux((server) =>
          readTmux(server, ["list-sessions", "-F", "#{session_name}"]),
        ).trim();
        const targets = raw ? adoptableSessionNames(raw.split("\n")) : [];
        if (targets.length === 0) {
          console.log("no adoptable sessions");
          break;
        }
        for (const name of targets) {
          limited(() => adoptSession(name));
          console.log(`adopted ${name}`);
        }
        break;
      }
      const target = positionals[1];
      if (!target) {
        console.error("Usage: tmux-ide adopt <session> | tmux-ide adopt --all");
        process.exit(1);
      }
      const { sessionRunsOrStop } =
        await import("../packages/daemon/src/lib/tmux-session-start.ts");
      sessionRunsOrStop(target);
      limited(() => adoptSession(target));
      console.log(`adopted ${target} — chrome row active (unadopt to remove)`);
      break;
    }

    case "unadopt": {
      const { unadoptSession } = await import("../packages/daemon/src/tui/chrome/statusline.ts");
      const target = positionals[1];
      if (!target) {
        console.error("Usage: tmux-ide unadopt <session>");
        process.exit(1);
      }
      unadoptSession(target);
      console.log(`unadopted ${target}`);
      break;
    }

    case "agent": {
      const sub = positionals[1];
      const target = positionals[2];
      if (sub !== "explain" || !target) {
        console.error(
          "Usage: tmux-ide agent explain <pane> [--json]\n" +
            "  <pane>  a pane id (%N) or a session name (uses its active pane)\n" +
            "  Prints how the fleet detector classifies the pane: authority,\n" +
            "  hint, resolved manifest, per-state rule results, and the snapshot.",
        );
        process.exit(1);
      }
      const { agentExplain } = await import("../packages/daemon/src/agent-explain.ts");
      agentExplain(target, { json });
      break;
    }

    case "integration": {
      const sub = positionals[1];
      const agent = positionals[2];
      // `status` and `offer` need no agent arg; install/uninstall take a kind
      // we ship an integration for (claude hooks, opencode plugin).
      const needsAgent = sub === "install" || sub === "uninstall";
      const installable = agent === "claude" || agent === "opencode";
      if (!sub || (needsAgent && !installable)) {
        console.error(
          "Usage: tmux-ide integration <install|uninstall|status|offer|agent-teams> [claude|opencode]\n" +
            "  install    claude: hook lifecycle events into tmux pane state\n" +
            "             opencode: plugin that records the session id for restore --resume-agents\n" +
            "  uninstall  remove exactly the tmux-ide entries for that agent\n" +
            "  status     list discovered agents + integration/capture state\n" +
            "  offer      one-time first-adopt install prompt (used by the popup)\n" +
            "  agent-teams [enable|disable|status]  Claude Code agent teams in ~/.claude/settings.json",
        );
        process.exit(1);
      }
      if (sub === "agent-teams") {
        // Claude Code agent teams: env flag + teammateMode in ~/.claude/settings.json.
        // The installer runs `enable` by default; an explicit opt-out ("0") is respected.
        const action = agent ?? "status";
        if (action !== "enable" && action !== "disable" && action !== "status") {
          console.error(
            "Usage: tmux-ide integration agent-teams [enable [--if-not-disabled]|disable|status] [--json]",
          );
          process.exit(1);
        }
        const teams = await import("../packages/daemon/src/tui/integrations/claude-agent-teams.ts");
        const { homedir } = await import("node:os");
        const tilde = (text: string) => text.replaceAll(`${homedir()}/`, "~/");
        if (action === "status") {
          const status = teams.claudeAgentTeamsStatus();
          if (json) console.log(JSON.stringify(status, null, 2));
          else {
            console.log(`settings:      ${tilde(status.settingsPath)}`);
            console.log(`claude:        ${status.claudeDetected ? "detected" : "not found"}`);
            console.log(`agent teams:   ${status.setting}`);
            console.log(`teammateMode:  ${status.teammateMode ?? "(unset)"}`);
          }
          if (status.setting === "invalid-settings") process.exit(1);
          break;
        }
        // An explicit `enable` is the user's choice and overrides an earlier opt-out;
        // the installer passes --if-not-disabled so it never undoes one.
        const result =
          action === "enable"
            ? teams.enableClaudeAgentTeams(undefined, undefined, {
                overrideOptOut: values["if-not-disabled"] !== true,
              })
            : teams.disableClaudeAgentTeams();
        if (json) console.log(JSON.stringify(result, null, 2));
        else console.log(tilde(result.message));
        if (result.action === "invalid") process.exit(1);
        break;
      }
      if (needsAgent && agent === "opencode") {
        const oc = await import("../packages/daemon/src/tui/integrations/opencode.ts");
        if (sub === "install") {
          const { pluginPath } = oc.installOpencodeIntegration();
          console.log(`plugin: ${pluginPath}`);
          console.log(
            "installed — NEW opencode sessions record their session id into the pane\n" +
              "(@agent_session_id), so `tmux-ide restore --resume-agents` can revive them.",
          );
        } else {
          const { wasInstalled } = oc.uninstallOpencodeIntegration();
          console.log(wasInstalled ? "uninstalled — plugin removed" : "was not installed");
        }
        break;
      }
      const mod = await import("../packages/daemon/src/tui/integrations/claude.ts");
      if (sub === "install") {
        const { scriptPath, settingsPath } = mod.installClaudeIntegration();
        // Hooks + skill = the complete agent setup, so one command does both:
        // the lifecycle hooks (authoritative status) AND a fresh copy of the
        // skill that tells the agent how to drive tmux-ide.
        const { syncSkill } = await import("../packages/daemon/src/lib/skill-sync.ts");
        const skill = syncSkill();
        console.log(`hook script: ${scriptPath}`);
        console.log(`settings:    ${settingsPath} (backup written once as .tmux-ide.bak)`);
        console.log(`skill:       ${skill.action} → ${skill.path} (v${skill.to})`);
        console.log(
          "configured — verify registration in Claude /hooks; older Claude versions may require a new session. " +
            "Runtime delivery has not been verified.",
        );
        // M25.1: this is the moment the user is wiring notifications, so offer
        // the macOS banner channel here — one plain y/N key, same shape as the
        // first-adopt offer. Skipped when already on, off-macOS, or when there
        // is no TTY to ask (TMUX_IDE_NOTIFY_KEY forces an answer for tests).
        const { getAppConfig, updateAppConfig } =
          await import("../packages/daemon/src/lib/app-config.ts");
        const forcedKey = process.env.TMUX_IDE_NOTIFY_KEY;
        const canAsk = forcedKey !== undefined || process.stdin.isTTY === true;
        if (process.platform === "darwin" && !getAppConfig().notifications.macos && canAsk) {
          const act = (key: string): void => {
            if (key === "y" || key === "Y") {
              updateAppConfig({ notifications: { macos: true } });
              console.log(
                "macOS notifications on — native branded banners will jump to the session when clicked.",
              );
            } else {
              console.log(
                "skipped — turn banners on anytime: notifications.macos in ~/.tmux-ide/config.json.",
              );
            }
          };
          process.stdout.write("\nAlso get a macOS notification when an agent needs you? [y/N] ");
          if (forcedKey !== undefined) {
            console.log(forcedKey);
            act(forcedKey);
          } else {
            const key = await new Promise<string>((resolve) => {
              try {
                process.stdin.setRawMode?.(true);
                process.stdin.resume();
                process.stdin.once("data", (data) => resolve(data.toString()));
              } catch {
                resolve(""); // no readable stdin — treat as "no"
              }
            });
            try {
              process.stdin.setRawMode?.(false);
              process.stdin.pause();
            } catch {
              // best-effort terminal restore
            }
            console.log(/^[ -~]$/.test(key) ? key : "");
            act(key);
          }
        }
      } else if (sub === "uninstall") {
        const { wasInstalled } = mod.uninstallClaudeIntegration();
        console.log(wasInstalled ? "uninstalled — hook entries removed" : "was not installed");
      } else if (sub === "offer") {
        // The one-time first-adopt prompt, run inside a `display-popup` by
        // adoptSession (see ../packages/daemon/src/tui/integrations/offer.ts). It
        // reads ONE key: `y` installs, anything else skips — and writes the
        // marker either way so it never asks twice. Must never throw or hang.
        const offerMod = await import("../packages/daemon/src/tui/integrations/offer.ts");
        try {
          console.log(offerMod.buildOfferText());
        } catch {
          console.log("Claude Code detected — install the tmux-ide integration? [y/N]");
        }
        const act = (key: string): void => {
          offerMod.markIntegrationOffered();
          if (key === "y" || key === "Y") {
            try {
              mod.installClaudeIntegration();
              console.log("\ninstalled — new Claude Code sessions now report state to tmux-ide.");
            } catch (e) {
              console.log(`\ninstall failed: ${(e as Error).message}`);
            }
          } else {
            console.log("\nskipped — run `tmux-ide integration install claude` anytime.");
          }
        };
        // Test/automation hook: a forced key exits immediately, no stdin — lets
        // the offer flow be exercised deterministically without a live keypress.
        const forced = process.env.TMUX_IDE_OFFER_KEY;
        if (forced !== undefined) {
          act(forced);
          process.exit(0);
        }
        const closeOffer = () => process.exit(0);
        const offerTimer = setTimeout(closeOffer, 60_000);
        offerTimer.unref?.();
        try {
          process.stdin.setRawMode?.(true);
          process.stdin.resume();
          process.stdin.once("data", (data) => {
            act(data.toString());
            console.log("\n[ press any key to close ]");
            process.stdin.once("data", closeOffer);
            process.stdin.once("end", closeOffer);
          });
          process.stdin.once("end", closeOffer);
        } catch {
          closeOffer();
        }
      } else {
        // status — the discovery table: every known agent, whether it's on PATH,
        // and (for agents we integrate) whether the integration is installed.
        const { discoverAgents } = await import("../packages/daemon/src/lib/agent-discovery.ts");
        const agents = discoverAgents();
        const claude = mod.claudeIntegrationStatus();
        if (json) {
          console.log(JSON.stringify({ agents, claude }, null, 2));
          break;
        }
        for (const a of agents) {
          let state: string;
          if (a.path === null) state = "not found";
          else if (a.integration)
            state = a.installed ? "integration installed ✓" : "on PATH — integration not installed";
          else state = "detected (no integration)";
          // The resume-key story: how @agent_session_id (what `restore
          // --resume-agents` revives from) gets captured for this kind.
          let capture = "";
          if (a.path !== null) {
            if (a.capture === "probe") capture = " · session-id capture: automatic";
            else if (a.capture !== null)
              capture = a.captureActive
                ? ` · session-id capture: ${a.capture} ✓`
                : ` · session-id capture: ${a.capture} (install to enable)`;
            else capture = " · session-id capture: none";
          }
          console.log(`  ${a.id.padEnd(10)} ${state}${capture}`);
          if (a.id === "claude") {
            console.log(
              `    user-settings readiness: ${claude.issues.join(", ") || "ready"}; runtime delivery unverified`,
            );
            if (claude.issues.length && claude.repairCommand)
              console.log(`    repair: ${claude.repairCommand}`);
            console.log(`    ${claude.guidance}`);
          }
        }
      }
      break;
    }

    case "chrome-updater": {
      // The background loop that keeps every adopted session's status var fresh.
      // Hosted in the hidden `_tmux-ide-chrome` tmux session (started on adopt);
      // blocks forever. Never let a boot error crash it — a dead updater just
      // means stale bars, not broken sessions.
      try {
        const { runUpdaterLoop } = await import("../packages/daemon/src/tui/chrome/updater.ts");
        runUpdaterLoop();
      } catch {
        process.exit(0);
      }
      break;
    }

    case "cheatsheet": {
      // Renders the static key cheat sheet, then blocks until ANY key closes it
      // (the popup exits). Runs inside a tmux `display-popup` (bound to M-k on
      // adopt / the `[ ? keys ]` bar trigger), so it must never throw — a broken
      // render should still print something and still close on a keypress.
      try {
        const { buildCheatsheet } = await import("../packages/daemon/src/tui/chrome/cheatsheet.ts");
        const { getAppConfig } = await import("../packages/daemon/src/lib/app-config.ts");
        const cfg = getAppConfig();
        console.log(
          buildCheatsheet({
            width: process.stdout.columns ?? 100,
            keys: cfg.keys,
            theme: cfg.theme,
          }),
        );
      } catch {
        console.log("tmux-ide — press ⌥p for the switcher, ⌥k for this sheet. Any key closes.");
      }
      // Wait for a single keypress, then exit 0 so the popup closes. Fall back to
      // an auto-close after 60s if stdin never delivers (e.g. no raw mode).
      const close = () => process.exit(0);
      const timer = setTimeout(close, 60_000);
      timer.unref?.();
      try {
        process.stdin.setRawMode?.(true);
        process.stdin.resume();
        process.stdin.once("data", close);
        // A closed/redirected stdin (`</dev/null`, piped) hits EOF instead of
        // ever delivering a key — close on that too so the command can't hang.
        process.stdin.once("end", close);
      } catch {
        close();
      }
      break;
    }

    case "welcome": {
      // Prints the one-time first-run welcome card, then blocks until ANY key
      // closes it (the popup exits). Floated by `adoptSession` via a
      // `display-popup -E "tmux-ide welcome"` on first adopt (see
      // ./chrome/welcome.ts). Mirrors the cheatsheet case — must never throw, and
      // must close on a key / EOF / a 60s fallback so the popup can't hang.
      try {
        const { buildWelcomeText } = await import("../packages/daemon/src/tui/chrome/welcome.ts");
        const { getAppConfig } = await import("../packages/daemon/src/lib/app-config.ts");
        console.log(buildWelcomeText(getAppConfig().keys));
      } catch {
        console.log(
          "Welcome to tmux-ide. Right-click for the menu · ⌥h home · ⌥p switch · ⌥k all keys.",
        );
      }
      const closeWelcome = () => process.exit(0);
      const welcomeTimer = setTimeout(closeWelcome, 60_000);
      welcomeTimer.unref?.();
      try {
        process.stdin.setRawMode?.(true);
        process.stdin.resume();
        process.stdin.once("data", closeWelcome);
        process.stdin.once("end", closeWelcome);
      } catch {
        closeWelcome();
      }
      break;
    }

    case "menu": {
      // Build the native tmux actions menu at CLICK TIME (the session list is
      // live) and display it on the invoking client. Bound via `run-shell -b` so
      // `#{client_name}` format-expands into `--client` (verified live on tmux
      // 3.6 — it resolves to the triggering / most-recently-active client). Runs
      // inside tmux's key/mouse dispatch, so it must never throw or HANG — every
      // tmux call below is capped at 2s and a missing client degrades to a no-op.
      try {
        // Every tmux shell-out gets a hard 2s cap: the old fallback
        // (`display-message -p '#{client_name}'` from outside a client) could
        // block indefinitely and wedge the bind. `timeout` throws on expiry,
        // caught below → silent no-op.
        const tmuxCap = { limitMs: 2000 };
        // Resolve the target client. Prefer the `--client` the bind expanded; if
        // it's empty or an unexpanded `#{…}` literal, fall back to the
        // most-recently-active attached client (list-clients sorted by
        // client_activity desc). No clients at all → exit 0 silently (fired from
        // tmux dispatch, a no-op beats an error).
        const rawClient = typeof values.client === "string" ? values.client : "";
        let client = rawClient && !rawClient.includes("#{") ? rawClient : "";
        if (!client) {
          const raw = onSurroundingTmux((server) =>
            readTmux(server, ["list-clients", "-F", "#{client_activity} #{client_name}"], tmuxCap),
          ).trim();
          const newest = raw
            .split("\n")
            .filter(Boolean)
            .map((line) => {
              const sp = line.indexOf(" ");
              return { activity: Number(line.slice(0, sp)), name: line.slice(sp + 1) };
            })
            .sort((a, b) => b.activity - a.activity)[0];
          client = newest?.name ?? "";
        }
        if (!client) break; // no attached clients — nothing to show
        const { createStatusTracker } =
          await import("../packages/daemon/src/tui/detect/classify.ts");
        const { listTeamSessions } = await import("../packages/daemon/src/tui/team/sessions.ts");
        const { buildMenu, menuPositionArgs } =
          await import("../packages/daemon/src/tui/chrome/menu.ts");
        const { getAppConfig } = await import("../packages/daemon/src/lib/app-config.ts");
        const { getUpdateStatus } = await import("../packages/daemon/src/lib/update-check.ts");
        // listTeamSessions already drops internal `_`-prefixed plumbing.
        const sessions = listTeamSessions(createStatusTracker()).map((s) => ({
          name: s.name,
          status: s.status,
        }));
        // Position flags from a mouse bind's forwarded coords; empty (→ centered)
        // for the keyboard path or unexpanded #{mouse_*} literals. Must precede
        // the menu spec (buildMenu opens with -T), so they slot in right after -c.
        const position = menuPositionArgs(
          typeof values.x === "string" ? values.x : undefined,
          typeof values.y === "string" ? values.y : undefined,
        );
        const args = [
          "display-menu",
          "-c",
          client,
          ...position,
          ...buildMenu(sessions, getAppConfig().theme, getUpdateStatus()),
        ];
        // The client waits while the menu is open. After 2 s only the client ends.
        onSurroundingTmux((server) => openTmux(server, args, tmuxCap));
      } catch (error) {
        if (isTooOldTmux(error)) throw error;
        // no client / tmux unavailable / a call timed out — nothing to show
      }
      break;
    }

    case "popup": {
      // Open a widget as a floating panel. This CLI invocation IS the popup
      // process (a root-table key or a menu row ran `display-popup -E "tmux-ide
      // popup <widget>"`), so we exec the bun widget SYNCHRONOUSLY into the
      // popup's PTY; when the widget exits (esc/q) the popup closes.
      const { POPUP_WIDGETS } = await import("../packages/daemon/src/tui/chrome/panels.ts");
      const widget = positionals[1];
      if (!widget || !POPUP_WIDGETS.includes(widget)) {
        throw new IdeError(
          `Usage: tmux-ide popup <widget>\nKnown panels: ${POPUP_WIDGETS.join(", ")}.`,
          { code: "USAGE", exitCode: 1 },
        );
      }
      // Resolve the widget entry from THIS file's dir (bin/), mirroring the
      // setup/config cases — the bundler rewrites `import.meta.url` to the bin/
      // bundle, so a `resolve.ts`-relative path would miss the sources.
      const scriptPath = resolve(__dirname, "../packages/daemon/src/widgets", widget, "index.tsx");
      // The popup opened with `-d '#{pane_current_path}'`, so our cwd IS the
      // pane's project dir — forward it as `--dir`. Resolve the session so the
      // widget's tmux side-channels (preview file, "send to claude") target it;
      // best-effort — an empty session just disables those (the widget still
      // renders and browses).
      let popupSession = "";
      try {
        popupSession = onSurroundingTmux((server) =>
          readTmux(server, ["display-message", "-p", "#{session_name}"], { limitMs: 2000 }),
        ).trim();
      } catch {
        // not inside a tmux client — leave session empty
      }
      const popupArgs = [`--dir=${process.cwd()}`];
      if (popupSession) popupArgs.push(`--session=${popupSession}`);
      await execBunWidget(widget, scriptPath, popupArgs, `popup ${widget}`);
      break;
    }

    case "sidebar-toggle": {
      // Toggle the tmux chrome sidebar column in a session (bound to `keys.sidebar`, default
      // M-b, via `run-shell` which expands `--session '#{session_name}'`). If a
      // sidebar pane already exists → close it; else split a full-height left
      // column running the sidebar widget. Runs inside tmux key dispatch, so it
      // stays best-effort — a failure is a silent no-op, never a wedged bind. Only
      // a tmux that is too old, or that gives no answer, is told.
      try {
        const {
          findSidebarPane,
          openSidebarPane,
          closeSidebarPane,
          resolveSidebarConfig,
          DEFAULT_SIDEBAR_WIDTH,
        } = await import("../packages/daemon/src/tui/chrome/sidebar.ts");
        const { sessionRunsOrStop } =
          await import("../packages/daemon/src/lib/tmux-session-start.ts");
        // Resolve the target session: the explicit --session, else the invoking
        // client's session via display-message.
        let session = typeof values.session === "string" ? values.session.trim() : "";
        if (!session || session.includes("#{")) {
          try {
            session = onSurroundingTmux((server) =>
              readTmux(server, ["display-message", "-p", "#{session_name}"], { limitMs: 2000 }),
            ).trim();
          } catch (error) {
            if (isTooOldTmux(error)) throw error;
            sessionRunsOrStop(session);
            session = "";
          }
        }
        if (!session) break; // no session context — nothing to toggle
        if (!sessionRunsOrStop(session)) break;
        const existing = limited(() => findSidebarPane(session));
        if (existing) {
          limited(() => closeSidebarPane(existing));
          break;
        }
        // Opening: resolve the session's cwd + best-effort sidebar width/theme
        // from the resolved project config there (any adopted session may have none → defaults).
        const { getSessionCwd } = await import("../packages/tmux-bridge/src/index.ts");
        let dir = process.cwd();
        try {
          dir = limited(() => getSessionCwd(session)) ?? dir;
        } catch (error) {
          if (nobodyKnows(error)) throw error;
          // no cwd — fall back to the CLI's cwd
        }
        let width = DEFAULT_SIDEBAR_WIDTH;
        let theme = null;
        try {
          const resolved = await (
            await import("../packages/daemon/src/lib/resolved-config.ts")
          ).resolveConfig(dir);
          const config = resolved.launchConfig;
          theme = config?.theme ?? null;
          const sb = resolveSidebarConfig(config?.sidebar);
          if (sb.enabled) width = sb.width;
        } catch {
          // no/invalid project config — defaults are fine
        }
        limited(() => openSidebarPane(session, dir, width, theme));
      } catch (error) {
        if (isTooOldTmux(error) || nobodyKnows(error)) throw error;
        // tmux unavailable / widget missing — silent no-op (fired from a bind)
      }
      break;
    }

    case "worktree": {
      const sub = positionals[1];
      const KNOWN_SUBS = new Set(["create", "open", "list", "remove"]);
      if (!sub || !KNOWN_SUBS.has(sub)) {
        throw new IdeError(
          "Usage: tmux-ide worktree <create|open|list|remove> <branch> [flags]\n" +
            "  create <branch> [--from <ref>] [--dir <path>] [--no-session] [--plain]\n" +
            "  open <branch> [--plain]\n" +
            "  list [--json]\n" +
            "  remove <branch> [--force]",
          { code: "USAGE", exitCode: 1 },
        );
      }

      const {
        worktreeSessionName,
        worktreePath,
        listWorktrees,
        createWorktree,
        removeWorktree,
        WorktreeError,
        gitHooksOff,
      } = await import("../packages/daemon/src/lib/worktree.ts");
      if (values["no-git-hooks"]) {
        const env = gitHooksOff(process.env);
        for (const [key, value] of Object.entries(env))
          if (value !== undefined) process.env[key] = value;
      }
      const { createDetachedSession, howToEnd, sessionRunsOrStop, unfinishedSession } =
        await import("../packages/daemon/src/lib/tmux-session-start.ts");
      const { getSessionCwd, killSession } = await import("../packages/tmux-bridge/src/index.ts");

      // The repo the command targets: the --session's cwd when invoked from the
      // menu (run-shell's own cwd is the tmux server's, not the pane's — verified
      // live), else the CLI's cwd.
      let repoDir = process.cwd();
      const sessionArg = typeof values.session === "string" ? values.session.trim() : "";
      let sessionCwd: string | null = null;
      if (sessionArg && !sessionArg.includes("#{")) {
        // Without an answer this could take the wrong repository.
        sessionRunsOrStop(sessionArg);
        sessionCwd = limited(() => getSessionCwd(sessionArg));
        if (sessionCwd) repoDir = sessionCwd;
      }
      if (values["require-session"] && !sessionCwd) {
        throw new IdeError(`No tmux session ${sessionArg ? `"${sessionArg}"` : "given"}.`, {
          code: "USAGE",
          exitCode: 1,
        });
      }

      // The project identity for session names: the MAIN worktree's config name
      // (or its dir basename). `git worktree list` returns the main checkout first.
      const worktrees = listWorktrees(repoDir);
      const mainPath = worktrees[0]?.path ?? repoDir;
      const projectName = (
        await (
          await import("../packages/daemon/src/lib/config-context.ts")
        ).resolveProjectConfigContext(mainPath)
      ).sessionName;

      // Start a session in a worktree checkout: full IDE layout when it has a
      // workspace config (launch under the worktree's own session name so it never
      // collides with the parent repo's session), else a plain adopted session.
      // Never auto-attaches — the caller may be inside tmux (the menu) — it prints
      // how to switch instead.
      async function openWorktreeSession(wtPath: string, name: string): Promise<void> {
        const worktreeContext = await (
          await import("../packages/daemon/src/lib/config-context.ts")
        ).resolveProjectConfigContext(wtPath);
        if (worktreeContext.configKind !== "none" && values.plain !== true) {
          const { launch } = await import("../packages/daemon/src/launch.ts");
          await limited(() => launch(wtPath, { attach: false, sessionName: name }));
        } else {
          const { adoptSession } = await import("../packages/daemon/src/tui/chrome/statusline.ts");
          const runs = sessionRunsOrStop(name);
          let made = false;
          try {
            if (!runs) createDetachedSession(name, wtPath);
            made = !runs;
            limited(() => adoptSession(name));
          } catch (error) {
            throw runs ? error : unfinishedSession(error, { session: name, made });
          }
        }
      }

      function printSwitchHint(name: string, wtPath: string): void {
        console.log(`Worktree ready: ${wtPath}`);
        console.log(`Session: ${name}`);
        if (process.env.TMUX) {
          console.log(`Switch to it:  tmux switch-client -t '=${name}:'`);
        } else {
          console.log(`Attach to it:  tmux attach -t '=${name}:'`);
        }
      }

      if (sub === "create") {
        const branch = positionals[2];
        if (!branch) {
          throw new IdeError(
            "Usage: tmux-ide worktree create <branch> [--from <ref>] [--dir <path>] [--no-session]",
            { code: "USAGE", exitCode: 1 },
          );
        }
        const { getAppConfig } = await import("../packages/daemon/src/lib/app-config.ts");
        const dirOverride =
          typeof values.dir === "string" && values.dir.length > 0
            ? values.dir
            : getAppConfig().worktrees.dir || null;
        const wtPath = worktreePath(repoDir, branch, dirOverride);
        const from = typeof values.from === "string" ? values.from : null;

        // Default: create a NEW branch off `from` (HEAD when absent). If the
        // branch already exists and no explicit base was given, fall back to
        // checking it out into the worktree instead of failing.
        try {
          createWorktree(repoDir, branch, wtPath, { newBranch: true, from });
        } catch (err) {
          if (err instanceof WorktreeError && err.code === "BRANCH_EXISTS" && !from) {
            createWorktree(repoDir, branch, wtPath, { newBranch: false });
          } else {
            throw err;
          }
        }

        const sessionName = worktreeSessionName(projectName, branch);
        if (!values["no-session"]) {
          try {
            await openWorktreeSession(wtPath, sessionName);
          } catch (error) {
            if (!(error instanceof TmuxError)) throw error;
            // The worktree is there now, so the same command would fail.
            const { message, code, exitCode, cause } = error;
            const plain = values.plain === true ? " --plain" : "";
            const next = `The worktree is ready: ${wtPath}\nOpen its session when tmux works again:  tmux-ide worktree open ${quoted(branch)}${plain}`;
            const rest = message.replace(/\n?Then run this command again\.$/u, "");
            throw new TmuxError(`${rest}\n${next}`, code, { cause, exitCode });
          }
        }

        if (json) {
          console.log(
            JSON.stringify({
              branch,
              path: wtPath,
              session: values["no-session"] ? null : sessionName,
            }),
          );
        } else if (values["no-session"]) {
          console.log(`Worktree ready: ${wtPath}`);
          console.log(`Open a session later:  tmux-ide worktree open '${branch}'`);
        } else {
          printSwitchHint(sessionName, wtPath);
        }
        break;
      }

      if (sub === "open") {
        const branch = positionals[2];
        if (!branch) {
          throw new IdeError("Usage: tmux-ide worktree open <branch>", {
            code: "USAGE",
            exitCode: 1,
          });
        }
        const entry = worktrees.find((w) => w.branch === branch);
        if (!entry) {
          throw new IdeError(
            `No worktree for branch "${branch}". Create one with: tmux-ide worktree create '${branch}'`,
            { code: "USAGE", exitCode: 1 },
          );
        }
        const sessionName = worktreeSessionName(projectName, branch);
        const already = sessionRunsOrStop(sessionName);
        if (!already) await openWorktreeSession(entry.path, sessionName);
        if (json) {
          console.log(
            JSON.stringify({ branch, path: entry.path, session: sessionName, created: !already }),
          );
        } else {
          if (already) console.log(`Session already running.`);
          printSwitchHint(sessionName, entry.path);
        }
        break;
      }

      if (sub === "remove") {
        const branch = positionals[2];
        if (!branch) {
          throw new IdeError("Usage: tmux-ide worktree remove <branch> [--force]", {
            code: "USAGE",
            exitCode: 1,
          });
        }
        const entry = worktrees.find((w) => w.branch === branch);
        if (!entry) {
          throw new IdeError(`No worktree for branch "${branch}".`, {
            code: "USAGE",
            exitCode: 1,
          });
        }
        // Remove the worktree FIRST so a failed removal (e.g. dirty without
        // --force, which throws here) never orphan-kills the still-usable
        // session. Only after a clean removal do we kill ONLY this worktree's
        // own session (never the parent repo's or a user session — the name is
        // fully derived from the worktree's branch).
        const sessionName = worktreeSessionName(projectName, branch);
        // Asked before: without an answer the session would stay behind, without its folder.
        const running = sessionRunsOrStop(sessionName, { anyTmux: true });
        removeWorktree(repoDir, entry.path, { force: values.force === true });
        let killed = false;
        try {
          killed = running && limited(() => killSession(sessionName)).stopped;
        } catch (error) {
          if (!(error instanceof TmuxError)) throw error;
          const { told, code, exitCode, cause } = error;
          const next = `The worktree is removed: ${entry.path}\nIts session "${sessionName}" can still run. When tmux answers, look with tmux-ide ls, and end it with:\n${howToEnd(sessionName)}`;
          throw new TmuxError(`${told}\n${next}`, code, { cause, exitCode });
        }
        if (json) {
          console.log(
            JSON.stringify({ branch, path: entry.path, sessionKilled: killed, removed: true }),
          );
        } else {
          console.log(`Removed worktree ${entry.path}${killed ? ` (killed ${sessionName})` : ""}.`);
        }
        break;
      }

      // sub === "list"
      const { createStatusTracker } = await import("../packages/daemon/src/tui/detect/classify.ts");
      const { listTeamSessions } = await import("../packages/daemon/src/tui/team/sessions.ts");
      const sessions = listTeamSessions(createStatusTracker(), { anyTmux: true });
      const rows = worktrees.map((wt) => {
        const isPrimary = wt.path === mainPath;
        const candidates: string[] = [];
        if (isPrimary) candidates.push(projectName);
        if (wt.branch) candidates.push(worktreeSessionName(projectName, wt.branch));
        const match = sessions.find((s) => candidates.includes(s.name)) ?? null;
        return {
          path: wt.path,
          branch: wt.branch,
          primary: isPrimary,
          session: match?.name ?? null,
          running: match !== null,
          status: match?.status ?? null,
        };
      });
      if (json) {
        console.log(JSON.stringify({ repo: mainPath, worktrees: rows }, null, 2));
      } else if (rows.length === 0) {
        console.log("No worktrees.");
      } else {
        for (const r of rows) {
          const tag = r.primary ? " (primary)" : "";
          const state = r.running ? `${r.status} · ${r.session}` : "no session";
          console.log(`${r.branch ?? "(detached)"}${tag}  ${state}\n    ${r.path}`);
        }
      }
      break;
    }

    case "update": {
      if (values.daemon) {
        if (values["tui-binary"] || values.manifests || values["dry-run"] || positionals.length > 1)
          throw new IdeError(
            "update --daemon cannot be combined with other update modes or arguments",
            { code: "USAGE", exitCode: 2 },
          );
        const { inspectCanonicalDaemonInfo, isCanonicalDaemonAlive } =
          await import("../packages/daemon/src/lib/canonical-daemon.ts");
        const state = inspectCanonicalDaemonInfo();
        if (
          values["if-running"] &&
          (state.status === "missing" ||
            (state.status === "valid" &&
              !state.info.supervisionId &&
              !(await isCanonicalDaemonAlive(state.info))))
        ) {
          console.log(
            json
              ? JSON.stringify({ ok: true, status: "not-running" })
              : "No running daemon to update.",
          );
          break;
        }
        await (
          await import("../packages/daemon/src/lib/canonical-daemon-bootstrap.ts")
        ).ensureCanonicalDaemon({
          entryPath: nodeCliPath,
          expectedProductVersion: (await import("../package.json")).version,
        });
        const current = inspectCanonicalDaemonInfo();
        if (current.status !== "valid")
          throw new IdeError("Daemon upgrade did not publish a current owner");
        const cliVersion = (await import("../package.json")).version;
        const outcome = (
          await import("../packages/daemon/src/lib/update-daemon-outcome.ts")
        ).daemonUpdateOutcome(
          {
            productVersion: current.info.productVersion,
            pid: current.info.pid,
            supervised: Boolean(current.info.supervisionId),
            embedded: current.info.provenance?.launcher === "embedded",
          },
          cliVersion,
        );
        console.log(
          json
            ? JSON.stringify({
                ok: true,
                status: outcome.status,
                productVersion: current.info.productVersion,
                instanceId: current.info.instanceId,
                // The installer prints the guidance when it updates the daemon.
                ...(outcome.status === "kept-newer"
                  ? { cliVersion, message: outcome.message }
                  : {}),
              })
            : outcome.message,
        );
        break;
      }

      // `--manifests`: fetch the agent-detection manifest pack (versioned JSON,
      // a GitHub release asset) into ~/.tmux-ide/agent-detection/pack/ — the
      // loader hot-merges it under bundled<pack<user precedence. Schema-invalid
      // packs are rejected loudly. See lib/manifest-pack.ts for the format.
      if (values["manifests"] === true) {
        const { updateManifestPack } = await import("../packages/daemon/src/lib/manifest-pack.ts");
        try {
          const r = await updateManifestPack({ log: (m) => console.error(m) });
          if (json) {
            console.log(JSON.stringify({ ok: true, ...r }, null, 2));
          } else {
            console.log(
              `manifest pack ${r.packVersion} installed (${r.count} manifests): ${r.path}`,
            );
            console.log(
              "your own agent-detection/*.json overrides still win — the pack merges beneath them",
            );
          }
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          if (json) console.log(JSON.stringify({ ok: false, error: message }, null, 2));
          else console.error(`manifest pack NOT installed: ${message}`);
          process.exitCode = 1;
        }
        break;
      }
      // `--tui-binary`: download the per-platform TUI binary (the fallback that
      // lets an npm install with no bun run the full cockpit). Explicit opt-in —
      // never auto-fetched on install (it's ~70MB). See lib/tui-binary.ts.
      if (values["tui-binary"] === true) {
        const { downloadTuiBinary } = await import("../packages/daemon/src/lib/tui-binary.ts");
        const { path } = await downloadTuiBinary({ log: (m) => console.error(m) });
        if (json) {
          console.log(JSON.stringify({ ok: true, path }, null, 2));
        } else {
          console.log(`TUI binary ready: ${path}`);
        }
        break;
      }
      // Detect how tmux-ide was installed and act on the pending update: a dev
      // checkout prints the `git pull` hint; a global install prints (with
      // --dry-run) or runs its package manager's update command. `__dirname` is
      // this CLI's own directory — the anchor for the git-checkout probe + the
      // package-manager path heuristic (see lib/update.ts).
      const { runUpdate } = await import("../packages/daemon/src/lib/update.ts");
      const dryRun = values["dry-run"] === true;
      await runUpdate({ cliDir: __dirname, dryRun, json });
      break;
    }

    case "skill-sync": {
      // The universal manual refresh of the managed Claude Code skill copy.
      // Fully-managed dir: overwrite is correct; version-equal is a no-op.
      const { syncSkill } = await import("../packages/daemon/src/lib/skill-sync.ts");
      const result = syncSkill();
      if (json) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        const detail =
          result.action === "updated" && result.from
            ? ` (v${result.from} → v${result.to})`
            : ` (v${result.to})`;
        console.log(`skill ${result.action}${detail}: ${result.path}`);
      }
      break;
    }

    case "show":
    case "widget": {
      /*
       * Opt this pane into rich rendering (m49.7).
       *
       *   tmux-ide widget markdown [file]     # or stdin; files live-refresh
       *   tmux-ide widget image <file>        # PNG/JPEG/GIF/WebP/AVIF
       *   tmux-ide widget card [file]         # or JSON on stdin
       *
       * The marker line carries inline content or a content-addressed asset id,
       * so the helper prints ONE line and then holds the pane. File-backed
       * widgets publish a new id whenever the file changes. Ctrl-C
       * clears the screen, which is what takes the widget down — the renderer
       * shows one for exactly as long as the marker is in the grid.
       *
       * Outside a tmux-ide window this prints a concealed line and waits, which
       * is why the marker is wrapped in SGR 8 rather than left bare.
       */
      const {
        PaneWidgetRefusal,
        PANE_WIDGET_RESTORE_SEQUENCE,
        buildCardAnnouncement,
        buildImageAssetAnnouncement,
        buildMarkdownAnnouncement,
        buildMarkdownAssetAnnouncement,
        imageMediaTypeFor,
        paneWidgetId,
        paneWidgetIdForFile,
      } = await import("../packages/daemon/src/lib/pane-widget.ts");
      const { publishWidgetAsset, WidgetAssetStoreError } =
        await import("../packages/daemon/src/lib/widget-asset-store.ts");
      const { readFileSync, watchFile, unwatchFile } = await import("node:fs");
      const { basename } = await import("node:path");

      const readStdin = async (): Promise<string> => {
        const chunks: Buffer[] = [];
        for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
        return Buffer.concat(chunks).toString("utf8");
      };

      let announcement: string;
      let watchedFile: string | null = null;
      let refreshAnnouncement: (() => string) | null = null;
      try {
        const friendlyShow = command === "show";
        const file = friendlyShow ? positionals[1] : positionals[2];
        if (friendlyShow && !file) {
          throw new PaneWidgetRefusal("empty", "Usage: tmux-ide show <file>");
        }
        const id = friendlyShow
          ? paneWidgetIdForFile(file ?? "")
          : paneWidgetId(positionals[1] ?? "");
        if (id === "markdown") {
          if (file) {
            const publish = (): string => {
              const asset = publishWidgetAsset(readFileSync(file), {
                media: "text/markdown",
                name: basename(file),
              });
              return buildMarkdownAssetAnnouncement(asset.assetId, basename(file));
            };
            announcement = publish();
            watchedFile = file;
            refreshAnnouncement = publish;
          } else {
            announcement = buildMarkdownAnnouncement(await readStdin());
          }
        } else if (id === "image") {
          if (!file) throw new PaneWidgetRefusal("empty", "The image widget needs a file path.");
          const publish = (): string => {
            const media = imageMediaTypeFor(file);
            if (!media) {
              throw new PaneWidgetRefusal(
                "unsupported-media",
                `"${basename(file)}" is not a supported raster image.`,
              );
            }
            const asset = publishWidgetAsset(readFileSync(file), {
              media: media as
                | "image/png"
                | "image/jpeg"
                | "image/gif"
                | "image/webp"
                | "image/avif",
              name: basename(file),
            });
            return buildImageAssetAnnouncement(asset.assetId, { name: basename(file) });
          };
          announcement = publish();
          watchedFile = file;
          refreshAnnouncement = publish;
        } else {
          const source = file ? readFileSync(file, "utf8") : await readStdin();
          announcement = buildCardAnnouncement(JSON.parse(source) as unknown);
        }
      } catch (error) {
        const message =
          error instanceof PaneWidgetRefusal || error instanceof WidgetAssetStoreError
            ? error.message
            : `The widget input could not be read: ${(error as Error).message}`;
        if (json) {
          console.log(JSON.stringify({ ok: false, error: message }, null, 2));
        } else {
          console.error(message);
        }
        process.exit(1);
      }

      if (json) {
        // Machine callers want the line to emit themselves, not a held pane.
        console.log(JSON.stringify({ ok: true, announcement }, null, 2));
        break;
      }

      process.stdout.write(announcement);
      if (watchedFile && refreshAnnouncement) {
        const source = watchedFile;
        const refresh = refreshAnnouncement;
        watchFile(source, { interval: 750 }, (current, previous) => {
          if (current.mtimeMs === previous.mtimeMs && current.size === previous.size) return;
          try {
            process.stdout.write(PANE_WIDGET_RESTORE_SEQUENCE + refresh());
          } catch (error) {
            process.stderr.write(
              `tmux-ide ${command} could not refresh: ${(error as Error).message}\n`,
            );
          }
        });
      }
      // Hold the pane. The process is doing nothing, but it is what Ctrl-C has
      // to reach for the restore to be the user's own action rather than ours.
      const hold = setInterval(() => undefined, 1 << 30);
      const restore = (): void => {
        clearInterval(hold);
        if (watchedFile) unwatchFile(watchedFile);
        process.stdout.write(PANE_WIDGET_RESTORE_SEQUENCE);
        process.exit(0);
      };
      process.on("SIGINT", restore);
      process.on("SIGTERM", restore);
      break;
    }

    case "serve": {
      // The local control socket (M23.3): NDJSON verbs + pushed agent-status
      // events over a 0600 Unix socket. Foreground on purpose — the process
      // the user (or their agent loop) started is the process they own; see
      // the host tradeoff in control/server.ts.
      const { startControlServer, defaultControlSocketPath } =
        await import("../packages/daemon/src/control/server.ts");
      const socketPath =
        typeof socketFlag === "string"
          ? socketFlag
          : (positionals[1] ?? defaultControlSocketPath());
      const server = await startControlServer({
        socketPath,
        log: (m) => console.error(`[serve] ${m}`),
      });
      let closing = false;
      const shutdown = () => {
        if (closing) return;
        closing = true;
        // Unlinks the socket and EOFs every client before exiting.
        void server.close().then(() => process.exit(0));
      };
      process.on("SIGTERM", shutdown);
      process.on("SIGINT", shutdown);
      await new Promise(() => {}); // the server owns the process lifetime
      break;
    }
    case "chat": {
      // The chat pane's placeholder (#893): a plain-text viewer of a daemon
      // chat over the 0600 chat socket. Typed lines go to the chat as prompts.
      const chatId = positionals[1];
      if (!chatId) {
        throw new IdeError("Usage: tmux-ide chat <chatId>", { code: "USAGE", exitCode: 1 });
      }
      const [{ runChatViewer }, { defaultChatSocketPath }] = await Promise.all([
        import("../packages/daemon/src/chat/chat-viewer.ts"),
        import("../packages/daemon/src/chat/chat-viewer-socket.ts"),
      ]);
      const controller = new AbortController();
      process.once("SIGINT", () => controller.abort());
      process.once("SIGTERM", () => controller.abort());
      const code = await runChatViewer({
        socketPath: defaultChatSocketPath(),
        chatId,
        input: process.stdin,
        output: process.stdout,
        signal: controller.signal,
      });
      process.exit(code);
      break;
    }

    case "web": {
      throw new IdeError(
        "The Web GUI is not included in the OpenTUI beta. Run `tmux-ide app` for the supported interface.",
        { code: "WEB_GUI_NOT_INCLUDED", exitCode: 1 },
      );
    }

    case "command-center": {
      const {
        CommandCenterHostError,
        CommandCenterTokenError,
        commandCenterOptionsFromArgs,
        startCommandCenter,
      } = await import("../packages/daemon/src/command-center/index.ts");
      try {
        await startCommandCenter(commandCenterOptionsFromArgs(values));
      } catch (error) {
        if (error instanceof CommandCenterTokenError || error instanceof CommandCenterHostError) {
          throw new IdeError(error.message, { code: "USAGE", exitCode: 1 });
        }
        throw error;
      }
      break;
    }

    case "server":
      throw new IdeError("`tmux-ide server` was removed. Use `tmux-ide --headless` instead.", {
        code: "USAGE",
        exitCode: 1,
      });

    case "help":
      printHelp();
      break;

    default:
      throw new IdeError(`Unknown command: ${command}\nRun "tmux-ide help" for usage.`, {
        code: "USAGE",
        exitCode: 1,
      });
  }
} catch (error) {
  if (error instanceof IdeError) {
    printCommandError(error, { json });
  } else if (error instanceof TmuxError) {
    const { told, code, exitCode, cause } = error;
    printCommandError(new TmuxError(told, code, { cause, exitCode }), { json });
  } else {
    throw error;
  }
}
