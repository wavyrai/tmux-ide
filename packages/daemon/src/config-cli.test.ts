import { describe, it, expect } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { useOwnStateHome } from "../test-support/own-state-home.ts";

useOwnStateHome();

const __dirname = dirname(fileURLToPath(import.meta.url));
const cli = join(__dirname, "..", "..", "..", "bin", "cli.js");

function makeProject(config) {
  const dir = mkdtempSync(join(tmpdir(), "tmux-ide-config-test-"));
  writeFileSync(join(dir, "ide.yml"), config);
  return dir;
}

function runCli(args, cwd) {
  return spawnSync("bun", [cli, ...args], {
    cwd,
    encoding: "utf-8",
    // Suppress the transient embedded-daemon spawn so short-lived CLI
    // invocations don't hang waiting for daemon startup; the local-
    // mutation fallback in cli-action-bridge handles the dispatch.
    env: { ...process.env, TMUX_IDE_CLI_NO_AUTOSTART: "1" },
  });
}

describe("config command hardening", () => {
  it("rejects config set when the YAML root is not an object", () => {
    const dir = makeProject("null\n");

    try {
      const result = runCli(["config", "set", "rows.0.title", "Shell"], dir);

      expect(result.status).not.toBe(0);
      expect(result.stderr).toMatch(/Invalid legacy ide\.yml.*expected object, received null/s);
      expect(result.stderr).not.toMatch(/TypeError/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects add-pane when row panes is not an array", () => {
    const dir = makeProject("rows:\n  - panes: nope\n");

    try {
      const result = runCli(["config", "add-pane", "--row", "0", "--title", "Shell"], dir);

      expect(result.status).not.toBe(0);
      expect(result.stderr).toMatch(/Invalid legacy ide\.yml.*expected array, received string/s);
      expect(result.stderr).not.toMatch(/TypeError/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses enable-team when there are no Claude panes to assign", () => {
    const dir = makeProject("name: my-app\nrows:\n  - panes:\n      - title: Shell\n");

    try {
      const result = runCli(["config", "enable-team"], dir);

      expect(result.status).not.toBe(0);
      expect(result.stderr).toMatch(/no Claude panes found/i);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses enable-team, because a workspace config has no place for a team", () => {
    const dir = makeProject(
      "name: my-app\nrows:\n  - panes:\n      - title: Lead\n        command: claude\n      - title: Reviewer\n        command: claude\n",
    );

    try {
      const before = readFileSync(join(dir, "ide.yml"), "utf-8");
      const result = runCli(["config", "enable-team", "--json"], dir);

      expect(result.status).not.toBe(0);
      expect(JSON.parse(result.stderr).code).toBe("LEGACY_CONFIG_MUTATION_UNSUPPORTED");
      expect(readFileSync(join(dir, "ide.yml"), "utf-8")).toBe(before);
      expect(existsSync(join(dir, ".tmux-ide"))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
