/** The hooks that tmux runs after a capture, and after one that fails, as tmux prints them. */
export const CAPTURE_HOOK_FORMAT = "#{after-capture-pane} #{command-error}";

/**
 * Whether a hook can hold up the commands behind it. tmux prints a hook's
 * commands with their full names and their flags first.
 */
export function hookMayWait(hook: string): boolean {
  return (
    /\b(?:run-shell|command-prompt|confirm-before|display-panes)\b(?! -[a-zA-Z]*b)/u.test(hook) ||
    /\bif-shell\b(?! -[a-zA-Z]*[bF])/u.test(hook) ||
    /\bwait-for\b(?! -[SU])/u.test(hook) ||
    /\b(?:source-file|load-buffer|save-buffer|display-popup|display-menu)\b/u.test(hook)
  );
}

/** How long a session's text is not read through an ordinary reply, and since what. */
export const HOOK_WAITS_MS = 5_000;
export const READ_STUCK_MS = 10 * 60_000;

/** Outlives the session's channel, which closes when such a read gets stuck. */
export interface TextReads {
  /** Monotonic. */
  blockedUntilMs: number;
}
