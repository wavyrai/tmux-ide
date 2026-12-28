import { liveSessionIdForNativeIdentity } from "../protocol/live-session-identity.ts";

/**
 * One tmux session for as long as it lives, whatever its name is. A restarted
 * server counts its sessions from $0 again; its pid makes them other keys.
 */
export type SessionKey = ReturnType<typeof liveSessionIdForNativeIdentity>;

/** Every session of one tmux server by its present name, in one read. */
export async function readSessionKeys(
  run: (args: readonly string[], signal?: AbortSignal) => Promise<string>,
  signal: AbortSignal,
): Promise<ReadonlyMap<string, SessionKey>> {
  const output = await run(
    [
      "list-sessions",
      "-F",
      // The name stays last: whatever is in it, the other fields are read right.
      "#{pid}\t#{session_id}\t#{session_created}\t#{session_name}",
    ],
    signal,
  );
  const keys = new Map<string, SessionKey>();
  for (const line of output.split("\n")) {
    if (line.length === 0) continue;
    const match = /^(\d+)\t(\$\d+)\t(\d+)\t(.+)$/u.exec(line);
    if (!match) throw new Error("tmux returned an invalid session list");
    keys.set(match[4]!, liveSessionIdForNativeIdentity(match[1]!, match[2]!, match[3]!));
  }
  return keys;
}
