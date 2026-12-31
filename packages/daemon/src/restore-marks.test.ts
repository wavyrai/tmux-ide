import { describe, expect, it } from "vitest";
import { incompleteAdvice, othersAdvice, waitsAtPrompt } from "./restore-marks.ts";

const target = { client: "/opt/my tmux/tmux", socketPath: "/tmp/s", retry: "tmux-ide restore" };

it("renames the very sessions it is for, in a line a shell reads as it is", () => {
  const advice = othersAdvice(
    [
      { name: "main", id: "$3", startTime: "17", freeName: "main-3" },
      { name: "a,b", id: "$4", startTime: "17", freeName: "a,b-2" },
    ],
    target,
  );
  const rename = (id: string, escaped: string, to: string) =>
    "'/opt/my tmux/tmux' -S /tmp/s if-shell -F " +
    `'#{S:#{?#{&&:#{&&:#{==:#{session_id},${id}},#{==:#{start_time},17}},#{==:#{session_name},${escaped}}},1,}}' ` +
    `'rename-session -t '\\''${id}'\\'' -- '\\''${to}'\\''' ` +
    `'display-message -p '\\''Nothing to rename.'\\'''; `;
  expect(advice).toBe(
    "To bring the saved main, a,b back and keep main as main-3, a,b as a,b-2, run: " +
      rename("$3", "main", "main-3") +
      rename("$4", "a#,b", "a,b-2") +
      "tmux-ide restore",
  );
});

it("says how to end what stayed incomplete", () => {
  expect(incompleteAdvice(["api", "web"], target)).toMatch(
    /end them first \('\/opt\/my tmux\/tmux' -S \/tmp\/s kill-session -t '=api' && .+ -t '=web'\)\.$/u,
  );
  expect(incompleteAdvice(["api", "web"], target, ["web"])).toMatch(
    /\)\. That ends what the commands started in web, .+ runs all of them again\.$/u,
  );
  // Without the escape, tmux would end the session `api`.
  expect(incompleteAdvice(["api;"], target)).toContain("kill-session -t '=api\\;')");
});

describe("a shell at its prompt", () => {
  const table = (...rows: string[]) => ["    1     0 Ss   /sbin/init", ...rows];

  it("has only options, sleeps and has no child", () => {
    for (const command of ["-zsh", "/bin/bash -l", "fish", "-sh", "bash --norc"])
      expect(waitsAtPrompt(table(`   42     7 Ss+  ${command}`), "42"), command).toBe(true);
    expect(waitsAtPrompt(table("42 7 I -xonsh"), "42", "xonsh")).toBe(true);
  });

  it("is not one that does anything, or that can't be read", () => {
    for (const row of [
      "42 7 S+ bash work.sh",
      "42 7 S+ sh -c work",
      "42 7 S+ vim",
      "42 7 S+ -xonsh",
      // In a loop of its own, or stopped.
      "42 7 R+ -zsh",
      "42 7 T -zsh",
      // Another process.
      "43 7 S+ -zsh",
    ])
      expect(waitsAtPrompt(table(row), "42"), row).toBe(false);
    // A program in front, or a job behind the prompt.
    expect(waitsAtPrompt(table("42 7 Ss -zsh", "50 42 S sleep 600"), "42")).toBe(false);
    expect(waitsAtPrompt([], "42")).toBe(false);
  });
});
