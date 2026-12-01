import { z } from "zod";

/**
 * `workspace.chat.create` (#893): start an agent chat in a new tmux pane next
 * to `target.pane`. The daemon owns the chat; the pane runs the placeholder
 * `tmux-ide chat <chatId>` and carries `@tmux_ide_chat`.
 */

export const WORKSPACE_CHAT_CREATE_COMMAND_ID = "workspace.chat.create" as const;

export const ChatHarnessIdSchemaZ = z.enum(["claude-code", "custom"]);

export const WorkspaceChatCreateArgumentsSchemaZ = z
  .object({
    /** The pane the chat opens beside (or, for `window`, in whose session). */
    target: z.object({ pane: z.string().regex(/^%\d{1,9}$/u) }).strict(),
    harness: ChatHarnessIdSchemaZ,
    placement: z.enum(["right", "down", "window"]).default("right"),
  })
  .strict();

export type WorkspaceChatCreateArguments = z.infer<typeof WorkspaceChatCreateArgumentsSchemaZ>;

export const WorkspaceChatCreateResultSchemaZ = z
  .object({
    chatId: z.string().regex(/^chat_[A-Za-z0-9_-]{12}$/u),
    pane: z.string().regex(/^%\d+$/u),
    session: z.string().regex(/^\$\d+$/u),
    window: z.string().regex(/^@\d+$/u),
  })
  .strict();

export type WorkspaceChatCreateResult = z.infer<typeof WorkspaceChatCreateResultSchemaZ>;
