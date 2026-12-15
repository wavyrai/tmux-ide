import { describe, expect, it, vi } from "vitest";

import { DaemonFleetFactsObserver } from "./daemon-fleet-facts-observer.ts";

// #979: kept free of new exports so the same file runs against main.
const BASE_MS = 500;
const IDLE_MS = 1_000;
const DEEP_IDLE_MS = 5_000;
const DEEP_IDLE_AFTER_TICKS = 60;

function harness(read: () => string) {
  const timers: Array<{ callback: () => void; delayMs: number }> = [];
  const onAgentSessionsChanged = vi.fn();
  const observer = new DaemonFleetFactsObserver({
    readSessions: async () => ({ sessions: ["work"], adopted: [] }),
    readAgents: async () =>
      new Map([
        ["work", new Map([["%1", { paneStamp: "pane.a", state: read(), command: "claude" }]])],
      ]),
    onSessionsChanged: vi.fn(),
    onTerminalTopologyChanged: vi.fn(),
    onAdoptedChanged: vi.fn(),
    onAgentSessionsChanged,
    onAgentTurnCompleted: vi.fn(),
    setTimer: (callback: () => void, delayMs: number) => {
      timers.push({ callback, delayMs });
      return timers.length as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimer: vi.fn(),
  });
  const settle = async () => {
    for (let i = 0; i < 5; i++) await new Promise<void>((resolve) => setImmediate(resolve));
  };
  const tick = async () => {
    timers.at(-1)!.callback();
    await settle();
  };
  return { observer, timers, tick, settle, onAgentSessionsChanged };
}

describe("fleet facts poll tiers (#979)", () => {
  it("drops to a 5 s read after 60 unchanged ticks and returns to 500 ms on a change", async () => {
    let state = "idle:1";
    const { observer, timers, tick, settle, onAgentSessionsChanged } = harness(() => state);
    const handle = observer.acquire(["agents"]);
    await handle.ready;
    await settle();
    expect(timers.at(-1)!.delayMs).toBe(BASE_MS);
    for (let i = 1; i < DEEP_IDLE_AFTER_TICKS; i++) {
      await tick();
      expect(timers.at(-1)!.delayMs).toBe(i >= 10 ? IDLE_MS : BASE_MS);
    }
    await tick();
    expect(timers.at(-1)!.delayMs).toBe(DEEP_IDLE_MS);
    await tick();
    expect(timers.at(-1)!.delayMs).toBe(DEEP_IDLE_MS);
    state = "working:2";
    await tick();
    expect(onAgentSessionsChanged).toHaveBeenCalledWith(["work"]);
    expect(timers.at(-1)!.delayMs).toBe(BASE_MS);
    handle.release();
  });
});
