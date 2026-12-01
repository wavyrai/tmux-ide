import { chmodSync, existsSync, mkdirSync, statSync, unlinkSync } from "node:fs";
import { connect, createServer, type Server, type Socket } from "node:net";
import { dirname, join } from "node:path";
import { z } from "zod";
import { createFrameSplitter, encodeFrame } from "../control/frames.js";
import { IdeError } from "../lib/errors.js";
import { resolveRuntimeNamespace, runtimeOwnedPath } from "../lib/runtime-namespace.js";
import type { ChatId, ChatLiveEvent, PermissionKey } from "./chat-model.js";
import type {
  AnswerResult,
  CancelResult,
  ChatSession,
  PromptResult,
  ViewerCatchUp,
} from "./chat-session.js";

/**
 * The placeholder pane's lane to the daemon: NDJSON frames over a 0600 unix
 * socket, `<runtimeDir>/chat.sock`. Filesystem permissions are the auth, as
 * with `control.sock`, so the pane never holds the daemon token (#893).
 */

export const CHAT_VIEWER_PROTOCOL_VERSION = 1;
/** The longest frame a viewer may send. A longer one closes the connection. */
export const MAX_VIEWER_FRAME_CHARS = 1024 * 1024;

export function defaultChatSocketPath(): string {
  return runtimeOwnedPath(join(resolveRuntimeNamespace().runtimeDir, "chat.sock"));
}

const helloFrameSchema = z.object({
  type: z.literal("hello"),
  version: z.literal(CHAT_VIEWER_PROTOCOL_VERSION),
  chatId: z.string().min(1).max(200),
  afterSeq: z.number().int().nonnegative().nullable(),
});

const commandFrameSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("prompt"),
    text: z.string(),
    clientMsgId: z.string().min(1).max(200),
  }),
  z.object({
    type: z.literal("answer"),
    key: z.string().min(1).max(200),
    optionId: z.string().max(1000),
  }),
  z.object({ type: z.literal("cancel") }),
]);

export type ViewerHelloFrame = z.infer<typeof helloFrameSchema>;
export type ViewerCommandFrame = z.infer<typeof commandFrameSchema>;
export type ViewerFrame = ViewerHelloFrame | ViewerCommandFrame;

export type RefusalCode = "unknown_chat" | "bad_hello";

export type DaemonFrame =
  | { readonly type: "welcome"; readonly initial: ViewerCatchUp }
  | { readonly type: "refused"; readonly code: RefusalCode }
  | { readonly type: "event"; readonly event: ChatLiveEvent }
  | {
      readonly type: "prompt.result";
      readonly clientMsgId: string;
      readonly result: PromptResult;
      readonly steered: boolean;
    }
  | { readonly type: "answer.result"; readonly key: string; readonly result: AnswerResult }
  | { readonly type: "cancel.result"; readonly result: CancelResult };

export interface ChatLookup {
  get(chatId: ChatId): ChatSession | null;
}

export interface ChatViewerSocket {
  readonly path: string;
  close(): Promise<void>;
}

/** Refuse a non-socket file and a live socket; unlink a stale one (as control/server.ts does). */
async function claimSocketPath(path: string): Promise<void> {
  if (!existsSync(path)) return;
  if (!statSync(path).isSocket()) {
    throw new IdeError(`${path} exists and is not a socket; refusing to remove it.`, {
      code: "USAGE",
    });
  }
  const alive = await new Promise<boolean>((resolve) => {
    const probe: Socket = connect(path);
    const done = (result: boolean): void => {
      probe.destroy();
      resolve(result);
    };
    probe.once("connect", () => done(true));
    probe.once("error", () => done(false));
    probe.setTimeout(500, () => done(false));
  });
  if (alive) {
    throw new IdeError(`another server is already listening on ${path}`, { code: "USAGE" });
  }
  unlinkSync(path);
}

function parseLine(line: string): unknown {
  try {
    return JSON.parse(line);
  } catch {
    return undefined;
  }
}

/** A prompt that arrives in one of these phases steers the running turn. */
function isTurnRunning(session: ChatSession): boolean {
  const phase = session.status().phase;
  return phase === "running" || phase === "waiting" || phase === "stopping";
}

export async function startChatViewerSocket(options: {
  path: string;
  chats: ChatLookup;
}): Promise<ChatViewerSocket> {
  const path = options.path;
  const dir = dirname(path);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
  }
  await claimSocketPath(path);

  let nextViewer = 1;
  const connections = new Set<Socket>();

  const server: Server = createServer((conn) => {
    connections.add(conn);
    conn.setEncoding("utf8");
    const split = createFrameSplitter();
    let session: ChatSession | null = null;
    let detach: (() => void) | null = null;
    let viewer = "";

    const send = (frame: DaemonFrame): void => {
      if (!conn.destroyed && conn.writable) conn.write(encodeFrame(frame));
    };
    const refuse = (code: RefusalCode): void => {
      send({ type: "refused", code });
      conn.end();
      conn.destroySoon();
    };

    const hello = (raw: unknown): boolean => {
      const parsed = helloFrameSchema.safeParse(raw);
      if (!parsed.success) {
        refuse("bad_hello");
        return false;
      }
      // The brand is the only cast: the id is checked against the chats map next.
      const found = options.chats.get(parsed.data.chatId as ChatId);
      if (found === null) {
        refuse("unknown_chat");
        return false;
      }
      session = found;
      viewer = `placeholder:${nextViewer++}`;
      // attach() announces the viewer count before it returns, so hold events until the welcome is out.
      let welcomed = false;
      const early: ChatLiveEvent[] = [];
      const attachment = found.attach({
        viewer,
        afterSeq: parsed.data.afterSeq,
        onEvent: (event) => {
          if (welcomed) send({ type: "event", event });
          else early.push(event);
        },
      });
      detach = attachment.detach;
      send({ type: "welcome", initial: attachment.initial });
      welcomed = true;
      for (const event of early) send({ type: "event", event });
      return true;
    };

    const command = (target: ChatSession, raw: unknown): boolean => {
      const parsed = commandFrameSchema.safeParse(raw);
      if (!parsed.success) return false;
      const frame = parsed.data;
      if (frame.type === "prompt") {
        const steered = isTurnRunning(target);
        void target
          .prompt({ viewer, text: frame.text, clientMsgId: frame.clientMsgId })
          .then((result) => {
            send({ type: "prompt.result", clientMsgId: frame.clientMsgId, result, steered });
          });
      } else if (frame.type === "answer") {
        const result = target.answer({
          viewer,
          key: frame.key as PermissionKey,
          optionId: frame.optionId,
        });
        send({ type: "answer.result", key: frame.key, result });
      } else {
        send({ type: "cancel.result", result: target.cancel() });
      }
      return true;
    };

    conn.on("data", (chunk: string) => {
      let lines: string[];
      try {
        lines = split(chunk);
      } catch {
        conn.destroy();
        return;
      }
      for (const line of lines) {
        if (conn.destroyed || !conn.writable) return;
        if (line.length > MAX_VIEWER_FRAME_CHARS) {
          conn.destroy();
          return;
        }
        const raw = parseLine(line);
        if (session === null) {
          if (!hello(raw)) return;
          continue;
        }
        if (!command(session, raw)) {
          conn.destroy();
          return;
        }
      }
    });
    conn.on("close", () => {
      detach?.();
      detach = null;
      connections.delete(conn);
    });
    conn.on("error", () => {
      // close follows; a broken viewer never takes the daemon down
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(path, () => {
      server.removeListener("error", reject);
      resolve();
    });
  });
  chmodSync(path, 0o600);

  return {
    path,
    close: () =>
      new Promise<void>((resolve) => {
        for (const conn of connections) conn.destroy();
        server.close(() => {
          try {
            unlinkSync(path);
          } catch {
            // already gone
          }
          resolve();
        });
      }),
  };
}
