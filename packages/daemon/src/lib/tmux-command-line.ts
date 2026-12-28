import { literalArgument } from "@tmux-ide/tmux-bridge";
import { tmuxArgument } from "./tmux-argument.ts";

/**
 * A lone `;` separates two tmux commands. Right after the `--` that ends the
 * options it is somebody's text; a second `--` there is itself the text.
 */
const separates = (args: readonly string[], index: number): boolean =>
  args[index] === ";" && (args[index - 1] !== "--" || args[index - 2] === "--");

/** A tmux command line, for tmux to parse, from arguments. */
export const tmuxCommandLine = (args: readonly string[]): string =>
  args.map((arg, index) => (separates(args, index) ? arg : tmuxArgument(arg))).join(" ");

/** The same arguments for the tmux program itself. */
export const tmuxClientArguments = (args: readonly string[]): string[] =>
  args.map((arg, index) => (separates(args, index) ? arg : literalArgument(arg)));
