import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { createFixtureReaper } from "./__fixtures__/fixture-reaper.js";
import type { ChatId } from "./chat-model.js";
import { ChatRuntime, type ChatTmuxServer } from "./chat-runtime.js";
import { ChatService } from "./chat-service.js";
import { formatChatOption } from "../terminal/protocol/chat-option.ts";

/**
 * The daemon's tmux server can come after the daemon and can be replaced.
 * Pane ids repeat across servers, so what a chat does must stay on the server
 * its pane is on. tmux is a fake here; every call is recorded per server.
 */

const FIXTURE = fileURLToPath(new URL("./__fixtures__/fake-acp-agent.mjs", import.meta.url));
const CLI = [process.execPath, "/opt/tmux-ide/bin/cli.js"];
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

/** One tmux server: its new pane is always %7, as on every server started the same way. */
function fakeServer(identity: string) {
  const fake = {
    calls: [] as string[][],
    panes: "",
    alive: true,
    /** What runs in front in pane %1, read at each look. */
    front: () => "vim",
    tmux: {
      identity,
      run: (args: readonly string[]) => {
        if (!fake.alive) throw new Error(`server ${identity} is gone`);
        fake.calls.push([...args]);
        if (args[0] === "split-window") return "$1\t@2\t%7\n";
        if (args[0] === "respawn-pane") return "4242\n";
        if (args[0] === "list-panes") return fake.panes;
        if (args[0] === "display-message")
          return `$1\t@2\t%1\t/tmp\t/tmp\t${fake.front()}\t\t\t99\t\n`;
        return "";
      },
    } satisfies ChatTmuxServer,
    show: (chatId: ChatId) => {
      fake.panes = `%7\t0\t4242\t${formatChatOption({ pid: 4242, chatId, harness: "custom" })}\n`;
    },
    writes: () => fake.calls.filter(([command]) => command !== "list-panes"),
  };
  return fake;
}

async function bench(
  first: ReturnType<typeof fakeServer> | null,
  root?: string,
  processes: Partial<Parameters<typeof ChatRuntime.start>[0]> = {},
) {
  const dir = root ?? realpathSync(mkdtempSync(join(tmpdir(), "zz-srv-")));
  let recorded = "";
  const renewals: Array<() => void> = [];
  let launch: () => Promise<void> = async () => {};
  const service = new ChatService({
    root: join(dir, "chats"),
    harnesses: (["custom", "claude-code"] as const).map((id) => ({
      id,
      launch: (env) => ({
        command: process.execPath,
        args: [FIXTURE],
        env: { ...env, ...reaper.env },
      }),
    })),
    timings: { closeGraceMs: 300, termGraceMs: 300 },
  });
  const create = service.create.bind(service);
  service.create = async (options) => {
    const created = await create(options);
    await launch();
    return created;
  };
  const runtime = await ChatRuntime.start({
    service,
    socketPath: join(dir, `${root ? "b" : "a"}.sock`),
    cli: CLI,
    paneEnv: { PATH: "/usr/bin:/bin" },
    watchIntervalMs: 3_600_000,
    commandLine: () => `${CLI.join(" ")} chat ${service.list()[0]?.chatId ?? recorded}`,
    agentStamps: { nowSec: () => 1000, every: (_ms, fn) => (renewals.push(fn), () => {}) },
    ...processes,
    run: first?.tmux.run ?? null,
    ...(first && { serverIdentity: first.tmux.identity }),
  });
  cleanups.push(async () => {
    await runtime.dispose();
    if (!root) rmSync(dir, { recursive: true, force: true });
  });
  return {
    dir,
    service,
    runtime,
    renew: () => renewals.forEach((fn) => fn()),
    record: (chatId: ChatId) => (recorded = chatId),
    /** Runs once the agent has started, before its pane is made. */
    whileStarting: (work: () => Promise<void> | void) => {
      launch = async () => work();
    },
    chat: () =>
      runtime.createChat({
        harness: "custom",
        target: { session: "$1", window: "@2", sourcePane: "%1" },
        cwd: dir,
      }),
  };
}

const settled = () => new Promise((resolve) => setTimeout(resolve, 20));

describe("the chat runtime's tmux server", () => {
  it("makes no agent and no pane before there is a server, and both once there is one", async () => {
    const b = await bench(null);
    expect(await b.chat()).toMatchObject({ ok: false, stage: "pane" });
    await expect(
      b.runtime.create({
        operationId: "op-1",
        intent: { target: { pane: "%1" }, harness: "claude-code", placement: "right" },
      }),
    ).rejects.toMatchObject({ code: "bad_request" });
    expect(b.service.list()).toEqual([]);

    const server = fakeServer("1:100");
    b.runtime.useServer(server.tmux);
    expect(await b.chat()).toMatchObject({ ok: true, pane: "%7" });
  });

  it("stamps no status for a chat that was still being made when the daemon stopped", async () => {
    const server = fakeServer("1:100");
    const b = await bench(server);
    b.whileStarting(() => void b.runtime.dispose());
    await b.chat();
    expect(server.writes().some((args) => args.join(" ").includes("@agent_state"))).toBe(false);
  });

  it("ends the chats of a replaced server, and writes nothing to the pane with their id", async () => {
    const [old, next] = [fakeServer("1:100"), fakeServer("2:200")];
    const b = await bench(old);
    const created = await b.chat();
    if (!created.ok) throw new Error(created.reason);
    const session = b.service.get(created.chatId)!;
    await session.prompt({ viewer: "lane:app", text: "hang please" });
    await settled();
    expect(old.writes().some((args) => args.join(" ").includes("working:1000"))).toBe(true);
    old.alive = false;
    b.runtime.useServer(next.tmux);

    expect(b.service.get(created.chatId)).toBeNull();
    expect(b.runtime.isBoundChatPane(created.chatId, 4242)).toBe(false);
    expect(b.runtime.panes.trackedChats()).toEqual([]);
    await settled();
    b.renew();
    await b.runtime.panes.tick();
    expect(next.writes()).toEqual([]);
  });

  it("ends the chats of a server that ended, before there is another one", async () => {
    const [old, next] = [fakeServer("1:100"), fakeServer("2:200")];
    const b = await bench(old);
    const created = await b.chat();
    if (!created.ok) throw new Error(created.reason);
    await b.service.get(created.chatId)!.prompt({ viewer: "lane:app", text: "hang please" });
    old.alive = false;
    b.runtime.serverEnded();

    expect(b.service.get(created.chatId)).toBeNull();
    expect(b.runtime.isBoundChatPane(created.chatId, 4242)).toBe(false);
    await vi.waitFor(() => expect(reaper.alive()).toEqual([]), { timeout: 5_000 });
    b.renew();
    await b.runtime.panes.tick();
    expect(await b.chat()).toMatchObject({ ok: false, stage: "pane" });
    expect(b.service.list()).toEqual([]);

    b.runtime.useServer(next.tmux);
    expect(await b.chat()).toMatchObject({ ok: true, pane: "%7" });
  });

  it("makes no pane when the server ends while the agent starts", async () => {
    const old = fakeServer("1:100");
    const b = await bench(old);
    b.whileStarting(() => b.runtime.serverEnded());
    expect(await b.chat()).toMatchObject({ ok: false, stage: "pane" });
    expect(old.writes()).toEqual([]);
    expect(b.service.list()).toEqual([]);
  });

  it("keeps the chats when the same server gets a new owner", async () => {
    const server = fakeServer("1:100");
    const again = fakeServer("1:100");
    const b = await bench(server);
    const created = await b.chat();
    if (!created.ok) throw new Error(created.reason);
    again.show(created.chatId);
    b.runtime.useServer(again.tmux);
    await b.runtime.panes.tick();
    expect(b.runtime.panes.trackedPane(created.chatId)).toBe("%7");

    server.calls.length = 0;
    await b.service.get(created.chatId)!.prompt({ viewer: "lane:app", text: "hello" });
    await settled();
    expect(again.writes().some((args) => args.join(" ").includes("@agent_display_name"))).toBe(
      true,
    );
    expect(server.calls).toEqual([]);
  });

  it("makes no pane when the server is replaced while the agent starts", async () => {
    const [old, next] = [fakeServer("1:100"), fakeServer("2:200")];
    const b = await bench(old);
    // The old process still answers: only the runtime knows it is not the daemon's any more.
    b.whileStarting(() => b.runtime.useServer(next.tmux));
    expect(await b.chat()).toMatchObject({ ok: false, stage: "pane" });
    expect(old.writes()).toEqual([]);
    expect(next.writes()).toEqual([]);
    expect(b.service.list()).toEqual([]);
  });

  // The pane that `here` takes over is killed with what runs in it.
  it.each([false, true])(
    "takes over a pane only on the server it was checked on (replaced meanwhile: %s)",
    async (replaced) => {
      const [old, next] = [fakeServer("1:100"), fakeServer("2:200")];
      const b = await bench(old, undefined, {
        commandLine: () => "-zsh",
        processAgeMs: () => 0,
        foregroundGroup: (pid) => pid,
        stoppedChild: () => null,
        shellChildren: () => [],
        workDone: () => "0:00.01",
      });
      // The shell still starts at the first look; the server is replaced during the wait.
      let looks = 0;
      old.front = () => {
        looks += 1;
        if (looks === 2 && replaced) b.runtime.useServer(next.tmux);
        return looks === 1 ? "locale" : "zsh";
      };
      next.front = () => "zsh";
      const created = b.runtime.create({
        operationId: "op-here",
        intent: { target: { pane: "%1" }, harness: "claude-code", placement: "here" },
      });
      if (replaced) await expect(created).rejects.toMatchObject({ code: "pane_creation_failed" });
      else await expect(created).resolves.toMatchObject({ pane: "%1" });
      expect(looks).toBeGreaterThanOrEqual(2);
      const respawns = (server: typeof old) =>
        server.calls.filter(([command]) => command === "respawn-pane").length;
      expect(respawns(old)).toBe(replaced ? 0 : 1);
      expect(next.writes()).toEqual([]);
    },
  );

  // Each look falls between two rounds of a loop: the shell is in front, without a program.
  it.each([
    ["goes on working", () => String(Math.random())],
    ["can't be read", () => null],
  ])("takes over no pane whose shell looks idle but %s", async (_, workDone) => {
    const server = fakeServer("1:100");
    server.front = () => "zsh";
    const b = await bench(server, undefined, {
      commandLine: () => "-zsh",
      processAgeMs: () => 60_000,
      foregroundGroup: (pid) => pid,
      stoppedChild: () => null,
      shellChildren: () => [],
      workDone,
    });
    await expect(
      b.runtime.create({
        operationId: "op-loop",
        intent: { target: { pane: "%1" }, harness: "claude-code", placement: "here" },
      }),
    ).rejects.toMatchObject({ code: "bad_request" });
    expect(server.calls.filter(([command]) => command === "respawn-pane")).toEqual([]);
  });

  it("takes up the chats whose panes are on a server that comes later", async () => {
    const server = fakeServer("1:100");
    const a = await bench(server);
    const created = await a.chat();
    if (!created.ok) throw new Error(created.reason);
    await a.runtime.dispose();
    server.show(created.chatId);
    server.calls.length = 0;

    const b = await bench(null, a.dir);
    b.record(created.chatId);
    expect(b.service.get(created.chatId)).toBeNull();
    b.runtime.useServer(server.tmux);
    expect(b.service.get(created.chatId)).not.toBeNull();
    expect(b.runtime.panes.trackedPane(created.chatId)).toBe("%7");
    expect(server.writes().some((args) => args.join(" ").includes("@agent_state"))).toBe(true);
  });
});
