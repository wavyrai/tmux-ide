import { randomBytes, timingSafeEqual } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { connect, createServer, type Server, type Socket } from "node:net";
import { dirname, join } from "node:path";
import { z } from "zod";
import { createFrameSplitter, encodeFrame } from "../control/frames.js";
import { IdeError } from "../lib/errors.js";
import { resolveRuntimeNamespace, runtimeOwnedPath } from "../lib/runtime-namespace.js";
import type { ChatId, ChatLiveEvent, ChatSavingProblem, PermissionKey } from "./chat-model.js";
import type {
  AnswerResult,
  CancelResult,
  ChatSession,
  PromptResult,
  ResumeResult,
  ViewerCatchUp,
} from "./chat-session.js";

/**
 * The placeholder pane's lane to the daemon: NDJSON frames over a 0600 unix
 * socket, `<runtimeDir>/chat/chat.sock`, so the pane never holds the daemon
 * token (#893).
 *
 * Who may connect: Node exposes no peer credentials (no getpeereid), so the
 * peer proves it is this user another way. The socket's directory must be a
 * real directory owned by this uid with no group or other access, and each
 * daemon writes a fresh random key to `chat.key` (0600) beside the socket. A
 * viewer reads the key and sends it in its hello; a wrong or missing key is
 * refused before any chat is looked up. Only this uid (or root) can read the
 * key, whatever the socket file's own mode.
 *
 * Every command goes to the same ChatSession methods the chat lane calls
 * (prompt, which steers; answer; cancel; resume). Nothing about steering,
 * deny-on-send or first-answer-wins lives here.
 */

export const CHAT_VIEWER_PROTOCOL_VERSION = 1;
/** The longest frame a viewer may send. A longer one closes the connection. */
export const MAX_VIEWER_FRAME_CHARS = 1024 * 1024;

export function defaultChatSocketPath(): string {
  return runtimeOwnedPath(join(resolveRuntimeNamespace().runtimeDir, "chat", "chat.sock"));
}

/** The key file beside a chat socket. */
export function chatKeyPath(socketPath: string): string {
  return join(dirname(socketPath), "chat.key");
}

/**
 * Refuses a socket directory another user could reach: it must be a real
 * directory (not a symlink), owned by this uid, with no group or other bits.
 */
export function assertPrivateChatDir(dir: string): void {
  const stat = lstatSync(dir);
  const uid = process.getuid?.();
  if (
    !stat.isDirectory() ||
    stat.isSymbolicLink() ||
    (uid !== undefined && stat.uid !== uid) ||
    (stat.mode & 0o077) !== 0
  ) {
    throw new IdeError(`${dir} must be a directory only this user can access.`, {
      code: "USAGE",
    });
  }
}

/** Reads the daemon's key for `socketPath`, after checking its directory. */
export function readChatKey(socketPath: string): string {
  assertPrivateChatDir(dirname(socketPath));
  return readFileSync(chatKeyPath(socketPath), "utf8").trim();
}

function sameKey(given: string, expected: string): boolean {
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

const helloFrameSchema = z.object({
  type: z.literal("hello"),
  version: z.literal(CHAT_VIEWER_PROTOCOL_VERSION),
  chatId: z.string().min(1).max(200),
  afterSeq: z.number().int().nonnegative().nullable(),
  key: z.string().min(1).max(200),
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
  z.object({ type: z.literal("resume") }),
]);

export type ViewerHelloFrame = z.infer<typeof helloFrameSchema>;
export type ViewerCommandFrame = z.infer<typeof commandFrameSchema>;
export type ViewerFrame = ViewerHelloFrame | ViewerCommandFrame;

export type RefusalCode = "unknown_chat" | "bad_hello" | "bad_key";

export type DaemonFrame =
  | {
      readonly type: "welcome";
      readonly initial: ViewerCatchUp;
      readonly saving: ChatSavingProblem | null;
    }
  | { readonly type: "refused"; readonly code: RefusalCode }
  /** Sent on each change; a welcome has the problem of its moment. */
  | { readonly type: "saving"; readonly problem: ChatSavingProblem | null }
  | { readonly type: "event"; readonly event: ChatLiveEvent }
  | {
      readonly type: "prompt.result";
      readonly clientMsgId: string;
      readonly result: PromptResult;
      readonly steered: boolean;
    }
  | { readonly type: "answer.result"; readonly key: string; readonly result: AnswerResult }
  | { readonly type: "cancel.result"; readonly result: CancelResult }
  | { readonly type: "resume.result"; readonly result: ResumeResult };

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
  assertPrivateChatDir(dir);
  await claimSocketPath(path);
  const key = randomBytes(32).toString("base64url");
  const keyPath = chatKeyPath(path);
  const keyTemp = `${keyPath}.${process.pid}.tmp`;
  writeFileSync(keyTemp, `${key}\n`, { mode: 0o600 });
  chmodSync(keyTemp, 0o600);
  renameSync(keyTemp, keyPath);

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
      if (!sameKey(parsed.data.key, key)) {
        refuse("bad_key");
        return false;
      }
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
        onSaving: (problem) => send({ type: "saving", problem }),
      });
      detach = attachment.detach;
      send({ type: "welcome", initial: attachment.initial, saving: attachment.saving });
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
      } else if (frame.type === "resume") {
        void target.resume().then((result) => send({ type: "resume.result", result }));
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
            unlinkSync(keyPath);
          } catch {
            // Already gone.
          }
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
