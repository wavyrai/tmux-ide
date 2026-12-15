/**
 * #979: event-driven reads for the fleet-facts observers. A control channel's
 * topology notification, an `@agent_state` subscription change or the
 * daemon's own tmux mutation asks every running observer for an immediate
 * read instead of waiting for its next poll tick. Dependency-free so the
 * mirror's session channel can call it without importing the observer.
 */
const listeners = new Set<() => void>();

export function onFleetFactsReadRequested(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function requestFleetFactsRead(): void {
  for (const listener of [...listeners]) {
    try {
      listener();
    } catch {
      // A trigger only hastens a read; the poll remains authoritative.
    }
  }
}

/** Test-only: how many observers are listening. */
export function _fleetFactsReadListenerCountForTests(): number {
  return listeners.size;
}
