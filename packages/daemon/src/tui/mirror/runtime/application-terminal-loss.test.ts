import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";

import { TERMINAL_LOSS_EXIT_GRACE_MS, watchTerminalLoss } from "./application-terminal-loss.ts";

function setup(shutdown?: () => Promise<unknown> | undefined, isTTY = true) {
  const input = Object.assign(new EventEmitter(), { isTTY });
  const output = Object.assign(new EventEmitter(), { isTTY });
  const exit = vi.fn();
  const unref = vi.fn();
  const timers: { callback: () => void; delayMs: number }[] = [];
  const owner = watchTerminalLoss({
    shutdown,
    input,
    outputs: [output],
    exit,
    setTimer: (callback, delayMs) => {
      timers.push({ callback, delayMs });
      return { unref };
    },
  });
  return { input, output, exit, unref, timers, owner };
}
const settle = () => new Promise((resolve) => setImmediate(resolve));

describe("terminal loss", () => {
  it.each(["end", "close", "error"])(
    "shuts down once when the input reports %s, then exits",
    async (event) => {
      let finish!: (report: unknown) => void;
      const shutdown = vi.fn(() => new Promise<unknown>((resolve) => (finish = resolve)));
      const t = setup(shutdown);
      t.input.emit(event, new Error("EIO"));
      expect(shutdown).toHaveBeenCalledTimes(1);
      t.input.emit("end");
      t.input.emit("close");
      expect(shutdown).toHaveBeenCalledTimes(1);
      await settle();
      // Nothing may cut the shutdown short.
      expect(t.timers).toEqual([]);
      finish({ reason: "host" });
      await settle();
      expect(t.timers.map((timer) => timer.delayMs)).toEqual([TERMINAL_LOSS_EXIT_GRACE_MS]);
      expect(t.unref).toHaveBeenCalledTimes(1);
      expect(t.exit).not.toHaveBeenCalled();
      t.timers[0]!.callback();
      expect(t.exit).toHaveBeenCalledExactlyOnceWith(0);
    },
  );

  it("takes failed output as the end of the terminal and survives later failures", async () => {
    const shutdown = vi.fn(async () => ({ reason: "host" }));
    const t = setup(shutdown);
    t.output.emit("error", new Error("EIO"));
    expect(() => t.output.emit("error", new Error("EIO"))).not.toThrow();
    expect(() => t.input.emit("error", new Error("EIO"))).not.toThrow();
    await settle();
    expect(shutdown).toHaveBeenCalledTimes(1);
    expect(t.timers).toHaveLength(1);
  });

  it("still exits when the shutdown fails or has no owner yet", async () => {
    for (const shutdown of [
      undefined,
      () => undefined,
      () => Promise.reject(new Error("failed")),
      () => {
        throw new Error("failed");
      },
    ]) {
      const t = setup(shutdown);
      t.input.emit("end");
      await settle();
      expect(t.timers).toHaveLength(1);
    }
  });

  it("exits after a signal destroyed the renderer, once", async () => {
    const t = setup(async () => ({ reason: "host" }));
    t.owner.rendererDestroyed();
    await settle();
    expect(t.timers).toHaveLength(1);
    t.input.emit("end");
    await settle();
    expect(t.timers).toHaveLength(1);
  });

  it.each(["keyboard", "palette", "error", "bootstrap-error", undefined])(
    "leaves an ordinary end (%s) its own way out",
    async (reason) => {
      const t = setup(async () => (reason ? { reason } : undefined));
      t.owner.rendererDestroyed();
      await settle();
      expect(t.timers).toEqual([]);
    },
  );

  it("does nothing for silence, a pause or input that is no terminal", async () => {
    const shutdown = vi.fn(async () => ({ reason: "host" }));
    const t = setup(shutdown);
    for (const event of ["data", "pause", "resume", "readable"]) t.input.emit(event);
    const piped = setup(shutdown, false);
    piped.input.emit("end");
    piped.input.emit("close");
    await settle();
    expect(shutdown).not.toHaveBeenCalled();
    expect([...t.timers, ...piped.timers]).toEqual([]);
  });
});
