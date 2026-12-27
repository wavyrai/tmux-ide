/** How long a pane keeps sending after its last viewer left (the replica
 *  owner's PARK_AFTER_MS): a quick return needs no new capture. */
export const UNVIEWED_PAUSE_AFTER_MS = 10_000;

/**
 * One command that pauses every given pane for this control client. tmux then
 * drops the panes' output for the client and keeps reading them. Never `:off`:
 * tmux stops reading a pane that every attached control client turned off, and
 * the program in it blocks.
 */
export function pausePanesCommand(runtimePaneIds: readonly string[]): string {
  return `refresh-client${runtimePaneIds.map((pane) => ` -A '${pane}:pause'`).join("")}`;
}

type Schedule = (callback: () => void, delayMs: number) => () => void;

const unrefTimer: Schedule = (callback, delayMs) => {
  const timer = setTimeout(callback, delayMs);
  timer.unref?.();
  return () => clearTimeout(timer);
};

/**
 * Panes whose last viewer left, until their wait ends. Panes left together end
 * together, so one command pauses them all (#1062).
 */
export class LeftPanes<Pane> {
  readonly #waiting = new Map<Pane, () => void>();
  #batch: { panes: Set<Pane>; cancel: () => void } | null = null;
  readonly #pause: (panes: Pane[]) => void;
  readonly #schedule: Schedule;

  constructor(pause: (panes: Pane[]) => void, schedule: Schedule = unrefTimer) {
    this.#pause = pause;
    this.#schedule = schedule;
  }

  /** The pane has no viewer from now on; an earlier wait starts again. */
  left(pane: Pane): void {
    this.returned(pane);
    if (!this.#batch) {
      const panes = new Set<Pane>();
      const cancel = this.#schedule(() => {
        const due = [...panes];
        for (const candidate of due) this.#waiting.delete(candidate);
        if (due.length > 0) this.#pause(due);
      }, UNVIEWED_PAUSE_AFTER_MS);
      const batch = { panes, cancel };
      this.#batch = batch;
      // Leaves of the same turn share this timer; later ones wait in full.
      queueMicrotask(() => {
        if (this.#batch === batch) this.#batch = null;
      });
    }
    const { panes, cancel } = this.#batch;
    panes.add(pane);
    this.#waiting.set(pane, () => {
      panes.delete(pane);
      if (panes.size === 0) {
        cancel();
        if (this.#batch?.panes === panes) this.#batch = null;
      }
    });
  }

  returned(pane: Pane): void {
    const forget = this.#waiting.get(pane);
    this.#waiting.delete(pane);
    forget?.();
  }

  isWaiting(pane: Pane): boolean {
    return this.#waiting.has(pane);
  }

  dispose(): void {
    for (const pane of [...this.#waiting.keys()]) this.returned(pane);
  }
}
