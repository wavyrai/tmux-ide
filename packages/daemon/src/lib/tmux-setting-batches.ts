import { quotedTmuxWord, tmuxWord } from "./tmux-word.ts";

/** One `set-option` on an exact session, window or pane id. */
export interface TmuxSetting {
  readonly scope: "session" | "window" | "pane";
  readonly target: string;
  readonly option: string;
  readonly value: string;
}

/**
 * A tmux client sends its whole argv in one 16,384-byte message and refuses a
 * longer one with "command too long" (tmux client.c). The measure below is the
 * script as it travels; this leaves over 3 KiB for the guards around it.
 */
export const TMUX_SETTING_BATCH_BYTES = 12 * 1024;

function settingCommand({ scope, target, option, value }: TmuxSetting): string {
  const flag = scope === "session" ? "" : scope === "window" ? " -w" : " -p";
  return `set-option${flag} -t ${tmuxWord(target)} ${tmuxWord(option)} ${tmuxWord(value)}`;
}

/** The session guard and the server-generation guard each quote the script once more. */
function wireBytes(command: string): number {
  return Buffer.byteLength(quotedTmuxWord(quotedTmuxWord(command)), "utf8");
}

/**
 * Turns settings into as few tmux commands as fit the message limit, in order.
 * tmux runs one command's settings without another client's in between and
 * stops at the first that fails, as separate commands awaited in turn did.
 * Settings of one group never part, so a failure between two commands cannot
 * leave half a group behind.
 *
 * `read` runs in the last command, after every setting, and prints its output.
 *
 * The script is one argument: a `;` in the argv form would be read as a
 * separator by the guards, also when it is a value.
 */
export function tmuxSettingBatches(
  groups: readonly (readonly TmuxSetting[])[],
  read: readonly string[] = [],
): string[][] {
  const batches: string[][] = [];
  let script = "";
  const flush = (): void => {
    if (script) batches.push(["if-shell", "-F", "1", script]);
    script = "";
  };
  const parts = [
    ...groups.map((group) => group.map(settingCommand).join(" ; ")),
    read.map(tmuxWord).join(" "),
  ];
  for (const next of parts) {
    if (next === "") continue;
    if (script && wireBytes(`${script} ; ${next}`) > TMUX_SETTING_BATCH_BYTES) flush();
    script = script ? `${script} ; ${next}` : next;
  }
  flush();
  return batches;
}
