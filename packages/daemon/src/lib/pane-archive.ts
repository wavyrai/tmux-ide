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
  ...["#{?window_zoomed_flag,1,0}", "#{pane_active}"],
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

interface PaneRow extends WindowState {
  readonly sessionId: string;
  /** tmux's `%5`. */
  readonly runtimeId: string;
  readonly active: boolean;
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
  | "already-archived"
  /** The pane is there, without the mark of this record. */
  | "not-archived"
  /** tmux didn't say how the panes are; nothing was asked of it after that. */
  | "unreadable";

/**
 * "refused": certainly nothing changed. "unknown": tmux may have done it, or may
 * still do it. Nothing here asks again; {@link settledArchive} tells later.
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
  /** False when it is alone in its window. */
  readonly moves: boolean;
  /** The neighbour that fills the window, tmux's `%5`. */
  readonly zoomedPaneId: string | null;
}

const refused = (reason: PaneArchiveRefusal, cause?: unknown) =>
  ({ outcome: "refused", reason, ...(cause === undefined ? {} : { cause }) }) as const;

/** A window that is linked twice in a session is listed twice. */
function readRows(output: string): PaneRow[] {
  const rows = new Map<string, PaneRow>();
  for (const line of output.split("\n")) {
    const fields = line.split("\t");
    if (fields.length !== 9) continue;
    const [sessionId, runtimeId, windowId, layout, zoomed, active, ...ids] = fields as [
      ...[string, string, string, string, string, string],
      ...[string, string, string],
    ];
    const [semanticId, semanticWindowId, mark] = ids;
    rows.set(runtimeId, {
      ...{ sessionId, runtimeId, windowId, layout, semanticId, semanticWindowId, mark },
      ...{ zoomed: zoomed === "1", active: active === "1" },
    });
  }
  return [...rows.values()];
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
function returnCommands(pane: PaneRow, home: readonly PaneRow[], place: Place): string[][] {
  // Its window only holds another archived pane. That one is to stay out of sight.
  if (home.length === 1 && home[0]!.mark !== "")
    return [["swap-pane", "-d", "-s", pane.runtimeId, "-t", home[0]!.runtimeId]];
  const newestFirst = [...place.layouts].reverse();
  const order = home.map((row) => row.semanticId);
  const runtimeIds = new Map([...home, pane].map((row) => [row.semanticId, row.runtimeId]));
  const neighbour = newestFirst
    .map(({ panes }) => {
      const at = panes.indexOf(pane.semanticId);
      const isThere = (id: string) => order.includes(id);
      const before = panes.slice(0, at).filter(isThere).at(-1);
      const after = panes.slice(at + 1).find(isThere);
      return before ? { id: before, first: false } : after ? { id: after, first: true } : null;
    })
    // Without any old neighbour it comes last.
    .find((found) => found !== null) ?? { id: order.at(-1)!, first: false };
  const at = order.indexOf(neighbour.id);
  const neighbourPaneId = home[at]!.runtimeId;
  // Always after it: with `-b`, tmux 3.7 gives the pane the place before its
  // neighbour on the screen, but not in the order.
  const commands = [["join-pane", "-d", "-s", pane.runtimeId, "-t", neighbourPaneId]];
  order.splice(at + 1, 0, pane.semanticId);
  const saved = newestFirst.find(({ panes }) => samePanes(panes, order));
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
  if (!saved) return commands;
  commands.push(["select-layout", "-t", home[0]!.windowId, saved.layout]);
  if (saved.zoomed !== null) {
    const zoomedPaneId = runtimeIds.get(saved.zoomed)!;
    commands.push(["resize-pane", "-Z", "-t", zoomedPaneId]);
  }
  return commands;
}

/**
 * What became of an archive or a restore whose outcome was unknown. `panes` is a
 * complete list of the server that the record names, read after the request.
 */
export function settledArchive(
  entry: Pick<ArchiveEntry, "id" | "paneId">,
  panes: readonly { readonly paneId: string; readonly mark: string }[],
): "archived" | "not-archived" | "gone" {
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
    let rows: PaneRow[];
    try {
      rows = readRows(await tmux.listPanes(sessionName, ROW, signal));
    } catch (cause) {
      return refused(cause instanceof PaneCommandRefused ? cause.reason : "unreadable", cause);
    }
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
      const moves = window.length > 1;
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
      const home = place ? rows.filter((row) => row.semanticWindowId === place.windowId) : [];
      // Its window is gone, or two claim to be it, or the pane never left it.
      const goesBack =
        new Set(home.map((row) => row.windowId)).size === 1 && home[0]!.windowId !== pane.windowId;
      return send(
        { paneId, runtimeId: pane.runtimeId, sessionName },
        [id, ""],
        goesBack ? [`#{W:#{?${unchanged(home[0]!)},1,}}`] : [],
        goesBack ? returnCommands(pane, home, place!) : [],
        signal,
      );
    },
  };
}
