import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { claudeCommands, parseClaudeAuthStatus, probeClaudeLogin } from "./claude-login.js";

describe("parseClaudeAuthStatus", () => {
  it("names the subscription plan", () => {
    expect(
      parseClaudeAuthStatus({
        loggedIn: true,
        authMethod: "claude.ai",
        apiProvider: "firstParty",
        email: "someone@example.com",
        subscriptionType: "max",
      }),
    ).toEqual({ kind: "subscription", plan: "max", label: "Claude Max subscription" });
    expect(parseClaudeAuthStatus({ loggedIn: true, subscriptionType: "pro" })).toEqual({
      kind: "subscription",
      plan: "pro",
      label: "Claude Pro subscription",
    });
  });

  it("never keeps the email", () => {
    const report = parseClaudeAuthStatus({
      loggedIn: true,
      email: "someone@example.com",
      subscriptionType: "team",
    });
    expect(JSON.stringify(report)).not.toContain("example.com");
  });

  it("reports an API key whether the method or the key source says so", () => {
    const apiKey = { kind: "api_key", label: "Claude API key" };
    expect(parseClaudeAuthStatus({ loggedIn: true, authMethod: "api_key" })).toEqual(apiKey);
    expect(parseClaudeAuthStatus({ loggedIn: true, apiKeySource: "ANTHROPIC_API_KEY" })).toEqual(
      apiKey,
    );
    expect(
      parseClaudeAuthStatus({
        loggedIn: true,
        apiKeySource: "ANTHROPIC_API_KEY",
        subscriptionType: "max",
      }),
    ).toEqual(apiKey);
  });

  it("reports a cloud provider", () => {
    expect(parseClaudeAuthStatus({ loggedIn: true, apiProvider: "bedrock" })).toEqual({
      kind: "cloud_provider",
      provider: "bedrock",
      label: "Amazon Bedrock",
    });
  });

  it("reports signed out", () => {
    expect(parseClaudeAuthStatus({ loggedIn: false })).toEqual({
      kind: "signed_out",
      label: "Signed out",
    });
  });

  it("falls back to a plain subscription label without a plan, and unknown for junk", () => {
    expect(parseClaudeAuthStatus({ loggedIn: true, authMethod: "claude.ai" })).toEqual({
      kind: "subscription",
      plan: null,
      label: "Claude subscription",
    });
    expect(parseClaudeAuthStatus("nope")).toMatchObject({ kind: "unknown" });
  });
});

describe("probeClaudeLogin", () => {
  const dirs: string[] = [];
  afterEach(() => {
    while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
  });

  function fakeCli(body: string): string {
    const dir = mkdtempSync(join(tmpdir(), "chat-891-cli-"));
    dirs.push(dir);
    const path = join(dir, "claude");
    writeFileSync(path, `#!/bin/sh\n${body}\n`);
    chmodSync(path, 0o755);
    return path;
  }

  it("runs `claude auth status --json` with the agent's environment", async () => {
    const command = fakeCli(
      'if [ "$1 $2 $3" = "auth status --json" ] && [ "$PLAN" = "max" ]; then echo \'{"loggedIn":true,"subscriptionType":"max"}\'; else echo \'{"loggedIn":false}\'; fi',
    );
    expect(await probeClaudeLogin({ command, env: { ...process.env, PLAN: "max" } })).toEqual({
      kind: "subscription",
      plan: "max",
      label: "Claude Max subscription",
    });
  });

  it("reads a signed-out answer even when the CLI exits non-zero", async () => {
    const command = fakeCli("echo '{\"loggedIn\":false}'; exit 1");
    expect(await probeClaudeLogin({ command, env: process.env })).toEqual({
      kind: "signed_out",
      label: "Signed out",
    });
  });

  /** A home whose `~/.local/bin/claude` answers with `plan`, as the native installer puts it. */
  function homeWithCli(plan: string): string {
    const home = mkdtempSync(join(tmpdir(), "chat-929-home-"));
    dirs.push(home);
    mkdirSync(join(home, ".local/bin"), { recursive: true });
    const path = join(home, ".local/bin/claude");
    writeFileSync(path, `#!/bin/sh\necho '{"loggedIn":true,"subscriptionType":"${plan}"}'\n`);
    chmodSync(path, 0o755);
    return home;
  }

  it("looks for the CLI on the PATH, then where it installs itself (#929 C4)", () => {
    expect(claudeCommands({ HOME: "/Users/someone" })).toEqual([
      "claude",
      "/Users/someone/.local/bin/claude",
      "/Users/someone/.claude/local/claude",
      "/opt/homebrew/bin/claude",
      "/usr/local/bin/claude",
    ]);
    expect(claudeCommands({ HOME: " " })).toEqual([
      "claude",
      "/opt/homebrew/bin/claude",
      "/usr/local/bin/claude",
    ]);
  });

  it("finds a signed-in CLI in ~/.local/bin when the daemon's PATH has none (#929 C4)", async () => {
    const home = homeWithCli("max");
    expect(await probeClaudeLogin({ env: { HOME: home, PATH: "/nonexistent-929" } })).toEqual({
      kind: "subscription",
      plan: "max",
      label: "Claude Max subscription",
    });
  });

  it("takes the PATH's CLI first, and keeps its answer even when it is not JSON", async () => {
    const home = homeWithCli("max");
    const onPath = dirname(fakeCli('echo \'{"loggedIn":true,"subscriptionType":"pro"}\''));
    expect(await probeClaudeLogin({ env: { HOME: home, PATH: onPath } })).toMatchObject({
      plan: "pro",
    });
    const junk = dirname(fakeCli("echo not json"));
    expect(await probeClaudeLogin({ env: { HOME: home, PATH: junk } })).toEqual({
      kind: "unknown",
      reason: "claude auth status printed no JSON",
      label: "Claude login unknown",
    });
  });

  it("says unknown when the CLI is missing or hangs", async () => {
    expect(
      await probeClaudeLogin({ command: "/nonexistent/claude-891", env: process.env }),
    ).toMatchObject({ kind: "unknown" });
    const command = fakeCli("sleep 5");
    expect(await probeClaudeLogin({ command, env: process.env, timeoutMs: 200 })).toMatchObject({
      kind: "unknown",
    });
  });
});
