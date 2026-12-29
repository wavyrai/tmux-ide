import { randomBytes } from "node:crypto";
import { connect, type Socket } from "node:net";
import { createInterface } from "node:readline";
import { ChatSavingProblemSchemaZ, type ChatSavingProblem } from "@tmux-ide/contracts";
import { z } from "zod";
import { createFrameSplitter, encodeFrame } from "../control/frames.js";
import {
  applyLoggedEvent,
  type ChatId,
  type ChatItem,
  type ChatItemId,
  type ChatLiveEvent,
  type ChatLoggedEvent,
  type ChatStatus,
} from "./chat-model.js";
import type {
  AnswerResult,
  CancelResult,
  PromptResult,
  ResumeResult,
  ViewerCatchUp,
} from "./chat-session.js";
import {
  CHAT_VIEWER_PROTOCOL_VERSION,
  readChatKey,
  type DaemonFrame,
  type RefusalCode,
  type ViewerFrame,
} from "./chat-viewer-socket.js";

/**
 * `tmux-ide chat <id>`: the placeholder pane's plain-text viewer (#893, D9).
 * It prints the transcript, numbered permission choices and the chat's state,
 * and sends typed lines as prompts. The Mac app paints its own chat over the
 * pane; while it watches (viewer.count >= 2) this viewer writes at most four
 * times a second.
 */

export const THROTTLE_MS = 250;
const DEFAULT_RECONNECT_MS = 1000;

export interface ChatViewerOptions {
  readonly socketPath: string;
  readonly chatId: string;
  readonly input: NodeJS.ReadableStream;
  readonly output: NodeJS.WritableStream;
  readonly reconnectDelayMs?: number;
  readonly signal?: AbortSignal;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** A later daemon may have a reason this viewer does not know. */
const savingProblemSchema = ChatSavingProblemSchemaZ.catch("other").nullable();

// The daemon is trusted; the frame envelope is checked and the payloads are the daemon's own types.
const daemonFrameSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("welcome"),
    initial: z.custom<ViewerCatchUp>(isRecord),
    // An older daemon doesn't say.
    saving: savingProblemSchema.default(null),
  }),
  z.object({
    type: z.literal("refused"),
    code: z.custom<RefusalCode>((value) => typeof value === "string"),
  }),
  z.object({ type: z.literal("saving"), problem: savingProblemSchema }),
  z.object({ type: z.literal("event"), event: z.custom<ChatLiveEvent>(isRecord) }),
  z.object({
    type: z.literal("prompt.result"),
    clientMsgId: z.string(),
    result: z.custom<PromptResult>(isRecord),
    steered: z.boolean(),
  }),
  z.object({
    type: z.literal("answer.result"),
    key: z.string(),
    result: z.custom<AnswerResult>(isRecord),
  }),
  z.object({ type: z.literal("cancel.result"), result: z.custom<CancelResult>(isRecord) }),
  z.object({ type: z.literal("resume.result"), result: z.custom<ResumeResult>(isRecord) }),
]);

const PROMPT_REFUSALS: Record<string, string> = {
  empty: "the message is empty",
  not_started: "the chat has not started",
  agent_gone: "the agent is gone",
  closed: "the chat is closed",
};
const ANSWER_REFUSALS: Record<string, string> = {
  unknown_permission: "no such permission request",
  already_answered: "the request was already answered",
  not_pending: "the request is no longer waiting",
  unknown_option: "no such option",
};

/** The same words as the Mac app's line. The viewer runs where the chat does. */
export function unsavedLine(problem: ChatSavingProblem): string {
  const why = {
    disk_full: " The disk is full. Free some space and saving continues by itself.",
    not_allowed: " tmux-ide isn't allowed to write to its folder.",
    folder_gone: " Its folder is gone and can't be made again.",
    other: "",
  }[problem];
  return `-- This chat's history isn't being saved.${why}`;
}

function statusLine(status: ChatStatus): string {
  return `== ${status.title.text} [${status.phase}] ==`;
}

function permissionState(item: Extract<ChatItem, { type: "permission" }>): string | null {
  const state = item.state;
  if (state.status === "pending") return null;
  if (state.status === "answered") {
    const name = item.options.find((option) => option.optionId === state.optionId)?.name;
    return `(answered: ${name ?? state.optionId})`;
  }
  if (state.status === "cancelled") return "(cancelled)";
  return "(agent gone)";
}

/** One item as a block of text, without the trailing newline. */
export function renderItem(item: ChatItem): string {
  switch (item.type) {
    case "user":
      return `> ${item.text}`;
    case "agent_text":
      return item.text;
    case "thought":
      return `(thinking) ${item.text}`;
    case "tool":
      return `[tool] ${item.title} (${item.status})`;
    case "notice":
    case "error":
      return `-- ${item.text}`;
    case "plan":
      return ["[plan]", ...item.entries.map((entry) => `  - ${entry.content}`)].join("\n");
    case "permission": {
      const lines = [`[permission] ${item.title}`];
      if (item.detail.length > 0) lines.push(item.detail);
      lines.push(
        `  ${item.options.map((option, index) => `${index + 1}) ${option.name}`).join("  ")}`,
      );
      const state = permissionState(item);
      if (state !== null) lines.push(state);
      return lines.join("\n");
    }
  }
}

/** Buffers writes while another viewer watches, so the pane writes at most once per THROTTLE_MS. */
class ThrottledOutput {
  private buffer = "";
  private timer: ReturnType<typeof setTimeout> | null = null;
  private throttled = false;
  /** The last character written or buffered, to know whether a block needs a line break first. */
  private lastChar = "\n";

  constructor(private readonly output: NodeJS.WritableStream) {}

  setViewerCount(count: number): void {
    this.throttled = count >= 2;
    if (!this.throttled) this.flush();
  }

  write(text: string): void {
    if (text.length === 0) return;
    this.lastChar = text[text.length - 1]!;
    if (!this.throttled) {
      this.output.write(text);
      return;
    }
    this.buffer += text;
    this.timer ??= setTimeout(() => this.flush(), THROTTLE_MS);
  }

  /** Writes a block on its own lines; an open block leaves its last line open for more text. */
  block(text: string, open = false): void {
    this.write(`${this.lastChar === "\n" ? "" : "\n"}${text}${open ? "" : "\n"}`);
  }

  flush(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    if (this.buffer.length === 0) return;
    const text = this.buffer;
    this.buffer = "";
    this.output.write(text);
  }
}

/** The transcript as this viewer knows it, and what it printed last. */
class TranscriptPrinter {
  private items: ChatItem[] = [];
  private status: ChatStatus | null = null;
  /** The text item whose text ends the output, so an append can continue the line. */
  private open: { id: ChatItemId; text: string } | null = null;
  seq: number | null = null;

  constructor(private readonly out: ThrottledOutput) {}

  pendingPermission(): Extract<ChatItem, { type: "permission" }> | null {
    for (let index = this.items.length - 1; index >= 0; index--) {
      const item = this.items[index]!;
      if (item.type === "permission" && item.state.status === "pending") return item;
    }
    return null;
  }

  catchUp(initial: ViewerCatchUp, reconnected: boolean): void {
    if (reconnected) this.line("-- reconnected");
    if (initial.kind === "snapshot") {
      this.items = [...initial.snapshot.items];
      this.seq = initial.snapshot.seq;
      this.status = initial.snapshot.status;
      this.line(statusLine(initial.snapshot.status));
      for (const item of this.items) this.printItem(item);
      return;
    }
    if (this.status !== null) this.line(statusLine(this.status));
    for (const event of initial.events) this.event(event);
  }

  event(event: ChatLiveEvent): void {
    if (event.type === "viewer.count") return;
    if (this.seq !== null && event.seq <= this.seq) return;
    this.seq = event.seq;
    if (event.type === "chat.state") {
      const before = this.status;
      this.status = event.status;
      if (
        before === null ||
        before.phase !== event.status.phase ||
        before.title.text !== event.status.title.text
      ) {
        this.line(statusLine(event.status));
      }
      return;
    }
    this.apply(event);
    if (event.type === "item.append") {
      const open = this.open;
      if (open !== null && open.id === event.id) {
        open.text += event.text;
        this.out.write(event.text);
        return;
      }
      const item = this.items.find((candidate) => candidate.id === event.id);
      if (item !== undefined) this.printItem(item);
      return;
    }
    const open = this.open;
    const item = event.item;
    if (
      open !== null &&
      open.id === item.id &&
      (item.type === "agent_text" || item.type === "thought") &&
      item.text.startsWith(open.text)
    ) {
      const rest = item.text.slice(open.text.length);
      open.text = item.text;
      this.out.write(rest);
      return;
    }
    this.printItem(item);
  }

  line(text: string): void {
    this.open = null;
    this.out.block(text);
  }

  private apply(event: ChatLoggedEvent): void {
    applyLoggedEvent(this.items, event);
  }

  private printItem(item: ChatItem): void {
    const streaming = item.type === "agent_text" || item.type === "thought";
    this.out.block(renderItem(item), streaming);
    this.open = streaming ? { id: item.id, text: item.text } : null;
  }
}

/** Runs the viewer until stdin ends or the signal fires. Resolves with the exit code. */
export async function runChatViewer(options: ChatViewerOptions): Promise<number> {
  const out = new ThrottledOutput(options.output);
  const printer = new TranscriptPrinter(out);
  const reconnectDelayMs = options.reconnectDelayMs ?? DEFAULT_RECONNECT_MS;
  const chatId = options.chatId as ChatId;
  let socket: Socket | null = null;
  let stopped = false;
  let wakeStop: () => void = () => {};
  const stopPromise = new Promise<void>((resolve) => {
    wakeStop = resolve;
  });
  const stop = (): void => {
    if (stopped) return;
    stopped = true;
    socket?.destroy();
    wakeStop();
  };

  /** Set on the welcome; a command written before it would reach the daemon ahead of the hello. */
  let welcomed = false;
  const send = (frame: ViewerFrame): boolean => {
    if (!welcomed || socket === null || socket.destroyed || !socket.writable) return false;
    socket.write(encodeFrame(frame));
    return true;
  };

  const rl = createInterface({ input: options.input, crlfDelay: Infinity });
  rl.on("line", (raw) => {
    const line = raw.trim();
    if (line.length === 0) return;
    let frame: ViewerFrame;
    const pending = printer.pendingPermission();
    const choice = /^\d+$/.test(line) ? Number(line) : NaN;
    if (pending !== null && choice >= 1 && choice <= pending.options.length) {
      frame = { type: "answer", key: pending.key, optionId: pending.options[choice - 1]!.optionId };
    } else if (line === "/cancel") {
      frame = { type: "cancel" };
    } else if (line === "/resume") {
      frame = { type: "resume" };
    } else {
      frame = { type: "prompt", text: line, clientMsgId: `m_${randomBytes(6).toString("hex")}` };
    }
    if (!send(frame)) printer.line("-- not connected; the line was not sent");
  });
  rl.on("close", stop);
  options.signal?.addEventListener("abort", stop, { once: true });
  if (options.signal?.aborted) stop();

  let welcomedBefore = false;
  /** The line about saving printed last, while it is still so. */
  let unsaved: string | null = null;
  const sayUnsaved = (problem: ChatSavingProblem): void => {
    const line = unsavedLine(problem);
    if (line !== unsaved) printer.line(line);
    unsaved = line;
  };
  let announced: "none" | "unavailable" | "unknown" = "none";

  const onFrame = (frame: DaemonFrame): void => {
    switch (frame.type) {
      case "welcome":
        welcomed = true;
        printer.catchUp(frame.initial, welcomedBefore);
        // When it is over here, that is not said: another daemon may have
        // taken over, and what the last one still held was never saved.
        if (frame.saving === null) unsaved = null;
        else sayUnsaved(frame.saving);
        welcomedBefore = true;
        announced = "none";
        return;
      case "refused":
        return;
      case "saving": {
        if (frame.problem !== null) sayUnsaved(frame.problem);
        else if (unsaved !== null) {
          unsaved = null;
          printer.line("-- This chat's history is being saved again.");
        }
        return;
      }
      case "event":
        if (frame.event.type === "viewer.count") out.setViewerCount(frame.event.count);
        printer.event(frame.event);
        return;
      case "prompt.result":
        if (frame.result.ok) {
          if (frame.steered) printer.line("Steered the running turn.");
        } else {
          printer.line(
            `-- prompt not sent: ${PROMPT_REFUSALS[frame.result.reason] ?? frame.result.reason}`,
          );
        }
        return;
      case "answer.result":
        if (!frame.result.ok) {
          printer.line(
            `-- answer not sent: ${ANSWER_REFUSALS[frame.result.reason] ?? frame.result.reason}`,
          );
        }
        return;
      case "cancel.result":
        if (!frame.result.ok) printer.line("-- nothing to cancel");
        return;
      case "resume.result":
        printer.line(
          frame.result.ok
            ? "-- resumed"
            : `-- could not resume: ${PROMPT_REFUSALS[frame.result.reason] ?? frame.result.reason}`,
        );
        return;
    }
  };

  /** One connection, from connect to close. Resolves with the refusal, if any. */
  const connectOnce = (): Promise<RefusalCode | null> =>
    new Promise((resolve) => {
      let key: string;
      try {
        key = readChatKey(options.socketPath);
      } catch {
        // No daemon (or not this user's): retry like a refused connection.
        resolve(null);
        return;
      }
      const conn = connect(options.socketPath);
      socket = conn;
      conn.setEncoding("utf8");
      const split = createFrameSplitter();
      let refused: RefusalCode | null = null;
      conn.once("connect", () => {
        const hello: ViewerFrame = {
          type: "hello",
          version: CHAT_VIEWER_PROTOCOL_VERSION,
          chatId,
          afterSeq: printer.seq,
          key,
        };
        conn.write(encodeFrame(hello));
      });
      conn.on("data", (chunk: string) => {
        let lines: string[];
        try {
          lines = split(chunk);
        } catch {
          conn.destroy();
          return;
        }
        for (const line of lines) {
          let raw: unknown;
          try {
            raw = JSON.parse(line);
          } catch {
            continue;
          }
          const parsed = daemonFrameSchema.safeParse(raw);
          if (!parsed.success) continue;
          if (parsed.data.type === "refused") refused = parsed.data.code;
          onFrame(parsed.data);
        }
      });
      conn.on("error", () => {
        // close follows
      });
      conn.on("close", () => {
        welcomed = false;
        if (socket === conn) socket = null;
        out.flush();
        resolve(refused);
      });
    });

  let exitCode = 0;
  while (!stopped) {
    const refused = await connectOnce();
    if (stopped) break;
    // bad_key: the daemon restarted between reading its key and connecting;
    // the next try reads the new key, like any reconnect.
    if (refused === "bad_hello") {
      printer.line("-- the daemon refused this viewer (bad hello)");
      exitCode = 1;
      break;
    }
    if (refused === "unknown_chat") {
      if (announced !== "unknown") printer.line(`-- chat ${chatId} not found, retrying`);
      announced = "unknown";
    } else if (announced !== "unavailable") {
      printer.line("-- daemon unavailable, reconnecting");
      announced = "unavailable";
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      stopPromise,
      new Promise((resolve) => {
        timer = setTimeout(resolve, reconnectDelayMs);
      }),
    ]);
    clearTimeout(timer);
  }
  rl.close();
  out.flush();
  return exitCode;
}
