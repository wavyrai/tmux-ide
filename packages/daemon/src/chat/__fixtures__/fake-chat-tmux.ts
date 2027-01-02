/** What tmux answers to the one command line that makes a chat's pane, or finds and marks it. */
export const chatPaneAnswer = (pane: string, pid: number | "dead"): string =>
  `chat $1 @2 ${pane} ${pid}\n`;

/** Whether tmux is asked to run a chat's placeholder in a pane. */
export const startsPlaceholder = (args: readonly string[]): boolean =>
  args[0] === "split-window" ||
  args[0] === "new-window" ||
  args.some((arg) => arg.includes("respawn-pane") && arg.includes("chat #{session_id}"));
