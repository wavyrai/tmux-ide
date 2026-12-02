import { describe, expect, it } from "vitest";
import {
  AGENT_EXITED,
  ChatAgentStamper,
  RESTAMP_INTERVAL_MS,
  chatAgentStamp,
  type ChatAgentFacts,
} from "./chat-agent-state.js";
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
    // Control characters become spaces; tmux drops a trailing ";" as a command
    // separator unless it is escaped.
    expect(
      chatAgentStamp(facts({ title: "  run\tthe\u0000tests\u001bnow\u007f;  " })).displayName,
    ).toBe("run the tests now \\;");
    expect(chatAgentStamp(facts({ title: "   " })).displayName).toBe("New chat");
    expect(
      chatAgentStamp(facts({ phase: "waiting", pendingPermissionTitle: "Run a;" })).statusText,
    ).toBe("Run a\\;");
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
    run: (args) => {
      if (full.fail) throw new Error("tmux is gone");
      full.calls.push([...args]);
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
    expect(b.every.ms).toBe(RESTAMP_INTERVAL_MS);
    expect(RESTAMP_INTERVAL_MS).toBe(60_000);
    b.calls.length = 0;
    b.now = 1060;
    b.tick();
    expect(b.calls).toEqual([["set-option", "-p", "-t", "%7", "@agent_state", "working:1060"]]);

    b.current = facts({ phase: "waiting", pendingPermissionTitle: "Run it" });
    b.emit();
    await settle();
    b.calls.length = 0;
    b.now = 1120;
    b.tick();
    expect(b.calls).toEqual([["set-option", "-p", "-t", "%7", "@agent_state", "blocked:1120"]]);

    for (const idle of [facts({ phase: "idle", turnEndedUnviewed: true }), facts()]) {
      b.current = idle;
      b.emit();
      await settle();
      b.calls.length = 0;
      b.now += 60;
      b.tick();
      expect(b.calls).toEqual([]);
    }
  });

  it("stamps the whole triple again on the pane it is moved to", () => {
    const b = bench({ phase: "running" });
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
    b.calls.length = 0;
    b.fail = true;
    b.current = facts({ phase: "running" });
    expect(() => b.emit()).not.toThrow();
    await settle();
    expect(b.logged.join("\n")).toContain("could not set @agent_state: Error: tmux is gone");
    b.fail = false;
    b.tick();
    expect(b.calls).toEqual([
      ["set-option", "-p", "-t", "%7", "@agent_display_name", "Fix the build"],
      ["set-option", "-p", "-u", "-t", "%7", "@agent_status_text"],
      ["set-option", "-p", "-t", "%7", "@agent_state", "working:1000"],
    ]);
  });

  it("writes the whole triple on the next change after a failed write", async () => {
    const b = bench();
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
    b.calls.length = 0;
    b.now = 1200;
    b.stamper.release();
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
