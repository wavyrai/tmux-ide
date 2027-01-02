import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { sourceFiles } from "../../test-support/folder-imports.ts";
import {
  nodeTimeLimits,
  processStarts,
  softTmuxLimits,
  startListProblems,
} from "../../test-support/process-starts.ts";

/**
 * Every place in the product that starts tmux itself stands in tmux-starts.txt:
 * the command line, and all packages. Each has its own answer to which server it
 * reaches, how text is quoted, how long it may take and what a failure looks
 * like. They move to one entry, so the list may only get shorter: a new start
 * fails here, and so does a line that is gone.
 *
 * A caller of a wrapper, such as `runTmux`, isn't on the list; the wrapper is.
 * A line with # says why the next one stays.
 */
const REPO = fileURLToPath(new URL("../../../../", import.meta.url));
const LIST = fileURLToPath(new URL("./tmux-starts.txt", import.meta.url));

const listed = () =>
  readFileSync(LIST, "utf8")
    .split("\n")
    .filter((line) => line && !line.startsWith("#"));

/** The one entry. In the end it is the only file that starts tmux. */
const ENTRY = "packages/tmux-bridge/src/start.ts";

/**
 * Starts whose text doesn't name the program, and that never run tmux. An entry
 * stands for one start and says what it runs. If one can run tmux, it belongs in
 * tmux-starts.txt. Never give these functions tmux to run: that isn't seen here.
 */
const OTHER_PROGRAMS: readonly (readonly [start: string, runs: string])[] = [
  ["bin/cli.ts: execBunWidget, execFileSync launch.bin", "A screen of our own."],
  ["bin/cli.ts: execBunWidget, execFileSync launch.bin", "A screen of our own."],
  ["packages/daemon/src/chat/agent-process.ts: constructor, spawn launch.command", "An agent."],
  [
    "packages/daemon/src/chat/claude-agent-command.ts: probeClaudeAgent, spawn launch.command",
    "An agent.",
  ],
  ["packages/daemon/src/chat/claude-agent-command.ts: runInstall, spawn command!", "npm."],
  [
    "packages/daemon/src/chat/claude-agent-command.ts: runVersion, execFile path",
    "An agent, for its version.",
  ],
  [
    "packages/daemon/src/chat/claude-login.ts: probeOnce, spawn command",
    "An agent, for its login state.",
  ],
  ["packages/daemon/src/doctor.ts: tunnelCli, execSync cmd", "A tunnel program, for its version."],
  [
    "packages/daemon/src/launch.ts: runBeforeHook, execSync command",
    "The project's own `before` line. It is the user's.",
  ],
  [
    "packages/daemon/src/lib/canonical-daemon-bootstrap.ts: spawnOwner, spawn process.execPath",
    "Node, with our daemon.",
  ],
  [
    "packages/daemon/src/lib/daemon-service-manager.ts: runCommand, execFile file",
    "launchctl or systemctl.",
  ],
  [
    "packages/daemon/src/lib/daemon-session-monitor.ts: execMonitorCommandAsync, execFile executable",
    "lsof and ps.",
  ],
  [
    "packages/daemon/src/lib/development-app.ts: launchDevelopmentApp, spawn admittedLaunch.bin",
    "A screen of our own.",
  ],
  [
    "packages/daemon/src/lib/development-build-manager.ts: command, execute executable",
    "git, node, bun, pnpm and what they build.",
  ],
  [
    "packages/daemon/src/lib/development-lifecycle.ts: startDevelopmentInstanceUnderLock, spawn launch.executable",
    "Node, with our daemon.",
  ],
  [
    "packages/daemon/src/lib/development-ssh.ts: developmentSshHandshake, hands on execFile",
    "Node, with our command line.",
  ],
  [
    "packages/daemon/src/lib/managed-installer-update.ts: runManagedInstallerUpdate, hands on execFileSync",
    "The installer.",
  ],
  [
    "packages/daemon/src/lib/project-init-runner.ts: runInit, hands on spawn",
    "Our command line, for `init`.",
  ],
  [
    "packages/daemon/src/lib/project-readiness-probe.ts: runCommand, execFile executable",
    "git or an agent, for its version. tmux has a function of its own there.",
  ],
  [
    "packages/daemon/src/lib/project-start.ts: runProgram, spawn program.file",
    "Our command line, for a project.",
  ],
  [
    "packages/daemon/src/lib/remote-daemon-lifecycle.ts: startInstalledRemoteDaemon, hands on spawn",
    "ssh.",
  ],
  [
    "packages/daemon/src/lib/update.ts: runUpdate, execFileSync executable",
    "npm, pnpm, bun or the installer.",
  ],
  [
    "packages/daemon/src/lib/update.ts: runUpdate, hands on execFileSync",
    "npm, pnpm, bun or the installer.",
  ],
  [
    "packages/daemon/src/plugins/plugin-exec.ts: runPluginExec, hands on nodeSpawn",
    "A plugin's command. It is the plugin's.",
  ],
  [
    "packages/daemon/src/plugins/supervisor.ts: #spawn, spawn command",
    "Node or our command line, with the plugin host.",
  ],
  [
    "packages/daemon/src/plugins/worktree-calls.ts: cliRunner, spawn file!",
    "Our command line, for worktrees.",
  ],
  [
    "packages/daemon/src/tmux-upgrade/io.ts: startWorker, spawn process.execPath",
    "Node, with our command line.",
  ],
  ["packages/daemon/src/tui/chrome/notify.ts: playPingSound, spawn argv[0]!", "A sound player."],
  [
    "packages/daemon/src/tui/chrome/notify.ts: sendSystemNotification, execFileSync cmd",
    "A notification program.",
  ],
  [
    "packages/daemon/src/tui/mirror/runtime/host-local-tmux-adapter.ts: writeMacClipboard, hands on execFile",
    "pbcopy.",
  ],
  [
    "packages/daemon/src/tui/mirror/runtime/terminal-link-opener.ts: openTerminalLink, spawn command",
    "open or xdg-open.",
  ],
  ["packages/tmux-bridge/src/refused-socket.ts: lsof, execFileSync LSOF", "lsof."],
  [
    "packages/tmux-bridge/src/run-program.ts: runProgram, execFile program",
    "What its caller names. tmux only for the entry.",
  ],
  ["packages/tmux-bridge/src/runner.ts: _spawner, hands on spawn", "tsx, for the session monitor."],
];

function productFiles(): string[] {
  const packages = readdirSync(join(REPO, "packages"))
    .map((name) => `packages/${name}/src`)
    .filter((folder) => existsSync(join(REPO, folder)));
  return [
    "bin/cli.ts",
    ...packages.flatMap((folder) =>
      sourceFiles(join(REPO, folder))
        .filter((file) => !/(?:^|\/)(?:__tests__|__fixtures__)\//u.test(file))
        .map((file) => `${folder}/${file}`),
    ),
  ];
}

describe("programs that the product starts", () => {
  // It reads every file, and a busy CI machine can take several times longer.
  it("start tmux only where the list says so", { timeout: 60_000 }, () => {
    const files = productFiles();
    expect(files).toContain(ENTRY);
    const starts = files
      .filter((file) => file !== ENTRY)
      .flatMap((file) => processStarts(file, readFileSync(join(REPO, file), "utf8")));
    const others = OTHER_PROGRAMS.map(([line]) => line);
    const isOther = ({ line, program }: (typeof starts)[number]) =>
      program === "open" && others.includes(line);
    const lines = (other: boolean) =>
      starts.filter((start) => isOther(start) === other).map(({ line }) => line);
    const problems = [
      ...startListProblems(
        listed(),
        lines(false),
        `If this starts tmux, use a function of ${ENTRY}, such as readTmux. ` +
          "If it never does, add it to OTHER_PROGRAMS with what it starts. Only a moved or " +
          "renamed function may change its line in the list.",
      ),
      ...startListProblems(
        others,
        lines(true),
        "One more start than OTHER_PROGRAMS has for this function. If it never starts tmux, add it " +
          "there once more; if it does, use a function that is there already.",
      ),
    ];
    expect(problems.join("\n")).toBe("");
  });
});

describe("a tmux call with a time limit", () => {
  // On Linux, a tmux that waits for a full queue doesn't end on SIGTERM, and Node waits on (#1267).
  it("ends with SIGKILL", { timeout: 60_000 }, () => {
    const lines = listed();
    const starts = (file: string) =>
      file === ENTRY || lines.some((line) => line.startsWith(`${file}: `));
    const soft = productFiles().flatMap((file) =>
      softTmuxLimits(file, readFileSync(join(REPO, file), "utf8"), starts(file)),
    );
    expect(soft, 'Add `killSignal: "SIGKILL"`.').toEqual([]);
  });

  it.each([
    ["a call", "execFile(tmux, args, { timeout: 5 })", true, 1],
    ["another signal", 'execFile(tmux, args, { timeout: 5, killSignal: "SIGTERM" })', true, 1],
    ["options in a variable", "const options = { timeout: 5 };", true, 1],
    ["a short property", "const run = (timeout) => execFile(tmux, args, { timeout });", true, 1],
    ["a wrapper, in any file", "runTmux(args, { timeout: 5 })", false, 1],
    ["SIGKILL", 'execFile(tmux, args, { timeout: 5, killSignal: "SIGKILL" })', true, 0],
    ["another program", 'execFile("/bin/ps", args, { timeout: 5 })', true, 0],
    ["the version", 'execFile(tmux, ["-V"], { timeout: 5 })', true, 1],
    ["a file without tmux", "execFile(git, args, { timeout: 5 })", false, 0],
  ])("is judged right: %s", (_, call, starts, count) => {
    expect(softTmuxLimits("a.ts", `function f() { ${call} }`, starts)).toHaveLength(count);
  });
});

/**
 * Calls with Node's own `timeout`, which can give a late answer as an empty or a
 * shorter one (see run-program.ts). What that does at worst in each was looked at
 * on card #1198. This list may only get shorter.
 */
const NODE_LIMITS: readonly string[] = [
  "packages/daemon/src/chat/claude-agent-command.ts: runVersion, path",
  'packages/daemon/src/lib/archive-lock.ts: startedLater, "/bin/ps"',
  "packages/daemon/src/lib/daemon-service-manager.ts: runCommand, file",
  "packages/daemon/src/lib/development-build-manager.ts: command, executable",
  'packages/daemon/src/lib/development-container.ts: developmentContainer, "/usr/bin/ssh-keygen"',
  'packages/daemon/src/lib/development-container.ts: run, "docker"',
  'packages/daemon/src/lib/development-diagnostics.ts: developmentDiagnostics, "git"',
  "packages/daemon/src/lib/development-ssh.ts: developmentSshHandshake, authority.executable",
  'packages/daemon/src/lib/orphaned-control-clients.ts: listProcesses, "/bin/ps"',
  "packages/daemon/src/lib/project-readiness-probe.ts: runCommand, executable",
  'packages/daemon/src/lib/project-resolver.ts: runGit, "git"',
  'packages/daemon/src/lib/tmux-server-process.ts: readProcessStartMark, "/bin/ps"',
  'packages/daemon/src/lib/tmux-server-registration.ts: tmuxServerProcessReplaced, "/bin/ps"',
  'packages/daemon/src/lib/tmux-socket-keeper.ts: touch, "/usr/bin/touch"',
  'packages/daemon/src/tui/detect/process-tree.ts: readProcessTableAsync, "ps"',
  'packages/daemon/src/tui/mirror/runtime/host-local-tmux-adapter.ts: runTmux, "tmux"',
];

describe("a program with a time limit that the daemon doesn't wait for", () => {
  it("runs through runProgram", { timeout: 60_000 }, () => {
    const actual = productFiles().flatMap((file) =>
      nodeTimeLimits(file, readFileSync(join(REPO, file), "utf8")),
    );
    const whatToDo = "Use runProgram of @tmux-ide/tmux-bridge, which fails at its limit.";
    expect(startListProblems(NODE_LIMITS, actual, whatToDo).join("\n")).toBe("");
  });

  const IMPORT = `import { execFile, execFileSync } from "node:child_process";\n`;
  it.each([
    ["a call", 'execFile("ps", [], { timeout: 5 }, done)', 1],
    ["a promise", 'promisify(execFile)("ps", [], { timeout: 5 })', 1],
    ["a promise with a name", 'const run = promisify(execFile); run("ps", [], { timeout: 5 })', 1],
    ["a short property", 'execFile("ps", [], { timeout }, done)', 1],
    ["a call that waits", 'execFileSync("ps", [], { timeout: 5 })', 0],
    ["no limit", 'execFile("ps", [], {}, done)', 0],
    ["a limit of something else", 'execFile("ps", [], {}, done); wait({ timeout: 5 })', 0],
  ])("is judged right: %s", (_, call, count) => {
    expect(nodeTimeLimits("a.ts", `${IMPORT}function f() { ${call}; }`)).toHaveLength(count);
  });
});

describe("the check itself", () => {
  const lines = (source: string) => processStarts("a.ts", source).map(({ line }) => line);
  const IMPORT = `import { execFile, execFileSync, spawn, execSync } from "node:child_process";\n`;

  it.each([
    ["a call", `${IMPORT}function f() { execFileSync("tmux", []); }`, 'f, execFileSync "tmux"'],
    ["a path", `${IMPORT}const f = () => spawn("/opt/bin/tmux", []);`, 'f, spawn "/opt/bin/tmux"'],
    [
      "a shell line",
      `${IMPORT}function f() { execSync("cd /; tmux ls"); }`,
      'f, execSync "cd /; tmux ls"',
    ],
    ["a shell", `${IMPORT}function f() { spawn("sh", ["-c", line]); }`, 'f, spawn "sh"'],
    ["a variable", `${IMPORT}function f() { spawn(file, []); }`, "f, spawn file"],
    [
      "another name",
      `import { spawn as go } from "child_process";\nfunction f() { go("tmux"); }`,
      'f, go "tmux"',
    ],
    [
      "the whole module",
      `import * as cp from "node:child_process";\nfunction f() { cp.exec("tmux ls"); }`,
      'f, cp.exec "tmux ls"',
    ],
    [
      "the default export",
      `import cp from "node:child_process";\nfunction f() { cp.spawn("tmux"); }`,
      'f, cp.spawn "tmux"',
    ],
    [
      "a promise",
      `${IMPORT}const run = promisify(execFile);\nfunction f() { run("tmux"); }`,
      'f, run "tmux"',
    ],
    [
      "a require",
      `function f() { const { spawn } = require("node:child_process");\nspawn("tmux"); }`,
      'f, spawn "tmux"',
    ],
    [
      "an import()",
      `async function f() { const cp = await import("node:child_process");\ncp.spawn("tmux"); }`,
      'f, cp.spawn "tmux"',
    ],
    [
      "an import() in place",
      `async function f() { (await import("node:child_process")).spawn("tmux"); }`,
      'f, (await import("node:child_process")).spawn "tmux"',
    ],
    [
      "a terminal",
      `import * as pty from "node-pty";\nfunction f() { pty.spawn("tmux", [], {}); }`,
      'f, pty.spawn "tmux"',
    ],
    ["Bun", `function f() { Bun.spawnSync(["tmux", "ls"]); }`, 'f, Bun.spawnSync ["tmux", "ls"]'],
    [
      "a name in brackets",
      `import * as cp from "node:child_process";\nfunction f() { cp["spawn"]("tmux"); }`,
      'f, cp["spawn"] "tmux"',
    ],
    [
      "a function of Bun by import",
      `import { spawn } from "bun";\nfunction f() { spawn(["tmux"]); }`,
      'f, spawn ["tmux"]',
    ],
    [
      "quotes in a shell line",
      `${IMPORT}function f() { execSync("'tmux' ls"); }`,
      `f, execSync "'tmux' ls"`,
    ],
    [
      "tmux behind another program",
      `${IMPORT}function f() { spawn("nice", ["tmux", "ls"]); }`,
      'f, spawn "nice"',
    ],
    [
      "a re-export",
      `export { spawn } from "node:child_process";`,
      "(top), hands on node:child_process",
    ],
    [
      "a default in a pattern",
      `${IMPORT}function f(o) { const { run = execFile } = o; }`,
      "f, hands on execFile",
    ],
    [
      "a default for a caller",
      `${IMPORT}function f(run = execFileSync) {}`,
      "f, hands on execFileSync",
    ],
    [
      "a function in an object",
      `${IMPORT}function f() { return go({ execFile }); }`,
      "f, hands on execFile",
    ],
    [
      "a command of the CLI",
      `${IMPORT}switch (a) { case "menu": execFileSync("tmux"); }`,
      'case menu, execFileSync "tmux"',
    ],
  ])("sees %s", (_, source, expected) => {
    expect(lines(source)).toEqual([`a.ts: ${expected}`]);
  });

  it("counts two starts in one function twice", () => {
    expect(lines(`${IMPORT}function f() { spawn("tmux", a); spawn("tmux", b); }`)).toHaveLength(2);
  });

  it("leaves out other programs, types and text", () => {
    const source = `${IMPORT}type Run = typeof execFile;
      function f() { execFile("git", ["log"]); execSync("tmux-ide ls"); regex.exec("tmux"); }
      const text = 'spawn("tmux")';`;
    expect(lines(source)).toEqual([]);
  });

  it("says what to do about a new start, one that is gone and a line in the wrong place", () => {
    expect(startListProblems(["a", "a", "b"], ["b", "a", "a"], "Do this.")).toEqual([]);
    expect(startListProblems(["a"], ["a", "a"], "Do this.")).toEqual(["New: a\n  Do this."]);
    expect(startListProblems(["a", "a"], ["a"], "Do this.")).toEqual([
      "Gone, so delete this line from the list, once: a",
    ]);
    expect(startListProblems(["b", "a"], ["a", "b"], "Do this.")).toEqual(["Not in order: a"]);
  });
});
