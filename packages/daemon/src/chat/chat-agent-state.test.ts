import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AGENT_EXITED,
  ChatAgentStamper,
  RETRY_MS,
  RESTAMP_INTERVAL_MS,
  chatAgentStamp,
  type ChatAgentFacts,
} from "./chat-agent-state.js";
import { stampWrites } from "./__fixtures__/stamp-writes.ts";
import type { ChatPhase } from "./chat-model.js";

const facts = (change: Partial<ChatAgentFacts> = {}): ChatAgentFacts => ({
  phase: "idle",
  title: "Fix the build",
  pendingPermissionTitle: null,
  turnEndedUnviewed: false,
  ...change,
});

describe("chatAgentStamp: a chat's phase as the standard agent stamp", () => {
  it.each<[ChatPhase, "working" | "idle"]>([
    ["running", "working"],
    ["stopping", "working"],
    ["starting", "idle"],
    ["stopped", "idle"],
  ])("maps %s to %s with the title and no status text", (phase, state) => {
    expect(chatAgentStamp(facts({ phase }))).toEqual({
      state,
      displayName: "Fix the build",
      statusText: null,
    });
  });

  it("is blocked on the waiting permission's title while a permission waits", () => {
    expect(
      chatAgentStamp(facts({ phase: "waiting", pendingPermissionTitle: "Run rm -rf build" })),
    ).toEqual({ state: "blocked", displayName: "Fix the build", statusText: "Run rm -rf build" });
  });

  it("is idle with Agent exited when the agent failed", () => {
    expect(AGENT_EXITED).toBe("Agent exited");
    expect(chatAgentStamp(facts({ phase: "failed" }))).toEqual({
      state: "idle",
      displayName: "Fix the build",
      statusText: "Agent exited",
    });
  });

  it("is done after a turn nobody viewed, and idle after a turn someone viewed", () => {
    expect(chatAgentStamp(facts({ phase: "idle", turnEndedUnviewed: true })).state).toBe("done");
    expect(chatAgentStamp(facts({ phase: "idle", turnEndedUnviewed: false })).state).toBe("idle");
  });

  it("is done only while idle: an unviewed turn does not outrank a new turn or a failure", () => {
    expect(chatAgentStamp(facts({ phase: "running", turnEndedUnviewed: true })).state).toBe(
      "working",
    );
    expect(chatAgentStamp(facts({ phase: "failed", turnEndedUnviewed: true })).state).toBe("idle");
  });

  it("keeps a stamped text to one line tmux stores as given", () => {
    // Control characters become spaces.
    expect(
      chatAgentStamp(facts({ title: "  run\tthe\u0000tests\u001bnow\u007f;  " })).displayName,
    ).toBe("run the tests now ;");
    expect(chatAgentStamp(facts({ title: "   " })).displayName).toBe("New chat");
    expect(
      chatAgentStamp(facts({ phase: "waiting", pendingPermissionTitle: "Run a;" })).statusText,
    ).toBe("Run a;");
    expect(chatAgentStamp(facts({ title: ";" })).displayName).toBe(";");
  });
});

interface Bench {
  readonly calls: string[][];
  current: ChatAgentFacts;
  now: number;
  readonly emit: () => void;
  readonly tick: () => void;
  readonly every: { ms: number | null; cancelled: boolean };
  readonly stamper: ChatAgentStamper;
  fail: boolean;
  readonly logged: string[];
}

function bench(initial: Partial<ChatAgentFacts> = {}): Bench {
  const listeners = new Set<() => void>();
  let tick: () => void = () => {};
  const every = { ms: null as number | null, cancelled: false };
  const b = {
    calls: [] as string[][],
    current: facts(initial),
    now: 1000,
    fail: false,
    logged: [] as string[],
  } as Omit<Bench, "emit" | "tick" | "every" | "stamper">;
  const full = b as Bench;
  const stamper = new ChatAgentStamper({
    pane: "%7",
    run: async (args) => {
      if (full.fail) throw new Error("tmux is gone");
      full.calls.push(...stampWrites(args));
      return "";
    },
    facts: () => full.current,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    nowSec: () => full.now,
    every: (ms, fn) => {
      every.ms = ms;
      tick = fn;
      return () => {
        every.cancelled = true;
      };
    },
    log: (message) => full.logged.push(message),
  });
  Object.assign(full, {
    emit: () => {
      for (const listener of [...listeners]) listener();
    },
    tick: () => tick(),
    every,
    stamper,
  });
  return full;
}

const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe("ChatAgentStamper: writes the stamp through tmux only when it changes", () => {
  it("stamps the pane at once: the title, no status text, then the state", () => {
    const b = bench();
    expect(b.calls).toEqual([
      ["set-option", "-p", "-t", "%7", "@agent_display_name", "Fix the build"],
      ["set-option", "-p", "-u", "-t", "%7", "@agent_status_text"],
      ["set-option", "-p", "-t", "%7", "@agent_state", "idle:1000"],
    ]);
  });

  it("writes nothing for an event that leaves the stamp as it was", async () => {
    const b = bench({ phase: "running" });
    b.calls.length = 0;
    b.now = 1005;
    b.emit();
    b.emit();
    await settle();
    expect(b.calls).toEqual([]);
  });

  it("writes only the parts that changed, the state last, once for a burst of events", async () => {
    const b = bench();
    await settle();
    b.calls.length = 0;
    b.now = 1010;
    b.current = facts({ phase: "running", title: "New title" });
    b.emit();
    b.current = facts({ phase: "waiting", title: "New title", pendingPermissionTitle: "Run it" });
    b.emit();
    await settle();
    expect(b.calls).toEqual([
      ["set-option", "-p", "-t", "%7", "@agent_display_name", "New title"],
      ["set-option", "-p", "-t", "%7", "@agent_status_text", "Run it"],
      ["set-option", "-p", "-t", "%7", "@agent_state", "blocked:1010"],
    ]);
  });

  it("re-stamps working and blocked every 60 s with a fresh epoch, and leaves done and idle alone", async () => {
    const b = bench({ phase: "running" });
    await settle();
    expect(b.every.ms).toBe(RESTAMP_INTERVAL_MS);
    expect(RESTAMP_INTERVAL_MS).toBe(60_000);
    b.calls.length = 0;
    b.now = 1060;
    b.tick();
    await settle();
    expect(b.calls).toEqual([["set-option", "-p", "-t", "%7", "@agent_state", "working:1060"]]);

    b.current = facts({ phase: "waiting", pendingPermissionTitle: "Run it" });
    b.emit();
    await settle();
    b.calls.length = 0;
    b.now = 1120;
    b.tick();
    await settle();
    expect(b.calls).toEqual([["set-option", "-p", "-t", "%7", "@agent_state", "blocked:1120"]]);

    for (const idle of [facts({ phase: "idle", turnEndedUnviewed: true }), facts()]) {
      b.current = idle;
      b.emit();
      await settle();
      b.calls.length = 0;
      b.now += 60;
      b.tick();
      await settle();
      expect(b.calls).toEqual([]);
    }
  });

  it("stamps the whole triple again on the pane it is moved to", async () => {
    const b = bench({ phase: "running" });
    await settle();
    b.calls.length = 0;
    b.now = 1030;
    b.stamper.moveTo("%9");
    expect(b.calls).toEqual([
      ["set-option", "-p", "-t", "%9", "@agent_display_name", "Fix the build"],
      ["set-option", "-p", "-u", "-t", "%9", "@agent_status_text"],
      ["set-option", "-p", "-t", "%9", "@agent_state", "working:1030"],
    ]);
  });

  it("logs a failed write instead of throwing, and retries the whole triple on the timer", async () => {
    const b = bench();
    await settle();
    b.calls.length = 0;
    b.fail = true;
    b.current = facts({ phase: "running" });
    expect(() => b.emit()).not.toThrow();
    await settle();
    expect(b.logged.join("\n")).toContain("could not set its status: tmux is gone");
    b.fail = false;
    b.tick();
    await settle();
    expect(b.calls).toEqual([
      ["set-option", "-p", "-t", "%7", "@agent_display_name", "Fix the build"],
      ["set-option", "-p", "-u", "-t", "%7", "@agent_status_text"],
      ["set-option", "-p", "-t", "%7", "@agent_state", "working:1000"],
    ]);
  });

  it("writes the whole triple on the next change after a failed write", async () => {
    const b = bench();
    await settle();
    b.calls.length = 0;
    b.fail = true;
    b.current = facts({ phase: "running" });
    b.emit();
    await settle();
    b.fail = false;
    b.current = facts({ phase: "waiting", pendingPermissionTitle: "Run it" });
    b.emit();
    await settle();
    expect(b.calls).toEqual([
      ["set-option", "-p", "-t", "%7", "@agent_display_name", "Fix the build"],
      ["set-option", "-p", "-t", "%7", "@agent_status_text", "Run it"],
      ["set-option", "-p", "-t", "%7", "@agent_state", "blocked:1000"],
    ]);
  });

  it("stops listening and re-stamping once stopped", async () => {
    const b = bench({ phase: "running" });
    b.calls.length = 0;
    b.stamper.stop();
    expect(b.every.cancelled).toBe(true);
    b.current = facts({ phase: "waiting", pendingPermissionTitle: "Run it" });
    b.emit();
    await settle();
    b.tick();
    expect(b.calls).toEqual([]);
  });

  it("stamps idle without a status text when released, then stops", async () => {
    const b = bench({ phase: "waiting", pendingPermissionTitle: "Run it" });
    await settle();
    b.calls.length = 0;
    b.now = 1200;
    await b.stamper.release();
    expect(b.calls).toEqual([
      ["set-option", "-p", "-u", "-t", "%7", "@agent_status_text"],
      ["set-option", "-p", "-t", "%7", "@agent_state", "idle:1200"],
    ]);
    b.calls.length = 0;
    b.emit();
    await settle();
    b.tick();
    expect(b.calls).toEqual([]);
  });
});

describe("ChatAgentStamper with a tmux that answers later", () => {
  afterEach(() => void vi.useRealTimers());

  /** Each write waits until the test ends it. */
  function slow(initial: Partial<ChatAgentFacts> = {}) {
    const listeners = new Set<() => void>();
    const writes: {
      commands: string[][];
      args: readonly string[];
      signal: AbortSignal | undefined;
      ok(answer?: string): Promise<void>;
      fail(message?: string): Promise<void>;
    }[] = [];
    const logged: string[] = [];
    let tick = () => {};
    const b = { current: facts(initial), now: 1000 };
    const stamper = new ChatAgentStamper({
      pane: "%7",
      run: (args, signal) =>
        new Promise((resolve, reject) => {
          signal?.addEventListener("abort", () => reject(new Error("cancelled")));
          writes.push({
            commands: stampWrites(args),
            args,
            signal,
            ok: (answer = "") => (resolve(answer), settle()),
            fail: (message = "timed out") => (reject(new Error(message)), settle()),
          });
        }),
      facts: () => b.current,
      subscribe: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      nowSec: () => b.now,
      every: (_ms, fn) => {
        tick = fn;
        return () => {};
      },
      log: (message) => logged.push(message),
    });
    const change = async (next: Partial<ChatAgentFacts>) => {
      b.current = facts(next);
      for (const listener of [...listeners]) listener();
      await settle();
    };
    const states = () => writes.map(({ commands }) => commands.at(-1)?.at(-1) ?? "asks");
    /** The number of a write, from its condition. */
    const number = (index: number) => /stamp\},(\d+)\}/u.exec(writes[index]!.args[4]!)![1]!;
    return {
      b,
      stamper,
      writes,
      logged,
      change,
      states,
      number,
      renew: () => tick(),
      tick: () => (tick(), settle()),
    };
  }

  it("writes the whole stamp in one call, so a frozen tmux costs one time limit", () => {
    const { writes } = slow();
    expect(writes).toHaveLength(1);
    expect(writes[0]!.commands.map((command) => command.find((arg) => arg[0] === "@"))).toEqual([
      "@agent_display_name",
      "@agent_status_text",
      "@agent_state",
    ]);
  });

  it("runs one write at a time, and of all changes meanwhile writes only the newest", async () => {
    const { writes, change, states } = slow();
    await change({ phase: "running" });
    await change({ phase: "waiting", pendingPermissionTitle: "Run it" });
    for (let i = 0; i < 100; i += 1) await change({ phase: "running" });
    await change({ turnEndedUnviewed: true });
    expect(writes).toHaveLength(1);
    await writes[0]!.ok();
    expect(states()).toEqual(["idle:1000", "done:1000"]);
    await writes[1]!.ok();
    expect(writes).toHaveLength(2);
  });

  it("writes nothing more when the chat is back where the running write left it", async () => {
    const { writes, change } = slow();
    await change({ phase: "running" });
    await change({});
    await writes[0]!.ok();
    expect(writes).toHaveLength(1);
  });

  it("does not repeat a failed write by itself; the renewal asks first, then sends all of it", async () => {
    const { writes, tick, states } = slow({ phase: "running" });
    await writes[0]!.fail();
    expect(writes).toHaveLength(1);
    await tick();
    expect(states()).toEqual(["working:1000", "asks"]);
    await writes[1]!.ok("\n");
    expect(writes[2]!.commands).toHaveLength(3);
  });

  it("never sends a done again that tmux carried out late, so a viewed chat stays viewed", async () => {
    const { writes, change, tick, states, number } = slow();
    await writes[0]!.ok();
    await change({ turnEndedUnviewed: true });
    await writes[1]!.fail();
    await tick();
    await writes[2]!.ok(`${number(1)}\n`);
    await tick();
    expect(states()).toEqual(["idle:1000", "done:1000", "asks"]);
    // Only what changed since goes out.
    await change({ turnEndedUnviewed: true, title: "New title" });
    expect(writes[3]!.commands.map((command) => command.at(-1))).toEqual(["New title"]);
  });

  it("asks again soon, until the pane answers, and then shows the newest", async () => {
    vi.useFakeTimers();
    const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);
    const { b, writes, states, number, logged, renew } = slow({ phase: "running" });
    void writes[0]!.fail();
    b.current = facts({ turnEndedUnviewed: true });
    await pass(RETRY_MS - 1);
    expect(states()).toEqual(["working:1000"]);
    await pass(1);
    void writes[1]!.fail();
    await pass(RETRY_MS);
    expect(states()).toEqual(["working:1000", "asks", "asks"]);
    // One line for the whole outage.
    expect(logged).toHaveLength(1);
    void writes[2]!.ok(number(0));
    await pass(0);
    expect(states().at(-1)).toBe("done:1000");
    void writes[3]!.ok();
    await pass(0);
    expect(vi.getTimerCount()).toBe(0);
    expect(writes).toHaveLength(4);
    // The next outage is reported again.
    b.current = facts({ phase: "running" });
    renew();
    void writes[4]!.fail();
    await pass(0);
    expect(logged).toHaveLength(2);
  });

  it("stops asking once stopped", async () => {
    vi.useFakeTimers();
    const { writes, stamper } = slow({ phase: "running" });
    void writes[0]!.fail();
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(1);
    stamper.stop();
    expect(vi.getTimerCount()).toBe(0);
    expect(writes).toHaveLength(1);
  });

  it("sends nothing while the pane does not say what became of a failed write", async () => {
    const { writes, change, states } = slow({ phase: "running" });
    await writes[0]!.fail();
    await change({});
    await writes[1]!.fail();
    await change({ title: "New title" });
    expect(states()).toEqual(["working:1000", "asks", "asks"]);
  });

  it("numbers its writes upward, and goes on from a pane that has a higher number", async () => {
    const { writes, change, number } = slow();
    await writes[0]!.ok();
    await change({ phase: "running" });
    expect(Number(number(1))).toBeGreaterThan(Number(number(0)));
    expect(writes[1]!.args[4]).toContain(`#{<:#{@tmux_ide_chat_stamp},${number(1)}}`);
    expect(writes[1]!.args[5]).toContain(`'@tmux_ide_chat_stamp' '${number(1)}'`);
    const ahead = Number(number(1)) + 3_600_000;
    await writes[1]!.ok(`newer stamp:${ahead}\n`);
    expect(number(2)).toBe(String(ahead + 1));
    expect(writes[2]!.commands).toHaveLength(3);
    await writes[2]!.ok();
    expect(writes).toHaveLength(3);
  });

  it("skips a renewal while a write runs", async () => {
    const { writes, tick } = slow({ phase: "running" });
    await tick();
    await writes[0]!.ok();
    expect(writes).toHaveLength(1);
  });

  it.each(["%9", "%7"])("stamps all of it on %s when moved there during a write", async (pane) => {
    const { writes, stamper } = slow({ phase: "running" });
    stamper.moveTo(pane);
    expect(writes).toHaveLength(1);
    await writes[0]!.ok();
    expect(writes[1]!.commands).toHaveLength(3);
    expect(writes[1]!.commands.every((command) => command.includes(pane))).toBe(true);
  });

  it("asks nothing about the old pane after a move, and takes no late answer for the new one", async () => {
    const { writes, change, stamper, number, states } = slow({ phase: "running" });
    await writes[0]!.fail();
    stamper.moveTo("%8");
    expect(states()).toEqual(["working:1000", "working:1000"]);
    await writes[1]!.fail();
    await change({ phase: "running", title: "New title" });
    expect(states().at(-1)).toBe("asks");
    stamper.moveTo("%9");
    await writes[2]!.ok(number(1));
    expect(writes[3]!.args[3]).toBe("%9");
    expect(writes[3]!.commands).toHaveLength(3);
  });

  it("cancels the running write when stopped, and says nothing about it", async () => {
    const { writes, change, stamper, logged } = slow();
    await change({ phase: "running" });
    stamper.stop();
    expect(writes[0]!.signal!.aborted).toBe(true);
    await settle();
    expect(writes).toHaveLength(1);
    expect(logged).toEqual([]);
  });

  it("waits before it tries again when the pane refuses the number that went on from its own", async () => {
    vi.useFakeTimers();
    const { writes, number } = slow({ phase: "running" });
    const refuse = async (index: number) => {
      void writes[index]!.ok(`newer stamp:${Number(number(index)) + 1}\n`);
      await vi.advanceTimersByTimeAsync(0);
    };
    await refuse(0);
    expect(writes).toHaveLength(2);
    await refuse(1);
    expect(writes).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(RETRY_MS - 1);
    expect(writes).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(writes).toHaveLength(3);
    void writes[2]!.ok();
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("stamps idle at once when released, over a write that still runs, and nothing after", async () => {
    const { writes, change, stamper, states, number } = slow({ phase: "running" });
    await change({ phase: "waiting", pendingPermissionTitle: "Run it" });
    let released = false;
    const release = stamper.release().then(() => (released = true));
    expect(states()).toEqual(["working:1000", "idle:1000"]);
    // All of it, with a higher number: tmux refuses the running write if that lands later.
    expect(writes[1]!.commands).toHaveLength(3);
    expect(Number(number(1))).toBeGreaterThan(Number(number(0)));
    await change({ phase: "running" });
    await writes[0]!.fail();
    expect(released).toBe(false);
    await writes[1]!.ok();
    await release;
    await change({ phase: "running" });
    expect(writes).toHaveLength(2);
  });

  it("stamps idle at once when released while it asks what became of a write", async () => {
    const { writes, tick, stamper, states } = slow({ phase: "running" });
    await writes[0]!.fail();
    await tick();
    const release = stamper.release();
    expect(states()).toEqual(["working:1000", "asks", "idle:1000"]);
    await writes[2]!.ok();
    await release;
    expect(writes).toHaveLength(3);
    expect(writes[1]!.signal!.aborted).toBe(true);
  });

  it("goes on from a higher number on the pane with its last idle too", async () => {
    const { writes, stamper, number } = slow({ phase: "running" });
    const release = stamper.release();
    const ahead = Number(number(1)) + 3_600_000;
    await writes[1]!.ok(`newer stamp:${ahead}\n`);
    expect(number(2)).toBe(String(ahead + 1));
    await writes[2]!.ok();
    await release;
    expect(writes).toHaveLength(3);
  });

  it("does not follow the chat to another pane once released", async () => {
    const { writes, stamper } = slow({ phase: "running" });
    await writes[0]!.ok();
    const release = stamper.release();
    stamper.moveTo("%9");
    await writes[1]!.ok();
    await release;
    expect(writes).toHaveLength(2);
    expect(writes[1]!.args[3]).toBe("%7");
  });

  it("ends the wait of a release when stopped, and cancels what still runs", async () => {
    const { writes, stamper } = slow({ phase: "running" });
    const release = stamper.release();
    stamper.stop();
    await release;
    expect(writes.map(({ signal }) => signal!.aborted)).toEqual([true, true]);
  });

  it.each([
    ["\nno such pane: %7\n", "no such pane: %7"],
    ["", "tmux refused it"],
  ])("logs why a write failed without the chat's texts (%j)", async (stderr, why) => {
    const { writes, logged } = slow({ title: "Secret plan" });
    await writes[0]!.fail(`Command failed: tmux set-option Secret plan${stderr}`);
    expect(logged).toEqual([`chat pane %7: could not set its status: ${why}`]);
  });
});
