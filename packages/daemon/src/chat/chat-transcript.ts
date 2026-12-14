import type { SessionUpdate, ToolCallContent } from "./acp-schema.js";
import {
  applyLoggedEvent,
  type ChatItem,
  type ChatItemBody,
  type ChatItemId,
  type ChatItemType,
  type ChatLoggedEvent,
  type ChatStatus,
  type PermissionKey,
  type PermissionState,
  type ToolDiff,
} from "./chat-model.js";

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
type ItemOf<T extends ChatItemType> = Extract<ChatItem, { type: T }>;
type StampedFields = "id" | "revision" | "seq" | "turn" | "type";
type ItemChange<T extends ChatItemType> = Partial<DistributiveOmit<ItemOf<T>, StampedFields>>;

/**
 * The reducer from ACP session updates to our items. Every change becomes one
 * logged event with the next seq; the session writes it to the log and to the
 * viewers.
 */
export class ChatTranscript {
  private lastSeq = 0;
  private nextItem = 1;
  private readonly list: ChatItem[] = [];
  private readonly toolItems = new Map<string, ChatItemId>();
  private planItem: { turn: number; id: ChatItemId } | null = null;
  /** The text or thought item that streamed chunks extend, until anything else is added. */
  private openRun: { type: "agent_text" | "thought"; id: ChatItemId } | null = null;
  private current: ChatStatus;

  constructor(
    status: ChatStatus,
    private readonly emit: (event: ChatLoggedEvent) => void,
  ) {
    this.current = status;
  }

  get seq(): number {
    return this.lastSeq;
  }

  get status(): ChatStatus {
    return this.current;
  }

  get items(): readonly ChatItem[] {
    return this.list;
  }

  find<T extends ChatItemType>(id: ChatItemId, type: T): ItemOf<T> | null {
    const item = this.list.find((candidate) => candidate.id === id);
    return item?.type === type ? (item as ItemOf<T>) : null;
  }

  /**
   * Takes up a chat a previous daemon logged: its items, status and seq, so
   * new events carry on from the log instead of starting again at 1.
   */
  restore(loaded: { seq: number; status: ChatStatus; items: readonly ChatItem[] }): void {
    this.lastSeq = loaded.seq;
    this.current = loaded.status;
    this.list.splice(0, this.list.length, ...loaded.items);
    // The agent that made the earlier tool calls is gone: none of them changes again.
    this.toolItems.clear();
    this.planItem = null;
    this.openRun = null;
    let highest = 0;
    for (const item of loaded.items) {
      const number = /^i(\d+)$/u.exec(item.id);
      if (number) highest = Math.max(highest, Number(number[1]));
    }
    this.nextItem = highest + 1;
  }

  /** Logs the current status, so a chat's log starts with its first state. */
  announce(): void {
    this.commit({ seq: this.lastSeq + 1, type: "chat.state", status: this.current });
  }

  setStatus(change: Partial<ChatStatus>): void {
    const next = { ...this.current, ...change };
    if (JSON.stringify(next) === JSON.stringify(this.current)) return;
    this.current = next;
    this.commit({ seq: this.lastSeq + 1, type: "chat.state", status: next });
  }

  add(turn: number, body: ChatItemBody): ChatItem {
    this.openRun = null;
    const item = {
      ...body,
      id: `i${this.nextItem++}` as ChatItemId,
      revision: 1,
      seq: this.lastSeq + 1,
      turn,
    } as ChatItem;
    this.commit({ seq: item.seq, type: "item.upsert", item });
    return item;
  }

  update<T extends ChatItemType>(id: ChatItemId, type: T, change: ItemChange<T>): void {
    const item = this.find(id, type);
    if (item === null) return;
    const next = {
      ...item,
      ...change,
      revision: item.revision + 1,
      seq: this.lastSeq + 1,
    } as ChatItem;
    this.commit({ seq: next.seq, type: "item.upsert", item: next });
  }

  endRun(): void {
    this.openRun = null;
  }

  appendText(turn: number, type: "agent_text" | "thought", text: string): void {
    if (text.length === 0) return;
    const run = this.openRun;
    const item = run?.type === type ? this.find(run.id, type) : null;
    if (item === null) {
      const added = this.add(turn, { type, text });
      this.openRun = { type, id: added.id };
      return;
    }
    this.commit({
      seq: this.lastSeq + 1,
      type: "item.append",
      id: item.id,
      revision: item.revision + 1,
      text,
    });
  }

  addPermission(turn: number, body: Omit<ItemOf<"permission">, StampedFields | "state">): ChatItem {
    return this.add(turn, { type: "permission", ...body, state: { status: "pending" } });
  }

  setPermissionState(key: PermissionKey, state: PermissionState): void {
    const item = this.list.find(
      (candidate): candidate is ItemOf<"permission"> =>
        candidate.type === "permission" && candidate.key === key,
    );
    if (item) this.update(item.id, "permission", { state });
  }

  applyUpdate(turn: number, update: SessionUpdate): void {
    switch (update.sessionUpdate) {
      case "user_message_chunk":
        return;
      case "agent_message_chunk":
      case "agent_thought_chunk": {
        if (update.content.type !== "text" || !("text" in update.content)) return;
        const text = update.content.text;
        if (typeof text !== "string") return;
        this.appendText(
          turn,
          update.sessionUpdate === "agent_message_chunk" ? "agent_text" : "thought",
          text,
        );
        return;
      }
      case "tool_call":
      case "tool_call_update":
        this.applyToolCall(turn, update);
        return;
      case "plan": {
        const plan = this.planItem;
        if (plan !== null && plan.turn === turn && this.find(plan.id, "plan") !== null) {
          this.update(plan.id, "plan", { entries: update.entries });
        } else {
          this.planItem = {
            turn,
            id: this.add(turn, { type: "plan", entries: update.entries }).id,
          };
        }
        return;
      }
      case "current_mode_update":
        this.setStatus({ mode: update.currentModeId });
        return;
      case "session_info_update":
        if (update.title && update.title.trim().length > 0) {
          this.setStatus({ title: { text: update.title.trim(), source: "agent" } });
        }
        return;
      case "usage_update":
        if (update.used !== undefined && update.size !== undefined) {
          this.setStatus({ usage: { used: update.used, size: update.size } });
        }
        return;
      default: {
        const unreachable: never = update;
        return unreachable;
      }
    }
  }

  private applyToolCall(
    turn: number,
    update: Extract<SessionUpdate, { sessionUpdate: "tool_call" | "tool_call_update" }>,
  ): void {
    const existingId = this.toolItems.get(update.toolCallId);
    const existing = existingId === undefined ? null : this.find(existingId, "tool");
    const text = update.content ? contentText(update.content) : null;
    const diffs = update.content ? contentDiffs(update.content) : [];
    if (existing === null) {
      const added = this.add(turn, {
        type: "tool",
        toolCallId: update.toolCallId,
        kind: update.kind ?? "other",
        title: update.title ?? "Tool call",
        status: update.status ?? "pending",
        input: update.rawInput ?? null,
        output: text ?? rawOutputText(update.rawOutput) ?? "",
        diff: diffs,
      });
      this.toolItems.set(update.toolCallId, added.id);
      return;
    }
    const output = text ?? rawOutputText(update.rawOutput);
    this.update(existing.id, "tool", {
      ...(update.title !== undefined && { title: update.title }),
      ...(update.kind !== undefined && { kind: update.kind }),
      ...(update.status !== undefined && { status: update.status }),
      ...(update.rawInput !== undefined && { input: update.rawInput }),
      ...(output !== null && { output }),
      ...(diffs.length > 0 && { diff: mergeDiffs(existing.diff, diffs) }),
    });
  }

  private commit(event: ChatLoggedEvent): void {
    this.lastSeq = event.seq;
    if (event.type !== "chat.state") applyLoggedEvent(this.list, event);
    this.emit(event);
  }
}

function contentText(content: readonly ToolCallContent[]): string | null {
  const texts: string[] = [];
  for (const entry of content) {
    if (entry.type !== "content") continue;
    const block = entry.content;
    if (block.type === "text" && "text" in block && typeof block.text === "string")
      texts.push(block.text);
  }
  return texts.length > 0 ? texts.join("\n") : null;
}

function contentDiffs(content: readonly ToolCallContent[]): ToolDiff[] {
  const diffs: ToolDiff[] = [];
  for (const entry of content) {
    if (entry.type === "diff" && "newText" in entry) {
      diffs.push({ path: entry.path, oldText: entry.oldText ?? null, newText: entry.newText });
    }
  }
  return diffs;
}

function rawOutputText(raw: unknown): string | null {
  return typeof raw === "string" && raw.length > 0 ? raw : null;
}

/** A later diff for the same path replaces the earlier one; other paths stay. */
function mergeDiffs(previous: readonly ToolDiff[], next: readonly ToolDiff[]): ToolDiff[] {
  const byPath = new Map(previous.map((diff) => [diff.path, diff]));
  for (const diff of next) byPath.set(diff.path, diff);
  return [...byPath.values()];
}
