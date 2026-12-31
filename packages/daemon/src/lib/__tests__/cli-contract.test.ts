import { afterAll, describe, it, expect, vi } from "vitest";
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { stripVTControlCharacters } from "node:util";

// These run the built bin/cli.js, which `test:unit` builds first.
const cli = join(dirname(fileURLToPath(import.meta.url)), "../../../../../bin/cli.js");

/** A command that waits for something is ended: plain `tmux-ide` stays open as the app. */
const COMMAND_LIMIT_MS = 20_000;
vi.setConfig({ testTimeout: 5 * COMMAND_LIMIT_MS });

// Nothing here may find the person's own daemon, settings or tmux server.
const own = mkdtempSync(join(tmpdir(), "tmux-ide-cli-own-"));
const ownEnvironment = {
  ...Object.fromEntries(
    Object.entries(process.env).filter(
      ([name]) => !name.startsWith("TMUX_IDE_") && !["TMUX", "TMUX_PANE"].includes(name),
    ),
  ),
  HOME: own,
  TMUX_IDE_HOME: join(own, "state"),
  TMUX_IDE_CLI_NO_AUTOSTART: "1",
  TMUX_IDE_TMUX_SOCKET_PATH: join(own, "no-server.sock"),
};
afterAll(() => rmSync(own, { recursive: true, force: true }));

function makeProject(config = "name: test-session\nrows:\n  - panes:\n      - title: Shell\n") {
  const dir = mkdtempSync(join(tmpdir(), "tmux-ide-cli-test-"));
  writeFileSync(join(dir, "ide.yml"), config);
  return dir;
}

function makeWorkspaceProject() {
  const dir = mkdtempSync(join(tmpdir(), "tmux-ide-cli-workspace-test-"));
  mkdirSync(join(dir, ".tmux-ide"), { recursive: true });
  writeFileSync(
    join(dir, ".tmux-ide", "workspace.yml"),
    "version: 1\nname: workspace-session\nterminal:\n  rows:\n    - panes:\n        - title: Shell\n",
  );
  return dir;
}

function runCli(
  args: string[],
  { cwd = own, env = {} }: { cwd?: string; env?: NodeJS.ProcessEnv } = {},
) {
  // spawnSync leaves out what is undefined.
  const result = spawnSync(process.execPath, ["--no-warnings", cli, ...args], {
    cwd,
    env: { ...ownEnvironment, ...env },
    encoding: "utf-8",
    timeout: COMMAND_LIMIT_MS,
    killSignal: "SIGKILL",
  });
  if (result.error) throw result.error;
  return result;
}

describe("the built command line", () => {
  it("treats an unknown first positional as a start target path", () => {
    const missingDir = join(tmpdir(), "tmux-ide-missing-project");
    const result = runCli([missingDir]);

    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/No workspace config found in/);
    expect(result.stderr).not.toMatch(/Unknown command:/);
  });

  it("returns a structured start json error when workspace config is missing for an explicit path", () => {
    const missingDir = join(tmpdir(), "tmux-ide-missing-project-json");
    const result = runCli([missingDir, "--json"]);

    expect(result.status).not.toBe(0);
    const payload = JSON.parse(result.stderr);
    expect(payload.code).toBe("CONFIG_NOT_FOUND");
    expect(payload.error).toMatch(/No workspace config found in/);
    expect(payload.error).toMatch(/tmux-ide init/);
    expect(payload.error).toMatch(/tmux-ide detect --write/);
  });

  it("prints help for --help without trying to launch tmux", () => {
    const result = runCli(["--help"]);

    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(/Usage:/);
    expect(result.stdout).toMatch(/tmux-ide <path>/);
    // What the plain command does: see "lists the projects for a plain --json" too.
    const help = stripVTControlCharacters(result.stdout);
    expect(help).toMatch(
      /tmux-ide \[--json\] +Open the app, with or without a workspace config \(--json prints fleet state\)/,
    );
    expect(help).toMatch(
      /tmux-ide opens the app on Home; tmux-ide start launches this folder's layout\./,
    );
    expect(help).not.toMatch(/no project config/);
    expect(result.stderr).not.toMatch(/tmux new-session/);
  });

  it("keeps the chat pane's internal chat command out of --help but runnable", () => {
    const help = runCli(["--help"]);
    expect(help.status).toBe(0);
    expect(help.stdout).not.toMatch(/tmux-ide chat/);

    const home = mkdtempSync(join(tmpdir(), "tmux-ide-cli-chat-test-"));
    try {
      const result = runCli(["chat", "chat-1"], { env: { TMUX_IDE_HOME: home } });
      expect(result.status).toBe(0);
      expect(result.stdout).toMatch(/-- daemon unavailable, reconnecting/);
      expect(result.stderr).not.toMatch(/No workspace config found/);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("includes inspect in the CLI help output", () => {
    const result = runCli(["--help"]);

    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(/tmux-ide inspect/);
  });

  it("returns the full non-running status json shape", () => {
    const dir = makeProject();

    try {
      const result = runCli(["status", "--json"], { cwd: dir });

      expect(result.status).toBe(0);
      const output = JSON.parse(result.stdout);
      expect(output.session).toBe("test-session");
      expect(output.running).toBe(false);
      expect(output.configExists).toBe(true);
      expect(output.hasWorkspaceConfig).toBe(false);
      expect(output.hasIdeYml).toBe(true);
      expect(output.configKind).toBe("legacy");
      expect(output.configPath).toMatch(/ide\.yml$/);
      expect(output.panes).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps status json parity for workspace-only configs with additive config facts", () => {
    const dir = makeWorkspaceProject();

    try {
      const result = runCli(["status", "--json"], { cwd: dir });

      expect(result.status).toBe(0);
      const output = JSON.parse(result.stdout);
      expect(output.session).toBe("workspace-session");
      expect(output.running).toBe(false);
      expect(output.configExists).toBe(true);
      expect(output.hasWorkspaceConfig).toBe(true);
      expect(output.hasIdeYml).toBe(false);
      expect(output.configKind).toBe("workspace");
      expect(output.configPath).toMatch(/\.tmux-ide\/workspace\.yml$/);
      expect(output.panes).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps inspect and validate json parity for legacy-only and workspace-only configs", () => {
    const legacyDir = makeProject(
      "name: legacy-session\nrows:\n  - panes:\n      - title: Shell\n",
    );
    const workspaceDir = makeWorkspaceProject();

    try {
      const legacyInspect = runCli(["inspect", "--json"], { cwd: legacyDir });
      const workspaceInspect = runCli(["inspect", "--json"], { cwd: workspaceDir });
      const legacyValidate = runCli(["validate", "--json"], { cwd: legacyDir });
      const workspaceValidate = runCli(["validate", "--json"], { cwd: workspaceDir });

      expect(legacyInspect.status).toBe(0);
      expect(workspaceInspect.status).toBe(0);
      expect(JSON.parse(legacyInspect.stdout)).toMatchObject({
        valid: true,
        session: "legacy-session",
        configKind: "legacy",
      });
      expect(JSON.parse(workspaceInspect.stdout)).toMatchObject({
        valid: true,
        session: "workspace-session",
        configKind: "workspace",
      });
      expect(JSON.parse(legacyValidate.stdout)).toMatchObject({
        valid: true,
        configKind: "legacy",
      });
      expect(JSON.parse(workspaceValidate.stdout)).toMatchObject({
        valid: true,
        configKind: "workspace",
      });
    } finally {
      rmSync(legacyDir, { recursive: true, force: true });
      rmSync(workspaceDir, { recursive: true, force: true });
    }
  });

  // Plain `tmux-ide` opens the app; only `start` or a path starts the project.
  it.each([
    ["without a config", () => mkdtempSync(join(tmpdir(), "tmux-ide-cli-no-config-"))],
    ["with a config", makeProject],
  ])("lists the projects for a plain --json, %s", (_, make) => {
    const dir = make();

    try {
      const result = runCli(["--json"], { cwd: dir });

      expect(result.status).toBe(0);
      const payload = JSON.parse(result.stdout);
      expect(payload).toEqual({ projects: [] });
      expect(result.stderr).toBe("");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("returns the detect json envelope with reasoning", () => {
    const dir = mkdtempSync(join(tmpdir(), "tmux-ide-detect-json-test-"));
    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({
        name: "demo",
        scripts: { dev: "vite" },
        dependencies: { vite: "^5.0.0" },
      }),
    );

    try {
      const result = runCli(["detect", "--json"], { cwd: dir });

      expect(result.status).toBe(0);
      const payload = JSON.parse(result.stdout);
      expect(Object.keys(payload).sort()).toEqual(["detected", "suggestedConfig"]);
      expect(Array.isArray(payload.detected.reasons)).toBeTruthy();
      expect(Array.isArray(payload.suggestedConfig.rows)).toBeTruthy();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("returns a clean attach error without throwing a TypeError", () => {
    const dir = makeProject();

    try {
      const result = runCli(["attach"], { cwd: dir });

      expect(result.status).not.toBe(0);
      expect(result.stderr).toMatch(/Session "test-session" is not running/);
      expect(result.stderr).not.toMatch(/ERR_INVALID_ARG_TYPE/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("returns a clean init error when workspace config already exists", () => {
    const dir = makeProject();

    try {
      const result = runCli(["init"], { cwd: dir });

      expect(result.status).not.toBe(0);
      expect(result.stderr).toMatch(/workspace config already exists/i);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("returns a structured init json error when workspace config already exists", () => {
    const dir = makeProject();

    try {
      const result = runCli(["init", "--json"], { cwd: dir });

      expect(result.status).not.toBe(0);
      const payload = JSON.parse(result.stderr);
      expect(payload.code).toBe("EXISTS");
      expect(payload.error).toMatch(/workspace config already exists at/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("returns a structured init json error for an unknown template", () => {
    const dir = mkdtempSync(join(tmpdir(), "tmux-ide-cli-init-test-"));

    try {
      const result = runCli(["init", "--template", "missing-template", "--json"], { cwd: dir });

      expect(result.status).not.toBe(0);
      expect(JSON.parse(result.stderr)).toEqual({
        error: 'Template "missing-template" not found',
        code: "NOT_FOUND",
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("returns a clean start error for invalid config", () => {
    const dir = makeProject("name: broken\nrows: []\n");

    try {
      const result = runCli([], { cwd: dir });

      expect(result.status).not.toBe(0);
      expect(result.stderr).toMatch(/Invalid legacy ide\.yml/);
      expect(result.stderr).toMatch(/tmux-ide validate/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("returns a structured start json error for invalid config", () => {
    const dir = makeProject("name: broken\nrows: []\n");

    try {
      const result = runCli(["--json"], { cwd: dir });

      expect(result.status).not.toBe(0);
      const payload = JSON.parse(result.stderr);
      expect(payload.code).toBe("INVALID_CONFIG");
      expect(payload.error).toMatch(/Invalid legacy ide\.yml/);
      expect(payload.error).toMatch(/tmux-ide validate/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("returns a structured restart json error for invalid config", () => {
    const dir = makeProject("name: broken\nrows: []\n");

    try {
      const result = runCli(["restart", "--json"], { cwd: dir });

      expect(result.status).not.toBe(0);
      const payload = JSON.parse(result.stderr);
      expect(payload.code).toBe("INVALID_CONFIG");
      expect(payload.error).toMatch(/Invalid legacy ide\.yml/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("returns a clean launch error when the before hook fails", () => {
    const dir = makeProject(
      'name: before-fails\nbefore: node -e "process.exit(3)"\nrows:\n  - panes:\n      - title: Shell\n',
    );

    try {
      const result = runCli(["start"], { cwd: dir });

      expect(result.status).not.toBe(0);
      expect(result.stderr).toMatch(/before.*hook failed/i);
      expect(result.stderr).toMatch(/node -e/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("returns a structured start json error when the before hook fails", () => {
    const dir = makeProject(
      'name: before-fails\nbefore: node -e "process.exit(3)"\nrows:\n  - panes:\n      - title: Shell\n',
    );

    try {
      const result = runCli(["start", "--json"], { cwd: dir });

      expect(result.status).not.toBe(0);
      const payload = JSON.parse(result.stderr);
      expect(payload.code).toBe("BEFORE_HOOK_FAILED");
      expect(payload.error).toMatch(/before.*hook/i);
      expect(payload.error).toMatch(/node -e/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("returns the same structured launch json error for workspace-only configs", () => {
    const dir = mkdtempSync(join(tmpdir(), "tmux-ide-cli-workspace-before-test-"));
    mkdirSync(join(dir, ".tmux-ide"), { recursive: true });
    writeFileSync(
      join(dir, ".tmux-ide", "workspace.yml"),
      'version: 1\nname: workspace-before-fails\nbefore: node -e "process.exit(3)"\nterminal:\n  rows:\n    - panes:\n        - title: Shell\n',
    );

    try {
      const result = runCli(["start", "--json"], { cwd: dir });

      expect(result.status).not.toBe(0);
      const payload = JSON.parse(result.stderr);
      expect(payload.code).toBe("BEFORE_HOOK_FAILED");
      expect(payload.error).toMatch(/before.*hook/i);
      expect(payload.error).toMatch(/node -e/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("returns a structured attach json error with a non-zero exit code", () => {
    const dir = makeProject();

    try {
      const result = runCli(["attach", "--json"], { cwd: dir });

      expect(result.status).not.toBe(0);
      expect(JSON.parse(result.stderr)).toEqual({
        error: 'Session "test-session" is not running. Start it with: tmux-ide start',
        code: "NOT_RUNNING",
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("returns a non-zero exit code when stop cannot find the session", () => {
    const dir = makeProject();

    try {
      const result = runCli(["stop"], { cwd: dir });

      expect(result.status).not.toBe(0);
      expect(result.stderr).toMatch(/No active session "test-session" found/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("returns a structured stop json error with a non-zero exit code", () => {
    const dir = makeProject();

    try {
      const result = runCli(["stop", "--json"], { cwd: dir });

      expect(result.status).not.toBe(0);
      expect(JSON.parse(result.stderr)).toEqual({
        error: 'No active session "test-session" found',
        code: "NOT_RUNNING",
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps doctor human and json success semantics aligned for optional checks", () => {
    const dir = makeProject();

    try {
      const human = runCli(["doctor"], {
        cwd: dir,
        env: { CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS: undefined },
      });
      const json = runCli(["doctor", "--json"], {
        cwd: dir,
        env: { CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS: undefined },
      });

      expect(human.status === 0).toBe(JSON.parse(json.stdout).ok);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
