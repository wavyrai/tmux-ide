import {
  ChatPaneBadgeSchemaZ,
  type ChatHarness,
  type ChatId,
  type ChatPaneBadge,
} from "@tmux-ide/contracts";
import { processAlive } from "./browser-icon.ts";

/** The longest `@tmux_ide_chat` value read; a real one is under 200 characters. */
export const CHAT_OPTION_MAX_LENGTH = 1024;

/**
 * The `@tmux_ide_chat` value for a chat pane whose own process is `pid`:
 * `{"version":1,"pid":N,"chatId":"chat_…","harness":"claude-code"|"custom"}`.
 */
export function formatChatOption(option: {
  pid: number;
  chatId: ChatId;
  harness: ChatHarness;
}): string {
  return JSON.stringify({
    version: 1,
    pid: option.pid,
    chatId: option.chatId,
    harness: option.harness,
  });
}

/**
 * The daemon's own record of the chat panes it made (#892 review, PM
 * decision 1 Dec 2026): chat id → the pid of the placeholder it started in
 * that pane. S3's chat runtime binds a pane when it creates or respawns it and
 * unbinds it when the chat closes. A badge counts only for a binding here, so
 * a pane that stamps the option on itself is not a chat pane.
 */
const chatPaneBindings = new Map<ChatId, number>();

export function bindChatPane(chatId: ChatId, pid: number): void {
  chatPaneBindings.set(chatId, pid);
}

/** Forgets the binding; with `pid`, only while the chat is still bound to that pid. */
export function unbindChatPane(chatId: ChatId, pid?: number): void {
  if (pid === undefined || chatPaneBindings.get(chatId) === pid) chatPaneBindings.delete(chatId);
}

/** True only when this daemon started `panePid` as the placeholder of `chatId`. */
export function isBoundChatPane(chatId: ChatId, panePid: number): boolean {
  return chatPaneBindings.get(chatId) === panePid;
}

/**
 * Parse `@tmux_ide_chat` into the pane's chat badge. The pane is a chat pane
 * only while all of these hold:
 * - the option names the pane's own process (`panePid` is its `#{pane_pid}`);
 *   `tmux-ide chat <id>` runs with tmux's direct exec, so the placeholder is
 *   the pane's process and records exactly that pid;
 * - this daemon bound that chat to that pid when it made the pane
 *   (`isBound`), so a shell that stamps its own pid gets no badge, and a pid
 *   reused while a dead pane stays open does not match a later binding;
 * - the process is alive.
 * The badge grants nothing; the chat lane checks the owner token itself.
 */
export function parseChatOption(
  value: string,
  panePid: string,
  alive: (pid: number) => boolean = processAlive,
  isBound: (chatId: ChatId, panePid: number) => boolean = isBoundChatPane,
): ChatPaneBadge | null {
  if (!value || value.length > CHAT_OPTION_MAX_LENGTH) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  if (Object.keys(parsed).sort().join(",") !== "chatId,harness,pid,version") return null;
  const { version, pid, chatId, harness } = parsed as Record<string, unknown>;
  if (version !== 1 || typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0)
    return null;
  if (!/^[1-9][0-9]*$/u.test(panePid) || String(pid) !== panePid) return null;
  const badge = ChatPaneBadgeSchemaZ.safeParse({ chatId, harness });
  if (!badge.success) return null;
  if (!isBound(badge.data.chatId, pid)) return null;
  if (!alive(pid)) return null;
  return badge.data;
}
