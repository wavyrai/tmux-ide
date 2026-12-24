import { readFileSync } from "node:fs";
import { PaneStreamServerFrameSchemaZ } from "@tmux-ide/contracts";
import { describe, expect, it } from "vitest";
import {
  LAYOUT_SNAPSHOT_MAX_BYTES,
  layoutSnapshotFrame,
  maxLayoutWindows,
} from "./layout-snapshot-frame.ts";

const bytes = (frame: unknown) => Buffer.byteLength(JSON.stringify(frame));

/** `count` windows of one pane each. */
function facts(count: number, name: string, icon: string | null) {
  const layouts = Array.from({ length: count }, (_, i) => ({
    type: "layout" as const,
    semanticWindowId: `window.promoted.${String(i).padStart(32, "0")}`,
    windowName: name,
    currentWindow: i === 0,
    cols: 200,
    rows: 50,
    zoomed: false,
    paneBorderStatus: "off" as const,
    panes: [
      {
        pane: `pane.promoted.${String(i).padStart(32, "0")}`,
        displayName: name,
        browserIcon: icon,
        left: 0,
        top: 0,
        width: 200,
        height: 50,
        active: true,
      },
    ],
  }));
  const links = layouts.map((layout, displayIndex) => ({
    linkId: `window-link.${String(displayIndex).padStart(32, "0")}`,
    semanticWindowId: layout.semanticWindowId,
    displayIndex,
  }));
  return {
    topologyEpoch: 1,
    layouts,
    windowLinks: {
      liveSessionId: `live-session.${"a".repeat(20)}`,
      linkRevision: 1,
      activeLinkId: links[0]!.linkId,
      links,
    },
  };
}
const ICON = "ab".repeat(1024);
/** A name has at most 256 characters; a control character is six bytes in JSON. */
const WIDEST = "\u001b".repeat(256);

describe("the layout snapshot frame", () => {
  it("lists 256 windows, not 257", () => {
    expect(layoutSnapshotFrame(facts(256, "w", null))?.layouts).toHaveLength(256);
    expect(layoutSnapshotFrame(facts(257, "w", null))).toBeNull();
  });

  it("keeps the pane limit for a stream of the whole session", () => {
    expect(maxLayoutWindows(null)).toBe(24);
    expect(maxLayoutWindows("window.a")).toBe(256);
  });

  it("keeps icons while the frame fits, up to the last byte", () => {
    expect(layoutSnapshotFrame(facts(256, "w", ICON))?.layouts[255]!.panes[0]!.browserIcon).toBe(
      ICON,
    );
    // Names shrink by six bytes a character; the epoch's digits fill the rest.
    const at = (extra: number) => {
      const input = facts(256, WIDEST, ICON);
      let over = bytes({ type: "layout-snapshot", ...input }) - LAYOUT_SNAPSHOT_MAX_BYTES - extra;
      for (const layout of input.layouts) {
        const cut = Math.min(255, Math.max(0, Math.ceil(over / 6)));
        layout.windowName = WIDEST.slice(cut);
        over -= cut * 6;
      }
      input.topologyEpoch = 10 ** -over;
      expect(bytes({ type: "layout-snapshot", ...input })).toBe(LAYOUT_SNAPSHOT_MAX_BYTES + extra);
      return layoutSnapshotFrame(input)!;
    };
    expect(at(0).layouts[0]!.panes[0]!.browserIcon).toBe(ICON);
    expect(at(1).layouts[0]!.panes[0]!.browserIcon).toBeNull();
  });

  it("drops only the icons of the largest session, never a window or a name", () => {
    const input = facts(256, WIDEST, ICON);
    expect(bytes({ type: "layout-snapshot", ...input })).toBeGreaterThan(LAYOUT_SNAPSHOT_MAX_BYTES);
    const frame = layoutSnapshotFrame(input);
    if (!frame) throw new Error("the frame is not valid");
    expect(bytes(frame)).toBeLessThanOrEqual(LAYOUT_SNAPSHOT_MAX_BYTES);
    expect(frame.layouts).toHaveLength(256);
    for (const { windowName, panes } of frame.layouts)
      expect([windowName, panes[0]!.displayName, panes[0]!.browserIcon]).toEqual([
        WIDEST,
        WIDEST,
        null,
      ]);
    expect(PaneStreamServerFrameSchemaZ.safeParse(frame).success).toBe(true);
  });

  it("uses the app's own limits", () => {
    const app = new URL(
      "../../../../../apps/tmux-gpui/upstream/crates/herdr-client/src/",
      import.meta.url,
    );
    expect(readFileSync(new URL("tmux_stream/mod.rs", app), "utf8")).toContain(
      "pub const MAX_SERVER_BYTES: usize = 1024 * 1024;",
    );
    expect(readFileSync(new URL("tmux_topology/wire.rs", app), "utf8")).toContain(
      "pub(super) const MAX_WINDOWS: usize = 256;",
    );
  });
});
