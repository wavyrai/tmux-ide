import { expect, it, vi } from "vitest";
import { authorizeNow } from "./authorize-now.ts";

it("lets a check through that answers at once, and passes on its refusal", () => {
  const check = vi.fn();
  authorizeNow(check);
  expect(check).toHaveBeenCalledTimes(1);
  expect(() =>
    authorizeNow(() => {
      throw new Error("revoked");
    }),
  ).toThrow("revoked");
});

it.each(["yes", "no"])("refuses a promise, also when its answer is %s", async (answer) => {
  const unhandled = vi.fn();
  process.on("unhandledRejection", unhandled);
  try {
    expect(() =>
      authorizeNow(async () => {
        if (answer === "no") throw new Error("revoked");
      }),
    ).toThrow("must answer at once");
    // Node reports an unhandled rejection before the next timers and immediates.
    await new Promise((resolve) => setImmediate(resolve));
    expect(unhandled).not.toHaveBeenCalled();
  } finally {
    process.off("unhandledRejection", unhandled);
  }
});
