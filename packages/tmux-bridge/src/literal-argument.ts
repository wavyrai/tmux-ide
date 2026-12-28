/**
 * A lone `;` separates two tmux commands. Right after the `--` that ends the
 * options it is somebody's text; a second `--` there is itself the text.
 */
export const separatesCommands = (args: readonly string[], index: number): boolean =>
  args[index] === ";" && (args[index - 1] !== "--" || args[index - 2] === "--");

/** Text as one argument in a line that a shell runs, before the shell's quotes. */
export const tmuxTextArgument = (text: string): string =>
  text.endsWith(";") ? `${text.slice(0, -1)}\\;` : text;

/**
 * Arguments for the tmux program. It takes a `;` that ends one, such as a
 * folder or a name, for the end of the command: the `;` is gone, and tmux works
 * in another folder or on another session. `\\;` at the end is a `;` to it.
 * What starts tmux does this, once, so its callers pass plain text.
 */
export const tmuxArguments = (args: readonly string[]): string[] =>
  args.map((arg, index) => (separatesCommands(args, index) ? arg : tmuxTextArgument(arg)));
