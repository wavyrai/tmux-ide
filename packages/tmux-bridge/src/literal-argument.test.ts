import { describe, expect, it } from "bun:test";
import { tmuxArguments } from "./literal-argument.ts";

describe("tmuxArguments", () => {
  it.each([
    [
      ["rename-window", "build;"],
      ["rename-window", "build\\;"],
    ],
    [
      ["new-window", "-c", "/a\\;"],
      ["new-window", "-c", "/a\\\\;"],
    ],
    [
      ["kill-session", "-t", "=api;"],
      ["kill-session", "-t", "=api\\;"],
    ],
    [
      ["set-option", "@a", ";;"],
      ["set-option", "@a", ";\\;"],
    ],
    [
      ["send-keys", "-l", "--", ";"],
      ["send-keys", "-l", "--", "\\;"],
    ],
    [
      ["send-keys", "-l", "a;b"],
      ["send-keys", "-l", "a;b"],
    ],
    // Alone, it separates two commands.
    [
      ["start-server", ";", "show-options", "-g", ";", "show-hooks"],
      ["start-server", ";", "show-options", "-g", ";", "show-hooks"],
    ],
    [
      ["send-keys", "-l", "--", "--", ";", "kill-server"],
      ["send-keys", "-l", "--", "--", ";", "kill-server"],
    ],
  ])("%j", (args, wanted) => {
    expect(tmuxArguments(args)).toEqual(wanted);
  });
});
