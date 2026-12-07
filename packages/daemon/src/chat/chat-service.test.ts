import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import {
  CLAUDE_HOST_SESSION,
  DAEMON_PRIVATE,
  KEPT,
  OTHER_HOST,
} from "./__fixtures__/agent-env-names.js";
import { createFixtureReaper } from "./__fixtures__/fixture-reaper.js";
import type { AgentLaunch } from "./agent-process.js";
import { CLAUDE_CODE_HARNESS, ChatService, type ChatHarness } from "./chat-service.js";

const FIXTURE = fileURLToPath(new URL("./__fixtures__/fake-acp-agent.mjs", import.meta.url));

const fakeHarness: ChatHarness = {
  id: "custom",
  launch: (env) => ({ command: process.execPath, args: [FIXTURE], env: { ...env, ...reaper.env } }),
  probeLogin: async () => ({ kind: "api_key", label: "Claude API key" }),
};

const missingHarness: ChatHarness = {
  id: "claude-code",
  launch: (env) => ({ command: "/nonexistent/claude-agent-acp-891", args: [], env }),
  startHelp: CLAUDE_CODE_HARNESS.startHelp,
};

/** Claude Code's chat agent, found but gone before it answers `initialize`. */
const quittingHarness: ChatHarness = {
  id: "claude-code",
  launch: (env) => ({
    command: process.execPath,
    args: ["-e", "console.error('adapter broke'); process.exit(3)"],
    env,
  }),
  startHelp: CLAUDE_CODE_HARNESS.startHelp,
};

const dirs: string[] = [];
const services: ChatService[] = [];
const reaper = createFixtureReaper();

function groupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Force stops every chat a test started and waits until each agent's process group is gone. */
async function stopEveryChat(): Promise<number[]> {
  const sessions = services.splice(0).flatMap((chats) => chats.list());
  const groups = sessions.flatMap((session) => {
    const pid = session.agentPid();
    return pid === null ? [] : [pid];
  });
  await Promise.all(
    sessions.map((session) =>
      Promise.race([session.forceStop(), new Promise((resolve) => setTimeout(resolve, 2000))]),
    ),
  );
  const deadline = Date.now() + 5000;
  while (groups.some(groupAlive) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return groups.filter(groupAlive);
}

afterEach(async () => {
  let left: number[];
  try {
    left = await stopEveryChat();
  } finally {
    await reaper.reap();
    while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
  }
  expect(left, "process groups still running after every chat was stopped").toEqual([]);
});

afterAll(() => {
  const left = reaper.alive();
  reaper.dispose();
  expect(left).toEqual([]);
});

function service(): { service: ChatService; root: string; cwd: string } {
  const dir = mkdtempSync(join(tmpdir(), "chat-891-svc-"));
  dirs.push(dir);
  const root = join(dir, "chats");
  const chats = new ChatService({
    root,
    harnesses: [fakeHarness, missingHarness],
    timings: { closeGraceMs: 500, termGraceMs: 500 },
  });
  services.push(chats);
  return { service: chats, root, cwd: dir };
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

  it("names the install command when Claude Code's chat agent is missing (#933)", async () => {
    const { service: chats, cwd } = service();
    const created = await chats.create({ harness: "claude-code", cwd });
    expect(created).toMatchObject({
      ok: false,
      reason:
        "Chat couldn't start Claude Code's chat agent: it isn't installed. Run: tmux-ide doctor --agents --fix",
    });
    // The app's not-installed state reads the first line; the plain-text view shows both.
    const error = created.session?.snapshot().items.find((item) => item.type === "error");
    const lines = error?.type === "error" ? error.text.split("\n") : [];
    expect(lines[0]).toMatch(/^The agent could not start: spawn \S+ ENOENT$/u);
    expect(lines).toContain(
      "Chat couldn't start Claude Code's chat agent: it isn't installed. Run: tmux-ide doctor --agents --fix",
    );
  });

  it("says Claude Code's chat agent exited before it answered (#933)", async () => {
    const { cwd } = service();
    const chats = new ChatService({ root: join(cwd, "quitting"), harnesses: [quittingHarness] });
    services.push(chats);
    const created = await chats.create({ harness: "claude-code", cwd });
    expect(created).toMatchObject({
      ok: false,
      reason:
        "Chat couldn't start Claude Code's chat agent: it exited with code 3 before it answered.",
    });
    expect(created.session?.status().phase).toBe("failed");
    const error = created.session?.snapshot().items.find((item) => item.type === "error");
    expect(error).toMatchObject({ text: expect.stringContaining("adapter broke") });
  });

  it("says how to log in when Claude Code refuses a turn as signed out (#933)", async () => {
    const { cwd } = service();
    const chats = new ChatService({
      root: join(cwd, "signedout"),
      harnesses: [{ ...fakeHarness, startHelp: CLAUDE_CODE_HARNESS.startHelp }],
    });
    services.push(chats);
    const created = await chats.create({ harness: "custom", cwd });
    if (!created.ok) throw new Error(created.reason);
    await created.session.prompt({ viewer: "v", text: "refuse please" });
    await created.session.settled();
    await created.session.prompt({ viewer: "v", text: "signedout please" });
    await created.session.settled();
    await created.session.prompt({ viewer: "v", text: "exit now" });
    await created.session.settled();
    const errors = created.session.snapshot().items.filter((item) => item.type === "error");
    expect(errors.map((item) => (item.type === "error" ? item.text : ""))).toEqual([
      "Agent error: Internal error",
      "Agent error: Authentication required\nClaude Code isn't logged in. Run claude in a terminal and log in, then send your message again.",
      // The agent had answered: a later exit is no start failure, and names no install.
      "The agent exited with code 3.\nfatal: fake agent crashed",
    ]);
  });

  it("refuses a chat whose launch can't be prepared, with the reason (#933)", async () => {
    const { cwd } = service();
    const reason =
      "Chat needs Claude Code 2.1.328 or newer, and /u/claude is 2.1.325. Update it with: claude update";
    const chats = new ChatService({
      root: join(cwd, "refused"),
      harnesses: [{ id: "claude-code", launch: () => async () => ({ ok: false, reason }) }],
    });
    services.push(chats);
    const created = await chats.create({ harness: "claude-code", cwd });
    expect(created).toMatchObject({ ok: false, reason });
    expect(created.session?.status().phase).toBe("failed");
    const error = created.session?.snapshot().items.find((item) => item.type === "error");
    expect(error).toMatchObject({ text: reason });
  });

  it("starts the agent a preparer names, after its notices (#933)", async () => {
    const { cwd } = service();
    const chats = new ChatService({
      root: join(cwd, "prepared"),
      harnesses: [
        {
          id: "custom",
          launch: (env) => async (note) => {
            note("Installing the agent…");
            return {
              ok: true,
              launch: {
                command: process.execPath,
                args: [FIXTURE],
                env: { ...env, ...reaper.env },
              },
            };
          },
        },
      ],
    });
    services.push(chats);
    const created = await chats.create({ harness: "custom", cwd });
    if (!created.ok) throw new Error(created.reason);
    expect(created.session.status().phase).toBe("idle");
    expect(created.session.snapshot().items).toContainEqual(
      expect.objectContaining({ type: "notice", text: "Installing the agent…" }),
    );
  });

  /** A harness whose preparer waits until the test lets it go, then names `launch`. */
  function heldHarness(launch: AgentLaunch) {
    let release!: () => void;
    const held = new Promise<void>((settle) => (release = settle));
    let calls = 0;
    const harness: ChatHarness = {
      id: "custom",
      launch: () => async () => {
        calls += 1;
        await held;
        return { ok: true, launch };
      },
    };
    return { harness, release, calls: () => calls };
  }

  /** An agent that only leaves a mark that it ran. */
  const marking = (marker: string): AgentLaunch => ({
    command: process.execPath,
    args: ["-e", `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "ran")`],
    env: {},
  });

  it("starts no agent for a chat closed while its launch was prepared (#933)", async () => {
    const { cwd } = service();
    const marker = join(cwd, "agent-ran");
    const { harness, release } = heldHarness(marking(marker));
    const chats = new ChatService({ root: join(cwd, "closed"), harnesses: [harness] });
    services.push(chats);
    const creating = chats.create({ harness: "custom", cwd });
    const session = chats.list()[0]!;
    await chats.close(session.chatId);
    release();
    expect(await creating).toMatchObject({ ok: false, reason: "closed" });
    await new Promise((settle) => setTimeout(settle, 300));
    expect(existsSync(marker)).toBe(false);
  });

  it("refuses a second start while the launch is prepared (#933)", async () => {
    const { cwd } = service();
    const { harness, release, calls } = heldHarness({
      command: process.execPath,
      args: [FIXTURE],
      env: { ...process.env, ...reaper.env },
    });
    const chats = new ChatService({ root: join(cwd, "twice"), harnesses: [harness] });
    services.push(chats);
    const creating = chats.create({ harness: "custom", cwd });
    const again = chats.list()[0]!.start();
    release();
    expect(await again).toEqual({ ok: false, reason: "already started" });
    expect((await creating).ok).toBe(true);
    expect(calls()).toBe(1);
  });

  it("names no install when the agent answered and then exited during start (#933)", async () => {
    const { cwd } = service();
    // Answers initialize, then exits when asked for a session.
    const agent = `process.stdin.on("data", (d) => { for (const line of String(d).split("\\n")) {
      if (!line) continue; const m = JSON.parse(line);
      if (m.method === "initialize") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1 } }) + "\\n");
      else process.exit(4); } });`;
    const chats = new ChatService({
      root: join(cwd, "answered"),
      harnesses: [
        {
          id: "claude-code",
          launch: (env) => ({ command: process.execPath, args: ["-e", agent], env }),
          startHelp: CLAUDE_CODE_HARNESS.startHelp,
        },
      ],
    });
    services.push(chats);
    expect(await chats.create({ harness: "claude-code", cwd })).toMatchObject({
      ok: false,
      reason: "the agent exited during start",
    });
  });

  it("refuses an unknown harness", async () => {
    const { cwd } = service();
    const narrow = new ChatService({ root: join(cwd, "other"), harnesses: [fakeHarness] });
    services.push(narrow);
    expect(await narrow.create({ harness: "claude-code", cwd })).toMatchObject({
      ok: false,
      session: null,
    });
  });

  it("gives the agent and the probe the host env minus daemon secrets and Claude host-session variables", async () => {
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
        env: { ...env, ...reaper.env, FAKE_ACP_LOG: logFile },
      }),
      probeLogin: async (env) => {
        probed.push(Object.keys(env));
        return { kind: "signed_out", label: "Signed out" };
      },
    };
    const stripped = [...DAEMON_PRIVATE, ...CLAUDE_HOST_SESSION, ...OTHER_HOST];
    const chats = new ChatService({
      root: join(dir, "chats"),
      harnesses: [harness],
      env: {
        ...KEPT,
        PATH: process.env.PATH ?? "",
        HOME: dir,
        ...Object.fromEntries(stripped.map((name) => [name, `planted-${name}`])),
      },
    });
    services.push(chats);
    const created = await chats.create({ harness: "custom", cwd: dir });
    if (!created.ok) throw new Error(created.reason);
    const first = JSON.parse(readFileSync(logFile, "utf8").split("\n")[0]!) as {
      envKeys: string[];
    };
    expect(probed).toHaveLength(1);
    for (const keys of [first.envKeys, probed[0]!]) {
      expect(keys.filter((key) => stripped.includes(key))).toEqual([]);
      expect(keys).toEqual(expect.arrayContaining(Object.keys(KEPT)));
    }
    await chats.closeAll();
  });
});
