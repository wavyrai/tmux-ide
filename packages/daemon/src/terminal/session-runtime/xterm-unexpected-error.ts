import { setUnexpectedErrorHandler } from "@tmux-ide/xterm-headless";
import { logger } from "../../lib/log.ts";
import { paneOutputFaultOrigin } from "./pane-output-fault.ts";

/**
 * xterm has one handler, for every terminal in the process, for what its event
 * listeners and idle tasks throw; its default throws from a timer, which ends
 * the daemon. An event fires inside the call that caused it, and those calls do
 * not wait, so the call that is running now names the pane.
 */
let running: ((error: unknown) => void) | null = null;

setUnexpectedErrorHandler((error) => {
  if (running) return running(error);
  // An idle task, or a call that names no pane: no pane can be reseeded for it.
  // The error's text can quote the terminal, so only its origin is logged.
  logger.warn("terminal-replica", "the terminal parser failed outside any pane's output", {
    ...paneOutputFaultOrigin(error),
  });
});

/** Runs one synchronous call into xterm; `onError` gets what its listeners throw. */
export function withXtermErrors<T>(onError: (error: unknown) => void, call: () => T): T {
  const outer = running;
  running = onError;
  try {
    return call();
  } finally {
    running = outer;
  }
}
