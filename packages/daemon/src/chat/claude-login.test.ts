import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseClaudeAuthStatus, probeClaudeLogin } from "./claude-login.js";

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
