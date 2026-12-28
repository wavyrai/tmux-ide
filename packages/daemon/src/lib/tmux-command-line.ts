import { literalArgument } from "@tmux-ide/tmux-bridge";
import { tmuxArgument } from "./tmux-argument.ts";

/** A lone `;` separates two tmux commands, except right after `--`: there it is somebody's text. */
const separates = (args: readonly string[], index: number): boolean =>
  args[index] === ";" && args[index - 1] !== "--";

/** A tmux command line, for tmux to parse, from arguments. */
export const tmuxCommandLine = (args: readonly string[]): string =>
  args.map((arg, index) => (separates(args, index) ? arg : tmuxArgument(arg))).join(" ");

/** The same arguments for the tmux program itself. */
export const tmuxClientArguments = (args: readonly string[]): string[] =>
  args.map((arg, index) => (separates(args, index) ? arg : literalArgument(arg)));
