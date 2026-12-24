/** The commands of a batched script, as tmux splits them: single quotes and backslashes only. */
function scriptCommands(script: string): string[][] {
  const commands: string[][] = [[]];
  for (const [word] of script.matchAll(/(?:'[^']*'|\\.|[^\s'\\])+/gu)) {
    if (word === ";") commands.push([]);
    else
      commands
        .at(-1)!
        .push(
          word.replace(
            /'([^']*)'|\\(.)/gu,
            (_all, quoted?: string, escaped?: string) => quoted ?? escaped ?? "",
          ),
        );
  }
  return commands;
}

/**
 * The single commands a fake tmux must run for one call: those of a batch
 * from `tmuxSettingBatches`, in order, or the call itself.
 */
export function tmuxCommandsOf(args: readonly string[]): readonly (readonly string[])[] {
  return args.length === 4 && args[0] === "if-shell" && args[2] === "1"
    ? scriptCommands(args[3]!)
    : [args];
}
