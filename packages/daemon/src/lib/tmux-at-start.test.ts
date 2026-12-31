import { describe, expect, it, vi } from "vitest";
import { assertSessionAtStart } from "./tmux-at-start.ts";

describe("a daemon that starts for one session", () => {
  const authority = {
    executablePath: "/fixture/tmux",
    socketSelector: { kind: "path" as const, path: "/fixture/socket" },
  };
  const start = (answer: () => string) => assertSessionAtStart("work", authority, vi.fn(answer));

  it("goes on when the session is there", async () => {
    await expect(start(() => "")).resolves.toBeUndefined();
  });

  it("ends when tmux says that the session isn't there", async () => {
    await expect(
      start(() => {
        throw new Error("can't find session: work");
      }),
    ).rejects.toMatchObject({ reason: "tmux_session_missing" });
  });

  // It could answer a moment ago, so the session can very well be there (#1257).
  it.each(["tmux command timed out", "server exited unexpectedly", "error connecting to /s"])(
    "goes on when tmux only gives no clear answer: %s",
    async (message) => {
      await expect(
        start(() => {
          throw new Error(message);
        }),
      ).resolves.toBeUndefined();
    },
  );
});
