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
