/**
 * What is kept of an archived terminal or chat (#1080), on the machine where it
 * runs. While its pane is there, the mark on the pane says that it is archived;
 * the record has what the mark can't hold, and is all there is once the pane is
 * gone.
 *
 * A later version may add fields and entries under the same version number, if
 * this one can leave them alone: it keeps them as they are. Anything that an
 * older version must not write beside needs a higher version number.
 */
import { z } from "zod";
import {
  TerminalAttachmentSemanticPaneIdSchemaZ,
  TerminalAttachmentSemanticWindowIdSchemaZ,
} from "@tmux-ide/contracts";

export const ARCHIVE_VERSION = 1;

const text = z.string().min(1);
const folder = text.startsWith("/");
const time = z.number().int().nonnegative();

/**
 * "archiving", "restoring" and "killing" mean: asked of tmux, and nobody knows
 * yet whether it happened. Only a complete list of the same server settles that.
 */
const state = z.enum(["archiving", "archived", "restoring", "killing", "ended", "killed"]);

/** How a window was arranged. tmux fills a layout in the order of the panes. */
const layout = z.object({
  layout: text,
  panes: z.array(TerminalAttachmentSemanticPaneIdSchemaZ).min(2),
  zoomed: z.boolean(),
});

const entry = z.object({
  id: z.uuid(),
  state,
  archivedAt: time,
  /** When `state` last changed. */
  changedAt: time,
  name: text,
  /** The tmux server; its socket alone could lead to a later one. */
  server: z.object({ socketPath: folder, pid: z.number().int().positive(), startTime: time }),
  /** `@tmux_ide_pane_id`. tmux's own `%5` comes back on the next server. */
  paneId: TerminalAttachmentSemanticPaneIdSchemaZ,
  /** Where the pane's program runs; null when tmux couldn't say. */
  folder: folder.nullable(),
  /** What runs again on Relaunch; null for a plain shell. Never with its environment. */
  command: z
    .object({
      line: text,
      /** False when it may differ from what was typed: then it isn't run by itself. */
      exact: z.boolean(),
    })
    .nullable(),
  /** To make the session again when it is gone. */
  session: z.object({ name: text, folder: folder.nullable() }),
  /** Where the pane was; null when it was alone in its window and didn't move. */
  place: z
    .object({
      windowId: TerminalAttachmentSemanticWindowIdSchemaZ,
      /** Oldest first: with more panes of a window archived, each left another one behind. */
      layouts: z.array(layout).min(1),
    })
    .nullable(),
  /** The agent in a terminal and its conversation, where it is known. */
  agent: z.object({ kind: text, conversation: text.nullable() }).nullable(),
  /** The chat whose pane this is. */
  chat: z.object({ id: text, harness: text }).nullable(),
});

/** An entry as this version knows it, without what a later one added to it. */
export const ArchiveEntrySchema = entry;
export type ArchiveEntry = z.infer<typeof ArchiveEntrySchema>;
export type ArchiveState = ArchiveEntry["state"];

export type ArchiveChange =
  | { readonly type: "add"; readonly entry: ArchiveEntry }
  | {
      readonly type: "update";
      readonly id: string;
      readonly fields: Partial<Omit<ArchiveEntry, "id">>;
    }
  | { readonly type: "remove"; readonly id: string };
