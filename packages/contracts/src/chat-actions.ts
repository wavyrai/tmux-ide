import { z } from "zod";
import { TerminalAttachmentSemanticPaneIdSchemaZ } from "./semantic-identity.ts";
import { WorkspacePaneCreationWorkspaceNameSchemaZ } from "./workspace-pane-creation.ts";

/**
 * `workspace.chat.create` (#893): start an agent chat in a new tmux pane next
 * to `target.pane`. The daemon owns the chat; the pane runs the placeholder
 * `tmux-ide chat <chatId>` and carries `@tmux_ide_chat`.
 */

export const WORKSPACE_CHAT_CREATE_COMMAND_ID = "workspace.chat.create" as const;

export const ChatHarnessIdSchemaZ = z.enum(["claude-code", "custom"]);

export const WorkspaceChatCreateArgumentsSchemaZ = z
  .object({
    /**
     * The pane the chat opens beside (or, for `window`, in whose session):
     * a tmux pane id, or a workspace's semantic pane, as the app and the TUI
     * name panes (#922).
     */
    target: z.union([
      z.object({ pane: z.string().regex(/^%\d{1,9}$/u) }).strict(),
      z
        .object({
          workspaceName: WorkspacePaneCreationWorkspaceNameSchemaZ,
          semanticPaneId: TerminalAttachmentSemanticPaneIdSchemaZ,
        })
        .strict(),
    ]),
    harness: ChatHarnessIdSchemaZ,
    /**
     * Where the chat opens: split right or down of the target, a new window,
     * or `here`, in the target pane itself, whose process it replaces (the
     * app's new-pane picker, #922). `here` takes only a pane idle at a bare
     * shell, with no job in front and no stopped job ("That pane is busy:
     * <program> is running in it."); a fresh pane's shell gets about 3 s to
     * run its startup files. It does not see, and so ends, a running
     * background job (`cmd &`, or `wait` on one), `read` at the prompt, and
     * a loop of builtins in the shell itself, and a shell running a script
     * without job control (`exec bash < script.sh`).
     */
    placement: z.enum(["right", "down", "window", "here"]).default("right"),
  })
  .strict();

export type WorkspaceChatCreateArguments = z.infer<typeof WorkspaceChatCreateArgumentsSchemaZ>;

export const WorkspaceChatCreateResultSchemaZ = z
  .object({
    chatId: z.string().regex(/^chat_[A-Za-z0-9_-]{12}$/u),
    pane: z.string().regex(/^%\d+$/u),
    session: z.string().regex(/^\$\d+$/u),
    window: z.string().regex(/^@\d+$/u),
    /** The chat pane's `@tmux_ide_pane_id`, so a client can focus it (#922). */
    semanticPaneId: TerminalAttachmentSemanticPaneIdSchemaZ,
  })
  .strict();

export type WorkspaceChatCreateResult = z.infer<typeof WorkspaceChatCreateResultSchemaZ>;
