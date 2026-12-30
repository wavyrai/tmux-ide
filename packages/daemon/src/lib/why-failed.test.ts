import { TmuxError } from "@tmux-ide/tmux-bridge";
import { expect, it } from "vitest";
import { whyFailed } from "./why-failed.ts";

const failed = (message: string, stderr: string) =>
  new TmuxError(message, "TMUX_ERROR", { cause: { stderr } });

it("adds what tmux said, once", () => {
  expect(whyFailed(failed("tmux command failed", "server exited unexpectedly\n"))).toBe(
    "tmux command failed: server exited unexpectedly",
  );
  expect(whyFailed(failed("tmux ls failed: lost", "lost\n"))).toBe("tmux ls failed: lost");
  expect(whyFailed(failed("What it is.\nWhat to do.", "lost"))).toBe("What it is.\nWhat to do.");
  expect(whyFailed(new TmuxError("tmux command failed", "TMUX_ERROR"))).toBe("tmux command failed");
  expect(whyFailed(new Error("no"))).toBe("no");
  expect(whyFailed("no")).toBe("no");
});
