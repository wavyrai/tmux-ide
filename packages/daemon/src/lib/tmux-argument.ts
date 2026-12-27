import { shellEscape } from "./shell.ts";

/**
 * One literal argument in a command that tmux parses. After a line break inside
 * quotes, tmux's parser drops leading blanks and lines that start with `#`. So
 * a text with line breaks goes in double quotes, with the breaks as escapes.
 * That adds one byte a line, also when this goes in quotes once more: a tmux
 * command has at most 16 KB.
 */
export function tmuxArgument(value: string): string {
  if (!/[\r\n]/u.test(value)) return shellEscape(value);
  const escaped = value
    .replace(/["\\$~]/gu, "\\$&")
    .replaceAll("\n", "\\n")
    .replaceAll("\r", "\\r");
  return `"${escaped}"`;
}
