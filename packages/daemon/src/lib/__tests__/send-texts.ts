import { existsSync, readFileSync } from "node:fs";
import { vi } from "vitest";

/** Texts that a tmux command or a shell could change on their way to a pane. */
export const SEND_TEXTS: Readonly<Record<string, string>> = {
  spaces: "def f():\n    return 1\n\n    # why\nend",
  tabs: "a:\n\tb\n\t\tc",
  "comment in the middle": "a\n# a comment line\nb",
  "comment at the end": "x\n#[bold]z",
  "comment at the start": "# title\n## more",
  "empty lines": "a\n\n\n   \nb",
  "line break first and last": "\n  a\n",
  crlf: "a\r\n  b\r\n# c\r\n",
  quotes: `'a' "b" ''\n''' """\n  'it''s'`,
  backslashes: "\\\n\\n \\\\ \\'\n  \\",
  "line that goes on": "curl -s \\\n  -H 'a: b' x\na \\\nb",
  dollar: "$HOME ${HOME} $(id)\n  ~ ~/x\n~",
  separators: ";\n; kill-server ;\n  \\;",
  braces: "{\n  }\n#{pid} #(id) } {",
  percent: "%if 1\n%endif\n  %H %%",
  unicode: "é 日本 👩‍👩‍👧\n  ü",
  "only quotes": "'".repeat(5_000),
  "long line": "0123456789abcde ".repeat(900),
};

/** The same text every time for one seed. */
export function randomSendText(seed: number): string {
  const parts = [
    "\n",
    "\r",
    "\t",
    " ",
    "#",
    "'",
    '"',
    "\\",
    "$",
    "~",
    ";",
    "{",
    "}",
    "%",
    "a",
    "é",
  ];
  let state = seed;
  const next = (below: number) => {
    state = (state * 48_271) % 2_147_483_647;
    return state % below;
  };
  return Array.from({ length: 1 + next(60) }, () => parts[next(parts.length)]).join("") + "z";
}

/** What a program in the pane reads. A paste turns line breaks into Return, as a typed one is. */
export const receivedText = (text: string, submit: boolean): string =>
  submit ? `${text.replaceAll("\n", "\r")}\r` : text;

/** A command for a pane that writes every byte it gets to `file`. */
export const recordInput = (file: string): string =>
  `stty raw -echo; : > '${file}'; exec cat >> '${file}'`;

/** Waits for as much as `expected`, and then a moment for what shouldn't come. */
export async function recordedInput(file: string, from: number, expected: string): Promise<string> {
  const size = Buffer.byteLength(expected);
  const bytes = () => (existsSync(file) ? readFileSync(file).subarray(from) : Buffer.alloc(0));
  await vi
    .waitFor(
      () => {
        if (bytes().length < size) throw new Error("not yet");
      },
      { timeout: 3_000, interval: 5 },
    )
    .catch(() => undefined);
  await new Promise((resolve) => setTimeout(resolve, 10));
  return bytes().toString("utf8");
}
