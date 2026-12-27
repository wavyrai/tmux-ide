const NUMBER_PATTERN = `^[0-8]${"[0-9]".repeat(12)}$`;

/**
 * A rising number kept in a tmux option, so that tmux itself refuses a command
 * that arrives after a newer one. A client that we gave up on can still have
 * its command carried out, seconds later: "timed out" never means "undone".
 *
 * The numbers are times in ms, all of 13 digits until 2255, so tmux can compare
 * them as text. Any other value in the option is not ours, and gives way.
 */
export function risingNumberFormat(option: string, number: number): string {
  const current = `#{${option}}`;
  const ours = `#{m/r:${NUMBER_PATTERN},${current}}`;
  return `#{?${ours},#{<:${current},${number}},1}`;
}

/** A number above `last`, and above what any earlier daemon used unless the clock went back. */
export function nextRisingNumber(last: number): number {
  return Math.max(Date.now(), last + 1);
}
