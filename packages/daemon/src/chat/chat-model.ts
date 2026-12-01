import type {
  PermissionOptionKind,
  PlanEntry,
  StopReason,
  ToolKind,
  ToolStatus,
} from "./acp-schema.js";
import type { LoginReport } from "./claude-login.js";

/**
 * Our chat model: what viewers see. It is ours, not ACP's; the reducer folds
 * ACP traffic into it. S2 moves these shapes into `@tmux-ide/contracts` as the
 * wire contract.
 */

export type ChatId = string & { readonly __brand: "ChatId" };
export type ChatItemId = string & { readonly __brand: "ChatItemId" };
export type PermissionKey = string & { readonly __brand: "PermissionKey" };
export type ViewerId = string;

export type HarnessId = "claude-code" | "custom";

export interface ToolDiff {
  readonly path: string;
  readonly oldText: string | null;
  readonly newText: string;
}

export interface PermissionOption {
  readonly optionId: string;
  readonly name: string;
  readonly kind: PermissionOptionKind;
}

export type PermissionState =
  | { readonly status: "pending" }
  | { readonly status: "answered"; readonly optionId: string; readonly by: ViewerId }
  | { readonly status: "cancelled" }
  | { readonly status: "agent_gone" };

interface ItemBase {
  readonly id: ChatItemId;
  /** Bumped on every change to the item. */
  readonly revision: number;
  /** The event `seq` of the item's last change. */
  readonly seq: number;
  readonly turn: number;
}

export type ChatItem =
  | (ItemBase & {
      readonly type: "user";
      readonly text: string;
      readonly clientMsgId: string | null;
      readonly by: ViewerId;
    })
  | (ItemBase & { readonly type: "agent_text"; readonly text: string })
  | (ItemBase & { readonly type: "thought"; readonly text: string })
  | (ItemBase & {
      readonly type: "tool";
      readonly toolCallId: string;
      readonly kind: ToolKind;
      readonly title: string;
      readonly status: ToolStatus;
      readonly input: unknown;
      readonly output: string;
      readonly diff: readonly ToolDiff[];
    })
  | (ItemBase & {
      readonly type: "permission";
      readonly key: PermissionKey;
      readonly toolCallId: string | null;
      readonly title: string;
      readonly detail: string;
      readonly options: readonly PermissionOption[];
      readonly state: PermissionState;
    })
  | (ItemBase & { readonly type: "plan"; readonly entries: readonly PlanEntry[] })
  | (ItemBase & { readonly type: "notice"; readonly text: string })
  | (ItemBase & { readonly type: "error"; readonly text: string });

export type ChatItemType = ChatItem["type"];

/** The item fields a change carries; the log stamps id, revision and seq. */
export type ChatItemBody = ChatItem extends infer Item
  ? Item extends ChatItem
    ? Omit<Item, "id" | "revision" | "seq" | "turn">
    : never
  : never;

export type ChatPhase =
  | "starting"
  | "idle"
  | "running"
  | "waiting"
  | "stopping"
  | "stopped"
  | "failed";

export interface ChatTitle {
  readonly text: string;
  readonly source: "default" | "first_message" | "agent";
}

export interface ChatStatus {
  readonly phase: ChatPhase;
  readonly harness: HarnessId;
  readonly title: ChatTitle;
  readonly login: LoginReport | null;
  readonly lastStopReason: StopReason | null;
  readonly mode: string | null;
  readonly usage: { readonly used: number; readonly size: number } | null;
}

export type ChatLoggedEvent =
  | { readonly seq: number; readonly type: "item.upsert"; readonly item: ChatItem }
  | {
      readonly seq: number;
      readonly type: "item.append";
      readonly id: ChatItemId;
      readonly revision: number;
      readonly text: string;
    }
  | { readonly seq: number; readonly type: "chat.state"; readonly status: ChatStatus };

/** Live-only events are not logged and carry no seq. */
export type ChatLiveEvent =
  | ChatLoggedEvent
  | { readonly type: "viewer.count"; readonly count: number };

export interface ChatSnapshot {
  readonly version: 1;
  readonly chatId: ChatId;
  readonly seq: number;
  readonly status: ChatStatus;
  readonly items: readonly ChatItem[];
  /** Older items left out to keep the snapshot under its byte cap. */
  readonly omittedItems: number;
}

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
