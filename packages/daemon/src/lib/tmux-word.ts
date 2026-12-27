/** Words tmux's parser reads as themselves. A `%` starts a directive unless digits follow. */
const PLAIN_WORD = /^(?:%[0-9]+|[A-Za-z0-9_@-][A-Za-z0-9_@.:/-]*)$/u;

/**
 * One literal word in a tmux command string, always in quotes. Single quotes
 * keep everything but a line break: after one, tmux's parser drops leading
 * blanks and `#` comments even inside quotes, so breaks are written as escapes
 * between the quotes. Several quotes in a row take double quotes, for size: a
 * command has at most 16 KB.
 */
export function quotedTmuxWord(value: string): string {
  return (
    value
      .split(/([\r\n]|'+)/u)
      .map((part) => {
        if (part === "" || part === "'") return part && "\\'";
        if (part === "\n") return "\\n";
        if (part === "\r") return "\\r";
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
