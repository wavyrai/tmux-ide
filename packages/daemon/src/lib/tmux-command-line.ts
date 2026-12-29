import { separatesCommands, tmuxArguments } from "@tmux-ide/tmux-bridge";
import { quotedTmuxWord } from "./tmux-word.ts";

/**
 * How arguments become text that tmux reads. These rules start no tmux, so what
 * needs only them takes them from here and not from the package that does.
 */
export { tmuxArguments };

/** A tmux command line, for tmux to parse, from arguments. */
export const tmuxCommandLine = (args: readonly string[]): string =>
  args.map((arg, index) => (separatesCommands(args, index) ? arg : quotedTmuxWord(arg))).join(" ");
