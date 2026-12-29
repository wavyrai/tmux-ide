import { separatesCommands } from "@tmux-ide/tmux-bridge";
import { quotedTmuxWord } from "./tmux-word.ts";

/** A tmux command line, for tmux to parse, from arguments. */
export const tmuxCommandLine = (args: readonly string[]): string =>
  args.map((arg, index) => (separatesCommands(args, index) ? arg : quotedTmuxWord(arg))).join(" ");
