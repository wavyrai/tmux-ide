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
 * Parse `@tmux_ide_chat` into the pane's chat badge. As with the reader
 * option, the pane is a chat pane only while the process that stamped it is
 * alive and is the pane's own process: `panePid` is that pane's
 * `#{pane_pid}`. `tmux-ide chat <id>` runs with tmux's direct exec, so the
 * placeholder is the pane's process and records exactly that pid.
 *
 * The badge says which chat the pane shows and which harness runs it. It is
 * not proof that `tmux-ide chat` set it: any process of the same user that can
 * reach the tmux server can set a pane option. The badge grants nothing; the
 * chat lane checks the owner token itself.
 */
export function parseChatOption(
  value: string,
  panePid: string,
  alive: (pid: number) => boolean = processAlive,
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
  if (!alive(pid)) return null;
  return badge.data;
}
