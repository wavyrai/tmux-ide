/**
 * Whether a version, such as "tmux 3.4" or "3.7c", is 3.`minor` or newer, or null
 * when it can't be read. It compares numbers, so 3.10 is newer than 3.7.
 * tmux puts the name of its own file first, which can be "tmux-3.4" as well.
 */
export function isTmux3OrNewer(minor: number, value: string | null): boolean | null {
  const match = /^(?:\S+\s+)?(\d+)\.(\d+)[a-z]?(?:\s|$)/u.exec(value?.trim() ?? "");
  if (!match) return null;
  return Number(match[1]) > 3 || (Number(match[1]) === 3 && Number(match[2]) >= minor);
}

/** Shared release baseline. */
export function requireSupportedTmuxVersion(value: string): void {
  if (isTmux3OrNewer(7, value)) return;
  throw new Error(
    `tmux 3.7 or newer is required (found ${value.trim() || "unknown version"}). Upgrade tmux and explicitly migrate older sessions when ready; existing servers have not been replaced.`,
  );
}
