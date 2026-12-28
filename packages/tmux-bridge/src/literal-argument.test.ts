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
    // tmux's own options are taken as they are; the command begins after them.
    [
      ["-S", "/s/a;", "-f", "/c;", "-C", "attach", "-t", "a;"],
      ["-S", "/s/a;", "-f", "/c;", "-C", "attach", "-t", "a\\;"],
    ],
    [
      ["-uNS", "/s/a;", "kill-session", "-t", "a;"],
      ["-uNS", "/s/a;", "kill-session", "-t", "a\\;"],
    ],
    [
      ["-u", "-S/s/a;", "send-keys", "-S", "a;"],
      ["-u", "-S/s/a;", "send-keys", "-S", "a\\;"],
    ],
  ])("%j", (args, wanted) => {
    expect(tmuxArguments(args)).toEqual(wanted);
  });

  it.each([
    [["-L", "a;"]],
    [["-c", "a;"]],
    [["-T", "a;"]],
    [["-S/a;"]],
    [["-La;"]],
    [["-u", "-N", "-C", "-2"]],
    [["-uS", "/a;"]],
    [["-V"]],
    [["-S", "/a;"]],
    [["-u", "--"]],
  ])("leaves tmux's own options %j alone, with and without a command", (options) => {
    expect(tmuxArguments(options)).toEqual(options);
    const command = [
      "new-window",
      "-c",
      "a;",
      "-S",
      "b;",
      "-f",
      "c;",
      ";",
      "kill-pane",
      "-t",
      "d;",
    ];
    const escaped = command.map((arg) => (arg.length > 1 ? arg.replace(/;$/u, "\\;") : arg));
    expect(tmuxArguments([...options, ...command])).toEqual([...options, ...escaped]);
  });
  it("gives no arguments back for none", () => expect(tmuxArguments([])).toEqual([]));
});
