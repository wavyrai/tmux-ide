/**
 * Which tmux session a saved workspace has, when names have changed.
 *
 * A session keeps its live id for as long as it lives: a rename doesn't change
 * it, and a new tmux server never gives the same one again. So an id is proof
 * and a name isn't. Nothing here removes a workspace.
 */
import type { Workspace } from "@tmux-ide/contracts";
import { liveSessionIdForNativeIdentity } from "./live-session-identity.ts";

export interface ListedSession {
  readonly liveSessionId: string;
  readonly sessionName: string;
  /** The workspace that this session was opened as, by the mark on the session. */
  readonly openedAs?: string;
}

/** The name last: tmux allows no tab in it, but a mark can have one. */
export const SESSION_INVENTORY_FORMAT =
  "#{pid}\t#{session_id}\t#{session_created}\t#{@tmux_ide_workspace_name}\t#{session_name}";

/** Throws on a line that it can't read: a list with a gap proves nothing. */
export function parseSessionInventory(raw: string): ListedSession[] {
  return raw
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [pid = "", id = "", created = "", ...rest] = line.split("\t");
      const sessionName = rest.pop();
      const openedAs = rest.join("\t");
      if (!/^\d+$/u.test(pid) || !/^\$\d+$/u.test(id) || !/^\d+$/u.test(created) || !sessionName)
        throw new Error("Unreadable tmux session list");
      return {
        liveSessionId: liveSessionIdForNativeIdentity(pid, id, created),
        sessionName,
        ...(openedAs && { openedAs }),
      };
    });
}

/**
 * The session names that changed while no daemon was running, by workspace.
 *
 * The saved id decides. Up to 2.9.38 no id was saved; then the mark on the
 * session does, but only if the workspace's own name is gone and one session
 * has the mark.
 */
export function movesWhileAway(
  workspaces: readonly Workspace[],
  savedIds: ReadonlyMap<string, string>,
  listed: readonly ListedSession[],
): Map<string, string> {
  const byId = new Map(listed.map((session) => [session.liveSessionId, session]));
  const names = new Set(listed.map((session) => session.sessionName));
  const taken = new Set(savedIds.values());
  const moves = new Map<string, string>();
  for (const { name, sessionName } of workspaces) {
    const savedId = savedIds.get(name);
    if (savedId !== undefined) {
      const now = byId.get(savedId);
      if (now) moves.set(name, now.sessionName);
      continue;
    }
    if (names.has(sessionName)) continue;
    const marked = listed.filter((session) => session.openedAs === name);
    if (marked.length === 1 && !taken.has(marked[0]!.liveSessionId))
      moves.set(name, marked[0]!.sessionName);
  }
  return moves;
}

/**
 * Up to 2.9.38 a session could get the name of one that had ended, and then
 * both workspaces had it and neither opened. The mark says whose session it is.
 * The other one has the plain name of the session: a second workspace that
 * someone made for a session has a name of its own.
 */
export function leftBehind(
  workspaces: readonly Workspace[],
  savedIds: ReadonlyMap<string, string>,
  listed: readonly ListedSession[],
): Set<string> {
  const openedAs = new Map(listed.map((session) => [session.sessionName, session.openedAs]));
  return new Set(
    workspaces
      .filter(
        ({ name, sessionName }) =>
          name === sessionName &&
          !savedIds.has(name) &&
          openedAs.get(sessionName) !== name &&
          workspaces.some(
            (w) =>
              w.sessionName === sessionName &&
              w.name === openedAs.get(sessionName) &&
              !savedIds.has(w.name),
          ),
      )
      .map(({ name }) => name),
  );
}

/** A name that no session has, for a workspace whose session name went to another. */
export function standAsideName(sessionName: string, taken: ReadonlySet<string>): string {
  for (let count = 1; ; count += 1) {
    const name = `${sessionName} (ended${count === 1 ? "" : ` ${count}`})`;
    if (!taken.has(name)) return name;
  }
}
