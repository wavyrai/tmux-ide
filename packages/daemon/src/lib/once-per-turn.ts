/**
 * Answers `read` once per event-loop turn. For a blocking tmux read that two
 * steps of one operation each ask for: nothing else in the daemon runs between
 * them, and the next turn reads again.
 */
export function oncePerTurn<T>(read: () => T): () => T {
  let held: { readonly value: T } | null = null;
  return () => {
    if (held) return held.value;
    held = { value: read() };
    setImmediate(() => {
      held = null;
    });
    return held.value;
  };
}
