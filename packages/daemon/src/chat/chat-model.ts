import type { ChatItem, ChatLoggedEvent, ChatTitle } from "@tmux-ide/contracts";

/**
 * Our chat model: what viewers see. It is ours, not ACP's; the reducer folds
 * ACP traffic into it. The shapes live in `@tmux-ide/contracts` (`chat.ts`),
 * the wire contract the chat lane serves (#892).
 */

export type {
  ChatId,
  ChatItem,
  ChatItemId,
  ChatItemType,
  ChatLiveEvent,
  ChatLoggedEvent,
  ChatPhase,
  ChatSavingProblem,
  ChatSnapshot,
  ChatStatus,
  ChatTitle,
  PermissionKey,
  PermissionOption,
  PermissionState,
  ViewerId,
  ChatHarness as HarnessId,
  ChatToolDiff as ToolDiff,
} from "@tmux-ide/contracts";

/** The item fields a change carries; the log stamps id, revision and seq. */
export type ChatItemBody = ChatItem extends infer Item
  ? Item extends ChatItem
    ? Omit<Item, "id" | "revision" | "seq" | "turn">
    : never
  : never;

export const DEFAULT_TITLE: ChatTitle = { text: "New chat", source: "default" };

/** The title an untitled chat takes from its first message: its first non-empty line. */
export function titleFromMessage(text: string): string {
  const line = text
    .split("\n")
    .map((part) => part.trim())
    .find((part) => part.length > 0);
  if (line === undefined) return DEFAULT_TITLE.text;
  return line.length > 80 ? `${line.slice(0, 79)}…` : line;
}

/** Applies one logged event to an item list; the reducer and the disk loader share it. */
export function applyLoggedEvent(items: ChatItem[], event: ChatLoggedEvent): void {
  if (event.type === "item.upsert") {
    const index = items.findIndex((item) => item.id === event.item.id);
    if (index >= 0) items[index] = event.item;
    else items.push(event.item);
    return;
  }
  if (event.type === "item.append") {
    const index = items.findIndex((item) => item.id === event.id);
    const item = items[index];
    if (item === undefined || (item.type !== "agent_text" && item.type !== "thought")) return;
    items[index] = {
      ...item,
      text: item.text + event.text,
      revision: event.revision,
      seq: event.seq,
    };
  }
}
