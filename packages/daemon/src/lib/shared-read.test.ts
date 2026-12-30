import { expect, it, vi } from "vitest";
import { createSharedRead } from "./shared-read.ts";

/** Reads that end when the test says so. */
function reads() {
  const ends: { resolve: (value: string) => void; reject: (error: Error) => void }[] = [];
  const read = vi.fn(
    () => new Promise<string>((resolve, reject) => void ends.push({ resolve, reject })),
  );
  return { read, ends, ask: createSharedRead(read) };
}
const turn = () => new Promise((resolve) => setImmediate(resolve));

it("never answers with a read that began before the question", async () => {
  const { read, ends, ask } = reads();
  const before = ask();
  const after = ask();
  await turn();
  expect(read).toHaveBeenCalledTimes(1);
  ends[0]!.resolve("old name");
  expect(await before).toBe("old name");
  await turn();
  ends[1]!.resolve("new name");
  expect(await after).toBe("new name");
});

it("reads once for all who wait, and one at a time", async () => {
  const { read, ends, ask } = reads();
  const first = ask();
  const waiting = [ask(), ask(), ask()];
  ends[0]!.resolve("a");
  await first;
  await turn();
  expect(read).toHaveBeenCalledTimes(2);
  // The second read runs now, so this question waits for a third.
  const late = ask();
  ends[1]!.resolve("b");
  expect(await Promise.all(waiting)).toEqual(["b", "b", "b"]);
  await turn();
  expect(read).toHaveBeenCalledTimes(3);
  ends[2]!.resolve("c");
  expect(await late).toBe("c");
});

it("keeps no answer, also not a failed one", async () => {
  const { read, ends, ask } = reads();
  const failed = ask();
  const waiting = ask();
  ends[0]!.reject(new Error("no answer"));
  await expect(failed).rejects.toThrow("no answer");
  await turn();
  ends[1]!.resolve("a");
  expect(await waiting).toBe("a");
  await turn();
  const again = ask();
  expect(read).toHaveBeenCalledTimes(3);
  ends[2]!.resolve("b");
  expect(await again).toBe("b");
});
