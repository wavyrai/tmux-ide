import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { ChatId } from "./chat-model.ts";
import { parseChatOption } from "../terminal/protocol/chat-option.ts";
import { CHAT_PANE_OPTION, ChatPaneWatcher, createChatPane, type TmuxRun } from "./chat-panes.ts";
import { sendSignal } from "../../test-support/process-signal.ts";

/** S2's pid-tied parser, with the pid it accepted, so assertions show the whole stamp. */
function chatOption(value: string, panePid: string) {
  // The bare watcher binds nothing; the runtime's binding is tested in chat-runtime-live.
  const badge = parseChatOption(value, panePid, undefined, () => true);
  return badge === null ? null : { version: 1, pid: Number(panePid), ...badge };
}

const hasTmux = spawnSync("tmux", ["-V"], { stdio: "ignore" }).status === 0;

const CHAT = "chat_AbCdEf012_-9" as ChatId;
const SECOND = "chat_ZyXwVu987_-1" as ChatId;

/** A stand-in for `tmux-ide chat <id>`: prints its marker, env and pid, then waits. */
const placeholder = (chatId: ChatId) => [
  process.execPath,
  "-e",
  "console.log(`placeholder ${process.argv[3]} ${process.env.S3_MARK}:${process.pid}`); setInterval(() => {}, 1e6)",
  ...["cli.js", "chat", chatId],
];

interface Server {
  run: (args: readonly string[]) => string;
  tmux: TmuxRun;
  session: string;
  window: string;
  sourcePane: string;
  cwd: string;
}

/** A private tmux server on a socket in a fresh temp dir; always killed. */
async function withServer(body: (server: Server) => void | Promise<void>): Promise<void> {
  const directory = mkdtempSync(join(tmpdir(), "zz-s3-"));
  const socket = join(directory, "s");
  const run = (args: readonly string[]) => {
    const result = spawnSync("tmux", ["-S", socket, ...args], { encoding: "utf8" });
    if (result.status !== 0) throw new Error(result.stderr || `tmux ${args[0]} failed`);
    return result.stdout;
  };
  try {
    const [session, window, sourcePane] = run([
      "new-session",
      "-d",
      "-s",
      `s3-${randomUUID().slice(0, 8)}`,
      "-x",
      "200",
      "-y",
      "50",
      "-P",
      "-F",
      "#{session_id}\t#{window_id}\t#{pane_id}",
      "sleep",
      "600",
    ])
      .trim()
      .split("\t");
    await body({
      run,
      tmux: async (args) => run(args),
      session: session!,
      window: window!,
      sourcePane: sourcePane!,
      cwd: realpathSync(directory),
    });
  } finally {
    spawnSync("tmux", ["-S", socket, "kill-server"], { stdio: "ignore" });
    rmSync(directory, { recursive: true, force: true });
  }
}

function paneFacts(run: Server["run"], pane: string) {
  const [dead, pid, option] = run([
    "display-message",
    "-p",
    "-t",
    pane,
    `#{pane_dead}\t#{pane_pid}\t#{${CHAT_PANE_OPTION}}`,
  ])
    .replace(/\n$/u, "")
    .split("\t");
  return { dead: dead === "1", pid: pid!, option: option! };
}

function waitFor(condition: () => boolean, what: string): void {
  const deadline = Date.now() + 10_000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    spawnSync("sleep", ["0.05"]);
  }
}

const capture = (run: Server["run"], pane: string) =>
  run(["capture-pane", "-p", "-J", "-S", "-200", "-t", pane]);

function watcherFor(server: Server, onClosed = vi.fn()) {
  const env = (chatId: ChatId) => ({ S3_MARK: `mark-${chatId}` });
  const watcher = new ChatPaneWatcher({
    run: server.tmux,
    command: placeholder,
    env,
    cwd: () => server.cwd,
    onClosed,
  });
  return { watcher, onClosed, env };
}

function create(server: Server, chatId: ChatId) {
  return createChatPane({
    run: server.tmux,
    chatId,
    harness: "claude-code",
    target: { session: server.session, window: server.window, sourcePane: server.sourcePane },
    cwd: server.cwd,
    env: { S3_MARK: `mark-${chatId}` },
    command: placeholder(chatId),
  });
}

describe.skipIf(!hasTmux).sequential("chat panes, live tmux", () => {
  it("keeps the pane of a placeholder that exits at once, and the watcher respawns it", async () => {
    await withServer(async (server) => {
      // Exits before a second tmux command could set remain-on-exit on its pane.
      const quick = ["/bin/sh", "-c", "exit 3", "cli.js", "chat", CHAT];
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const created = await createChatPane({
          run: server.tmux,
          chatId: CHAT,
          harness: "claude-code",
          target: { session: server.session, window: server.window, sourcePane: server.sourcePane },
          cwd: server.cwd,
          env: {},
          command: quick,
        });
        waitFor(() => paneFacts(server.run, created.pane).dead, "the quick placeholder to exit");
        expect(
          server.run(["show-options", "-p", "-v", "-t", created.pane, "remain-on-exit"]).trim(),
        ).toBe("on");
        const watcher = new ChatPaneWatcher({
          run: server.tmux,
          command: () => quick,
          env: () => ({}),
          cwd: () => server.cwd,
          onClosed: () => {
            throw new Error("a dead placeholder is not a closed chat");
          },
        });
        watcher.track(CHAT, "claude-code", created.pane);
        expect((await watcher.tick()).respawned.map((entry) => entry.pane)).toEqual([created.pane]);
        server.run(["kill-pane", "-t", created.pane]);
      }
    });
  });

  it("creates a chat pane with remain-on-exit and a stamp tied to its own pid", async () => {
    await withServer(async (server) => {
      const created = await create(server, CHAT);
      expect(created.session).toBe(server.session);
      const facts = paneFacts(server.run, created.pane);
      expect(facts.pid).toBe(String(created.pid));
      expect(
        server.run(["show-options", "-p", "-v", "-t", created.pane, "remain-on-exit"]).trim(),
      ).toBe("on");
      expect(chatOption(facts.option, facts.pid)).toEqual({
        version: 1,
        pid: created.pid,
        chatId: CHAT,
        harness: "claude-code",
      });
      waitFor(
        () => capture(server.run, created.pane).includes(`mark-${CHAT}:${created.pid}`),
        "the placeholder's output",
      );

      const window = await createChatPane({
        run: server.tmux,
        chatId: SECOND,
        harness: "custom",
        target: { session: server.session, newWindow: true },
        cwd: server.cwd,
        env: {},
        command: placeholder(SECOND),
      });
      expect(
        server.run(["display-message", "-p", "-t", window.pane, "#{window_name}"]).trim(),
      ).toBe("Chat");
      const second = paneFacts(server.run, window.pane);
      expect(chatOption(second.option, second.pid)?.chatId).toBe(SECOND);
    });
  });

  it("respawns a killed placeholder with its command and env, and stamps the new pid", async () => {
    await withServer(async (server) => {
      const created = await create(server, CHAT);
      const { watcher, onClosed } = watcherFor(server);
      watcher.track(CHAT, "claude-code", created.pane);
      waitFor(
        () => capture(server.run, created.pane).includes(`mark-${CHAT}:${created.pid}`),
        "the first placeholder",
      );

      sendSignal(created.pid, "SIGTERM");
      waitFor(() => paneFacts(server.run, created.pane).dead, "the pane to go dead");
      const deadFacts = paneFacts(server.run, created.pane);
      // Dead pane, stamp still names the exited pid: no badge.
      expect(chatOption(deadFacts.option, deadFacts.pid)).toBeNull();

      const report = await watcher.tick();
      expect(report.closed).toEqual([]);
      expect(report.respawned).toHaveLength(1);
      const newPid = report.respawned[0]!.pid;
      expect(newPid).not.toBe(created.pid);

      const facts = paneFacts(server.run, created.pane);
      expect(facts.dead).toBe(false);
      expect(facts.pid).toBe(String(newPid));
      expect(chatOption(facts.option, facts.pid)).toEqual({
        version: 1,
        pid: newPid,
        chatId: CHAT,
        harness: "claude-code",
      });
      // The old pid is refused against the respawned pane.
      expect(
        chatOption(
          JSON.stringify({ version: 1, pid: created.pid, chatId: CHAT, harness: "claude-code" }),
          facts.pid,
        ),
      ).toBeNull();
      // A live pid that is not the pane's own process is refused too.
      expect(
        chatOption(
          JSON.stringify({ version: 1, pid: process.pid, chatId: CHAT, harness: "claude-code" }),
          facts.pid,
        ),
      ).toBeNull();
      // Same command (argv names the chat) and env (S3_MARK), in the new process.
      waitFor(
        () =>
          capture(server.run, created.pane).includes(`placeholder ${CHAT} mark-${CHAT}:${newPid}`),
        "the respawned placeholder's output",
      );
      expect(await watcher.tick()).toEqual({ respawned: [], closed: [], failed: [] });
      expect(onClosed).not.toHaveBeenCalled();
    });
  });

  it("treats kill-pane as close, once; an unreachable tmux closes nothing", async () => {
    await withServer(async (server) => {
      const created = await create(server, CHAT);
      const { watcher, onClosed } = watcherFor(server);
      watcher.track(CHAT, "claude-code", created.pane);
      expect((await watcher.tick()).closed).toEqual([]);

      const down = new ChatPaneWatcher({
        run: async () => {
          throw new Error("no server running");
        },
        command: placeholder,
        env: () => ({}),
        cwd: () => server.cwd,
        onClosed,
      });
      down.track(CHAT, "claude-code", created.pane);
      await expect(down.tick()).rejects.toThrow(/no server running/u);
      expect(onClosed).not.toHaveBeenCalled();

      server.run(["kill-pane", "-t", created.pane]);
      expect((await watcher.tick()).closed).toEqual([CHAT]);
      expect((await watcher.tick()).closed).toEqual([]);
      expect(onClosed).toHaveBeenCalledTimes(1);
      expect(onClosed).toHaveBeenCalledWith(CHAT);
      expect(watcher.trackedPane(CHAT)).toBeUndefined();
    });
  });

  it("discovers chat panes after a restart and ignores other panes and garbage", async () => {
    await withServer(async (server) => {
      const first = await create(server, CHAT);
      const second = await create(server, SECOND);
      sendSignal(second.pid, "SIGTERM");
      waitFor(() => paneFacts(server.run, second.pane).dead, "the second pane to go dead");
      const garbage = server
        .run(["split-window", "-t", server.sourcePane, "-P", "-F", "#{pane_id}", "sleep", "600"])
        .trim();
      server.run(["set-option", "-p", "-t", garbage, CHAT_PANE_OPTION, '{"version":1,"pid":1}']);

      // A new watcher, as a restarted daemon builds it, knows nothing yet.
      const { watcher, onClosed } = watcherFor(server);
      const found = await watcher.discover();
      expect(found.sort((a, b) => a.pane.localeCompare(b.pane))).toEqual(
        [
          { chatId: CHAT, harness: "claude-code", pane: first.pane, pid: first.pid, dead: false },
          { chatId: SECOND, harness: "claude-code", pane: second.pane, pid: null, dead: true },
        ].sort((a, b) => a.pane.localeCompare(b.pane)),
      );
      for (const chat of found) watcher.track(chat.chatId, chat.harness, chat.pane);
      const report = await watcher.tick();
      expect(report.respawned.map((entry) => entry.chatId)).toEqual([SECOND]);
      expect(onClosed).not.toHaveBeenCalled();
    });
  });
});
