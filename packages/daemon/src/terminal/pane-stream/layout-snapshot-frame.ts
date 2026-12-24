import {
  PANE_STREAM_MAX_PANES,
  PANE_STREAM_MAX_WINDOWS,
  PaneStreamLayoutSnapshotFrameSchemaZ,
  type PaneStreamLayoutSnapshotV2Frame,
} from "@tmux-ide/contracts";

/** The largest server frame the app takes: `MAX_SERVER_BYTES` in its tmux_stream. */
export const LAYOUT_SNAPSHOT_MAX_BYTES = 1024 * 1024;

/**
 * The most windows a stream's layout may show. A stream of the whole session
 * has at most `PANE_STREAM_MAX_PANES` panes, so never more windows; a client
 * of one accepts no more. A stream of one window (#806) lists every window of
 * a session of any size, and every client that asks for one takes 256.
 */
export function maxLayoutWindows(semanticWindowId: string | null): number {
  return semanticWindowId === null ? PANE_STREAM_MAX_PANES : PANE_STREAM_MAX_WINDOWS;
}

/**
 * The layout frame to send, or null when the layout is not valid. Browser
 * icons are up to 2 KiB for each pane and optional, so they are left out when
 * the frame would otherwise be too large. Windows and names always stay.
 */
export function layoutSnapshotFrame(facts: {
  readonly topologyEpoch: unknown;
  readonly layouts: unknown;
  readonly windowLinks: unknown;
}): PaneStreamLayoutSnapshotV2Frame | null {
  const parsed = PaneStreamLayoutSnapshotFrameSchemaZ.safeParse({
    type: "layout-snapshot",
    topologyEpoch: facts.topologyEpoch,
    layouts: facts.layouts,
    windowLinks: facts.windowLinks,
  });
  if (!parsed.success) return null;
  const frame = parsed.data;
  const hasIcon = frame.layouts.some((layout) => layout.panes.some((pane) => pane.browserIcon));
  if (!hasIcon || Buffer.byteLength(JSON.stringify(frame)) <= LAYOUT_SNAPSHOT_MAX_BYTES)
    return frame;
  return {
    ...frame,
    layouts: frame.layouts.map((layout) => ({
      ...layout,
      panes: layout.panes.map((pane) => (pane.browserIcon ? { ...pane, browserIcon: null } : pane)),
    })),
  };
}
