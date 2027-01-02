/**
 * Runs a permission check in a place that cannot wait for its answer, such as
 * right before a resize. A check that gives back a promise has not said yes, so
 * it is refused. TypeScript accepts such a check where `() => void` is asked.
 */
export function authorizeNow(check: () => unknown): void {
  const answer = check();
  if (typeof (answer as PromiseLike<unknown> | undefined)?.then !== "function") return;
  // Nobody waits for this answer, so nobody else would handle its rejection.
  void Promise.resolve(answer).catch(() => {});
  throw new Error("A permission check must answer at once here");
}
