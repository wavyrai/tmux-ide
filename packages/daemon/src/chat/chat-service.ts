import { join } from "node:path";
import { resolveRuntimeNamespace } from "../lib/runtime-namespace.js";
import { agentEnvironment } from "./agent-env.js";
import type { AgentLaunch } from "./agent-process.js";
import type { ChatId, HarnessId } from "./chat-model.js";
import { createChatSession, type ChatSession, type ChatTimings } from "./chat-session.js";
import { probeClaudeLogin, type LoginReport } from "./claude-login.js";

/**
 * The daemon's chats on this machine. S2 puts the lane and the actions on top;
 * S3 adds the placeholder pane and restart recovery; S8 adds adapter
 * detection. Nothing here installs an adapter: a missing command fails the
 * chat with the spawn error.
 */

export interface ChatHarness {
  readonly id: HarnessId;
  /** Receives the filtered agent environment (`agentEnvironment`), never the daemon's own. */
  readonly launch: (env: NodeJS.ProcessEnv) => AgentLaunch;
  readonly probeLogin?: (env: NodeJS.ProcessEnv) => Promise<LoginReport>;
}

/** The Claude Code ACP adapter's command, run with the user's own `claude` login. */
export const CLAUDE_CODE_HARNESS: ChatHarness = {
  id: "claude-code",
  launch: (env) => ({ command: "claude-agent-acp", args: [], env }),
  probeLogin: (env) => probeClaudeLogin({ env }),
};

export function defaultChatRoot(): string {
  return join(resolveRuntimeNamespace().stateHome, "chats");
}

export type CreateChatResult =
  | { readonly ok: true; readonly session: ChatSession }
  | { readonly ok: false; readonly reason: string; readonly session: ChatSession | null };

export interface ChatServiceOptions {
  readonly root: string;
  readonly env?: NodeJS.ProcessEnv;
  /** Per-agent environment variables from config, applied after the filter (`agentEnvironment`). */
  readonly agentEnv?: Partial<Record<HarnessId, Readonly<Record<string, string>>>>;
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
    const env = agentEnvironment(
      this.options.env ?? process.env,
      this.options.agentEnv?.[harness.id] ?? {},
    );
    const probe = harness.probeLogin;
    const session = createChatSession({
      harness: harness.id,
      cwd: options.cwd,
      root: this.options.root,
      launch: harness.launch(env),
      ...(probe && { probeLogin: () => probe(env) }),
      ...(this.options.timings && { timings: this.options.timings }),
    });
    this.sessions.set(session.chatId, session);
    const started = await session.start();
    return started.ok ? { ok: true, session } : { ok: false, reason: started.reason, session };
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
