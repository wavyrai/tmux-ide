import { describe, expect, it, vi } from "vitest";

import {
  DaemonFleetFactsObserver,
  FLEET_FACTS_DEEP_IDLE_POLL_MS,
  FLEET_FACTS_POLL_MS,
  FLEET_FACTS_UNCHANGED_TICKS_BEFORE_DEEP_IDLE,
} from "./daemon-fleet-facts-observer.ts";
import {
  _fleetFactsReadListenerCountForTests,
  requestFleetFactsRead,
} from "./fleet-facts-trigger.ts";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function harness(readAgents: () => Promise<Map<string, never>>) {
  const timers: Array<{ callback: () => void; delayMs: number; cleared: boolean }> = [];
  const observer = new DaemonFleetFactsObserver({
    readSessions: async () => ({ sessions: [], adopted: [] }),
    readAgents,
    onSessionsChanged: vi.fn(),
    onTerminalTopologyChanged: vi.fn(),
    onAdoptedChanged: vi.fn(),
    onAgentSessionsChanged: vi.fn(),
    onAgentTurnCompleted: vi.fn(),
    setTimer: (callback: () => void, delayMs: number) => {
      timers.push({ callback, delayMs, cleared: false });
      return timers.length as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimer: (timer) => {
      timers[(timer as unknown as number) - 1]!.cleared = true;
    },
  });
  const settle = async () => {
    for (let i = 0; i < 5; i++) await new Promise<void>((resolve) => setImmediate(resolve));
  };
  const tick = async () => {
    timers.at(-1)!.callback();
    await settle();
  };
  return { observer, timers, settle, tick };
}

describe("fleet facts read triggers (#979)", () => {
  it("pins the deep idle tier: 60 unchanged ticks, then 5 s", () => {
    expect(FLEET_FACTS_UNCHANGED_TICKS_BEFORE_DEEP_IDLE).toBe(60);
    expect(FLEET_FACTS_DEEP_IDLE_POLL_MS).toBe(5_000);
  });

  it("reads at once on a trigger while deep idle and returns to 500 ms", async () => {
    let reads = 0;
    const { observer, timers, settle, tick } = harness(async () => {
      reads += 1;
      return new Map();
    });
    const handle = observer.acquire(["agents"]);
    await handle.ready;
    await settle();
    for (let i = 0; i < FLEET_FACTS_UNCHANGED_TICKS_BEFORE_DEEP_IDLE; i++) await tick();
    expect(timers.at(-1)!.delayMs).toBe(FLEET_FACTS_DEEP_IDLE_POLL_MS);
    const before = reads;
    const pending = timers.at(-1)!;
    requestFleetFactsRead();
    await settle();
    expect(reads).toBe(before + 1);
    expect(pending.cleared).toBe(true);
    expect(timers.at(-1)!.delayMs).toBe(FLEET_FACTS_POLL_MS);
    handle.release();
  });

  it("reads 500 ms after a window notice while deep idle, not at once (#1034)", async () => {
    let reads = 0;
    const { observer, timers, settle, tick } = harness(async () => {
      reads += 1;
      return new Map();
    });
    const handle = observer.acquire(["agents"]);
    await handle.ready;
    await settle();
    for (let i = 0; i < FLEET_FACTS_UNCHANGED_TICKS_BEFORE_DEEP_IDLE; i++) await tick();
    const before = reads;
    const idle = timers.at(-1)!;
    expect(idle.delayMs).toBe(FLEET_FACTS_DEEP_IDLE_POLL_MS);
    requestFleetFactsRead("next-poll");
    await settle();
    expect(reads).toBe(before);
    expect(idle.cleared).toBe(true);
    expect(timers.at(-1)!.delayMs).toBe(FLEET_FACTS_POLL_MS);
    await tick();
    expect(reads).toBe(before + 1);
    expect(timers.at(-1)!.delayMs).toBe(FLEET_FACTS_POLL_MS);
    handle.release();
  });

  it("lets the first notice of a burst set the time of its one read (#1034)", async () => {
    let reads = 0;
    const { observer, timers, settle, tick } = harness(async () => {
      reads += 1;
      return new Map();
    });
    const handle = observer.acquire(["agents"]);
    await handle.ready;
    await settle();
    const before = reads;
    requestFleetFactsRead("next-poll");
    const first = timers.at(-1)!;
    const scheduled = timers.length;
    for (let i = 0; i < 20; i++) requestFleetFactsRead("next-poll");
    await settle();
    expect(timers).toHaveLength(scheduled);
    expect(first.cleared).toBe(false);
    await tick();
    expect(reads).toBe(before + 1);
    // The next burst gets its own read.
    requestFleetFactsRead("next-poll");
    expect(timers.length).toBeGreaterThan(scheduled + 1);
    await tick();
    expect(reads).toBe(before + 2);
    handle.release();
  });

  it("reads at once on an immediate trigger while a notice waits (#1034)", async () => {
    let reads = 0;
    const { observer, timers, settle } = harness(async () => {
      reads += 1;
      return new Map();
    });
    const handle = observer.acquire(["agents"]);
    await handle.ready;
    await settle();
    const before = reads;
    requestFleetFactsRead("next-poll");
    const waiting = timers.at(-1)!;
    requestFleetFactsRead();
    requestFleetFactsRead("next-poll");
    await settle();
    expect(reads).toBe(before + 1);
    expect(waiting.cleared).toBe(true);
    handle.release();
  });

  it("reads again 500 ms after a read that a notice arrived during (#1034)", async () => {
    let reads = 0;
    const blocked = deferred<Map<string, never>>();
    const { observer, timers, settle, tick } = harness(async () => {
      reads += 1;
      return reads === 2 ? blocked.promise : new Map();
    });
    const handle = observer.acquire(["agents"]);
    await handle.ready;
    await settle();
    requestFleetFactsRead();
    await settle();
    requestFleetFactsRead("next-poll");
    blocked.resolve(new Map());
    await settle();
    expect(reads).toBe(2);
    const next = timers.at(-1)!;
    expect(next.delayMs).toBe(FLEET_FACTS_POLL_MS);
    // The rest of the burst does not push that read out.
    requestFleetFactsRead("next-poll");
    expect(timers.at(-1)).toBe(next);
    expect(next.cleared).toBe(false);
    await tick();
    expect(reads).toBe(3);
    handle.release();
  });

  it("follows a read in flight with one more read", async () => {
    let reads = 0;
    const blocked = deferred<Map<string, never>>();
    const { observer, settle } = harness(async () => {
      reads += 1;
      return reads === 2 ? blocked.promise : new Map();
    });
    const handle = observer.acquire(["agents"]);
    await handle.ready;
    await settle();
    requestFleetFactsRead();
    await settle();
    expect(reads).toBe(2);
    requestFleetFactsRead();
    requestFleetFactsRead();
    await settle();
    expect(reads).toBe(2);
    blocked.resolve(new Map());
    await settle();
    expect(reads).toBe(3);
    handle.release();
  });

  it("stops listening once the last subscriber leaves", async () => {
    let reads = 0;
    const { observer, settle } = harness(async () => {
      reads += 1;
      return new Map();
    });
    const listening = _fleetFactsReadListenerCountForTests();
    const handle = observer.acquire(["agents"]);
    await handle.ready;
    await settle();
    expect(_fleetFactsReadListenerCountForTests()).toBe(listening + 1);
    handle.release();
    expect(_fleetFactsReadListenerCountForTests()).toBe(listening);
    const after = reads;
    requestFleetFactsRead();
    await settle();
    expect(reads).toBe(after);
  });
});
