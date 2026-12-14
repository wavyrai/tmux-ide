import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { createFixtureReaper } from "./__fixtures__/fixture-reaper.js";
import type { TmuxRun } from "./chat-panes.js";
import { ChatRuntime } from "./chat-runtime.js";
import { ChatService, type ChatHarness } from "./chat-service.js";
import { parseAuthority } from "../tui/detect/classify.ts";

/**
 * S6 (#896) on a private tmux server: the agent options the chat runtime
 * stamps on a chat's pane are the ones tmux stores, with the placeholder
 * viewer running in the pane.
 */

const hasTmux = spawnSync("tmux", ["-V"], { stdio: "ignore" }).status === 0;
const FAKE_AGENT = fileURLToPath(new URL("./__fixtures__/fake-acp-agent.mjs", import.meta.url));
const VIEWER_MAIN = fileURLToPath(new URL("./__fixtures__/chat-viewer-main.ts", import.meta.url));
const TSX_LOADER = pathToFileURL(
  join(dirname(createRequire(import.meta.url).resolve("tsx/package.json")), "dist/loader.mjs"),
).href;

const reaper = createFixtureReaper();
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  try {
    while (cleanups.length > 0) await cleanups.pop()!();
  } finally {
    await reaper.reap();
  }
});

afterAll(() => {
  const left = reaper.alive();
  reaper.dispose();
  expect(left).toEqual([]);
});

async function waitFor(check: () => boolean, what: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

describe.skipIf(!hasTmux).sequential("a chat pane's agent stamp, live tmux", () => {
  vi.setConfig({ testTimeout: 30_000 });

  it("stores working, blocked with the permission title, done, and the title as typed", async () => {
    // Short: the chat socket's path must fit in sun_path.
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "zz-s6l-")));
    const tmuxSocket = join(dir, "t");
    const run: TmuxRun = (args) => {
      const result = spawnSync("tmux", ["-S", tmuxSocket, ...args], {
        encoding: "utf8",
        timeout: 5000,
      });
      if (result.status !== 0) throw new Error(result.stderr || `tmux ${args[0]} failed`);
      return result.stdout;
    };
    const [session, window, sourcePane] = run([
      "new-session",
      "-d",
      "-s",
      `s6l-${randomUUID().slice(0, 8)}`,
      "-x",
      "160",
      "-y",
      "50",
      "-c",
      dir,
      "-P",
      "-F",
      "#{session_id}\t#{window_id}\t#{pane_id}",
      "sleep",
      "600",
    ])
      .trim()
      .split("\t");
    const harness: ChatHarness = {
      id: "custom",
      launch: (env) => ({
        command: process.execPath,
        args: [FAKE_AGENT],
        env: { ...env, ...reaper.env },
      }),
    };
    const socketPath = join(dir, "c.sock");
    const service = new ChatService({
      root: join(dir, "chats"),
      harnesses: [harness],
      timings: { closeGraceMs: 300, termGraceMs: 300 },
    });
    const runtime = await ChatRuntime.start({
      service,
      socketPath,
      run,
      cli: [process.execPath, "--import", TSX_LOADER, VIEWER_MAIN, socketPath],
      paneEnv: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: dir },
      watchIntervalMs: 100,
    });
    cleanups.push(async () => {
      await runtime.dispose();
      spawnSync("tmux", ["-S", tmuxSocket, "kill-server"], { stdio: "ignore" });
      rmSync(dir, { recursive: true, force: true });
    });

    const created = await runtime.createChat({
      harness: "custom",
      target: { session: session!, window: window!, sourcePane: sourcePane! },
      cwd: dir,
    });
    if (!created.ok) throw new Error(created.reason);
    const pane = created.pane;
    const option = (name: string) =>
      run(["display-message", "-p", "-t", pane, `#{${name}}`]).replace(/\n$/u, "");
    const state = () => parseAuthority(option("@agent_state"), Math.floor(Date.now() / 1000));
    const chat = service.get(created.chatId)!;
    expect(state()).toBe("idle");
    expect(option("@agent_display_name")).toBe("New chat");
    // The placeholder's viewer attaches in the pane; it is not the app looking.
    await waitFor(
      () => run(["capture-pane", "-p", "-t", pane]).includes("[idle]"),
      "the placeholder",
    );

    await chat.prompt({ viewer: "lane:app", text: "permission please;" });
    await waitFor(() => state() === "blocked", "the blocked stamp");
    expect(option("@agent_status_text")).toBe("Run rm -rf build");
    // tmux would have dropped the trailing ";" as a command separator.
    expect(option("@agent_display_name")).toBe("permission please;");

    const item = chat.snapshot().items.find((candidate) => candidate.type === "permission");
    if (item?.type !== "permission") throw new Error("no permission item");
    chat.answer({ viewer: "lane:app", key: item.key, optionId: "allow" });
    await waitFor(() => state() === "done", "the done stamp");
    expect(option("@agent_status_text")).toBe("");

    await runtime.dispose();
    expect(state()).toBe("idle");
  });
});
