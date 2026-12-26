import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getLogBuffer } from "../../lib/log.ts";
import { watchDrain } from "./drain-watch.ts";

describe("waiting for a reply nobody wants any more to end", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  function watch() {
    const traffic = { channel: 1_000, reply: 0 };
    const onStuck = vi.fn();
    const end = watchDrain({
      session: "alpha",
      request: "capture",
      channelBytes: () => traffic.channel,
      replyBytes: () => traffic.reply,
      schedule: (callback, delayMs) => {
        const timer = setTimeout(callback, delayMs);
        return () => clearTimeout(timer);
      },
      onStuck,
    });
    return { traffic, onStuck, end, logged: getLogBuffer().length };
  }

  it("gives up after 15 s without any data", () => {
    const { onStuck, logged } = watch();
    vi.advanceTimersByTime(14_999);
    expect(onStuck).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(onStuck).toHaveBeenCalledOnce();
    expect(getLogBuffer().slice(logged)).toEqual([
      expect.objectContaining({
        level: "warn",
        data: {
          session: "alpha",
          request: "capture",
          why: "silent",
          waitedMs: 15_000,
          channelBytes: 0,
          replyBytes: 0,
        },
      }),
    ]);
    vi.advanceTimersByTime(120_000);
    expect(onStuck).toHaveBeenCalledOnce();
  });

  it("waits on while data arrives, whoever it is from, but 60 s at most", () => {
    const { traffic, onStuck, logged } = watch();
    for (let second = 0; second < 59; second++) {
      vi.advanceTimersByTime(1_000);
      // Other panes print; the reply itself never comes.
      if (second % 10 === 0) traffic.channel += 10;
    }
    expect(onStuck).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1_000);
    expect(onStuck).toHaveBeenCalledOnce();
    expect(getLogBuffer().slice(logged)[0]!.data).toMatchObject({
      why: "too long",
      waitedMs: 60_000,
      channelBytes: 60,
      replyBytes: 0,
    });
  });

  it("does nothing once ended, even if its timer still fires", () => {
    let fire!: () => void;
    const onStuck = vi.fn();
    const end = watchDrain({
      session: "alpha",
      request: "pause",
      channelBytes: () => 0,
      schedule: (callback) => {
        fire = callback;
        return () => {};
      },
      onStuck,
    });
    end();
    for (let tick = 0; tick < 20; tick++) fire();
    expect(onStuck).not.toHaveBeenCalled();
  });
});
