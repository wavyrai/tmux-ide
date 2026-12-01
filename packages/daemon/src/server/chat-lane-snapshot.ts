import type { ChatItem, ChatSnapshot } from "@tmux-ide/contracts";
import { serializeSnapshot } from "../chat/chat-event-log.ts";

/** The first `max` UTF-16 units of `text`, never ending inside a surrogate pair. */
function head(text: string, max: number): string {
  if (text.length <= max) return text;
  const code = text.charCodeAt(max - 1);
  return text.slice(0, code >= 0xd800 && code <= 0xdbff ? max - 1 : max);
}

function jsonLength(value: unknown): number {
  try {
    return JSON.stringify(value)?.length ?? 0;
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

/**
 * An item as a lane snapshot carries it: each long text field cut to its
 * first `max` characters, a tool input whose JSON is longer than `max`
 * replaced by null, and the item marked `truncated` when anything was cut.
 * An item within the bound is returned as it is.
 */
export function boundItemForWire(item: ChatItem, max: number): ChatItem {
  switch (item.type) {
    case "user":
    case "agent_text":
    case "thought":
    case "notice":
    case "error":
      return item.text.length <= max
        ? item
        : {
            ...item,
            text: head(item.text, max),
            truncated: true,
            originalChars: item.text.length,
          };
    case "permission":
      return item.detail.length <= max
        ? item
        : {
            ...item,
            detail: head(item.detail, max),
            truncated: true,
            originalChars: item.detail.length,
          };
    case "tool": {
      const inputChars = jsonLength(item.input);
      const longInput = inputChars > max;
      const longDiff = item.diff.some(
        (diff) => diff.newText.length > max || (diff.oldText?.length ?? 0) > max,
      );
      if (!longInput && item.output.length <= max && !longDiff) return item;
      const cut = (length: number): number => (length > max ? length : 0);
      const originalChars =
        (longInput ? inputChars : 0) +
        cut(item.output.length) +
        item.diff.reduce(
          (sum, diff) => sum + cut(diff.newText.length) + cut(diff.oldText?.length ?? 0),
          0,
        );
      return {
        ...item,
        input: longInput ? null : item.input,
        output: head(item.output, max),
        diff: item.diff.map((diff) => ({
          path: diff.path,
          oldText: diff.oldText === null ? null : head(diff.oldText, max),
          newText: head(diff.newText, max),
        })),
        truncated: true,
        originalChars,
      };
    }
    case "plan":
      return item;
    default: {
      const never: never = item;
      return never;
    }
  }
}

/**
 * The snapshot a lane sends: every item bounded, then the oldest items left
 * out until the text fits `byteCap`, counted in `omittedItems`. The session's
 * snapshot and the chat's log keep every body.
 */
export function wireSnapshotText(
  snapshot: ChatSnapshot,
  options: { readonly byteCap: number; readonly itemTextMax: number },
): string {
  const items = snapshot.items.map((item) => boundItemForWire(item, options.itemTextMax));
  return serializeSnapshot({ ...snapshot, items }, options.byteCap);
}
