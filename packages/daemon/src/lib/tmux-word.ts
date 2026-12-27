/** Words tmux's parser reads as themselves. A `%` starts a directive unless digits follow. */
const PLAIN_WORD = /^(?:%[0-9]+|[A-Za-z0-9_@-][A-Za-z0-9_@.:/-]*)$/u;

/**
 * One literal word in a tmux command string, always in quotes. Single quotes
 * keep everything but a line break: after one, tmux's parser drops leading
 * blanks and `#` comments even inside quotes. So a text with line breaks goes
 * in double quotes, with the breaks as escapes. That adds one byte a line, also
 * when this goes in quotes once more: a command has at most 16 KB. For the same
 * reason several single quotes in a row take double quotes.
 */
export function quotedTmuxWord(value: string): string {
  if (/[\r\n]/u.test(value))
    return `"${value
      .replace(/["\\$~]/gu, "\\$&")
      .replaceAll("\n", "\\n")
      .replaceAll("\r", "\\r")}"`;
  return (
    value
      .split(/('+)/u)
      .map((part) => {
        if (part === "" || part === "'") return part && "\\'";
        return part.startsWith("'") ? `"${part}"` : `'${part}'`;
      })
      .join("") || "''"
  );
}

/** The same, without quotes where tmux doesn't need them. */
export function tmuxWord(value: string): string {
  return PLAIN_WORD.test(value) ? value : quotedTmuxWord(value);
}

/** An argv as one command string. A `;` on its own separates commands, as in an argv. */
export function tmuxArgvText(args: readonly string[]): string {
  return args.map((arg) => (arg === ";" ? ";" : quotedTmuxWord(arg))).join(" ");
}
