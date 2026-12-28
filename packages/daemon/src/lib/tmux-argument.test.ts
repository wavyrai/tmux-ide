import { expect, it } from "vitest";
import { nativeOperationWrapperArgs } from "./native-operation-command.ts";
import { fenceNativeTmuxCommand } from "./tmux-server-generation-runner.ts";
import { tmuxArgument } from "./tmux-argument.ts";

it("leaves text without line breaks in single quotes", () => {
  expect(tmuxArgument("it's $HOME \\ # x")).toBe(`'it'\\''s $HOME \\ # x'`);
  expect(tmuxArgument("")).toBe("''");
});

it("writes line breaks as escapes, and keeps what tmux would expand", () => {
  expect(tmuxArgument('~a\r\n  # "b" $c \\n')).toBe('"\\~a\\r\\n  # \\"b\\" \\$c \\\\n"');
});

it("keeps other text with line breaks as short as it was: a tmux command has at most 16 KB", () => {
  const json = '{"a": "$b"}\n{"c": "~"}\r\n';
  expect(tmuxArgument(json)).toBe(`'${json}'`);
});

it.each(["a\n b", "a\n\tb", "a\n# b", "a \\\nb"])(
  "gives tmux no line break to parse in %j",
  (text) => {
    const args = ["set-buffer", "--", text];
    const native = nativeOperationWrapperArgs("11111111-1111-4111-8111-111111111111", [args]);
    const fenced = fenceNativeTmuxCommand(args, { pid: "1", startTime: "1" });
    expect([...native, ...fenced.argv].join(" ")).not.toMatch(/[\r\n]/u);
  },
);
