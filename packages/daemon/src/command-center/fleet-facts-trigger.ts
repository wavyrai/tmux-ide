/**
 * #979: event-driven reads for the fleet-facts observers. An `@agent_state`
 * subscription change or the daemon's own tmux mutation asks every running
 * observer for an immediate read ("now"). A control channel's window or
 * session notice, or a new pane's empty `@agent_state`, asks for one a base
 * poll interval later ("next-poll"): the new window's pane has no semantic
 * stamp yet, and a client that re-reads the session then finds every pane
 * unavailable and drops it (#1034).
 * Dependency-free so the mirror's session channel can call it without
 * importing the observer.
 */
export type FleetFactsReadTiming = "now" | "next-poll";

type Listener = (timing: FleetFactsReadTiming) => void;

const listeners = new Set<Listener>();

export function onFleetFactsReadRequested(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function requestFleetFactsRead(timing: FleetFactsReadTiming = "now"): void {
  for (const listener of [...listeners]) {
    try {
      listener(timing);
    } catch {
      // A trigger only hastens a read; the poll remains authoritative.
    }
  }
}

/** Test-only: how many observers are listening. */
export function _fleetFactsReadListenerCountForTests(): number {
  return listeners.size;
}
