import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { ChatService, type ChatHarness } from "./chat-service.js";

const FIXTURE = fileURLToPath(new URL("./__fixtures__/fake-acp-agent.mjs", import.meta.url));

const fakeHarness: ChatHarness = {
  id: "custom",
  launch: (env) => ({ command: process.execPath, args: [FIXTURE], env }),
  probeLogin: async () => ({ kind: "api_key", label: "Claude API key" }),
};

const missingHarness: ChatHarness = {
  id: "claude-code",
  launch: (env) => ({ command: "/nonexistent/claude-agent-acp-891", args: [], env }),
};

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function service(): { service: ChatService; root: string; cwd: string } {
  const dir = mkdtempSync(join(tmpdir(), "chat-891-svc-"));
  dirs.push(dir);
  const root = join(dir, "chats");
  return {
    service: new ChatService({
      root,
      harnesses: [fakeHarness, missingHarness],
      timings: { closeGraceMs: 500, termGraceMs: 500 },
    }),
    root,
    cwd: dir,
  };
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe("ChatService", () => {
  it("creates a chat, finds it by id, and close stops the agent and keeps the history", async () => {
    const { service: chats, root, cwd } = service();
    const created = await chats.create({ harness: "custom", cwd });
    if (!created.ok) throw new Error(created.reason);
    const session = created.session;
    expect(chats.get(session.chatId)).toBe(session);
    expect(session.status()).toMatchObject({
      phase: "idle",
      login: { kind: "api_key", label: "Claude API key" },
    });
    await session.prompt({ viewer: "v", text: "hello" });
    await session.settled();
    const pid = session.agentPid()!;
    await chats.closeAll();
    expect(isAlive(pid)).toBe(false);
    expect(session.status().phase).toBe("stopped");
    expect(existsSync(join(root, session.chatId, "snapshot.json"))).toBe(true);
    expect(await session.prompt({ viewer: "v", text: "again" })).toEqual({
      ok: false,
      reason: "closed",
    });
  });

  it("fails a chat whose adapter is not installed, and installs nothing", async () => {
    const { service: chats, cwd } = service();
    const created = await chats.create({ harness: "claude-code", cwd });
    expect(created.ok).toBe(false);
    expect(created.session?.status().phase).toBe("failed");
    const error = created.session?.snapshot().items.find((item) => item.type === "error");
    expect(error).toMatchObject({ text: expect.stringContaining("could not start") });
  });

  it("refuses an unknown harness", async () => {
    const { cwd } = service();
    const narrow = new ChatService({ root: join(cwd, "other"), harnesses: [fakeHarness] });
    expect(await narrow.create({ harness: "claude-code", cwd })).toMatchObject({
      ok: false,
      session: null,
    });
  });

  it("gives the agent and the login probe no daemon secrets (review round 1, item 4)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "chat-891-env-"));
    dirs.push(dir);
    const logFile = join(dir, "agent.jsonl");
    writeFileSync(logFile, "");
    const probed: string[][] = [];
    const harness: ChatHarness = {
      id: "custom",
      launch: (env) => ({
        command: process.execPath,
        args: [FIXTURE],
        env: { ...env, FAKE_ACP_LOG: logFile },
      }),
      probeLogin: async (env) => {
        probed.push(Object.keys(env));
        return { kind: "signed_out", label: "Signed out" };
      },
    };
    const chats = new ChatService({
      root: join(dir, "chats"),
      harnesses: [harness],
      env: {
        PATH: process.env.PATH ?? "",
        HOME: dir,
        ANTHROPIC_API_KEY: "sk-test",
        TMUX_IDE_CLEANUP_TOKEN: "planted-cleanup-token",
        TMUX_IDE_HOME: dir,
        JWT_SECRET: "planted-jwt-secret",
        TMUX: "/tmp/tmux-501/default,1,0",
        TMUX_PANE: "%3",
        GITHUB_TOKEN: "planted-gh",
      },
    });
    const created = await chats.create({ harness: "custom", cwd: dir });
    if (!created.ok) throw new Error(created.reason);
    const first = JSON.parse(readFileSync(logFile, "utf8").split("\n")[0]!) as {
      envKeys: string[];
    };
    const forbidden = [
      "TMUX_IDE_CLEANUP_TOKEN",
      "TMUX_IDE_HOME",
      "JWT_SECRET",
      "TMUX",
      "TMUX_PANE",
      "GITHUB_TOKEN",
    ];
    for (const key of forbidden) {
      expect(first.envKeys).not.toContain(key);
      expect(probed[0]).not.toContain(key);
    }
    expect(first.envKeys).toEqual(expect.arrayContaining(["PATH", "HOME", "ANTHROPIC_API_KEY"]));
    expect(probed[0]).toEqual(expect.arrayContaining(["PATH", "HOME", "ANTHROPIC_API_KEY"]));
    await chats.closeAll();
  });
});
