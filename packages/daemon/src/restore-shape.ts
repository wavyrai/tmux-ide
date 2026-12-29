/**
 * PURE: whether a server has the sessions, windows and panes of a snapshot,
 * read from `list-panes -a`.
 */
import { UPDATER_SESSION } from "./lib/chrome-front-door.ts";
import type { FleetSnapshot } from "./tui/chrome/snapshot.ts";
import { isListableSession } from "./tui/team/sessions.ts";

/** `list-panes -a` lines: `session \t window_index \t pane_index`. */
export const COVERAGE_PANE_FORMAT = "#{session_name}\t#{window_index}\t#{pane_index}";

export function parseListing(listing: readonly string[]) {
  const sessions = new Map<string, Map<number, number[]>>();
  const notRestored = new Set<string>();
  for (const line of listing) {
    if (!line) continue;
    const [session = "", window = "", pane = ""] = line.split("\t");
    if (!session) continue;
    if (!isListableSession(session)) {
      if (session !== UPDATER_SESSION) notRestored.add(session);
      continue;
    }
    let windows = sessions.get(session);
    if (!windows) sessions.set(session, (windows = new Map()));
    const panes = windows.get(Number(window)) ?? [];
    panes.push(Number(pane));
    windows.set(Number(window), panes);
  }
  return { sessions, notRestored: [...notRestored].sort() };
}

/**
 * After restore: the same sessions, with the same pane count per window in
 * order. Window indexes may differ (base-index), so they are not compared.
 */
export function sameShape(snapshot: FleetSnapshot, listing: readonly string[]): string[] {
  const live = parseListing(listing).sessions;
  const problems: string[] = [];
  for (const session of snapshot.sessions) {
    const windows = live.get(session.name);
    if (!windows) {
      problems.push(`session ${session.name} did not come back`);
      continue;
    }
    const got = [...windows.entries()].sort(([a], [b]) => a - b).map(([, panes]) => panes.length);
    const want = session.windows.map((window) => window.panes.length);
    if (got.join("+") !== want.join("+"))
      problems.push(
        `session ${session.name} came back with ${got.join("+")} panes, the snapshot has ${want.join("+")}`,
      );
  }
  return problems;
}
