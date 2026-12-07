import { join } from "node:path";
import { resolveRuntimeNamespace } from "../lib/runtime-namespace.js";
import { agentEnvironment } from "./agent-env.js";
import type { AgentLaunch } from "./agent-process.js";
import type { ChatId, HarnessId } from "./chat-model.js";
import { loadChatFromDisk, readChatMeta } from "./chat-event-log.js";
import {
  createChatSession,
  type ChatSession,
  type ChatTimings,
  type LaunchPreparer,
  type StartHelp,
} from "./chat-session.js";
import { CLAUDE_AGENT_START_HELP, prepareClaudeAgent } from "./claude-agent-command.js";
import { probeClaudeLogin, type LoginReport } from "./claude-login.js";

/**
 * The daemon's chats on this machine. S2 puts the lane and the actions on top;
 * S3 adds the placeholder pane and restart recovery; S8 adds adapter
 * detection. Claude Code's adapter is installed once per machine when a chat
 * first needs it (#933); a chat that can't get it fails with a message naming
 * the fix.
 */

export interface ChatHarness {
  readonly id: HarnessId;
  /**
   * Receives the filtered agent environment (`agentEnvironment`), never the
   * daemon's own. A preparer runs each time the agent starts.
   */
  readonly launch: (env: NodeJS.ProcessEnv) => AgentLaunch | LaunchPreparer;
  readonly probeLogin?: (env: NodeJS.ProcessEnv) => Promise<LoginReport>;
  /** What a chat says when the agent doesn't start. */
  readonly startHelp?: StartHelp;
}

/**
 * The Claude Code ACP adapter: the machine's shared copy, installed on first
 * use, run with the daemon's Node and pointed at the user's own `claude` and
 * its login; `claude-agent-acp` on the PATH when there is no shared copy.
 */
export const CLAUDE_CODE_HARNESS: ChatHarness = {
  id: "claude-code",
  launch: (env) => (note) => prepareClaudeAgent({ env, note }),
  probeLogin: (env) => probeClaudeLogin({ env }),
  startHelp: CLAUDE_AGENT_START_HELP,
};

export { DAEMON_RESTART_NOTICE } from "./chat-session.js";

/** The shape `newChatId` makes; anything else never names a chat directory. */
const CHAT_ID = /^chat_[A-Za-z0-9_-]{12}$/u;

export function defaultChatRoot(): string {
  return join(resolveRuntimeNamespace().stateHome, "chats");
}

export type CreateChatResult =
  | { readonly ok: true; readonly session: ChatSession }
  | { readonly ok: false; readonly reason: string; readonly session: ChatSession | null };

export interface ChatServiceOptions {
  readonly root: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly harnesses?: readonly ChatHarness[];
  readonly timings?: Partial<ChatTimings>;
}

export class ChatService {
  private readonly sessions = new Map<ChatId, ChatSession>();
  private readonly harnesses: ReadonlyMap<HarnessId, ChatHarness>;

  constructor(private readonly options: ChatServiceOptions) {
    const harnesses = options.harnesses ?? [CLAUDE_CODE_HARNESS];
    this.harnesses = new Map(harnesses.map((harness) => [harness.id, harness]));
  }

  async create(options: { harness: HarnessId; cwd: string }): Promise<CreateChatResult> {
    const harness = this.harnesses.get(options.harness);
    if (harness === undefined) {
      return { ok: false, reason: `no chat harness "${options.harness}"`, session: null };
    }
    const env = agentEnvironment(this.options.env ?? process.env);
    const probe = harness.probeLogin;
    const session = createChatSession({
      harness: harness.id,
      cwd: options.cwd,
      root: this.options.root,
      launch: harness.launch(env),
      ...(probe && { probeLogin: () => probe(env) }),
      ...(harness.startHelp && { startHelp: harness.startHelp }),
      ...(this.options.timings && { timings: this.options.timings }),
    });
    this.sessions.set(session.chatId, session);
    const started = await session.start();
    return started.ok ? { ok: true, session } : { ok: false, reason: started.reason, session };
  }

  /**
   * Takes up a chat an earlier daemon on this machine owned, from its log and
   * meta.json (#893). The chat starts dormant and resumes on its next prompt.
   * Returns the chat already held under that id, or null when there is no
   * record of it or its harness is not configured here.
   */
  restore(options: { chatId: ChatId }): ChatSession | null {
    const held = this.sessions.get(options.chatId);
    if (held !== undefined) return held;
    if (!CHAT_ID.test(options.chatId)) return null;
    const meta = readChatMeta({ root: this.options.root, chatId: options.chatId });
    if (meta === null) return null;
    const harness = this.harnesses.get(meta.harness);
    if (harness === undefined) return null;
    const loaded = loadChatFromDisk({ root: this.options.root, chatId: options.chatId });
    if (loaded.status === null) return null;
    const env = agentEnvironment(this.options.env ?? process.env);
    const probe = harness.probeLogin;
    const session = createChatSession({
      chatId: options.chatId,
      harness: harness.id,
      cwd: meta.cwd,
      root: this.options.root,
      launch: harness.launch(env),
      ...(probe && { probeLogin: () => probe(env) }),
      ...(harness.startHelp && { startHelp: harness.startHelp }),
      ...(this.options.timings && { timings: this.options.timings }),
      restore: { meta, loaded },
    });
    this.sessions.set(session.chatId, session);
    return session;
  }

  /** The placeholder pane a chat's meta.json records, without restoring the chat. */
  recordedPane(chatId: ChatId): string | null {
    if (!CHAT_ID.test(chatId)) return null;
    return readChatMeta({ root: this.options.root, chatId })?.pane ?? null;
  }

  /** Closes one chat (its pane is gone) and forgets it. */
  async close(chatId: ChatId): Promise<void> {
    const session = this.sessions.get(chatId);
    if (session === undefined) return;
    this.sessions.delete(chatId);
    await session.close();
  }

  /** The daemon is stopping: end every agent but leave each chat to be restored. */
  async shutdown(): Promise<void> {
    const sessions = [...this.sessions.values()];
    this.sessions.clear();
    await Promise.all(sessions.map((session) => session.shutdown()));
  }

  get(chatId: ChatId): ChatSession | null {
    return this.sessions.get(chatId) ?? null;
  }

  list(): readonly ChatSession[] {
    return [...this.sessions.values()];
  }

  async closeAll(): Promise<void> {
    await Promise.all([...this.sessions.values()].map((session) => session.close()));
  }
}
