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
 * After the session name of a workspace that ended while another session has
 * that name. tmux allows no tab in a name, so nothing finds a session by it: an
 * action on the ended workspace can't reach the other one's session. It is only
 * in memory; `ownSessionName` takes it off, and the file never has it.
 */
const ENDED = "\t";
export const ownSessionName = ({ sessionName }: Workspace): string =>
  sessionName.endsWith(ENDED) ? sessionName.slice(0, -ENDED.length) : sessionName;

/** The ids of the sessions by their names. */
export const idsByName = (listed: readonly ListedSession[]): ReadonlyMap<string, string> =>
  new Map(listed.map((session) => [session.sessionName, session.liveSessionId]));

/**
 * Give every session at most one workspace; with two it can't be opened.
 *
 * Of the saved workspaces with one session name, the one whose session has that
 * name keeps it, and the others are marked as ended. Workspaces that were made
 * for the same session stay together. It all follows from the names and the
 * ids, so nobody has to save it.
 */
export function arrangeWorkspaces(input: {
  readonly workspaces: readonly Workspace[];
  readonly isVolatile: (name: string) => boolean;
  /** The live id of each workspace's session, also of one that ended. */
  readonly ids: ReadonlyMap<string, string>;
  /** New session names, by workspace. */
  readonly moves: ReadonlyMap<string, string>;
  /** The workspaces whose session surely has the new name. */
  readonly arrived: ReadonlySet<string>;
  /** The ids of the live sessions by name, as far as known. */
  readonly live: ReadonlyMap<string, string>;
  /** After a start nothing is known about a workspace without an id. */
  readonly starting: boolean;
}): { next: Workspace[]; discovered: Workspace[] } {
  const { workspaces, isVolatile, ids, moves, arrived, live, starting } = input;
  const nameOf = (w: Workspace) => moves.get(w.name) ?? ownSessionName(w);
  const saved = workspaces.filter((w) => !isVolatile(w.name));
  const arrives = (w: Workspace) => arrived.has(w.name) && nameOf(w) !== w.sessionName;

  const ended = new Set<Workspace>();
  for (const sessionName of new Set(saved.map(nameOf))) {
    const holders = saved.filter((w) => nameOf(w) === sessionName);
    if (holders.length < 2) continue;
    const id = live.get(sessionName);
    let keepers = holders.filter((w) => arrives(w) || (id !== undefined && ids.get(w.name) === id));
    const surely = keepers.length > 0;
    if (!surely) {
      // All ended. The one that has it now goes on, or the one named after it.
      const now = holders.filter((w) => w.sessionName === sessionName);
      const from = now.length > 0 ? now : holders;
      keepers = [from.find((w) => w.name === sessionName) ?? from[0]!];
    }
    const keeperIds = new Set(keepers.map((w) => ids.get(w.name)));
    const newcomer = surely && (starting || keepers.some(arrives));
    for (const w of holders) {
      if (keepers.includes(w)) continue;
      const own = ids.get(w.name);
      const together = own !== undefined && keeperIds.has(own);
      const another = own !== undefined && !keeperIds.has(undefined);
      const before = w.sessionName === sessionName + ENDED;
      if (!together && (another || newcomer || before)) ended.add(w);
    }
  }

  const renamed = workspaces.map((w) => {
    const sessionName = nameOf(w) + (ended.has(w) ? ENDED : "");
    return sessionName === w.sessionName ? w : { ...w, sessionName };
  });
  // tmux has a new name first. A list in between discovers it as a session of
  // its own, and that workspace goes when the saved one gets there.
  const taking = new Set(renamed.filter((w) => !workspaces.includes(w)).map((w) => w.sessionName));
  const discovered = workspaces.filter((w) => isVolatile(w.name) && taking.has(w.sessionName));
  return { next: renamed.filter((w) => !discovered.includes(w)), discovered };
}
