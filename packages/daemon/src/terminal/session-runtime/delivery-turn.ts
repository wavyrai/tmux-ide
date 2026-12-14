import type { SessionRuntimeScheduler } from "./runtime-scheduler.ts";

/** How long one event-loop turn runs deliveries before the rest wait (#977). */
export const DELIVERY_TURN_BUDGET_MS = 2;

/**
 * Where a pane's delivery runs on the daemon's one thread (#977).
 *
 * Deliveries queued as microtasks all run before the event loop reads another
 * socket, so an input frame, and tmux's echo of it, waited behind every
 * pane's encode. Within a turn's first {@link DELIVERY_TURN_BUDGET_MS} a
 * delivery still runs as a microtask. Past that it waits for the next turn,
 * after pending I/O. The pane the client typed into never waits: its
 * delivery carries the echo. A scheduler without `yieldTask` has no next
 * turn to give, and every delivery runs as a microtask, as before.
 */
export interface DeliveryTurn {
  /** The client just typed into this pane: its next delivery runs at once. */
  markEcho(key: object): void;
  /** Runs `task` as a microtask within budget or for `priority`, else next turn. */
  run(key: object, priority: boolean, task: () => void): void;
}

export function createDeliveryTurn(
  scheduler: SessionRuntimeScheduler,
  budgetMs = DELIVERY_TURN_BUDGET_MS,
): DeliveryTurn {
  const echoes = new WeakSet<object>();
  let turnStartedAt: number | null = null;
  return {
    markEcho(key) {
      echoes.add(key);
    },
    run(key, priority, task) {
      const echo = echoes.delete(key);
      const yieldTask = scheduler.yieldTask;
      if (!yieldTask) {
        scheduler.microtask(task);
        return;
      }
      const now = scheduler.nowMs();
      if (turnStartedAt === null) {
        turnStartedAt = now;
        // The next turn starts a fresh budget.
        yieldTask(() => {
          turnStartedAt = null;
        });
      }
      if (priority || echo || now - turnStartedAt < budgetMs) scheduler.microtask(task);
      else yieldTask(task);
    },
  };
}
