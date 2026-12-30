import { TmuxError } from "@tmux-ide/tmux-bridge";

/** For the message line of a screen: what went wrong, in tmux's own words when it said any. */
export function whyFailed(error: unknown): string {
  if (error instanceof TmuxError) return error.told;
  return error instanceof Error ? error.message : String(error);
}
