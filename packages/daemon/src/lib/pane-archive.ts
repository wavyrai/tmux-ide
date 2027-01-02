/**
 * Archive a running terminal and restore it (#1080). Its program keeps running
 * in the same tmux session: the pane moves to a window of its own, so that its
 * neighbours get the space, and a mark says that it is archived. A pane that is
 * alone in its window only gets the mark.
 *
 * Each of the two is one tmux request, which checks first that everything is as
 * it was read. Its first command sets or removes the mark, so that whatever goes
 * wrong after that, the mark says whether it happened.
 */
import { randomUUID } from "node:crypto";
import {
  TerminalAttachmentSemanticPaneIdSchemaZ,
  TerminalAttachmentSemanticWindowIdSchemaZ,
} from "@tmux-ide/contracts";
import type { ArchiveEntry } from "./archive-record.ts";
import { PaneCommandRefused, type PaneCommandRefusal, type PaneTmux } from "./pane-tmux.ts";

/** On an archived pane: the id of its record. */
export const ARCHIVED_OPTION = "@tmux_ide_archived";
const PANE_OPTION = "@tmux_ide_pane_id";
const WINDOW_OPTION = "@tmux_ide_window_id";

type Place = NonNullable<ArchiveEntry["place"]>;
type Layout = Place["layouts"][number];

/** No `#{P:…}` here: in tmux 3.7 and 3.8 that changes the order of the list it is used in. */
const ROW = [
  ...["#{session_id}", "#{pane_id}", "#{window_id}", "#{window_layout}"],
  ...["#{?window_zoomed_flag,1,0}", "#{pane_active}", "#{window_linked_sessions}"],
  ...[`#{${PANE_OPTION}}`, `#{${WINDOW_OPTION}}`, `#{${ARCHIVED_OPTION}}`],
].join("\t");

/** As in {@link ROW}. The layout names the panes too, in their order. */
interface WindowState {
  readonly windowId: string;
  readonly layout: string;
  readonly zoomed: boolean;
}

/** True for a window that is as it was read. */
function unchanged({ windowId, layout, zoomed }: WindowState): string {
  // tmux takes `#,` and `#}` for the character itself.
  const literal = layout.replace(/[,}]/gu, "#$&");
  const same = `#{&&:#{==:#{window_layout},${literal}},#{==:#{?window_zoomed_flag,1,0},${zoomed ? 1 : 0}}}`;
  return `#{&&:#{==:#{window_id},${windowId}},${same}}`;
}

const ROW_FIELDS = 10;

interface PaneRow extends WindowState {
  readonly sessionId: string;
  /** tmux's `%5`. */
  readonly runtimeId: string;
  readonly active: boolean;
  /** In how many sessions its window is. Those of one group count as one. */
  readonly sessions: number;
  /** `@tmux_ide_pane_id`, or empty. */
  readonly semanticId: string;
  readonly semanticWindowId: string;
  /** The record it is archived under, or empty. */
  readonly mark: string;
}

export type PaneArchiveRefusal =
  | PaneCommandRefusal
  | "pane-missing"
  /** The pane, its window or a neighbour has no id of ours, or shares it. */
  | "pane-without-id"
  /** It floats over the others. tmux can't put it back like that. */
  | "pane-floating"
  /** A pane floats in this window, and tmux 3.7 doesn't say which while one is zoomed. */
  | "zoomed-with-floating"
  | "already-archived"
  /** The pane is there, without the mark of this record. */
  | "not-archived"
  /** tmux didn't say how the panes are, or not clearly; nothing was asked of it after that. */
  | "unreadable";

/**
 * "refused": tmux did nothing of it. "unknown": tmux may have done it, all or in
 * part, or may still do it. Nothing here asks again; {@link settledArchive} tells
 * later. That is also the answer when a hook closes the pane on the way.
 */
export type PaneArchiveOutcome =
  | { readonly outcome: "done" }
  | { readonly outcome: "refused"; readonly reason: PaneArchiveRefusal; readonly cause?: unknown }
  | { readonly outcome: "unknown"; readonly cause: unknown };

/** A pane as it was read: what its record needs, and what has to be so still. */
export interface ArchivablePane {
  readonly paneId: string;
  readonly place: Place | null;
  readonly sessionName: string;
  readonly sessionId: string;
  readonly runtimeId: string;
  readonly window: WindowState;
  /** False when it is alone in its window, or has only floating panes beside it. */
  readonly moves: boolean;
  /** The neighbour that fills the window, tmux's `%5`. */
  readonly zoomedPaneId: string | null;
}

const refused = (reason: PaneArchiveRefusal, cause?: unknown) =>
  ({ outcome: "refused", reason, ...(cause === undefined ? {} : { cause }) }) as const;

/**
 * Null when a line of a pane can't be read, such as with a tab in an option:
 * without it a window would seem to have fewer panes. Other lines come from
 * hooks. A window that is linked twice in a session is listed twice.
 */
function readRows(output: string): PaneRow[] | null {
  const rows = new Map<string, PaneRow>();
  for (const line of output.split("\n")) {
    if (!/^\$\d+\t%\d+\t/u.test(line)) continue;
    const fields = line.split("\t");
    if (fields.length !== ROW_FIELDS) return null;
    const [sessionId, runtimeId, windowId, layout, zoomed, active, sessions, ...ids] = fields as [
      ...[string, string, string, string, string, string, string],
      ...[string, string, string],
    ];
    const [semanticId, semanticWindowId, mark] = ids;
    rows.set(runtimeId, {
      ...{ sessionId, runtimeId, windowId, layout, semanticId, semanticWindowId, mark },
      ...{ zoomed: zoomed === "1", active: active === "1", sessions: Number(sessions) },
    });
  }
  return [...rows.values()];
}

/**
 * The floating panes that a layout names, as `%5`. tmux 3.8 marks each. 3.7 has
 * them among the others and again at the end in `<…>`, but not while a pane is
 * zoomed. Then only panes that lie over each other give it away: null.
 * `#{pane_floating_flag}` is no help, because a zoom clears it.
 */
function floatingPanes(layout: string): ReadonlySet<string> | null {
  if (layout.startsWith("{"))
    return new Set([...layout.matchAll(/"z":\d+,"I":"(%\d+)"/gu)].map((match) => match[1]!));
  const panes = (text: string) =>
    [...text.matchAll(/(\d+)x(\d+),(-?\d+),(-?\d+),(\d+)(?=[,\]}>]|$)/gu)].map((match) => {
      const [width, height, left, top, id] = match.slice(1).map(Number) as [
        ...[number, number, number, number, number],
      ];
      return { left, top, right: left + width, bottom: top + height, id: `%${id}` };
    });
  const [, floating] = layout.split("<");
  if (floating !== undefined) return new Set(panes(floating).map((pane) => pane.id));
  const overlap = panes(layout).some((a, index, all) =>
    all
      .slice(index + 1)
      .some((b) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom),
  );
  return overlap ? null : new Set();
}

const samePanes = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((pane) => b.includes(pane));

/**
 * The arrangements to keep for a pane that is archived now, oldest first. Those
 * of panes that were archived from this window before it are kept with it as
 * well: when they come back first, their records are gone, and the arrangement
 * with all of them would be lost.
 */
function layoutsFor(
  paneId: string,
  windowId: string,
  present: readonly string[],
  current: Layout | null,
  entries: readonly ArchiveEntry[],
): Layout[] {
  const earlier = entries
    .filter(
      ({ state, place, paneId: other }) =>
        place?.windowId === windowId &&
        other !== paneId &&
        (state === "archived" || state === "archiving" || state === "restoring"),
    )
    .sort((a, b) => a.archivedAt - b.archivedAt);
  const alive = [...present, ...earlier.map((entry) => entry.paneId)];
  const kept = [...earlier.flatMap((entry) => entry.place!.layouts), ...(current ? [current] : [])];
  return kept.filter(
    ({ panes }, index) =>
      panes.includes(paneId) &&
      panes.every((pane) => alive.includes(pane)) &&
      !kept.slice(index + 1).some((newer) => samePanes(newer.panes, panes)),
  );
}

/**
 * The commands that put a pane back in its window `home`, whose panes are given
 * in their order. tmux fills a layout by the order of the panes, whichever they
 * are, so the order has to be right before the layout.
 */
function returnCommands(
  pane: PaneRow,
  /** Nothing else is in the window that the pane has now. */
  alone: boolean,
  home: readonly PaneRow[],
  place: Place,
): string[][] {
  const floating = floatingPanes(home[0]!.layout);
  const tiled = home.filter((row) => !floating?.has(row.runtimeId));
  // Its window only holds another archived pane. That one is to stay out of sight.
  if (tiled.length === 1 && tiled[0]!.mark !== "")
    return [["swap-pane", "-d", "-s", pane.runtimeId, "-t", tiled[0]!.runtimeId]];
  // Beside floating panes alone there is no place. And without this pane its
  // window closes: another session that has the window too could end with it.
  if (tiled.length === 0 || (alone && pane.sessions > 1)) return [];
  const newestFirst = [...place.layouts].reverse();
  const order = home.map((row) => row.semanticId);
  const runtimeIds = new Map([...home, pane].map((row) => [row.semanticId, row.runtimeId]));
  const isThere = (id: string) => tiled.some((row) => row.semanticId === id);
  const neighbour = newestFirst
    .map(({ panes }) => {
      const at = panes.indexOf(pane.semanticId);
      const before = panes.slice(0, at).filter(isThere).at(-1);
      const after = panes.slice(at + 1).find(isThere);
      return before ? { id: before, first: false } : after ? { id: after, first: true } : null;
    })
    // Without any old neighbour it comes last.
    .find((found) => found !== null) ?? { id: tiled.at(-1)!.semanticId, first: false };
  const at = order.indexOf(neighbour.id);
  const neighbourPaneId = home[at]!.runtimeId;
  // Always after it: with `-b`, tmux 3.7 gives the pane the place before its
  // neighbour on the screen, but not in the order.
  const commands = [["join-pane", "-d", "-s", pane.runtimeId, "-t", neighbourPaneId]];
  order.splice(at + 1, 0, pane.semanticId);
  // tmux 3.7 refuses its own layouts with a floating pane.
  const saved = newestFirst.find(
    ({ panes, layout }) => samePanes(panes, order) && !layout.includes("<"),
  );
  const beside = [...order];
  if (neighbour.first) beside.splice(at, 2, pane.semanticId, neighbour.id);
  (saved?.panes ?? beside).forEach((wanted, index) => {
    const present = order[index]!;
    if (present === wanted) return;
    const wantedPaneId = runtimeIds.get(wanted)!;
    const presentPaneId = runtimeIds.get(present)!;
    commands.push(["swap-pane", "-d", "-s", wantedPaneId, "-t", presentPaneId]);
    order[order.indexOf(wanted)] = present;
    order[index] = wanted;
  });
  if (saved) commands.push(["select-layout", "-t", home[0]!.windowId, saved.layout]);
  // tmux ends a zoom when a pane comes in. The one of now counts, except that a
  // single pane can't be zoomed, and the pane itself was away.
  const now = home.find((row) => row.zoomed && row.active)?.semanticId;
  const then = saved?.zoomed;
  const zoomed = now ?? (then === pane.semanticId || home.length === 1 ? then : null);
  if (zoomed) {
    const zoomedPaneId = runtimeIds.get(zoomed)!;
    commands.push(["resize-pane", "-Z", "-t", zoomedPaneId]);
  }
  return commands;
}

/** Panes as a tmux server listed them. */
export interface PaneMarks {
  readonly server: ArchiveEntry["server"];
  /** All panes of the server, and read after the request that is in doubt. */
  readonly complete: boolean;
  readonly panes: readonly { readonly paneId: string; readonly mark: string }[];
}

/**
 * What became of an archive or a restore whose outcome was unknown. Only a
 * complete list of the server that the record names can tell.
 */
export function settledArchive(
  entry: Pick<ArchiveEntry, "id" | "paneId" | "server">,
  { server, complete, panes }: PaneMarks,
): "archived" | "not-archived" | "gone" | "not-known" {
  const { socketPath, pid, startTime } = entry.server;
  const same =
    server.socketPath === socketPath && server.pid === pid && server.startTime === startTime;
  if (!same || !complete) return "not-known";
  const found = panes.filter((pane) => pane.paneId === entry.paneId);
  if (found.some((pane) => pane.mark === entry.id)) return "archived";
  return found.length > 0 ? "not-archived" : "gone";
}

export interface PaneArchive {
  /**
   * Reads a pane that is to be archived. Its place belongs in the record before
   * {@link archive}. `entries` is the archive as it is.
   */
  find(
    pane: { readonly sessionName: string; readonly paneId: string },
    entries: readonly ArchiveEntry[],
    signal?: AbortSignal,
  ): Promise<ArchivablePane | Extract<PaneArchiveOutcome, { outcome: "refused" }>>;
  archive(pane: ArchivablePane, id: string, signal?: AbortSignal): Promise<PaneArchiveOutcome>;
  /** `sessionName` is the name that the session has now. */
  restore(
    entry: Pick<ArchiveEntry, "id" | "paneId" | "place">,
    sessionName: string,
    signal?: AbortSignal,
  ): Promise<PaneArchiveOutcome>;
}

export function createPaneArchive(tmux: Pick<PaneTmux, "listPanes" | "run">): PaneArchive {
  const read = async (sessionName: string, paneId: string, signal?: AbortSignal) => {
    let rows: PaneRow[] | null;
    try {
      rows = readRows(await tmux.listPanes(sessionName, ROW, signal));
    } catch (cause) {
      return refused(cause instanceof PaneCommandRefused ? cause.reason : "unreadable", cause);
    }
    if (!rows) return refused("unreadable");
    const [pane, ...others] = rows.filter((row) => row.semanticId === paneId);
    if (!pane) return refused("pane-missing");
    return others.length > 0 ? refused("pane-without-id") : { pane, rows };
  };

  const send = async (
    pane: { readonly paneId: string; readonly runtimeId: string; readonly sessionName: string },
    /** The mark before and after. */
    [before, after]: readonly [string, string],
    require: readonly string[],
    commands: readonly (readonly string[])[],
    signal?: AbortSignal,
  ): Promise<PaneArchiveOutcome> => {
    const { paneId, runtimeId, sessionName } = pane;
    const own = { paneId: runtimeId, sessionName, ordered: false, signal };
    const mark = ["set-option", after ? "-p" : "-pu", "-t", runtimeId, ARCHIVED_OPTION];
    try {
      await tmux.run({
        ...own,
        // "can't find pane" can also come after the mark: a hook closed it.
        removesPane: true,
        require: [
          `#{==:#{${PANE_OPTION}},${paneId}}`,
          `#{==:#{${ARCHIVED_OPTION}},${before}}`,
          ...require,
        ],
        commands: [[...mark, ...(after ? [after] : [])], ...commands],
      });
      return { outcome: "done" };
    } catch (cause) {
      if (cause instanceof PaneCommandRefused) return refused(cause.reason, cause);
      // tmux answered, so it is done with the commands: one of them failed, or a
      // hook did. Without an answer a question now would only wait as well.
      if (typeof (cause as { code?: unknown } | null)?.code !== "number")
        return { outcome: "unknown", cause };
      const tag = randomUUID();
      const seen = `${tag} #{${PANE_OPTION}} #{${ARCHIVED_OPTION}}`;
      const ask = ["display-message", "-p", "-t", runtimeId, seen];
      const answer = await tmux.run({ ...own, commands: [ask] }).catch(() => "");
      const lines = answer.split("\n");
      if (lines.includes(`${tag} ${paneId} ${after}`)) return { outcome: "done" };
      return { outcome: "unknown", cause };
    }
  };

  return {
    async find({ sessionName, paneId }, entries, signal) {
      const found = await read(sessionName, paneId, signal);
      if ("outcome" in found) return found;
      const { pane, rows } = found;
      if (pane.mark) return refused("already-archived");
      const window = rows.filter((row) => row.windowId === pane.windowId);
      const panes = window.map((row) => row.semanticId);
      const floating = floatingPanes(pane.layout);
      if (!floating) return refused("zoomed-with-floating");
      if (floating.has(pane.runtimeId)) return refused("pane-floating");
      const moves = window.length - floating.size > 1;
      const windowId = pane.semanticWindowId;
      const identified =
        TerminalAttachmentSemanticWindowIdSchemaZ.safeParse(windowId).success &&
        panes.every((id) => TerminalAttachmentSemanticPaneIdSchemaZ.safeParse(id).success) &&
        new Set(panes).size === panes.length;
      if (moves && !identified) return refused("pane-without-id");
      const zoomed = window.find((row) => row.zoomed && row.active) ?? null;
      const current = moves
        ? { layout: pane.layout, panes, zoomed: zoomed?.semanticId ?? null }
        : null;
      const layouts = identified ? layoutsFor(paneId, windowId, panes, current, entries) : [];
      return {
        ...{ paneId, sessionName, sessionId: pane.sessionId, runtimeId: pane.runtimeId, moves },
        window: { windowId: pane.windowId, layout: pane.layout, zoomed: pane.zoomed },
        place: layouts.length > 0 ? { windowId, layouts } : null,
        zoomedPaneId: zoomed && zoomed !== pane ? zoomed.runtimeId : null,
      };
    },

    archive(pane, id, signal) {
      const { runtimeId, sessionId, zoomedPaneId } = pane;
      const commands = pane.moves
        ? [
            // With the session: a linked window is in more than one.
            ["break-pane", "-d", "-s", runtimeId, "-t", `${sessionId}:`],
            // tmux ends the zoom of a window that loses a pane.
            ...(zoomedPaneId ? [["resize-pane", "-Z", "-t", zoomedPaneId]] : []),
          ]
        : [];
      const require = [`#{==:#{session_id},${sessionId}}`, unchanged(pane.window)];
      return send(pane, ["", id], require, commands, signal);
    },

    async restore({ id, paneId, place }, sessionName, signal) {
      const found = await read(sessionName, paneId, signal);
      if ("outcome" in found) return found;
      const { pane, rows } = found;
      if (pane.mark !== id) return refused("not-archived");
      const own = { paneId, runtimeId: pane.runtimeId, sessionName };
      const home = place ? rows.filter((row) => row.semanticWindowId === place.windowId) : [];
      // Its window is gone, or two claim to be it, or the pane never left it.
      const goesBack =
        new Set(home.map((row) => row.windowId)).size === 1 && home[0]!.windowId !== pane.windowId;
      const alone = rows.filter((row) => row.windowId === pane.windowId).length === 1;
      if (!goesBack) return send(own, [id, ""], [], [], signal);
      const require = [
        `#{W:#{?${unchanged(home[0]!)},1,}}`,
        `#{==:#{window_linked_sessions},${pane.sessions}}`,
        `#{${alone ? "==" : "!="}:#{window_panes},1}`,
      ];
      return send(own, [id, ""], require, returnCommands(pane, alone, home, place!), signal);
    },
  };
}
