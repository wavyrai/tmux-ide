import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { createFixtureReaper } from "./__fixtures__/fixture-reaper.js";
import { CLAUDE_CODE_HARNESS } from "./chat-service.js";
import {
  CLAUDE_AGENT_BIN,
  CLAUDE_AGENT_PACKAGE,
  CLAUDE_AGENT_VERSION,
  INSTALLING_NOTICE,
  MINIMUM_CLAUDE_VERSION,
  checkClaudeVersion,
  claudeAgentDir,
  claudeAgentEnv,
  findClaude,
  installArgs,
  installClaudeAgent,
  prepareClaudeAgent,
  probeClaudeAgent,
  resolveClaudeAgentCommand,
} from "./claude-agent-command.js";

const repoRoot = new URL("../../../../", import.meta.url);
const FIXTURE = fileURLToPath(new URL("./__fixtures__/fake-acp-agent.mjs", import.meta.url));
const dirs: string[] = [];
const reaper = createFixtureReaper();

afterEach(async () => {
  await reaper.reap();
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

afterAll(() => {
  const left = reaper.alive();
  reaper.dispose();
  expect(left).toEqual([]);
});

function scratch(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "chat-933-")));
  dirs.push(dir);
  return dir;
}

/** Lays out an installed adapter, as npm --prefix does: in `<dir>/<version>`, or `prefix` itself. */
function fakeShared(
  dir: string,
  version = CLAUDE_AGENT_VERSION,
  prefix = join(dir, version),
): string {
  const pkg = join(prefix, "node_modules", ...CLAUDE_AGENT_PACKAGE.split("/"));
  mkdirSync(join(pkg, "dist"), { recursive: true });
  writeFileSync(
    join(pkg, "package.json"),
    JSON.stringify({
      name: CLAUDE_AGENT_PACKAGE,
      version,
      bin: { [CLAUDE_AGENT_BIN]: "dist/index.js" },
    }),
  );
  writeFileSync(join(pkg, "dist", "index.js"), "");
  return join(pkg, "dist", "index.js");
}

/** A `claude` that prints `said` for --version. */
function fakeClaude(dir: string, said: string): string {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "claude");
  writeFileSync(path, `#!/bin/sh\necho '${said}'\n`);
  chmodSync(path, 0o755);
  return path;
}

describe("the shared copy's directory (#933)", () => {
  it("lives under XDG_DATA_HOME, else ~/.local/share, outside any release folder", () => {
    expect(claudeAgentDir({ HOME: "/home/u", XDG_DATA_HOME: "/data" })).toBe(
      "/data/tmux-ide/agents/claude-acp",
    );
    expect(claudeAgentDir({ HOME: "/home/u" })).toBe(
      "/home/u/.local/share/tmux-ide/agents/claude-acp",
    );
    // The XDG spec ignores a relative XDG_DATA_HOME.
    expect(claudeAgentDir({ HOME: "/home/u", XDG_DATA_HOME: "data" })).toBe(
      "/home/u/.local/share/tmux-ide/agents/claude-acp",
    );
  });
});

describe("which adapter a chat runs (#933)", () => {
  it("runs the shared copy with the daemon's own Node, before any on the PATH", () => {
    const root = scratch();
    const dir = join(root, "claude-acp");
    const script = fakeShared(dir);
    // A claude-agent-acp on the PATH doesn't win over the shared copy.
    fakeClaude(join(root, "bin"), "x");
    writeFileSync(join(root, "bin", CLAUDE_AGENT_BIN), "#!/bin/sh\n");
    chmodSync(join(root, "bin", CLAUDE_AGENT_BIN), 0o755);
    expect(resolveClaudeAgentCommand({ dir, execPath: "/opt/node" })).toEqual({
      source: "shared",
      command: "/opt/node",
      args: [script],
      version: CLAUDE_AGENT_VERSION,
      dir: join(dir, CLAUDE_AGENT_VERSION),
    });
    const resolved = resolveClaudeAgentCommand({ dir });
    expect(resolved.command).toBe(process.execPath);
  });

  it("prefers the pinned version, else the newest other whole copy", () => {
    const dir = join(scratch(), "claude-acp");
    fakeShared(dir, "0.1.0");
    fakeShared(dir, "0.9.0");
    const newest = fakeShared(dir, "0.100.0");
    fakeShared(dir, "0.20.0");
    // Not a version directory: an install in progress.
    fakeShared(dir, "0.200.0", join(dir, "0.200.0.partial-1-x"));
    expect(resolveClaudeAgentCommand({ dir })).toMatchObject({
      version: "0.100.0",
      args: [newest],
    });
    const pinned = fakeShared(dir);
    expect(resolveClaudeAgentCommand({ dir })).toMatchObject({
      version: CLAUDE_AGENT_VERSION,
      args: [pinned],
    });
  });

  it("treats a half-written copy as missing", () => {
    const dir = join(scratch(), "claude-acp");
    rmSync(fakeShared(dir));
    expect(resolveClaudeAgentCommand({ dir }).source).toBe("path");
  });

  it("falls back to claude-agent-acp on the PATH when there is no shared copy", () => {
    expect(resolveClaudeAgentCommand({ dir: join(scratch(), "none") })).toEqual({
      source: "path",
      command: CLAUDE_AGENT_BIN,
      args: [],
    });
  });

  it("falls back to the PATH when the daemon doesn't run on Node", () => {
    const dir = join(scratch(), "claude-acp");
    fakeShared(dir);
    expect(resolveClaudeAgentCommand({ dir, runtimeIsNode: false }).source).toBe("path");
  });

  it("is not a dependency of the published package", () => {
    const pkg = JSON.parse(readFileSync(new URL("package.json", repoRoot), "utf8")) as {
      dependencies: Record<string, string>;
      optionalDependencies?: Record<string, string>;
    };
    expect(pkg.dependencies[CLAUDE_AGENT_PACKAGE]).toBeUndefined();
    expect(pkg.optionalDependencies?.[CLAUDE_AGENT_PACKAGE]).toBeUndefined();
  });
});

describe("the Claude Code version gate (#933)", () => {
  it("passes the minimum version and newer", () => {
    expect(MINIMUM_CLAUDE_VERSION).toBe("2.1.328");
    for (const said of [
      "2.1.328 (Claude Code)",
      "2.1.334 (Claude Code)",
      "2.1.1000",
      "2.2.0",
      "2.10.0",
      "3.0.1",
    ]) {
      expect(checkClaudeVersion({ kind: "found", path: "/u/claude", output: said })).toMatchObject({
        ok: true,
        path: "/u/claude",
      });
    }
    expect(
      checkClaudeVersion({ kind: "found", path: "/u/claude", output: "2.1.334 (Claude Code)\n" }),
    ).toEqual({ ok: true, path: "/u/claude", version: "2.1.334" });
  });

  it("refuses an older claude, naming the version found and the fix", () => {
    for (const [said, version] of [
      ["2.1.325 (Claude Code)", "2.1.325"],
      ["2.1.327", "2.1.327"],
      ["2.1.40", "2.1.40"],
      ["2.0.999", "2.0.999"],
      ["1.9.400", "1.9.400"],
    ] as const) {
      expect(checkClaudeVersion({ kind: "found", path: "/u/claude", output: said })).toEqual({
        ok: false,
        reason: `Chat needs Claude Code 2.1.328 or newer, and /u/claude is ${version}. Update it with: claude update`,
      });
    }
  });

  it("refuses when no claude is found, or it names no version", () => {
    expect(checkClaudeVersion({ kind: "missing" })).toEqual({
      ok: false,
      reason:
        "Chat needs Claude Code 2.1.328 or newer, and no claude was found. Install it with: curl -fsSL https://claude.ai/install.sh | bash",
    });
    expect(checkClaudeVersion({ kind: "found", path: "/u/claude", output: "oops\n" })).toEqual({
      ok: false,
      reason:
        "Chat needs Claude Code 2.1.328 or newer, and /u/claude --version said: oops. Update it with: claude update",
    });
  });

  it("finds the user's claude: CLAUDE_CODE_EXECUTABLE, else the PATH, else ~/.local/bin", async () => {
    const root = scratch();
    const onPath = fakeClaude(join(root, "path"), "2.1.330 (Claude Code)");
    const own = fakeClaude(join(root, "own"), "2.1.340 (Claude Code)");
    const local = fakeClaude(join(root, "home", ".local", "bin"), "2.1.329 (Claude Code)");
    const base = { HOME: join(root, "home"), PATH: `${join(root, "path")}:/usr/bin:/bin` };
    expect(await findClaude({ ...base, CLAUDE_CODE_EXECUTABLE: own })).toEqual({
      kind: "found",
      path: own,
      output: "2.1.340 (Claude Code)\n",
    });
    expect(await findClaude(base)).toMatchObject({ kind: "found", path: onPath });
    expect(await findClaude({ ...base, PATH: "/usr/bin:/bin" })).toMatchObject({
      kind: "found",
      path: local,
    });
    expect(await findClaude({ HOME: join(root, "nobody"), PATH: "/nonexistent" })).toEqual({
      kind: "missing",
    });
  });

  it("gives up on a claude that doesn't answer --version in time", async () => {
    const root = scratch();
    const slow = join(root, "slow", "claude");
    mkdirSync(dirname(slow));
    writeFileSync(slow, "#!/bin/sh\nsleep 5\necho '2.1.400 (Claude Code)'\n");
    chmodSync(slow, 0o755);
    const started = Date.now();
    expect(
      await findClaude(
        { HOME: join(root, "home"), CLAUDE_CODE_EXECUTABLE: slow },
        { timeoutMs: 200 },
      ),
    ).toEqual({ kind: "missing" });
    expect(Date.now() - started).toBeLessThan(3000);
  });
});

describe("the adapter's environment (#933)", () => {
  it("points the adapter at the user's own claude", () => {
    expect(claudeAgentEnv({ HOME: "/h", PATH: "/p" }, "/h/.local/bin/claude")).toEqual({
      HOME: "/h",
      PATH: "/p",
      CLAUDE_CODE_EXECUTABLE: "/h/.local/bin/claude",
    });
  });

  it("prepares a chat: the shared copy, run with CLAUDE_CODE_EXECUTABLE set to the claude it checked", async () => {
    const root = scratch();
    const dir = join(root, "claude-acp");
    const script = fakeShared(dir);
    const claude = fakeClaude(join(root, "bin"), "2.1.334 (Claude Code)");
    const env = { HOME: join(root, "home"), PATH: `${join(root, "bin")}:/usr/bin:/bin` };
    const installs: string[] = [];
    const prepared = await prepareClaudeAgent({
      env,
      dir,
      install: async (target) => {
        installs.push(target);
        return { ok: true };
      },
    });
    expect(installs).toEqual([]);
    expect(prepared).toEqual({
      ok: true,
      launch: {
        command: process.execPath,
        args: [script],
        env: { ...env, CLAUDE_CODE_EXECUTABLE: claude },
      },
      resolved: expect.objectContaining({ source: "shared" }),
      claude: { path: claude, version: "2.1.334" },
    });
  });

  it("refuses to prepare a chat with an old claude, and installs nothing", async () => {
    const root = scratch();
    fakeClaude(join(root, "bin"), "2.1.325 (Claude Code)");
    const installs: string[] = [];
    const prepared = await prepareClaudeAgent({
      env: { HOME: join(root, "home"), PATH: join(root, "bin") },
      dir: join(root, "claude-acp"),
      install: async (target) => {
        installs.push(target);
        return { ok: true };
      },
    });
    expect(prepared).toEqual({
      ok: false,
      reason: `Chat needs Claude Code 2.1.328 or newer, and ${join(root, "bin", "claude")} is 2.1.325. Update it with: claude update`,
    });
    expect(installs).toEqual([]);
  });

  it("installs the shared copy on first use, with a notice, and again for another version", async () => {
    const root = scratch();
    const dir = join(root, "claude-acp");
    fakeClaude(join(root, "bin"), "2.1.334 (Claude Code)");
    const env = { HOME: join(root, "home"), PATH: `${join(root, "bin")}:/usr/bin:/bin` };
    const notes: string[] = [];
    const installs: string[] = [];
    const install = async (target: string) => {
      installs.push(target);
      fakeShared(target);
      return { ok: true } as const;
    };
    const first = await prepareClaudeAgent({ env, dir, install, note: (t) => notes.push(t) });
    expect(notes).toEqual([INSTALLING_NOTICE]);
    expect(first.ok && first.resolved.source).toBe("shared");
    // Installed now: the next chat installs nothing.
    await prepareClaudeAgent({ env, dir, install, note: (t) => notes.push(t) });
    expect(installs).toEqual([dir]);
    // Only another version is there: install the pinned one.
    const older = join(root, "older");
    fakeShared(older, "0.100.0");
    const second = await prepareClaudeAgent({ env, dir: older, install });
    expect(second.ok && second.resolved.source === "shared" && second.resolved.version).toBe(
      CLAUDE_AGENT_VERSION,
    );
    // A half-written pinned copy counts as missing.
    const broken = join(root, "broken");
    rmSync(fakeShared(broken));
    await prepareClaudeAgent({ env, dir: broken, install });
    expect(installs).toEqual([dir, older, broken]);
  });

  it("runs an older shared copy when the install fails", async () => {
    const root = scratch();
    const dir = join(root, "claude-acp");
    const script = fakeShared(dir, "0.100.0");
    fakeClaude(join(root, "bin"), "2.1.334 (Claude Code)");
    const prepared = await prepareClaudeAgent({
      env: { HOME: join(root, "home"), PATH: join(root, "bin") },
      dir,
      install: async () => ({ ok: false, reason: "no network" }),
    });
    expect(prepared).toMatchObject({
      ok: true,
      launch: { args: [script] },
      resolved: { source: "shared", version: "0.100.0" },
    });
  });

  it("says why when the install fails and nothing else can run", async () => {
    const root = scratch();
    fakeClaude(join(root, "bin"), "2.1.334 (Claude Code)");
    const prepared = await prepareClaudeAgent({
      env: { HOME: join(root, "home"), PATH: join(root, "bin") },
      dir: join(root, "claude-acp"),
      install: async () => ({ ok: false, reason: "no network" }),
    });
    expect(prepared).toEqual({ ok: false, reason: "no network" });
  });

  it("runs claude-agent-acp from the PATH when the install fails and the PATH has one", async () => {
    const root = scratch();
    const bin = join(root, "bin");
    const claude = fakeClaude(bin, "2.1.334 (Claude Code)");
    writeFileSync(join(bin, CLAUDE_AGENT_BIN), "#!/bin/sh\n");
    chmodSync(join(bin, CLAUDE_AGENT_BIN), 0o755);
    const env = { HOME: join(root, "home"), PATH: bin };
    const prepared = await prepareClaudeAgent({
      env,
      dir: join(root, "claude-acp"),
      install: async () => ({ ok: false, reason: "no network" }),
    });
    expect(prepared).toMatchObject({
      ok: true,
      launch: { command: CLAUDE_AGENT_BIN, args: [], env: { CLAUDE_CODE_EXECUTABLE: claude } },
    });
  });

  it("is how the Claude Code harness launches a chat", async () => {
    const root = scratch();
    const claude = fakeClaude(join(root, "bin"), "2.1.334 (Claude Code)");
    const data = join(root, "data");
    const script = fakeShared(join(data, "tmux-ide", "agents", "claude-acp"));
    const env = { HOME: join(root, "home"), XDG_DATA_HOME: data, PATH: join(root, "bin") };
    const launch = CLAUDE_CODE_HARNESS.launch(env);
    if (typeof launch !== "function") throw new Error("the harness must prepare each start");
    expect(await launch(() => {})).toMatchObject({
      ok: true,
      launch: {
        command: process.execPath,
        args: [script],
        env: { ...env, CLAUDE_CODE_EXECUTABLE: claude },
      },
    });
  });
});

describe("installing the shared copy (#933)", () => {
  it("asks npm for the pinned adapter without its optional Claude Code binary or scripts", () => {
    expect(installArgs("/d")).toEqual([
      "install",
      "--prefix",
      "/d",
      "--omit=optional",
      "--ignore-scripts",
      "--save-exact",
      "--no-audit",
      "--no-fund",
      "--loglevel=error",
      `${CLAUDE_AGENT_PACKAGE}@0.114.0`,
    ]);
  });

  /**
   * A stand-in npm: lays out the adapter under --prefix. NPM_MODE=fail exits 1,
   * empty exits 0 having laid out nothing, sleep writes its pid and hangs.
   */
  function standInNpm(root: string): string[] {
    const npm = join(root, "npm.mjs");
    writeFileSync(
      npm,
      `import { mkdirSync, writeFileSync } from "node:fs";
       import { join } from "node:path";
       const args = process.argv.slice(2);
       const mode = process.env.NPM_MODE;
       if (mode === "fail") { console.error("npm error code E404"); process.exit(1); }
       if (mode === "empty") process.exit(0);
       if (mode === "sleep") { writeFileSync(process.env.NPM_PID, String(process.pid)); setTimeout(() => {}, 30000); }
       else {
         const prefix = args[args.indexOf("--prefix") + 1];
         const pkg = join(prefix, "node_modules", "@agentclientprotocol", "claude-agent-acp");
         mkdirSync(join(pkg, "dist"), { recursive: true });
         writeFileSync(join(pkg, "package.json"), JSON.stringify({ version: "0.114.0", bin: "dist/index.js" }));
         writeFileSync(join(pkg, "dist", "index.js"), "");
       }`,
    );
    return [process.execPath, npm];
  }

  it("installs beside the pinned directory and renames it in only when npm succeeded", async () => {
    const root = scratch();
    const dir = join(root, "agents", "claude-acp");
    fakeShared(dir, "0.100.0");
    const npm = standInNpm(root);
    const failed = await installClaudeAgent({
      dir,
      env: { ...process.env, NPM_MODE: "fail" },
      npm,
    });
    expect(failed).toEqual({
      ok: false,
      reason:
        "Couldn't install Claude Code's chat agent: npm exited with code 1 (npm error code E404). Run in a terminal: tmux-ide doctor --agents --fix",
    });
    expect(resolveClaudeAgentCommand({ dir })).toMatchObject({ version: "0.100.0" });
    expect(await installClaudeAgent({ dir, env: process.env, npm })).toEqual({ ok: true });
    expect(resolveClaudeAgentCommand({ dir })).toMatchObject({
      source: "shared",
      version: "0.114.0",
      dir: join(dir, "0.114.0"),
    });
    // The older copy stays for any adapter still running it; nothing else is left.
    expect(readdirSync(dir).sort()).toEqual(["0.100.0", "0.114.0"]);
  });

  it("repairs a half-written pinned copy, leaving only the new one", async () => {
    const root = scratch();
    const dir = join(root, "claude-acp");
    rmSync(fakeShared(dir));
    expect(await installClaudeAgent({ dir, env: process.env, npm: standInNpm(root) })).toEqual({
      ok: true,
    });
    expect(resolveClaudeAgentCommand({ dir })).toMatchObject({
      source: "shared",
      version: CLAUDE_AGENT_VERSION,
      dir: join(dir, CLAUDE_AGENT_VERSION),
    });
    expect(readdirSync(dir)).toEqual([CLAUDE_AGENT_VERSION]);
  });

  it("keeps a whole pinned copy another install finished meanwhile", async () => {
    const root = scratch();
    const dir = join(root, "claude-acp");
    const kept = fakeShared(dir);
    writeFileSync(kept, "// the running copy");
    expect(await installClaudeAgent({ dir, env: process.env, npm: standInNpm(root) })).toEqual({
      ok: true,
    });
    expect(readFileSync(kept, "utf8")).toBe("// the running copy");
    expect(readdirSync(dir)).toEqual([CLAUDE_AGENT_VERSION]);
  });

  it("keeps the working copy when npm succeeds without installing the adapter", async () => {
    const root = scratch();
    const dir = join(root, "claude-acp");
    fakeShared(dir, "0.100.0");
    expect(
      await installClaudeAgent({
        dir,
        env: { ...process.env, NPM_MODE: "empty" },
        npm: standInNpm(root),
      }),
    ).toEqual({
      ok: false,
      reason:
        "Couldn't install Claude Code's chat agent: npm finished, but the adapter isn't there. Run in a terminal: tmux-ide doctor --agents --fix",
    });
    expect(resolveClaudeAgentCommand({ dir })).toMatchObject({ version: "0.100.0" });
    expect(readdirSync(dir)).toEqual(["0.100.0"]);
  });

  it("stops npm when it takes too long, and leaves nothing behind", async () => {
    const root = scratch();
    const dir = join(root, "claude-acp");
    const pidFile = join(root, "npm.pid");
    const result = await installClaudeAgent({
      dir,
      env: { ...process.env, NPM_MODE: "sleep", NPM_PID: pidFile },
      npm: standInNpm(root),
      timeoutMs: 1000,
    });
    expect(result).toEqual({
      ok: false,
      reason:
        "Couldn't install Claude Code's chat agent: npm took longer than 1 s. Run in a terminal: tmux-ide doctor --agents --fix",
    });
    const pid = Number(readFileSync(pidFile, "utf8"));
    await new Promise((settle) => setTimeout(settle, 100));
    expect(() => process.kill(pid, 0)).toThrow();
    expect(readdirSync(dir)).toEqual([]);
  });

  it("removes partial installs left an hour ago, and not newer ones", async () => {
    const root = scratch();
    const dir = join(root, "claude-acp");
    const stale = join(dir, "0.114.0.partial-1-a");
    const fresh = join(dir, "0.114.0.partial-2-b");
    mkdirSync(stale, { recursive: true });
    mkdirSync(fresh);
    const hourAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
    utimesSync(stale, hourAgo, hourAgo);
    expect(await installClaudeAgent({ dir, env: process.env, npm: standInNpm(root) })).toEqual({
      ok: true,
    });
    expect(readdirSync(dir).sort()).toEqual(["0.114.0", "0.114.0.partial-2-b"]);
  });

  it("says when npm itself can't run", async () => {
    const dir = join(scratch(), "claude-acp");
    expect(
      await installClaudeAgent({ dir, env: process.env, npm: ["/nonexistent/npm"] }),
    ).toMatchObject({ ok: false, reason: expect.stringContaining("ENOENT") });
    expect(readdirSync(dir)).toEqual([]);
  });
});

describe("the health check (#933)", () => {
  const launch = (env: NodeJS.ProcessEnv) => ({
    command: process.execPath,
    args: [FIXTURE],
    env: { ...process.env, ...reaper.env, ...env },
  });

  it("goes as far as session/new", async () => {
    const cwd = tmpdir();
    expect(await probeClaudeAgent(launch({}), { cwd })).toEqual({ kind: "ready", agent: null });
    // initialize passes without a usable claude; session/new is where it fails.
    expect(
      await probeClaudeAgent(
        launch({ FAKE_ACP_NEW_SESSION_ERROR: "Claude native binary not found for darwin-arm64." }),
        { cwd },
      ),
    ).toEqual({
      kind: "session_refused",
      agent: null,
      message: "Claude native binary not found for darwin-arm64.",
    });
  });

  it("tells an agent that isn't there from one that never answers", async () => {
    const cwd = tmpdir();
    expect(
      await probeClaudeAgent(
        { command: CLAUDE_AGENT_BIN, args: [], env: { PATH: "/nonexistent" } },
        { cwd },
      ),
    ).toMatchObject({ kind: "not_started", exit: { kind: "spawn_failed" } });
    expect(
      await probeClaudeAgent(
        { command: process.execPath, args: ["-e", "setTimeout(() => {}, 5000)"], env: {} },
        { cwd, timeoutMs: 200 },
      ),
    ).toEqual({ kind: "silent", afterMs: 200, step: "initialize" });
  });
});
