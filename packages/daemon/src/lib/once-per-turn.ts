/**
 * Answers `read` once per event-loop turn: one callback and the promise work
 * that follows it. For a blocking tmux read that two steps of one operation
 * each ask for: nothing else in the daemon runs between them, and the next
 * turn reads again.
 */
export function oncePerTurn<T>(read: () => T): () => T {
  let held: { readonly value: T } | null = null;
  return () => {
    if (held) return held.value;
    held = { value: read() };
    // Node runs a tick queued by a microtask once no microtask is left, and
    // before the next timer, immediate or I/O callback: the end of this turn.
    queueMicrotask(() =>
      process.nextTick(() => {
        held = null;
      }),
    );
    return held.value;
  };
}
