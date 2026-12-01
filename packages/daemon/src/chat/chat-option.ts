import type { ChatId, HarnessId } from "./chat-model.ts";

/** The pane option that marks a tmux pane as a chat's placeholder pane. */
export const CHAT_PANE_OPTION = "@tmux_ide_chat";

export interface ChatPaneStamp {
  version: 1;
  /** The placeholder process: the pane's own process when it was stamped. */
  pid: number;
  chatId: ChatId;
  harness: HarnessId;
}

const MAX_OPTION_LENGTH = 1024;
const CHAT_ID = /^chat_[A-Za-z0-9_-]{12}$/u;
const HARNESSES: readonly HarnessId[] = ["claude-code", "custom"];

export function formatChatOption(stamp: ChatPaneStamp): string {
  return JSON.stringify({
    version: stamp.version,
    pid: stamp.pid,
    chatId: stamp.chatId,
    harness: stamp.harness,
  });
}

/**
 * Parse the structure of `@tmux_ide_chat`:
 * `{"version":1,"pid":N,"chatId":"chat_…","harness":"claude-code"}`. This
 * checks the shape only, not that the pid is the pane's live process; use
 * {@link chatOption} for anything shown to a user.
 */
export function parseChatStamp(value: string): ChatPaneStamp | null {
  if (!value || value.length > MAX_OPTION_LENGTH) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  if (Object.keys(record).sort().join(",") !== "chatId,harness,pid,version") return null;
  const { version, pid, chatId, harness } = record;
  if (version !== 1 || typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0)
    return null;
  if (typeof chatId !== "string" || !CHAT_ID.test(chatId)) return null;
  const knownHarness = HARNESSES.find((known) => known === harness);
  if (knownHarness === undefined) return null;
  return { version: 1, pid, chatId: chatId as ChatId, harness: knownHarness };
}

/**
 * Parse `@tmux_ide_chat` and tie it to the pane's live process. A chat badge
 * exists only while the process that the stamp names is alive, and only on
 * the pane whose own process it is: `panePid` is that pane's `#{pane_pid}`.
 * The daemon starts the placeholder with tmux's direct exec (no shell), so
 * the pane's process is the placeholder itself, and the daemon stamps the
 * option again with the new pid after each respawn. Equality rather than "a
 * descendant of" needs no process-tree walk.
 *
 * What the tie rules out: a stamp left behind by a placeholder that has
 * exited (a dead pane kept by `remain-on-exit`, before the daemon respawns
 * it), a stamp copied onto another pane, and a later process that happens to
 * reuse the old pid. What it does not: the stamp is not proof that the
 * daemon set it. Any process that can talk to the tmux server can read a
 * pane's pid and stamp that pane, and in a shell pane the shell can stamp its
 * own pid. That is the same user; the badge grants no access to the chat,
 * which the daemon serves only through its own authenticated lanes.
 */
export function chatOption(
  value: string,
  panePid: string,
  alive = processAlive,
): ChatPaneStamp | null {
  const stamp = parseChatStamp(value);
  if (stamp === null) return null;
  if (!/^[1-9][0-9]*$/u.test(panePid) || String(stamp.pid) !== panePid) return null;
  if (!alive(stamp.pid)) return null;
  return stamp;
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    // Including EPERM: a pid now owned by another user is not our placeholder.
    return false;
  }
}
