import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { CLAUDE_CODE_HARNESS } from "./chat-service.js";
import {
  CLAUDE_AGENT_BIN,
  CLAUDE_AGENT_PACKAGE,
  resolveClaudeAgentCommand,
} from "./claude-agent-command.js";

const repoRoot = new URL("../../../../", import.meta.url);
const dirs: string[] = [];

afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("Claude Code's chat agent (#933)", () => {
  it("runs the adapter tmux-ide ships, with the daemon's own Node", () => {
    const resolved = resolveClaudeAgentCommand();
    if (resolved.source !== "bundled") throw new Error(`resolved from ${resolved.source}`);
    expect(resolved.command).toBe(process.execPath);
    expect(resolved.args[0]).toContain(
      `${sep}node_modules${sep}${CLAUDE_AGENT_PACKAGE.replace("/", sep)}${sep}`,
    );
    expect(existsSync(resolved.args[0])).toBe(true);
  });

  it("is what the Claude Code harness launches", () => {
    const launch = CLAUDE_CODE_HARNESS.launch({ HOME: "/nowhere" });
    expect(launch.command).toBe(process.execPath);
    expect(launch.args).toEqual(resolveClaudeAgentCommand().args);
    expect(launch.env).toEqual({ HOME: "/nowhere" });
  });

  it("falls back to claude-agent-acp on the PATH when tmux-ide has no copy", () => {
    const dir = mkdtempSync(join(tmpdir(), "chat-933-resolve-"));
    dirs.push(dir);
    expect(resolveClaudeAgentCommand({ from: pathToFileURL(join(dir, "cli.js")) })).toEqual({
      source: "path",
      command: CLAUDE_AGENT_BIN,
      args: [],
    });
  });

  it("falls back to the PATH when the daemon doesn't run on Node", () => {
    expect(resolveClaudeAgentCommand({ runtimeIsNode: false }).source).toBe("path");
  });

  it("is a pinned runtime dependency of the published package, kept out of the CLI bundle", () => {
    const pkg = JSON.parse(readFileSync(new URL("package.json", repoRoot), "utf8")) as {
      dependencies: Record<string, string>;
    };
    const pinned = pkg.dependencies[CLAUDE_AGENT_PACKAGE];
    expect(pinned, "tmux-ide's package.json must depend on the adapter").toMatch(
      /^\d+\.\d+\.\d+$/u,
    );
    const resolved = resolveClaudeAgentCommand();
    expect(resolved.source === "bundled" && resolved.version).toBe(pinned);
    // bin/cli.js resolves the adapter at run time; the adapter's own code stays in node_modules.
    const cli = readFileSync(new URL("bin/cli.js", repoRoot), "utf8");
    expect(cli).toContain(CLAUDE_AGENT_PACKAGE);
    expect(cli).not.toContain("useBundledClaudeCli");
  });
});
