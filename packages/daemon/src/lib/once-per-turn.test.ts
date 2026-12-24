import { describe, expect, it } from "vitest";
import { oncePerTurn } from "./once-per-turn.ts";

function counted() {
  let reads = 0;
  return oncePerTurn(() => (reads += 1));
}
const inImmediate = <T>(work: () => T) =>
  new Promise<T>((resolve) => setImmediate(() => resolve(work())));

describe("oncePerTurn", () => {
  it("answers one read to a callback and the promise work after it", async () => {
    const read = counted();
    const answers = await inImmediate(async () => {
      const seen = [read(), read()];
      for (let step = 0; step < 20; step += 1) await null;
      return [...seen, read()];
    });
    expect(answers).toEqual([1, 1, 1]);
  });

  it("reads again in a timer after an immediate, before the next check phase", async () => {
    const read = counted();
    const order: string[] = [];
    const answers = await new Promise<number[]>((resolve) =>
      setImmediate(() => {
        const seen = [read()];
        setImmediate(() => order.push("immediate"));
        setTimeout(() => {
          order.push("timer");
          resolve([...seen, read()]);
        }, 0);
        // Past the delay, so that the timer runs in the very next phase.
        const until = performance.now() + 5;
        while (performance.now() < until);
      }),
    );
    expect(order).toEqual(["timer"]);
    expect(answers).toEqual([1, 2]);
  });

  it("reads again in the next of two timers that are due together", async () => {
    const read = counted();
    const answers = await Promise.all(
      [0, 0].map(() => new Promise<number>((resolve) => setTimeout(() => resolve(read()), 0))),
    );
    expect(answers).toEqual([1, 2]);
  });

  it("holds nothing after a read that threw", async () => {
    let reads = 0;
    const read = oncePerTurn(() => {
      reads += 1;
      if (reads === 1) throw new Error("tmux failed");
      return reads;
    });
    expect(read).toThrow("tmux failed");
    expect(read()).toBe(2);
  });
});
