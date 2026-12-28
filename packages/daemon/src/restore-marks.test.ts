import { expect, it } from "vitest";
import { incompleteAdvice, othersAdvice } from "./restore-marks.ts";

const target = { client: "/opt/my tmux/tmux", socketPath: "/tmp/s", retry: "tmux-ide restore" };

it("moves other sessions to names that are free, in a line a shell reads as it is", () => {
  expect(othersAdvice(["main", "it's"], ["main", "main-2", "it's"], target)).toBe(
    "To bring the saved main, it's back and keep main as main-3, it's as it's-2, run: " +
      "'/opt/my tmux/tmux' -S /tmp/s rename-session -t '=main' main-3 && " +
      "'/opt/my tmux/tmux' -S /tmp/s rename-session -t '=it'\\''s' 'it'\\''s-2' && " +
      "tmux-ide restore",
  );
});

it("says how to end what stayed incomplete", () => {
  expect(incompleteAdvice(["api", "web"], target)).toMatch(
    /end them first \('\/opt\/my tmux\/tmux' -S \/tmp\/s kill-session -t '=api' && .+ -t '=web'\)\.$/u,
  );
});
