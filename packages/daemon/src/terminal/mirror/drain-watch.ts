import { logger } from "../../lib/log.ts";

/**
 * A reply nobody wants any more still has to end before the next one can be
 * read. tmux sends a large one as fast as it can, behind and between the other
 * panes' output, so only silence says that it will not come. Other panes can
 * keep the channel busy for ever, so there is a total limit as well.
 */
const TICK_MS = 5_000;
const SILENT_TICKS = 3;
const TOTAL_TICKS = 12;

export interface DrainWatchOptions {
  readonly session: string;
  /** What was asked for, for the log. */
  readonly request: "capture" | "pause" | "snapshot-commands";
  /** Bytes the channel has received so far, of every kind. */
  readonly channelBytes: () => number;
  /** Bytes of the abandoned reply itself, when they can be told apart. */
  readonly replyBytes?: () => number;
  readonly schedule: (callback: () => void, delayMs: number) => () => void;
  /** The reply will not end: the channel's replies can no longer be matched. */
  readonly onStuck: () => void;
}

/** Returns the function that ends the watch. */
export function watchDrain(options: DrainWatchOptions): () => void {
  const first = options.channelBytes();
  let last = first;
  let ticks = 0;
  let silent = 0;
  let ended = false;
  let cancel = options.schedule(tick, TICK_MS);
  function tick(): void {
    if (ended) return;
    const bytes = options.channelBytes();
    ticks += 1;
    silent = bytes === last ? silent + 1 : 0;
    last = bytes;
    if (silent < SILENT_TICKS && ticks < TOTAL_TICKS) {
      cancel = options.schedule(tick, TICK_MS);
      return;
    }
    ended = true;
    logger.warn("terminal-mirror", "a tmux reply did not end; closing its control channel", {
      session: options.session,
      request: options.request,
      why: silent >= SILENT_TICKS ? "silent" : "too long",
      waitedMs: ticks * TICK_MS,
      channelBytes: bytes - first,
      ...(options.replyBytes ? { replyBytes: options.replyBytes() } : {}),
    });
    options.onStuck();
  }
  return () => {
    ended = true;
    cancel();
  };
}
