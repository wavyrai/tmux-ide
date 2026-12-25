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
 * The single commands a fake tmux must run for one call: those between `;`
 * arguments, and of a batch from `tmuxSettingBatches` the ones in it, in order.
 */
export function tmuxCommandsOf(args: readonly string[]): readonly (readonly string[])[] {
  const commands: string[][] = [[]];
  for (const arg of args) {
    if (arg === ";") commands.push([]);
    else commands.at(-1)!.push(arg);
  }
  return commands.flatMap((command) =>
    command.length === 4 && command[0] === "if-shell" && command[2] === "1"
      ? scriptCommands(command[3]!)
      : [command],
  );
}
