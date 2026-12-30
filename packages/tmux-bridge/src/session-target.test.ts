import { describe, expect, it } from "bun:test";
import { exactId, exactName, exactTarget, exactTargetAsync } from "./session-target.ts";

const LISTING = "$0 a\n$3 a:b\n$7 $x\n$8 two words\n";
const run = (calls: string[][]) => (args: string[]) => {
  calls.push(args);
  return LISTING;
};

describe("a session's exact target", () => {
  it("is `=name:`, also for the characters tmux reads as a pattern or a pane", () => {
    const calls: string[][] = [];
    for (const name of ["twin", "a*", "a?", "[ab]", "a.b", "=eq", "@1", "%1", "!", "two words"]) {
      expect(exactName(name)).toBe(`=${name}:`);
      expect(exactTarget(run(calls), name)).toBe(`=${name}:`);
    }
    expect(calls).toEqual([]);
  });

  it("is the session's id for a name with a colon or a leading dollar sign", async () => {
    const calls: string[][] = [];
    expect(exactTarget(run(calls), "a:b")).toBe("$3:");
    expect(exactTarget(run(calls), "$x")).toBe("$7:");
    expect(await exactTargetAsync(async (args) => run(calls)(args), "a:b")).toBe("$3:");
    expect(calls).toHaveLength(3);
    expect(() => exactName("a:b")).toThrow('No tmux session is named exactly "a:b"');
  });

  it("refuses a name that no session has exactly, an id, and no name at all", async () => {
    // tmux reads `=:` as the current session.
    for (const name of ["a:", "$0", "$3", ""]) {
      expect(() => exactTarget(run([]), name), name).toThrow(/No tmux session/u);
      await expect(exactTargetAsync(async () => LISTING, name)).rejects.toMatchObject({
        code: "SESSION_NOT_FOUND",
      });
    }
  });
});

it("says a session by its id, and nothing else as one", () => {
  expect(exactId("$42")).toBe("$42:");
  for (const id of ["", "42", "$", "$4x", "=work:", "$1:0"])
    expect(() => exactId(id)).toThrow("No tmux session");
});
