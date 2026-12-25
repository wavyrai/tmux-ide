import {
  TERMINAL_RUNTIME_INVENTORY_MAX_PANES,
  TERMINAL_RUNTIME_INVENTORY_RESOURCE_VERSION,
  TerminalRuntimeInventoryProjectionV1SchemaZ,
  TerminalRuntimeInventoryProjectionV2SchemaZ,
  type TerminalRuntimeInventoryProjectionV1,
  type TerminalRuntimeInventoryProjectionV2,
  type TerminalRuntimeInventoryResourceV1,
  type DaemonInstanceIdentity,
} from "@tmux-ide/contracts";

import type { NativeTerminalRuntimeSessionSnapshot } from "../../terminal/attachments/native-runtime.ts";
import { paneIdentities, projectApplicationShellResource } from "./application-shell.ts";

/**
 * #882: floating panes (tmux 3.7+) are listed by the catalog but have no cell
 * in the tiled layout a client attaches to. Until floats are drawn, the
 * attachable inventory leaves them out, so a session holding one still opens.
 */
function floatingPaneIds(session: NativeTerminalRuntimeSessionSnapshot): ReadonlySet<string> {
  return new Set(
    session.panes.flatMap((pane) =>
      pane.floating === true && pane.semanticPaneId !== null ? [pane.semanticPaneId] : [],
    ),
  );
}

/** A session with more panes than an inventory lists. */
export class TooManyPanesError extends Error {
  readonly limit = TERMINAL_RUNTIME_INVENTORY_MAX_PANES;
  constructor(readonly count: number) {
    super(`the session has ${count} panes, the limit is ${TERMINAL_RUNTIME_INVENTORY_MAX_PANES}`);
    this.name = "TooManyPanesError";
  }
}

/**
 * Why a session is answered with an empty list of panes, on that 200 answer.
 * Apps up to 2.9.32 stop on an empty list, but ask again after any error
 * status, and refuse a field they do not know. A header is the one place that
 * tells a newer app the reason and changes nothing for them.
 */
export const REFUSAL_HEADER = "x-tmux-ide-refusal";
/**
 * The session shares a window with another session. Two viewers of one window
 * would size it against each other, so neither can be attached until a person
 * ends the sharing.
 */
export type OpenRefusal = "shares-windows";
export const refusalHeaders = (refusal: OpenRefusal | null): Record<string, string> =>
  refusal ? { [REFUSAL_HEADER]: refusal } : {};

/** A session that has panes, none of which can be attached now. */
export class PanesUnavailableError extends Error {
  constructor(
    readonly count: number,
    readonly reason: string,
  ) {
    super(`none of the session's ${count} panes can be attached: ${reason}`);
    this.name = "PanesUnavailableError";
  }
}

/**
 * Refuses a session whose inventory would mislead a client that wants to open
 * it: too many panes to list, or panes of which none is available, which an
 * empty list would show as a session without panes. Floating panes are not
 * listed (#882), so they do not count.
 *
 * Returns the reason for a session that is to be answered with its empty list
 * after all, and null for one that opens.
 */
export function assertOpenable(session: NativeTerminalRuntimeSessionSnapshot): OpenRefusal | null {
  const tiled = session.panes.filter((pane) => pane.floating !== true).length;
  if (tiled > TERMINAL_RUNTIME_INVENTORY_MAX_PANES) throw new TooManyPanesError(tiled);
  if (tiled === 0) return null;
  const reasons = paneIdentities(session).flatMap(({ attachability }, index) =>
    session.panes[index]!.floating === true
      ? []
      : [attachability.status === "available" ? null : attachability.reason],
  );
  if (reasons.includes(null)) return null;
  if (session.refusal === "shares-windows") return session.refusal;
  throw new PanesUnavailableError(tiled, session.refusal ?? reasons[0]!);
}

/** Pure, wire-safe agent-free topology projection. */
export function projectTerminalRuntimeInventory(
  session: NativeTerminalRuntimeSessionSnapshot,
  resourceRevision: number,
): TerminalRuntimeInventoryProjectionV1 {
  const shell = projectApplicationShellResource(session);
  const floating = floatingPaneIds(session);
  return TerminalRuntimeInventoryProjectionV1SchemaZ.parse({
    workspaceName: session.workspaceName,
    workspaceId: shell.workspace.id,
    sessionId: shell.workspace.session.id,
    resourceRevision,
    semanticPaneIds: [
      ...new Set(
        shell.terminalInventory.resources.flatMap((resource) =>
          resource.attachability.status === "available" &&
          !floating.has(resource.attachability.semanticPaneId)
            ? [resource.attachability.semanticPaneId]
            : [],
        ),
      ),
    ].sort(),
  });
}

/**
 * #806: version 1 plus each window and its panes, in tmux order. A window is
 * named only when it has a verified window stamp and every pane in it is
 * available, so its pane set is one a window-scoped issue can accept.
 */
export function projectTerminalRuntimeInventoryV2(
  session: NativeTerminalRuntimeSessionSnapshot,
  resourceRevision: number,
): TerminalRuntimeInventoryProjectionV2 {
  const identities = paneIdentities(session);
  const windows = new Map<
    string,
    { semanticWindowId: string | null; active: boolean; panes: string[]; complete: boolean }
  >();
  session.panes.forEach((pane, index) => {
    if (pane.windowId === undefined) return;
    const stamp = pane.windowStamp ?? null;
    const entry = windows.get(pane.windowId) ?? {
      semanticWindowId: stamp,
      active: false,
      panes: [] as string[],
      complete: true,
    };
    windows.set(pane.windowId, entry);
    if (pane.active) entry.active = true;
    // #882: a floating pane is not part of its window's tiled pane set, but an
    // active float (a modal pane takes the focus) still marks its window active.
    if (pane.floating === true) return;
    const attachability = identities[index]!.attachability;
    if (attachability.status === "available") entry.panes.push(attachability.semanticPaneId);
    else entry.complete = false;
  });
  return TerminalRuntimeInventoryProjectionV2SchemaZ.parse({
    ...projectTerminalRuntimeInventory(session, resourceRevision),
    windows: [...windows.values()].flatMap((window) =>
      window.complete && window.semanticWindowId !== null && window.panes.length > 0
        ? [
            {
              semanticWindowId: window.semanticWindowId,
              active: window.active,
              semanticPaneIds: [...window.panes].sort(),
            },
          ]
        : [],
    ),
  });
}

export function terminalRuntimeInventoryEnvelope(
  daemon: DaemonInstanceIdentity,
  session: NativeTerminalRuntimeSessionSnapshot,
  resourceRevision: number,
): TerminalRuntimeInventoryResourceV1 {
  return {
    version: TERMINAL_RUNTIME_INVENTORY_RESOURCE_VERSION,
    daemon,
    resource: projectTerminalRuntimeInventory(session, resourceRevision),
  };
}
