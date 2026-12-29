/**
 * A lone `;` separates two tmux commands. Right after the `--` that ends the
 * options it is somebody's text; a second `--` there is itself the text.
 */
export const separatesCommands = (args: readonly string[], index: number): boolean =>
  args[index] === ";" && (args[index - 1] !== "--" || args[index - 2] === "--");

/** Text as one argument in a line that a shell runs, before the shell's quotes. */
export const tmuxTextArgument = (text: string): string =>
  text.endsWith(";") ? `${text.slice(0, -1)}\\;` : text;

/** tmux's own options with a value, such as `-S` with a socket path, alone or after others. */
const OPTION_WITH_VALUE = /^-[2CDdhlNquUvV]*[cfLST]$/u;

/** Where the command begins, after tmux's own options. */
function commandStart(args: readonly string[]): number {
  let index = 0;
  while (args[index]?.startsWith("-")) {
    if (args[index] === "--") return index + 1;
    index += OPTION_WITH_VALUE.test(args[index]!) ? 2 : 1;
  }
  return index;
}

/**
 * Arguments for the tmux program. It takes a `;` that ends one, such as a
 * folder or a name, for the end of the command: the `;` is gone, and tmux works
 * in another folder or on another session. `\\;` at the end is a `;` to it.
 * What starts tmux does this, once, so its callers pass plain text.
 *
 * tmux's own options, before the command, are not read that way: a socket path
 * that ends in `;` stays as it is.
 */
export function tmuxArguments(args: readonly string[]): string[] {
  const start = commandStart(args);
  return args.map((arg, index) =>
    index < start || separatesCommands(args, index) ? arg : tmuxTextArgument(arg),
  );
}
