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

/** What a workspace that stands aside shows as its session name. No session has it. */
function endedLabel(sessionName: string, taken: ReadonlySet<string>): string {
  for (let count = 1; ; count += 1) {
    const label = `${sessionName} (ended${count === 1 ? "" : ` ${count}`})`;
    if (!taken.has(label)) return label;
  }
}

/** The ids of the sessions by their names. */
export const idsByName = (listed: readonly ListedSession[]): ReadonlyMap<string, string> =>
  new Map(listed.map((session) => [session.sessionName, session.liveSessionId]));

/**
 * Give every session at most one workspace; with two it can't be opened.
 *
 * Of the saved workspaces with one session name, the one whose session has that
 * name keeps it. The others stand aside: they show a label that no session has,
 * and `aside` holds their real name. Workspaces that were made for the same
 * session stay together. This only decides what is shown, from the real names
 * and the ids, so nobody has to save it.
 */
export function arrangeWorkspaces(input: {
  /** As they are shown now. */
  readonly workspaces: readonly Workspace[];
  readonly isVolatile: (name: string) => boolean;
  readonly aside: ReadonlyMap<string, string>;
  /** The live id of each workspace's session, also of one that ended. */
  readonly ids: ReadonlyMap<string, string>;
  /** New real session names, by workspace. */
  readonly moves: ReadonlyMap<string, string>;
  /** The workspaces whose session surely has the new name. */
  readonly arrived: ReadonlySet<string>;
  /** The ids of the live sessions by name, as far as known. */
  readonly live: ReadonlyMap<string, string>;
  /** After a start nothing is known about a workspace without an id. */
  readonly starting?: boolean;
  readonly behind?: ReadonlySet<string>;
}): { next: Workspace[]; aside: Map<string, string>; discovered: Workspace[] } {
  const { workspaces, isVolatile, ids, moves, arrived, live, starting = false } = input;
  const behind = input.behind ?? new Set<string>();
  const real = (w: Workspace) => moves.get(w.name) ?? input.aside.get(w.name) ?? w.sessionName;
  const saved = workspaces.filter((w) => !isVolatile(w.name));
  const arrives = (w: Workspace) => arrived.has(w.name) && real(w) !== w.sessionName;

  const aside = new Map<string, string>();
  for (const sessionName of new Set(saved.map(real))) {
    const holders = saved.filter((w) => real(w) === sessionName);
    if (holders.length < 2) continue;
    const id = live.get(sessionName);
    let keepers = holders.filter((w) => arrives(w) || (id !== undefined && ids.get(w.name) === id));
    const surely = keepers.length > 0;
    if (!surely) {
      // All ended. The one that has it now goes on, or the one named after it.
      const able = holders.filter((w) => !behind.has(w.name));
      const now = able.filter((w) => !input.aside.has(w.name));
      const from = now.length > 0 ? now : able;
      keepers = [from.find((w) => w.name === sessionName) ?? from[0] ?? holders[0]!];
    }
    const keeperIds = new Set(keepers.map((w) => ids.get(w.name)));
    const newcomer = surely && (starting || keepers.some(arrives));
    for (const w of holders) {
      if (keepers.includes(w)) continue;
      const own = ids.get(w.name);
      const together = own !== undefined && keeperIds.has(own);
      const another = own !== undefined && !keeperIds.has(undefined);
      if (!together && (another || newcomer || behind.has(w.name) || input.aside.has(w.name)))
        aside.set(w.name, sessionName);
    }
  }

  // tmux has a new name first. A list in between discovers it as a session of
  // its own, and that workspace goes when the saved one gets there.
  const taking = new Set(
    saved.filter((w) => !aside.has(w.name) && real(w) !== w.sessionName).map((w) => real(w)),
  );
  const discovered = workspaces.filter((w) => isVolatile(w.name) && taking.has(w.sessionName));

  const taken = new Set([...live.keys(), ...workspaces.map(real)]);
  const next = workspaces
    .filter((w) => !discovered.includes(w))
    .map((w) => {
      const name = aside.get(w.name);
      let sessionName = real(w);
      if (name !== undefined) {
        const keeps = input.aside.get(w.name) === name && !taken.has(w.sessionName);
        sessionName = keeps ? w.sessionName : endedLabel(name, taken);
        taken.add(sessionName);
      }
      return sessionName === w.sessionName ? w : { ...w, sessionName };
    });
  return { next, aside, discovered };
}
