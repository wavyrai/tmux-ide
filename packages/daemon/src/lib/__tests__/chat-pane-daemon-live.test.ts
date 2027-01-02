import { execFileSync, spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { CHAT_LANE_PATH, CHAT_LANE_SUBPROTOCOL } from "@tmux-ide/contracts";
import { CLAUDE_CODE_HARNESS } from "../../chat/chat-service.ts";
import { startEmbeddedDaemon, type EmbeddedDaemonHandle } from "../daemon-embed.ts";
import { processId, sendSignal } from "../../../test-support/process-signal.ts";

/**
 * #893 through the real daemon on a private tmux server: workspace.chat.create
 * over HTTP, the placeholder pane running the real `tmux-ide chat <id>`, a
 * daemon stopped mid-turn and started again, and kill-pane as close. The
 * agent is the fake ACP fixture behind a `claude-agent-acp` on PATH.
 */

const hasTmux = spawnSync("tmux", ["-V"], { stdio: "ignore" }).status === 0;
const FAKE_AGENT = fileURLToPath(
  new URL("../../chat/__fixtures__/fake-acp-agent.mjs", import.meta.url),
);
const BUILT_CLI = fileURLToPath(new URL("../../../../../bin/cli.js", import.meta.url));
const RESTART_NOTICE = "Daemon restarted: the turn was interrupted";

describe.skipIf(!hasTmux).sequential("chat panes through the daemon, live tmux", () => {
  vi.setConfig({ testTimeout: 90_000, hookTimeout: 60_000 });

  const root = realpathSync(mkdtempSync(join("/tmp", "zz-s3d-")));
  const socketPath = join(root, "tmux.sock");
  const bin = join(root, "bin");
  const agentLog = join(root, "agent.jsonl");
  const registry = join(root, "agents.pids");
  const ownerToken = `owner-${randomUUID()}`;
  const executablePath = realpathSync(execFileSync("which", ["tmux"], { encoding: "utf8" }).trim());
  const previousEnvironment: Record<string, string | undefined> = {};
  let handle: EmbeddedDaemonHandle | null = null;
  let keeperPane = "";

  const run = (argv: readonly string[]): string =>
    execFileSync(executablePath, ["-S", socketPath, ...argv], {
      cwd: root,
      encoding: "utf8",
      maxBuffer: 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    }).replace(/(?:\r?\n)+$/u, "");

  const screen = (pane: string): string =>
    run(["capture-pane", "-p", "-J", "-S", "-200", "-t", pane]);
  const type = (pane: string, line: string): void => {
    run(["send-keys", "-t", pane, "-l", line]);
    run(["send-keys", "-t", pane, "Enter"]);
  };
  const waitFor = async (check: () => boolean, what: string, timeoutMs = 30_000) => {
    const deadline = Date.now() + timeoutMs;
    while (!check()) {
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  };
  const agentMethods = (): string[] =>
    readFileSync(agentLog, "utf8")
      .split("\n")
      .filter((line) => line.length > 0)
      .flatMap((line) => {
        const message = JSON.parse(line) as { method?: unknown };
        return typeof message.method === "string" ? [message.method] : [];
      });
  const agentPids = (): number[] =>
    readFileSync(registry, "utf8")
      .split("\n")
      .filter((line) => line.length > 0)
      .map(Number);
  const alive = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const startDaemon = async () =>
    startEmbeddedDaemon({
      localBypassToken: ownerToken,
      silent: true,
      // This worker runs the CLI's source under vitest; the pane runs the built CLI.
      chatPlaceholderCli: [process.execPath, BUILT_CLI],
      // tmux-ide ships the real agent (#933); this test drives the scripted one.
      chatHarnesses: [
        {
          ...CLAUDE_CODE_HARNESS,
          launch: (env) => ({ command: join(bin, "claude-agent-acp"), args: [], env }),
        },
      ],
    });
  const createChat = (operationId: string, token: string | null) =>
    fetch(`${handle!.apiBaseUrl}/api/v2/action/workspace.chat.create`, {
      method: "POST",
      headers: {
        ...(token && { Authorization: `Bearer ${token}` }),
        "Content-Type": "application/json",
        "X-Tmux-Ide-Operation-Id": operationId,
        Connection: "close",
      },
      body: JSON.stringify({ target: { pane: keeperPane }, harness: "claude-code" }),
    });

  beforeAll(() => {
    mkdirSync(bin);
    writeFileSync(agentLog, "");
    writeFileSync(registry, "");
    // The daemon starts this `claude-agent-acp` and probes `claude auth status` from PATH.
    writeFileSync(
      join(bin, "claude-agent-acp"),
      `#!/bin/sh\nFAKE_ACP_LOG='${agentLog}' FAKE_ACP_REGISTRY='${registry}' FAKE_ACP_LOAD_SESSION=1 exec '${process.execPath}' '${FAKE_AGENT}'\n`,
    );
    writeFileSync(join(bin, "claude"), `#!/bin/sh\necho '{"loggedIn":false}'\n`);
    chmodSync(join(bin, "claude-agent-acp"), 0o755);
    chmodSync(join(bin, "claude"), 0o755);
    for (const name of [
      "TMUX",
      "PATH",
      "TMUX_IDE_DAEMON_INFO_DIR",
      "TMUX_IDE_REGISTRY_DIR",
      "TMUX_IDE_SETTINGS_DIR",
      "TMUX_IDE_HOME",
      "TMUX_IDE_SESSION",
    ]) {
      previousEnvironment[name] = process.env[name];
    }
    process.env.TMUX_IDE_DAEMON_INFO_DIR = join(root, "daemon");
    process.env.TMUX_IDE_REGISTRY_DIR = join(root, "registry");
    process.env.TMUX_IDE_SETTINGS_DIR = join(root, "settings");
    process.env.TMUX_IDE_HOME = join(root, "home");
    process.env.PATH = `${bin}:${process.env.PATH ?? "/usr/bin:/bin"}`;
    delete process.env.TMUX_IDE_SESSION;
    keeperPane = run([
      "-f",
      "/dev/null",
      "new-session",
      "-d",
      "-x",
      "160",
      "-y",
      "50",
      "-c",
      root,
      "-s",
      "chat-keeper",
      "-P",
      "-F",
      "#{pane_id}",
      "exec sleep 300",
    ]);
    process.env.TMUX = `${socketPath},${process.pid},0`;
  });

  afterAll(async () => {
    await handle?.stop({ gracefulMs: 100 }).catch(() => undefined);
    handle = null;
    spawnSync(executablePath, ["-S", socketPath, "kill-server"], { stdio: "ignore" });
    for (const pid of agentPids()) {
      if (alive(pid)) sendSignal(pid, "SIGKILL");
    }
    for (const [name, value] of Object.entries(previousEnvironment)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    rmSync(root, { recursive: true, force: true });
  });

  it("creates a chat pane, survives a daemon restart mid-turn, and closes on kill-pane", async () => {
    handle = await startDaemon();
    const chatSocket = join(root, "home", "chat", "chat.sock");
    expect(statSync(join(root, "home", "chat")).mode & 0o777).toBe(0o700);
    expect(statSync(chatSocket).mode & 0o777).toBe(0o600);

    expect((await createChat(randomUUID(), null)).status).not.toBe(200);
    const operationId = randomUUID();
    const response = await createChat(operationId, ownerToken);
    expect(response.status).toBe(200);
    const envelope = (await response.json()) as {
      ok: boolean;
      result: { chatId: string; pane: string };
    };
    expect(envelope.ok).toBe(true);
    const { chatId, pane } = envelope.result;
    const replay = (await (await createChat(operationId, ownerToken)).json()) as typeof envelope;
    expect(replay.result).toEqual(envelope.result);

    const stamp = run(["display-message", "-p", "-t", pane, "#{pane_pid}\t#{@tmux_ide_chat}"]);
    const [panePid, option] = stamp.split("\t");
    expect(JSON.parse(option!)).toEqual({
      version: 1,
      pid: Number(panePid),
      chatId,
      harness: "claude-code",
    });
    await waitFor(
      () => screen(pane).includes("[idle]"),
      "the real placeholder's first screen",
    ).catch((error: unknown) => {
      throw new Error(
        `${String(error)}\n${run(["display-message", "-p", "-t", pane, "#{pane_start_command} dead=#{pane_dead}"])}\n${screen(pane)}`,
      );
    });

    // One ChatService: the lane serves the chat the action made, and a
    // prompt sent on the lane shows in the pane.
    const lane = new WebSocket(
      `${handle.apiBaseUrl.replace(/^http/u, "ws")}${CHAT_LANE_PATH}`,
      CHAT_LANE_SUBPROTOCOL,
      { headers: { Authorization: `Bearer ${ownerToken}` } },
    );
    const laneFrames: Array<{ type: string; chatId?: string }> = [];
    lane.on("message", (data) => laneFrames.push(JSON.parse(String(data)) as never));
    await new Promise((resolve, reject) => {
      lane.once("open", resolve);
      lane.once("error", reject);
    });
    lane.send(JSON.stringify({ type: "hello", version: 1 }));
    await waitFor(() => laneFrames.some((frame) => frame.type === "ready"), "the lane's ready");
    lane.send(JSON.stringify({ type: "subscribe", chatId, afterSeq: null }));
    await waitFor(
      () => laneFrames.some((frame) => frame.type === "snapshot" && frame.chatId === chatId),
      "the lane's snapshot of the action's chat",
    );
    lane.send(
      JSON.stringify({
        type: "command",
        requestId: "r1",
        chatId,
        command: { type: "prompt", clientMsgId: "m1", text: "from the lane" },
      }),
    );
    await waitFor(
      () => screen(pane).includes("echo: from the lane"),
      "the lane's turn in the pane",
    );
    lane.close();

    const runningLines = () => screen(pane).split("[running]").length - 1;
    const runningBefore = runningLines();
    type(pane, "hang");
    await waitFor(() => runningLines() > runningBefore, "the hang turn");
    await handle.stop({ gracefulMs: 100 });
    handle = null;
    await waitFor(() => screen(pane).includes("daemon unavailable"), "the placeholder to notice");

    handle = await startDaemon();
    await waitFor(() => screen(pane).includes(RESTART_NOTICE), "the notice in the pane");
    const before = agentMethods().length;
    type(pane, "after the restart");
    await waitFor(() => screen(pane).includes("echo: after the restart"), "the resumed reply");
    expect(agentMethods().slice(before)).toEqual(["initialize", "session/load", "session/prompt"]);

    const agents = agentPids();
    run(["kill-pane", "-t", pane]);
    await waitFor(() => agents.every((pid) => !alive(pid)), "every agent to end after kill-pane");
    const snapshot = JSON.parse(
      readFileSync(join(root, "home", "chats", chatId, "snapshot.json"), "utf8"),
    ) as { status: { phase: string } };
    expect(snapshot.status.phase).toBe("stopped");
  });

  it("goes on for everybody else while tmux is frozen, and makes the chat once (#1238)", async () => {
    handle ??= await startDaemon();
    const server = Number(run(["display-message", "-p", "#{pid}"]));
    const panes = () => run(["list-panes", "-a", "-F", "#{pane_id}"]).split("\n").length;
    const [before, agentsBefore] = [panes(), agentPids().filter(alive).length];
    const operationId = randomUUID();
    const body = async () =>
      (await (await createChat(operationId, ownerToken)).json()) as Record<string, unknown>;
    // tmux goes on by itself after a while, or a daemon that waits for it would stop this test too.
    const thaw = spawn("/bin/sh", ["-c", `sleep 40; kill -CONT ${processId(server)}`], {
      stdio: "ignore",
      detached: true,
    });
    try {
      sendSignal(server, "SIGSTOP");
      let busy = true;
      const asked = body().finally(() => (busy = false));
      let longest = 0;
      while (busy) {
        const from = performance.now();
        expect((await fetch(`${handle.apiBaseUrl}/healthz`)).status).toBe(200);
        await new Promise((resolve) => setTimeout(resolve, 20));
        longest = Math.max(longest, performance.now() - from);
      }
      // A call that blocks the daemon takes 5 s here, or as long as tmux is frozen.
      expect(longest).toBeLessThan(1_000);
      expect(await asked).toMatchObject({ ok: false, error: { code: "workspace_unavailable" } });
    } finally {
      process.kill(-thaw.pid!, "SIGKILL");
      sendSignal(server, "SIGCONT");
    }
    const made = (await body()) as { ok: boolean; result: { chatId: string; pane: string } };
    expect(made.ok).toBe(true);
    expect(await body()).toMatchObject({ result: { chatId: made.result.chatId } });
    await waitFor(() => screen(made.result.pane).includes("[idle]"), "the chat's first screen");
    expect(panes()).toBe(before + 1);
    expect(agentPids().filter(alive)).toHaveLength(agentsBefore + 1);
  });
});
