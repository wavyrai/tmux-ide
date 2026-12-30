/**
 * One read for everybody who asks while another is running. A question never
 * gets the answer of a read that began before it: the caller can have changed
 * something in between. So it waits for the next one, which begins when the
 * running one ends. At most one read runs, and no answer is kept, also not a
 * failed one.
 */
export function createSharedRead<T>(read: () => Promise<T>): () => Promise<T> {
  let running: Promise<unknown> | null = null;
  let next: Promise<T> | null = null;
  const start = (): Promise<T> => {
    const answer = read();
    const ended = answer.then(
      () => undefined,
      () => undefined,
    );
    running = ended;
    void ended.then(() => {
      if (running === ended) running = null;
    });
    return answer;
  };
  return () => {
    if (next) return next;
    if (!running) return start();
    next = running.then(() => {
      next = null;
      return start();
    });
    return next;
  };
}
