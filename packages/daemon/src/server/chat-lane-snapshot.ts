import type { ChatItem, ChatSnapshot } from "@tmux-ide/contracts";
import { serializeSnapshot } from "../chat/chat-event-log.ts";

/** The first `max` UTF-16 units of `text`, never ending inside a surrogate pair. */
function head(text: string, max: number): string {
  if (text.length <= max) return text;
  const code = text.charCodeAt(max - 1);
  return text.slice(0, code >= 0xd800 && code <= 0xdbff ? max - 1 : max);
}

/**
 * The last `max` UTF-16 units of `text`, for tool and command output, whose
 * errors and results are at the end (PM decision, 1 Dec). The cut moves
 * forward to just after a newline when one is in reach, so it never splits a
 * line or an escape sequence inside one; without a newline it never starts
 * inside a surrogate pair.
 */
function tail(text: string, max: number): string {
  if (text.length <= max) return text;
  let start = text.length - max;
  const newline = text.indexOf("\n", start);
  if (newline !== -1 && newline + 1 < text.length) start = newline + 1;
  else {
    const code = text.charCodeAt(start);
    if (code >= 0xdc00 && code <= 0xdfff) start += 1;
  }
  return text.slice(start);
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
 * first `max` characters (the text of a message, a tool's call id, title and
 * diff sides, a permission's title, detail and option names, a plan entry),
 * a tool's output cut to its last `max` characters instead,
 * a tool input whose JSON is longer than `max` replaced by null, and the item
 * marked `truncated` with `originalLength`, the characters the cut fields held.
 * An item within the bound is returned as it is.
 */
export function boundItemForWire(item: ChatItem, max: number): ChatItem {
  let originalLength = 0;
  const text = (value: string, keep: "start" | "end" = "start"): string => {
    if (value.length <= max) return value;
    originalLength += value.length;
    return keep === "end" ? tail(value, max) : head(value, max);
  };
  const bounded = ((): ChatItem => {
    switch (item.type) {
      case "user":
      case "agent_text":
      case "thought":
      case "notice":
      case "error":
        return { ...item, text: text(item.text) };
      case "permission":
        return {
          ...item,
          title: text(item.title),
          detail: text(item.detail),
          options: item.options.map((option) => ({ ...option, name: text(option.name) })),
        };
      case "tool": {
        const inputChars = jsonLength(item.input);
        const longInput = inputChars > max;
        if (longInput) originalLength += inputChars;
        return {
          ...item,
          toolCallId: text(item.toolCallId),
          title: text(item.title),
          input: longInput ? null : item.input,
          output: text(item.output, "end"),
          diff: item.diff.map((diff) => ({
            path: diff.path,
            oldText: diff.oldText === null ? null : text(diff.oldText),
            newText: text(diff.newText),
          })),
        };
      }
      case "plan":
        return {
          ...item,
          entries: item.entries.map((entry) => ({ ...entry, content: text(entry.content) })),
        };
      default: {
        const never: never = item;
        return never;
      }
    }
  })();
  return originalLength === 0 ? item : { ...bounded, truncated: true, originalLength };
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
