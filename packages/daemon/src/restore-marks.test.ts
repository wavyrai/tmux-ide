import { spawn } from "node:child_process";
import { describe, expect, it, onTestFinished } from "vitest";
import {
  incompleteAdvice,
  othersAdvice,
  staysIdle,
  waitsAtPrompt,
  workDone,
  workOfIdle,
} from "./restore-marks.ts";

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

describe("a session that nobody uses", () => {
  const looks = (...answers: (string | null)[]) => {
    let at = 0;
    const look = () => answers[Math.min(at++, answers.length - 1)]!;
    return staysIdle(look, async () => {});
  };

  it("does the same work at each look, also after its rc files", async () => {
    expect(await looks("1")).toBe(true);
    expect(await looks(null, "1", null, "2", "3")).toBe(true);
  });

  // Each look falls between two rounds of a loop.
  it("is not one that looks idle each time but goes on working", async () => {
    let work = 0;
    expect(
      await staysIdle(
        () => String((work += 1)),
        async () => {},
      ),
    ).toBe(false);
    expect(await looks(null)).toBe(false);
  });

  it("has the work of every pane, or none when a pane is busy or can't be read", () => {
    const table = ["42 7 Ss+ -zsh", "43 7 Ss+ -zsh", "44 7 Ss+ -zsh", "50 44 S+ vim"];
    const work = (pids: readonly string[]) => `work of ${pids.join(" and ")}`;
    expect(workOfIdle(["42\t", "43\t"], table, "zsh", work)).toBe("work of 42 and 43");
    for (const panes of [[], ["42\t", "44\t"], ["42\t", "43\tvim"], ["42\t", "45\t"]])
      expect(workOfIdle(panes, table, "zsh", work)).toBeNull();
    const unread = () => {
      throw new Error("ps did not answer");
    };
    expect(workOfIdle(["42\t"], table, "zsh", unread)).toBeNull();
  });

  it("is told from a loop of short programs by the work of its shell", async () => {
    const shell = (script: string) => {
      const child = spawn("/bin/sh", ["-c", script], { stdio: ["pipe", "ignore", "ignore"] });
      onTestFinished(() => void child.kill("SIGKILL"));
      return String(child.pid);
    };
    const waits = shell("read line; exit");
    const loops = shell("while :; do /usr/bin/true; done");
    const second = () => new Promise((resolve) => setTimeout(resolve, 1_000));
    await second();
    const before = { waits: workDone([waits]), loops: workDone([loops]) };
    expect(before.waits).toContain(waits);
    await second();
    expect(workDone([waits])).toBe(before.waits);
    expect(workDone([loops])).not.toBe(before.loops);
    for (const pid of [waits, loops]) expect(workDone([waits, loops])).toContain(pid);
  });
});
