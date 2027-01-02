import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { createFixtureReaper } from "./__fixtures__/fixture-reaper.js";
import { TmuxError } from "@tmux-ide/tmux-bridge";
import { TmuxReadStopped } from "../lib/bounded-tmux-read.ts";
import type { ChatId } from "./chat-model.js";
import { ChatRuntime, type ChatTmuxServer } from "./chat-runtime.js";
import { chatPaneAnswer, startsPlaceholder } from "./__fixtures__/fake-chat-tmux.js";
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
    panes: "%1\t0\t99\t\n",
    alive: true,
    /** What runs in front in pane %1, read at each look. */
    front: () => "vim",
    /** Another answer than usual, when it gives one. */
    instead: (_args: readonly string[], _signal?: AbortSignal): Promise<string> | null => null,
    tmux: {
      identity,
      run: async (args: readonly string[], signal?: AbortSignal) => {
        if (!fake.alive) throw new Error(`server ${identity} is gone`);
        fake.calls.push([...args]);
        const instead = fake.instead(args, signal);
        if (instead) return instead;
        if (args[0] === "split-window") return chatPaneAnswer("%7", 4242);
        if (startsPlaceholder(args)) return chatPaneAnswer("%1", 4242);
        if (args[0] === "list-panes") return fake.panes;
        if (args[0] === "display-message")
          return `$1\t@2\t%1\t/tmp\t/tmp\t${fake.front()}\t\t\t99\t\n`;
        return "";
      },
    } satisfies ChatTmuxServer,
    show: (chatId: ChatId) => {
      fake.panes = `%7\t0\t4242\t${formatChatOption({ pid: 4242, chatId, harness: "custom" })}\n`;
    },
    started: () => fake.calls.filter(startsPlaceholder).length,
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
    await b.runtime.useServer(server.tmux);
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
    await b.runtime.useServer(next.tmux);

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

    await b.runtime.useServer(next.tmux);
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
    await b.runtime.useServer(again.tmux);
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
        if (looks === 2 && replaced) void b.runtime.useServer(next.tmux);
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
      const respawns = (server: typeof old) => server.calls.filter(startsPlaceholder).length;
      expect(respawns(old)).toBe(replaced ? 0 : 1);
      expect(next.writes()).toEqual([]);
    },
  );

  describe("looks at the shell of a pane that it takes over", () => {
    const idle = {
      commandLine: () => "-zsh",
      processAgeMs: () => 60_000,
      foregroundGroup: (pid: string) => pid,
      stoppedChild: () => null,
      shellChildren: () => [],
      workDone: (_pid: string): string | null => "0:00.01",
    };
    const here = {
      operationId: "op-here",
      intent: { target: { pane: "%1" }, harness: "claude-code", placement: "here" },
    } as const;
    /** A pane with a shell, and what the looks find there. */
    async function shellPane(processes: Partial<typeof idle>) {
      const server = fakeServer("1:100");
      server.front = () => "zsh";
      return { server, ...(await bench(server, undefined, { ...idle, ...processes })) };
    }

    it("five times in a row without work, before the agent and after it", async () => {
      const seen: string[] = [];
      // Work at the third look: it starts to count again there.
      const work = ["a", "a", "b"];
      const b = await shellPane({
        workDone: () => (seen.push("look"), work[seen.length - 1] ?? "b"),
      });
      b.whileStarting(() => void seen.push("agent"));
      await b.runtime.create(here);
      const agent = seen.indexOf("agent");
      expect([agent, seen.length - agent - 1]).toEqual([7, 5]);
    });

    it("and not at the one around it", async () => {
      const asked = new Set<string>();
      const b = await shellPane({
        commandLine: () => "/bin/sh -c zsh",
        shellChildren: () => [{ pid: "123", command: "zsh" }] as never,
        workDone: (pid) => (asked.add(pid), "0:00.01"),
      });
      await b.runtime.create(here);
      expect([...asked]).toEqual(["123"]);
    });

    it("and says that the shell itself is at work", async () => {
      const b = await shellPane({ workDone: () => String(Math.random()) });
      await expect(b.runtime.create(here)).rejects.toMatchObject({
        code: "bad_request",
        message: "The shell in that pane is still working. Try again when it is done.",
      });
      expect(b.service.list()).toEqual([]);
    });

    it.each(["display-message", "show-options"])(
      "and says so when tmux falls silent at %s",
      async (at) => {
        let looks = 0;
        const b = await shellPane({ workDone: () => ((looks += 1), "a") });
        b.server.instead = (args) =>
          args[0] === at && looks === 2
            ? Promise.reject(Object.assign(new TmuxReadStopped("late"), { stdout: "", stderr: "" }))
            : null;
        await expect(b.runtime.create(here)).rejects.toMatchObject({
          code: "workspace_unavailable",
          message: expect.stringContaining("no chat was started") as string,
        });
      },
    );

    it.each([
      ["the last look before the agent", 5, 0],
      ["the last look after it", 10, 1],
    ])("and stops with the daemon at %s", async (_, last, agents) => {
      const [looks, started] = [vi.fn(), vi.fn()];
      let stopped: Promise<void> | undefined;
      const b = await shellPane({
        workDone: () => {
          looks();
          if (looks.mock.calls.length === last) stopped = b.runtime.dispose();
          return "a";
        },
      });
      b.whileStarting(started);
      await expect(b.runtime.create(here)).rejects.toMatchObject({
        code: "workspace_unavailable",
        message: "The daemon stops, so no chat was started.",
      });
      await stopped;
      expect(started).toHaveBeenCalledTimes(agents);
      expect(b.server.started()).toBe(0);
      expect(b.service.list()).toEqual([]);
    });

    it("and leaves the pane alone when it has another process", async () => {
      const b = await shellPane({});
      let asked = 0;
      b.server.instead = (args) =>
        args[0] === "display-message" && (asked += 1) > 1
          ? Promise.resolve("$1\t@2\t%1\t/tmp\t/tmp\tzsh\t\t\t100\t\n")
          : null;
      await expect(b.runtime.create(here)).rejects.toMatchObject({
        message: "That pane changed meanwhile, so it was left alone.",
      });
    });
  });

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
    expect(server.calls.filter(startsPlaceholder)).toEqual([]);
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
    await b.runtime.useServer(server.tmux);
    expect(b.service.get(created.chatId)).not.toBeNull();
    expect(b.runtime.panes.trackedPane(created.chatId)).toBe("%7");
    expect(server.writes().some((args) => args.join(" ").includes("@agent_state"))).toBe(true);
  });
});

describe("a tmux that does not answer about a chat (#1238)", () => {
  const SILENT = Object.assign(new TmuxReadStopped("tmux took too long"), {
    stdout: "",
    stderr: "",
  });
  const REFUSED = new TmuxError("refused", "TMUX_UNAVAILABLE");
  const UNKNOWN = {
    code: "workspace_unavailable",
    message: expect.stringContaining("nobody knows whether the chat was started") as string,
  };
  const intent = {
    ...{ target: { pane: "%1" }, harness: "claude-code", placement: "right" },
  } as const;
  const looksForPane = (args: readonly string[]) =>
    args[0] === "list-panes" && args[3] !== undefined && args[3].includes("pane_start_command");

  /** A chat that was asked for while tmux fell silent. */
  async function unsettled() {
    const server = fakeServer("1:100");
    const b = await bench(server);
    /** Null is silence; else the panes that run the chat's placeholder. */
    let found: string | null = null;
    server.instead = (args) => {
      if (startsPlaceholder(args)) return Promise.reject(SILENT);
      if (looksForPane(args))
        return found === null ? Promise.reject(SILENT) : Promise.resolve(found);
      return args[0] === "if-shell" ? Promise.resolve(chatPaneAnswer("%7", 4242)) : null;
    };
    const create = (operationId: string, what: typeof intent | object = intent) =>
      b.runtime.create({ operationId, intent: what as typeof intent });
    await expect(create("op-1")).rejects.toMatchObject(UNKNOWN);
    expect(b.service.list()).toHaveLength(1);
    const { chatId } = b.service.list()[0]!;
    return { ...b, server, create, chatId, find: (panes: string | null) => (found = panes) };
  }

  it.each(["op-1", "op-2"])("gives the same chat to the next request, %s", async (next) => {
    const u = await unsettled();
    await expect(u.create(next)).rejects.toMatchObject(UNKNOWN);
    u.find("-\n%7\n");
    const [one, two] = await Promise.all([u.create(next), u.create("op-3")]);
    expect(one).toMatchObject({ chatId: u.chatId, pane: "%7" });
    expect(two.chatId).toBe(u.chatId);
    // Also the request that got no answer, however late it comes again.
    expect((await u.create("op-1")).chatId).toBe(u.chatId);
    expect(u.server.started()).toBe(1);
    expect(u.service.list()).toHaveLength(1);
    expect(u.runtime.panes.trackedPane(u.chatId)).toBe("%7");
    expect(u.runtime.isBoundChatPane(u.chatId, 4242)).toBe(true);
    expect(u.service.recordedPane(u.chatId)).toBe("%7");
  });

  it("finds the chat by itself once tmux answers, for the same request too", async () => {
    const u = await unsettled();
    u.find("%7\n");
    await vi.waitFor(() => expect(u.runtime.panes.trackedPane(u.chatId)).toBe("%7"), 5_000);
    expect((await u.create("op-1")).chatId).toBe(u.chatId);
    expect(u.server.started()).toBe(1);
  });

  it("makes another chat only after two lists without its pane", async () => {
    const u = await unsettled();
    u.find("-\n");
    u.server.instead = ((before) => (args) => (startsPlaceholder(args) ? null : before(args)))(
      u.server.instead,
    );
    u.server.calls.length = 0;
    const made = await u.create("op-1");
    expect(made.chatId).not.toBe(u.chatId);
    expect(u.server.calls.filter(looksForPane)).toHaveLength(2);
    expect(u.service.list().map(({ chatId }) => chatId)).toEqual([made.chatId]);
  });

  it("makes one chat for all that waited for one that never came", async () => {
    const u = await unsettled();
    u.find("-\n");
    const before = u.server.instead;
    u.server.instead = (args) => (startsPlaceholder(args) ? null : before(args));
    u.server.calls.length = 0;
    const made = await Promise.all(["op-1", "op-2", "op-3"].map((id) => u.create(id)));
    expect(u.server.started()).toBe(1);
    expect(new Set(made.map(({ chatId }) => chatId)).size).toBe(1);
    expect(u.service.list()).toHaveLength(1);
    // The next one waited for nothing: that is one more.
    await u.create("op-4");
    expect(u.server.started()).toBe(2);
    // And the next time that one never comes, there is a new one again.
    const answering = u.server.instead;
    u.server.instead = before;
    await expect(u.create("op-5")).rejects.toMatchObject(UNKNOWN);
    u.server.instead = answering;
    expect((await u.create("op-5")).chatId).not.toBe(made[0]!.chatId);
  });

  it("finds a pane that tmux makes just after the first list", async () => {
    const u = await unsettled();
    u.find("-\n");
    const before = u.server.instead;
    u.server.instead = (args) => {
      const answer = before(args);
      if (looksForPane(args)) u.find("%7\n");
      return answer;
    };
    expect((await u.create("op-2")).chatId).toBe(u.chatId);
    expect(u.service.list()).toHaveLength(1);
  });

  it("takes an empty list for no answer", async () => {
    const u = await unsettled();
    u.find("\n");
    await expect(u.create("op-1")).rejects.toMatchObject(UNKNOWN);
    expect(u.service.get(u.chatId)).not.toBeNull();
  });

  it("refuses the same operation for another chat", async () => {
    const u = await unsettled();
    await expect(u.create("op-1", { ...intent, placement: "down" })).rejects.toMatchObject({
      code: "bad_request",
    });
  });

  it("ends the agent when the server is replaced, and looks no further", async () => {
    const u = await unsettled();
    const next = fakeServer("2:200");
    await u.runtime.useServer(next.tmux);
    expect(u.service.get(u.chatId)).toBeNull();
    u.server.calls.length = 0;
    await new Promise((resolve) => setTimeout(resolve, 1_300));
    expect(u.server.calls).toEqual([]);
    expect(next.calls.filter(looksForPane)).toEqual([]);
  });

  it.each([
    ["nobody takes the command", startsPlaceholder, REFUSED],
    [
      "it says nothing about the pane",
      (args: readonly string[]) => args[0] === "display-message",
      SILENT,
    ],
  ])("starts nothing when %s", async (_, when, error) => {
    const server = fakeServer("1:100");
    const b = await bench(server);
    server.instead = (args) => (when(args) ? Promise.reject(error) : null);
    await expect(b.runtime.create({ operationId: "op-1", intent })).rejects.toMatchObject({
      code: "workspace_unavailable",
      message: expect.stringContaining("so no chat was started") as string,
    });
    expect(b.service.list()).toEqual([]);
    server.instead = () => null;
    expect(await b.runtime.create({ operationId: "op-1", intent })).toMatchObject({ pane: "%7" });
    expect(server.calls.filter(looksForPane)).toEqual([]);
  });

  it.each([
    ["", "workspace_unavailable"],
    ["-\n-\n", "bad_request"],
  ])("tells a pane that isn't there from no answer: %j", async (listing, code) => {
    const server = fakeServer("1:100");
    const b = await bench(server, undefined, {
      workspaces: { get: () => ({ sessionName: "work", projectDir: "/tmp" }) },
    });
    server.instead = (args) => (args[0] === "list-panes" ? Promise.resolve(listing) : null);
    const target = { workspaceName: "work", semanticPaneId: "pane.a" };
    await expect(
      b.runtime.create({ operationId: "op-1", intent: { ...intent, target } }),
    ).rejects.toMatchObject({ code });
  });

  it("keeps no chat when the server is replaced while tmux makes its pane", async () => {
    const [old, next] = [fakeServer("1:100"), fakeServer("2:200")];
    const b = await bench(old);
    old.instead = (args) =>
      startsPlaceholder(args)
        ? b.runtime.useServer(next.tmux).then(() => chatPaneAnswer("%7", 4242))
        : null;
    expect(await b.chat()).toMatchObject({ ok: false, stage: "pane" });
    expect(b.service.list()).toEqual([]);
    expect(b.runtime.panes.trackedChats()).toEqual([]);
  });

  it("ends the agent when the server is replaced and the old one never answers", async () => {
    const [old, next] = [fakeServer("1:100"), fakeServer("2:200")];
    const b = await bench(old);
    old.instead = (args) =>
      startsPlaceholder(args)
        ? b.runtime.useServer(next.tmux).then(() => Promise.reject(SILENT))
        : null;
    expect(await b.chat()).toMatchObject({ ok: false });
    expect(b.service.list()).toEqual([]);
  });

  it("keeps no chat that it finds on a server that was replaced meanwhile", async () => {
    const u = await unsettled();
    const next = fakeServer("2:200");
    u.find("%7\n");
    const before = u.server.instead;
    u.server.instead = (args) => {
      if (looksForPane(args)) return u.runtime.useServer(next.tmux).then(() => before(args)!);
      // The last answer of the old one.
      if (args[0] === "if-shell") u.server.alive = false;
      return before(args);
    };
    await expect(u.create("op-2")).rejects.toMatchObject({
      message: "The tmux server was replaced while the chat started.",
    });
    // The pane that was asked for is on the old one. This one only told its chats.
    expect(next.writes()).toEqual([]);
    expect(u.runtime.panes.trackedPane(u.chatId)).toBeUndefined();
    expect(u.service.get(u.chatId)).toBeNull();
  });

  it("says nothing about the pane once the daemon stops", async () => {
    const server = fakeServer("1:100");
    const b = await bench(server);
    server.instead = () => b.runtime.dispose().then(() => Promise.reject(new Error("cancelled")));
    await expect(b.runtime.create({ operationId: "op-1", intent })).rejects.toMatchObject({
      code: "workspace_unavailable",
      message: "The daemon stops, so no chat was started.",
    });
  });

  it("makes no pane when the daemon stops while the agent starts", async () => {
    const server = fakeServer("1:100");
    const b = await bench(server);
    let stopped: Promise<void> | undefined;
    b.whileStarting(() => void (stopped = b.runtime.dispose()));
    await expect(b.runtime.create({ operationId: "op-1", intent })).rejects.toMatchObject({
      code: "workspace_unavailable",
      message: "The daemon stops, so no chat was started.",
    });
    await stopped;
    expect(server.started()).toBe(0);
  });

  it("stops without waiting for a pane that tmux does not make", async () => {
    const server = fakeServer("1:100");
    const b = await bench(server);
    const asked = Promise.withResolvers<void>();
    server.instead = (args, signal) => {
      if (!startsPlaceholder(args)) return null;
      asked.resolve();
      return new Promise((_, reject) => {
        signal?.addEventListener("abort", () =>
          reject(Object.assign(new TmuxReadStopped("stopped"), { stdout: "", stderr: "" })),
        );
      });
    };
    const made = b.chat();
    await asked.promise;
    await b.runtime.dispose();
    expect(await made).toMatchObject({ ok: false });
  });

  describe("takes up the chats of an earlier daemon", () => {
    /** A chat with its pane on a server, and no daemon. */
    async function left() {
      const server = fakeServer("1:100");
      const a = await bench(server);
      const created = await a.chat();
      if (!created.ok) throw new Error(created.reason);
      await a.runtime.dispose();
      server.show(created.chatId);
      const { chatId } = created;
      const line = `${CLI.join(" ")} chat ${chatId}`;
      return { dir: a.dir, server, chatId, line };
    }
    const listing = (args: readonly string[]) => args[0] === "list-panes";

    it.each([
      ["was silent when it started", () => Promise.reject(SILENT)],
      ["listed no pane when it started", () => Promise.resolve("\n")],
    ])("once tmux answers that %s", async (_, answer) => {
      const { dir, server, chatId } = await left();
      let silent = true;
      server.instead = (args) => (listing(args) && silent ? answer() : null);
      const b = await bench(server, dir, { commandLine: () => `${CLI.join(" ")} chat ${chatId}` });
      expect(b.runtime.restored).toEqual([]);
      silent = false;
      await vi.waitFor(() => expect(b.runtime.panes.trackedPane(chatId)).toBe("%7"), 5_000);
      expect(b.runtime.restored.map((session) => session.chatId)).toEqual([chatId]);
      expect(b.runtime.isBoundChatPane(chatId, 4242)).toBe(true);
    });

    it("once `ps` says what runs in its pane", async () => {
      const { dir, server, chatId, line } = await left();
      let looks = 0;
      const commandLine = () => ((looks += 1) === 1 ? null : line);
      const b = await bench(null, dir, { commandLine });
      await b.runtime.useServer(server.tmux);
      expect(b.service.get(chatId)).toBeNull();
      await vi.waitFor(() => expect(b.runtime.panes.trackedPane(chatId)).toBe("%7"), 5_000);
      expect(looks).toBe(2);
    });

    it("without touching the ones that are up already", async () => {
      const { dir, server, chatId, line } = await left();
      const a = await bench(server, dir, { commandLine: () => line, socketPath: join(dir, "x") });
      server.instead = (args) =>
        startsPlaceholder(args) ? Promise.resolve(chatPaneAnswer("%8", 5252)) : null;
      const other = await a.chat();
      if (!other.ok) throw new Error(other.reason);
      await a.runtime.dispose();
      const option = formatChatOption({ pid: 5252, chatId: other.chatId, harness: "custom" });
      server.panes += `%8\t0\t5252\t${option}\n`;
      let looks = 0;
      const b = await bench(null, dir, {
        commandLine: (pid) => {
          if (pid === 4242) return line;
          return (looks += 1) === 1 ? null : line.replace(chatId, other.chatId);
        },
      });
      await b.runtime.useServer(server.tmux);
      const first = b.service.get(chatId);
      const track = vi.spyOn(b.runtime.panes, "track");
      await vi.waitFor(() => expect(b.runtime.panes.trackedPane(other.chatId)).toBe("%8"), 5_000);
      expect(track).toHaveBeenCalledOnce();
      expect(b.service.get(chatId)).toBe(first);
    });

    it("and asks no more once the daemon stops", async () => {
      const { dir, server } = await left();
      server.instead = (args) => (listing(args) ? Promise.reject(SILENT) : null);
      const b = await bench(server, dir);
      await b.runtime.dispose();
      server.calls.length = 0;
      await new Promise((resolve) => setTimeout(resolve, 1_300));
      expect(server.calls).toEqual([]);
    });

    it("only from the server that the daemon still has", async () => {
      const { dir, server, chatId, line } = await left();
      const b = await bench(null, dir, { commandLine: () => line });
      const next = fakeServer("2:200");
      server.instead = (args) =>
        listing(args) ? b.runtime.useServer(next.tmux).then(() => server.panes) : null;
      await b.runtime.useServer(server.tmux);
      expect(b.service.get(chatId)).toBeNull();
      expect(b.runtime.panes.trackedChats()).toEqual([]);
    });

    it("once, when the same server gets a new owner meanwhile", async () => {
      const { dir, server, chatId, line } = await left();
      const b = await bench(null, dir, { commandLine: () => line });
      server.instead = (args) => (listing(args) ? Promise.reject(SILENT) : null);
      await b.runtime.useServer(server.tmux);
      const again = fakeServer("1:100");
      again.show(chatId);
      await b.runtime.useServer(again.tmux);
      await vi.waitFor(() => expect(b.runtime.panes.trackedPane(chatId)).toBe("%7"), 5_000);
      expect(again.calls.filter(listing)).toHaveLength(1);
    });
  });
});
