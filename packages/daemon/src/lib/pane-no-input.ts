/** Why a pane takes no input now, by what {@link PANE_NO_INPUT_FORMAT} gives. */
const MESSAGES: ReadonlyMap<string, string> = new Map([
  [
    "pane_in_mode",
    "Nothing was sent: the pane is in a tmux mode, such as copy mode while someone scrolls. Send it again after that mode ends.",
  ],
  ["pane_input_off", "Nothing was sent: input to this pane is switched off in tmux."],
]);

/**
 * The state of a pane that takes no input, or empty. In a tmux mode, Enter and
 * typed text are commands of that mode, and a pane without input drops
 * everything. tmux reports success all the same.
 */
export const PANE_NO_INPUT_FORMAT =
  "#{?pane_in_mode,pane_in_mode,#{?pane_input_off,pane_input_off,}}";

export const noInputMessage = (state: string | undefined): string | null =>
  MESSAGES.get(state?.trim() ?? "") ?? null;

/** Why a send was refused, with certainty, because of the state of its pane. */
export function noInputRefusal(error: unknown): string | null {
  for (let at = error; at instanceof Error; at = at.cause) {
    const context = "context" in at ? (at.context as { reason?: unknown } | undefined) : undefined;
    const message = typeof context?.reason === "string" ? noInputMessage(context.reason) : null;
    if (message) return message;
  }
  return null;
}
