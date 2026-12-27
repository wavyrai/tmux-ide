/** Text without Enter up to this size is typed; quoted twice it must fit in a 16 KB command. */
const MAX_TYPED_BYTES = 2_000;

export interface PaneSendParts {
  /** Goes through a tmux buffer: no quoting and no limit of 16 KB. */
  readonly pasted: string;
  /** Goes with `send-keys -l`, after it. Empty when the Enter key follows the paste. */
  readonly typed: string;
}

/**
 * How a text goes to a pane. Every send ends with one `send-keys`, because that
 * is what tells us that it is complete. So of a long text without Enter the
 * last character is typed.
 */
export function paneSendParts({ text, submit }: { text: string; submit: boolean }): PaneSendParts {
  if (submit) return { pasted: text, typed: "" };
  if (Buffer.byteLength(text, "utf8") <= MAX_TYPED_BYTES) return { pasted: "", typed: text };
  const typed = Array.from(text.slice(-2)).at(-1)!;
  return { pasted: text.slice(0, -typed.length), typed };
}

/** The tmux commands of a send, as tmux reports them. */
export const paneSendKinds = (intent: { text: string; submit: boolean }) =>
  paneSendParts(intent).pasted
    ? (["paste-buffer", "send-keys"] as const)
    : (["send-keys"] as const);
