import { expect, it } from "vitest";
import { nativeOperationWrapperArgs } from "./native-operation-command.ts";
import { fenceNativeTmuxCommand } from "./tmux-server-generation-runner.ts";
import { quotedTmuxWord } from "./tmux-word.ts";

it("leaves text without line breaks in single quotes", () => {
  expect(quotedTmuxWord("it's $HOME \\ # x")).toBe(`'it'\\''s $HOME \\ # x'`);
  expect(quotedTmuxWord("a'''b")).toBe(`'a'"'''"'b'`);
  expect(quotedTmuxWord("")).toBe("''");
});

it("writes line breaks as escapes, and keeps what tmux would expand", () => {
  expect(quotedTmuxWord('~a\r\n  # "b" $c \\n')).toBe('"\\~a\\r\\n  # \\"b\\" \\$c \\\\n"');
});

it("adds one byte a line, also in quotes within quotes", () => {
  const text = "  a b c\n".repeat(1_000);
  const nested = quotedTmuxWord(quotedTmuxWord(quotedTmuxWord(text)));
  expect(nested.length).toBeLessThan(text.length + 1_050);
});

it("keeps other text with line breaks as short as it was: a tmux command has at most 16 KB", () => {
  const json = '{"a": "$b"}\n{"c": "~"}\r\n';
  expect(quotedTmuxWord(json)).toBe(`'${json}'`);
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
