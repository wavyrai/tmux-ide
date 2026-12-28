import { logger } from "../../lib/log.ts";

/**
 * Upstream tmux (3.7c, 3.8a) can lose a pause: it drops a pane's output,
 * queues `%pause` behind another waiting line and stops writing, so the pane
 * stands still for good (#1158). A command that tmux read before the pause is
 * stuck as well; the next one makes tmux write everything that waits.
 *
 * So when a command has no answer and nothing at all arrives for a while, the
 * channel sends one harmless command. A lost pause always leaves one
 * unanswered: output makes the channel ask for the pane list every 750 ms, and
 * tmux only pauses for output older than that (`pause-after`). While nothing
 * is unanswered there is no timer.
 */
export const SILENCE_MS = 1_000;
/**
 * A tmux that hangs gets no pile of commands: each wait is twice the last, and
 * the count starts again only when every one of them is answered. A person's
 * hook on `display-message` can hold up each answer for seconds.
 */
export const SILENCE_MAX_COMMANDS = 5;

export interface SilenceGuardOptions {
  readonly session: string;
  /** Bytes the channel has received so far, of every kind. */
  readonly receivedBytes: () => number;
  readonly unanswered: () => number;
  /** Sends the command. It must call `commandWritten` like any other. */
  readonly ask: (answered: () => void) => void;
}

export class SilenceGuard {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private bytes = 0;
  private asked = 0;
  /** Own commands without an answer. */
  private open = 0;
  private stopped = false;

  constructor(private readonly options: SilenceGuardOptions) {}

  commandWritten(): void {
    if (!this.timer) this.start();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  private start(): void {
    if (this.stopped) return;
    this.bytes = this.options.receivedBytes();
    this.schedule();
  }

  private schedule(): void {
    if (this.stopped || this.asked >= SILENCE_MAX_COMMANDS) return;
    this.timer = setTimeout(() => this.check(), SILENCE_MS * 2 ** this.asked);
    this.timer.unref?.();
  }

  private check(): void {
    this.timer = null;
    const unanswered = this.options.unanswered();
    if (unanswered === 0) return;
    if (this.options.receivedBytes() !== this.bytes) return this.start();
    this.asked += 1;
    // Also keeps the command below from starting a second timer.
    this.schedule();
    if (this.asked === 1)
      logger.info("terminal-mirror", "tmux fell silent; sending a command to wake it", {
        session: this.options.session,
        unanswered,
      });
    this.open += 1;
    this.options.ask(() => this.answered());
  }

  private answered(): void {
    this.open -= 1;
    if (this.open > 0) return;
    this.asked = 0;
    // The wait that runs may be a long one.
    if (this.timer) clearTimeout(this.timer);
    this.start();
  }
}
