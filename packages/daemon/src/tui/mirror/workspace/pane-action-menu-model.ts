/** One pane-action vocabulary for labels, accelerators and runtime dispatch. */
export type PaneMenuActionId =
  | "zoom-pane"
  | "select-text"
  | "rename-pane"
  | "split-right"
  | "split-down"
  | "new-chat"
  | "close-pane";

export const PANE_ACTION_MENU_ITEMS = Object.freeze([
  { id: "select-text", label: "Select text…", shortcut: "", key: null },
  { id: "rename-pane", label: "Rename pane…", shortcut: "R", key: "r" },
  { id: "split-right", label: "Split pane right", shortcut: "→", key: "right" },
  { id: "split-down", label: "Split pane down", shortcut: "D", key: "d" },
  { id: "new-chat", label: "New chat", shortcut: "N", key: "n" },
  { id: "zoom-pane", label: "Zoom / unzoom pane", shortcut: "Z", key: "z" },
  { id: "close-pane", label: "Close pane…", shortcut: "X", key: "x" },
] satisfies readonly {
  id: PaneMenuActionId;
  label: string;
  shortcut: string;
  key: string | null;
}[]);

export type PaneMenuKeyHandler = (
  name: string,
  event?: {
    readonly ctrl?: boolean;
    readonly meta?: boolean;
    readonly shift?: boolean;
    readonly eventType?: string;
    readonly repeated?: boolean;
  },
) => boolean;

/**
 * The palette command a pane-menu action runs: the split items open the
 * new-pane list for that direction, and New chat opens a chat to the right.
 */
export function paneMenuPaletteCommand<Id extends Exclude<PaneMenuActionId, "select-text">>(
  id: Id,
):
  | Exclude<Id, "split-right" | "split-down" | "new-chat">
  | "new-pane-right"
  | "new-pane-down"
  | { readonly kind: "new-pane"; readonly pane: "chat"; readonly direction: "right" } {
  if (id === "split-right") return "new-pane-right";
  if (id === "split-down") return "new-pane-down";
  if (id === "new-chat") return { kind: "new-pane", pane: "chat", direction: "right" };
  return id as Exclude<Id, "split-right" | "split-down" | "new-chat">;
}
