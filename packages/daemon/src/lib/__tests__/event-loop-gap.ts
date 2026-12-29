import { performance } from "node:perf_hooks";

/**
 * Watches this process's event loop. A blocking call anywhere shows up as a
 * gap between two ticks, also when it lands outside what the test awaits.
 * `stop()` returns the longest gap in ms.
 */
export function watchEventLoop(everyMs = 20): { stop(): number } {
  let last = performance.now();
  let longest = 0;
  const look = () => {
    const now = performance.now();
    longest = Math.max(longest, now - last);
    last = now;
  };
  const timer = setInterval(look, everyMs);
  return {
    stop() {
      clearInterval(timer);
      look();
      return longest;
    },
  };
}
