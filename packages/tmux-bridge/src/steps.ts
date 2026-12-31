/**
 * Work that a command does in one go and the daemon without waiting. It is
 * written once, as a generator that hands out each value it can have to wait for.
 */
export type Steps<T> = Generator<unknown, T, unknown>;

/** Inside such work: this value, now or when it is there. */
export function* value<T>(given: T | Promise<T>): Steps<T> {
  return (yield given) as T;
}

/** For work whose values are all there at once. */
export function inTurn<T>(work: Steps<T>): T {
  let step = work.next();
  while (!step.done) step = work.next(step.value);
  return step.value;
}

export async function withoutWaiting<T>(work: Steps<T>): Promise<T> {
  let step = work.next();
  while (!step.done) {
    let given: unknown;
    try {
      given = await step.value;
    } catch (error) {
      step = work.throw(error);
      continue;
    }
    step = work.next(given);
  }
  return step.value;
}
