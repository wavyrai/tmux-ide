import { shellEscape } from "./shell.ts";

/**
 * One literal argument in a command that tmux parses. Even inside quotes, tmux's
 * parser drops the blanks and the `#` comment that follow a line break, and joins
 * a line that ends in a backslash to the next. Such a text goes in double quotes,
 * with the breaks as escapes. That is longer, and a tmux command has at most
 * 16 KB, so every other text stays in single quotes.
 */
export function tmuxArgument(value: string): string {
  if (!/\\\n|\n[ \t#]/u.test(value)) return shellEscape(value);
  const escaped = value
    .replace(/["\\$~]/gu, "\\$&")
    .replaceAll("\n", "\\n")
    .replaceAll("\r", "\\r");
  return `"${escaped}"`;
}
