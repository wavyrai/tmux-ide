import { describe, expect, it, vi } from "vitest";
import { hookMayWait } from "./capture-hook.ts";
import { TextReplyEnd, watchTextReplyEnd } from "./text-reply-end.ts";

describe("the wait for a text reply's marker", () => {
  function watched() {
    const end = new TextReplyEnd(100);
    const onStuck = vi.fn();
    let due: (() => void) | null = null;
    const stop = watchTextReplyEnd({
      session: "work",
      end,
      schedule: (callback) => {
        due = callback;
        return () => (due = null);
      },
      onStuck,
    });
    const ticks = (count: number) => {
      for (let tick = 0; tick < count; tick++) {
        const run = due;
        due = null;
        run?.();
      }
    };
    return { end, onStuck, stop, ticks, waits: () => due !== null };
  }

  it("ends after five seconds behind the last possible end", () => {
    const run = watched();
    run.ticks(60); // tmux has other work first
    run.end.take("%end 1 2 1", null, "1 2 1", "marker");
    run.ticks(4);
    run.end.take("%end 1 2 1", null, "1 2 1", "marker");
    run.ticks(5);
    expect(run.onStuck).not.toHaveBeenCalled();
    run.ticks(1);
    expect(run.onStuck).toHaveBeenCalledOnce();
    expect(run.waits()).toBe(false);
  });

  it("ends also when more came behind the end than is kept", () => {
    const run = watched();
    run.end.take("%end 1 2 1", null, "1 2 1", "marker");
    run.end.take("x".repeat(200), null, "1 2 1", "marker");
    run.ticks(6);
    expect(run.onStuck).toHaveBeenCalledOnce();
  });

  it("stops with the reply", () => {
    const run = watched();
    run.end.take("%end 1 2 1", null, "1 2 1", "marker");
    run.ticks(3);
    run.stop();
    expect(run.waits()).toBe(false);
  });
});

it.each([
  ["", false],
  ["run-shell -b true", false],
  [`run-shell -b -C "set-buffer x ; wait-for -S 'done'"`, false],
  ["display-message x", false],
  ['if-shell -F "#{x}" "display-message y"', false],
  ['run-shell "sleep 1"', true],
  ["display-message x run-shell true", true],
  ['if-shell "test -f x" "display-message y"', true],
  ['if-shell -F "#{x}" "run-shell y"', true],
  ["wait-for done", true],
  // Their -b is a border, not "in the background".
  ["display-popup -b rounded top", true],
  ["display-menu -b rounded One 1 kill-pane", true],
  ["source-file ~/x", true],
  ["confirm-before -p sure kill-pane", true],
])("hook %j may wait: %s", (hook, waits) => expect(hookMayWait(hook)).toBe(waits));
