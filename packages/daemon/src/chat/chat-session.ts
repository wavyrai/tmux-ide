import { randomBytes } from "node:crypto";
import {
  ACP_PROTOCOL_VERSION,
  initializeResultSchema,
  loadSessionResultSchema,
  newSessionResultSchema,
  promptResultSchema,
  requestPermissionParamsSchema,
  sessionUpdateParamsSchema,
  sessionUpdateSchema,
  type PermissionOutcome,
  type StopReason,
} from "./acp-schema.js";
import {
  AgentProcess,
  waitWithTimeout,
  type AgentExit,
  type AgentLaunch,
} from "./agent-process.js";
import { ChatEventLog, type ChatMeta, type LoadedChat } from "./chat-event-log.js";
import {
  DEFAULT_TITLE,
  titleFromMessage,
  type ChatId,
  type ChatItem,
  type ChatLiveEvent,
  type ChatLoggedEvent,
  type ChatSavingProblem,
  type ChatSnapshot,
  type ChatStatus,
  type HarnessId,
  type PermissionKey,
  type PermissionOption,
  type PermissionState,
  type ViewerId,
} from "./chat-model.js";
import { ChatTranscript } from "./chat-transcript.js";
import {
  JsonRpcClosedError,
  JsonRpcConnection,
  JsonRpcError,
  type RequestOutcome,
  type RpcId,
} from "./json-rpc.js";
import { unknownLogin, type LoginReport } from "./claude-login.js";
import { logger } from "../lib/log.ts";

/**
 * One chat the daemon owns: an ACP agent child, its session, our items, the
 * event log, the permission queue and the viewers. Viewers come and go; the
 * agent and any waiting permission stay until the chat is stopped or closed.
 */

export interface ChatTimings {
  /** Close: wait this long after closing stdin before SIGTERM to the group. */
  readonly closeGraceMs: number;
  /** Close: wait this long after SIGTERM before SIGKILL. */
  readonly termGraceMs: number;
}

/** The notice a chat gets when a daemon restart cut off its running turn (#893). */
export const DAEMON_RESTART_NOTICE = "Daemon restarted: the turn was interrupted";
const NEW_SESSION_NOTICE =
  "The agent cannot load its earlier session, so this chat goes on in a new session that does not remember the turns above.";

const DEFAULT_TIMINGS: ChatTimings = { closeGraceMs: 2000, termGraceMs: 2000 };
const DEFAULT_EVENT_RING = 4096;

export interface CreateChatSessionOptions {
  readonly chatId?: ChatId;
  readonly harness: HarnessId;
  readonly cwd: string;
  /** The chats directory, normally `~/.tmux-ide/chats`. */
  readonly root: string;
  /** The agent's command, or what works it out each time the agent starts (#933). */
  readonly launch: AgentLaunch | LaunchPreparer;
  readonly probeLogin?: () => Promise<LoginReport>;
  /** Names the agent and its install command when it doesn't start (#933). */
  readonly startHelp?: StartHelp;
  readonly timings?: Partial<ChatTimings>;
  /** How long until saving the history is tried again after it failed. */
  readonly savingRetryMs?: number;
  /** How many recent events a re-attaching viewer can catch up from before it gets a snapshot. */
  readonly eventRing?: number;
  /** The longest ACP message accepted from the agent; a longer one fails the chat. */
  readonly maxMessageChars?: number;
  /**
   * A chat an earlier daemon owned (#893), taken up from its log and meta.json.
   * The session starts dormant, with no agent; the next prompt starts one and
   * resumes the ACP session with `session/load` when the agent can.
   */
  readonly restore?: { readonly meta: ChatMeta; readonly loaded: LoadedChat };
}

/** How a chat names its agent, and the command that installs it, when the agent doesn't start. */
export interface StartHelp {
  readonly agent: string;
  readonly install: string;
  /** Added to a turn the agent refuses with ACP's authRequired error. */
  readonly signedOut?: string;
}

/**
 * Works out the agent's command just before it starts, and may refuse with a
 * reason a person can act on. `note` adds a notice to the chat (progress).
 */
export type LaunchPreparer = (
  note: (text: string) => void,
) => Promise<
  | { readonly ok: true; readonly launch: AgentLaunch }
  | { readonly ok: false; readonly reason: string }
>;

/** ACP's JSON-RPC error code for authRequired: the agent's login is missing or expired. */
const AUTH_REQUIRED_CODE = -32000;

/** PURE: what a chat says when its agent never answered `initialize`. */
export function startFailureText(help: StartHelp, exit: AgentExit): string {
  const head = `Chat couldn't start ${help.agent}`;
  if (exit.kind === "spawn_failed") {
    return /\bENOENT\b/u.test(exit.message)
      ? `${head}: it isn't installed. Run: ${help.install}`
      : `${head}: ${exit.message}.`;
  }
  const how =
    exit.code !== null ? `exited with code ${exit.code}` : `was stopped by ${exit.signal}`;
  return `${head}: it ${how} before it answered.`;
}

export type StartResult = { readonly ok: true } | { readonly ok: false; readonly reason: string };
export type PromptResult =
  | { readonly ok: true; readonly turn: number }
  | { readonly ok: false; readonly reason: "empty" | "not_started" | "agent_gone" | "closed" };
export type AnswerResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly reason: "unknown_permission" | "already_answered" | "not_pending" | "unknown_option";
    };
export type ResumeResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: "not_started" | "agent_gone" | "closed" };
export type CancelResult = { readonly ok: true } | { readonly ok: false; readonly reason: "idle" };

export type ViewerCatchUp =
  | { readonly kind: "snapshot"; readonly snapshot: ChatSnapshot }
  | { readonly kind: "events"; readonly events: readonly ChatLoggedEvent[] };

interface Viewer {
  readonly viewer: ViewerId;
  readonly onEvent: (event: ChatLiveEvent) => void;
  readonly onSaving?: (problem: ChatSavingProblem | null) => void;
}

export interface ViewerAttachment {
  readonly initial: ViewerCatchUp;
  /** Why the history can't be saved now; null while it is saved. */
  readonly saving: ChatSavingProblem | null;
  readonly detach: () => void;
}

interface PendingPermission {
  readonly options: readonly PermissionOption[];
  readonly resolve: (outcome: PermissionOutcome) => void;
}

interface ActiveTurn {
  readonly turn: number;
  readonly done: Promise<void>;
  cancelSent: boolean;
}

export function newChatId(): ChatId {
  return `chat_${randomBytes(9).toString("base64url")}` as ChatId;
}

export function createChatSession(options: CreateChatSessionOptions): ChatSession {
  return new ChatSession(options);
}

export class ChatSession {
  readonly chatId: ChatId;
  readonly cwd: string;
  private readonly options: CreateChatSessionOptions;
  private readonly timings: ChatTimings;
  private readonly transcript: ChatTranscript;
  private readonly log: ChatEventLog;
  private readonly ring: ChatLoggedEvent[] = [];
  private readonly ringSize: number;
  private readonly viewers = new Map<symbol, Viewer>();
  private readonly permissions = new Map<PermissionKey, PendingPermission>();
  private agent: AgentProcess | null = null;
  private rpc: JsonRpcConnection | null = null;
  private sessionId: string | null = null;
  private exitHandled: Promise<void> = Promise.resolve();
  private chain: Promise<void> = Promise.resolve();
  private activeTurn: ActiveTurn | null = null;
  private turnCounter = 0;
  private nextPermission = 1;
  private ending: "none" | "force_stop" | "close" | "shutdown" = "none";
  /** Set while the chat is dormant after a restore: the ACP session to load on the next prompt. */
  private resumeFrom: { readonly acpSessionId: string | null } | null = null;
  /** The tmux pane showing this chat, as recorded in meta.json. */
  private pane: string | null = null;
  /** Why the daemon broke off the connection, when the agent broke the protocol. */
  private protocolFailure: string | null = null;
  /** The running agent answered `initialize`: a later exit is not a start failure. */
  private answered = false;
  /** The launch is being worked out (`LaunchPreparer`): no agent yet, and none may start. */
  private preparing = false;
  /** Observers of every change that are not viewers (S6's pane stamp). */
  private readonly changeListeners = new Set<() => void>();
  /** The last turn ended with no app viewer attached, and none has attached since (S6). */
  private unviewedTurnEnd = false;

  constructor(options: CreateChatSessionOptions) {
    this.options = options;
    this.chatId = options.chatId ?? newChatId();
    this.cwd = options.cwd;
    this.timings = { ...DEFAULT_TIMINGS, ...options.timings };
    this.ringSize = options.eventRing ?? DEFAULT_EVENT_RING;
    this.log = new ChatEventLog(options.root, this.chatId, {
      snapshot: () => this.snapshot(),
      onSaving: (problem) => this.tellViewers((viewer) => viewer.onSaving?.(problem)),
      ...(options.savingRetryMs !== undefined && { retryMs: options.savingRetryMs }),
      ...(options.restore !== undefined && { meta: options.restore.meta }),
    });
    const status: ChatStatus = {
      phase: "starting",
      harness: options.harness,
      title: DEFAULT_TITLE,
      login: null,
      lastStopReason: null,
      mode: null,
      usage: null,
    };
    this.transcript = new ChatTranscript(status, (event) => this.publish(event));
    if (options.restore === undefined) {
      this.transcript.announce();
    } else {
      this.takeUp(options.restore.loaded, options.restore.meta);
    }
  }

  status(): ChatStatus {
    return this.transcript.status;
  }

  agentPid(): number | null {
    return this.agent?.pid ?? null;
  }

  snapshot(): ChatSnapshot {
    return {
      version: 1,
      chatId: this.chatId,
      seq: this.transcript.seq,
      status: this.transcript.status,
      items: structuredClone(this.transcript.items) as ChatItem[],
      omittedItems: 0,
    };
  }

  async start(): Promise<StartResult> {
    if (this.resumeFrom !== null) return { ok: false, reason: "restored chats start on a prompt" };
    return this.launch(null);
  }

  /** Spawns the agent and opens its session; `resume` loads the session a restored chat had. */
  private async launch(
    resume: { readonly acpSessionId: string | null } | null,
  ): Promise<StartResult> {
    if (this.agent !== null || this.preparing) return { ok: false, reason: "already started" };
    let launch: AgentLaunch;
    if (typeof this.options.launch === "function") {
      this.preparing = true;
      try {
        const prepared = await this.options.launch((text) =>
          this.transcript.add(this.turnCounter, { type: "notice", text }),
        );
        // Closed or shut down while the launch was worked out: start nothing.
        if (this.ending !== "none") return { ok: false, reason: "closed" };
        if (!prepared.ok) {
          this.transcript.add(this.turnCounter, { type: "error", text: prepared.reason });
          this.transcript.setStatus({ phase: "failed" });
          this.log.writeSnapshot(this.snapshot());
          return { ok: false, reason: prepared.reason };
        }
        launch = prepared.launch;
      } finally {
        this.preparing = false;
      }
    } else {
      launch = this.options.launch;
    }
    const agent = new AgentProcess(launch, this.cwd);
    this.agent = agent;
    this.answered = false;
    const rpc = new JsonRpcConnection({
      input: agent.child.stdout,
      output: agent.child.stdin,
      onNotification: (method, params) => this.onNotification(method, params),
      onRequest: async (method, params, id) => this.onRequest(method, params, id),
      onOverflow: (limit) => {
        this.protocolFailure = `The agent sent a message longer than ${limit} characters, so the chat was stopped.`;
        agent.signalGroup("SIGKILL");
      },
      ...(this.options.maxMessageChars !== undefined && {
        maxLineChars: this.options.maxMessageChars,
      }),
    });
    this.rpc = rpc;
    this.exitHandled = agent.exited.then((exit) => this.onAgentExit(exit));
    const login = this.options.probeLogin
      ? this.options
          .probeLogin()
          .catch((error: unknown) => {
            logger.warn("chat", "the login check failed", {
              error: error instanceof Error ? error.message : String(error),
            });
            return unknownLogin("the login check failed");
          })
          .then((report) => this.transcript.setStatus({ login: report }))
      : Promise.resolve();
    try {
      const initialized = initializeResultSchema.parse(
        await rpc.request("initialize", {
          protocolVersion: ACP_PROTOCOL_VERSION,
          clientCapabilities: {
            fs: { readTextFile: false, writeTextFile: false },
            terminal: false,
          },
        }),
      );
      this.answered = true;
      let mode: string | null = null;
      const loadable =
        resume?.acpSessionId != null && initialized.agentCapabilities?.loadSession === true
          ? resume.acpSessionId
          : null;
      if (loadable !== null) {
        // sessionId stays null until the load answers, so onNotification drops
        // the agent's replay of the history: the log already has those turns.
        try {
          const loaded = loadSessionResultSchema.parse(
            await rpc.request("session/load", {
              sessionId: loadable,
              cwd: this.cwd,
              mcpServers: [],
            }),
          );
          this.sessionId = loadable;
          mode = loaded?.modes?.currentModeId ?? this.transcript.status.mode;
        } catch (error) {
          if (error instanceof JsonRpcClosedError) throw error;
          // The agent refused the old session: fall through to a new one.
        }
      }
      if (this.sessionId === null) {
        const created = newSessionResultSchema.parse(
          await rpc.request("session/new", { cwd: this.cwd, mcpServers: [] }),
        );
        this.sessionId = created.sessionId;
        mode = created.modes?.currentModeId ?? null;
        if (resume !== null) {
          this.transcript.add(this.turnCounter, { type: "notice", text: NEW_SESSION_NOTICE });
        }
      }
      this.writeMeta();
      await login;
      this.transcript.setStatus({ phase: "idle", mode });
      return { ok: true };
    } catch (error) {
      await login;
      if (error instanceof JsonRpcClosedError) {
        await this.exitHandled;
        const help = this.answered ? undefined : this.options.startHelp;
        return {
          ok: false,
          reason: help
            ? startFailureText(help, await agent.exited)
            : "the agent exited during start",
        };
      }
      const message = error instanceof Error ? error.message : String(error);
      this.transcript.add(this.turnCounter, {
        type: "error",
        text: `Agent start failed: ${message}`,
      });
      this.transcript.setStatus({ phase: "failed" });
      agent.signalGroup("SIGKILL");
      return { ok: false, reason: message };
    }
  }

  attach(options: {
    viewer: ViewerId;
    afterSeq: number | null;
    onEvent: (event: ChatLiveEvent) => void;
    /** Called when saving the history starts to fail, and when it works again. */
    onSaving?: (problem: ChatSavingProblem | null) => void;
  }): ViewerAttachment {
    const key = Symbol(options.viewer);
    const initial = this.catchUp(options.afterSeq);
    const { viewer, onEvent, onSaving } = options;
    this.viewers.set(key, { viewer, onEvent, ...(onSaving && { onSaving }) });
    if (isAppViewer(options.viewer)) this.unviewedTurnEnd = false;
    this.broadcastViewerCount();
    return {
      initial,
      saving: this.log.saving,
      detach: () => {
        if (this.viewers.delete(key)) this.broadcastViewerCount();
      },
    };
  }

  prompt(options: { viewer: ViewerId; text: string; clientMsgId?: string }): Promise<PromptResult> {
    if (options.text.trim().length === 0) return Promise.resolve({ ok: false, reason: "empty" });
    const refused = this.promptRefusal();
    if (refused !== null) return Promise.resolve({ ok: false, reason: refused });
    return this.inOrder<PromptResult>(async () => {
      if (this.isDormant() && !(await this.wake())) return { ok: false, reason: "agent_gone" };
      if (this.activeTurn !== null) await this.steer(this.activeTurn, options.viewer);
      const late = this.promptRefusal();
      if (late !== null) return { ok: false, reason: late };
      return {
        ok: true,
        turn: this.beginTurn(options.viewer, options.text, options.clientMsgId ?? null),
      };
    });
  }

  /** Runs after everything asked before. A failure is this caller's answer, not the queue's end. */
  private inOrder<T>(work: () => Promise<T>): Promise<T | { ok: false; reason: "agent_gone" }> {
    const run = this.chain.then(work).catch((error: unknown) => {
      logger.warn("chat", "a chat request failed", {
        chatId: this.chatId,
        error: error instanceof Error ? error.message : String(error),
      });
      return { ok: false as const, reason: "agent_gone" as const };
    });
    this.chain = run.then(() => undefined);
    return run;
  }

  answer(options: { viewer: ViewerId; key: PermissionKey; optionId: string }): AnswerResult {
    const pending = this.permissions.get(options.key);
    if (pending === undefined) {
      const item = this.transcript.items.find(
        (candidate) => candidate.type === "permission" && candidate.key === options.key,
      );
      if (item?.type !== "permission") return { ok: false, reason: "unknown_permission" };
      return {
        ok: false,
        reason: item.state.status === "answered" ? "already_answered" : "not_pending",
      };
    }
    if (!pending.options.some((option) => option.optionId === options.optionId)) {
      return { ok: false, reason: "unknown_option" };
    }
    this.settlePermission(
      options.key,
      { outcome: "selected", optionId: options.optionId },
      { status: "answered", optionId: options.optionId, by: options.viewer },
    );
    return { ok: true };
  }

  cancel(): CancelResult {
    const turn = this.activeTurn;
    if (turn === null) return { ok: false, reason: "idle" };
    this.cancelPendingPermissions({ status: "cancelled" });
    this.sendCancel(turn);
    return { ok: true };
  }

  /** Kills the agent's process group now. The log stays; S3 resumes with session/load. */
  async forceStop(): Promise<void> {
    const agent = this.agent;
    if (agent === null || agent.hasExited) return;
    if (this.ending === "none") this.ending = "force_stop";
    this.cancelPendingPermissions({ status: "cancelled" });
    agent.signalGroup("SIGKILL");
    await this.exitHandled;
  }

  /** Close the chat: cancel, close stdin, then SIGTERM and SIGKILL the group if it lingers. */
  async close(): Promise<void> {
    const agent = this.agent;
    this.ending = "close";
    if (agent !== null && !agent.hasExited) {
      const turn = this.activeTurn;
      if (turn !== null) {
        this.cancelPendingPermissions({ status: "cancelled" });
        this.sendCancel(turn);
      }
      agent.closeStdin();
      if ((await waitWithTimeout(agent.exited, this.timings.closeGraceMs)) === "timeout") {
        agent.signalGroup("SIGTERM");
        if ((await waitWithTimeout(agent.exited, this.timings.termGraceMs)) === "timeout") {
          agent.signalGroup("SIGKILL");
        }
      }
      await this.exitHandled;
    } else {
      this.transcript.setStatus({ phase: "stopped" });
    }
    this.log.writeSnapshot(this.snapshot());
    this.log.close();
  }

  /**
   * Resume (#895, decision 9): start a restored chat's agent and load its
   * session now, without a prompt. A chat whose agent is already running
   * answers ok. Queued behind any prompt, like one.
   */
  resume(): Promise<ResumeResult> {
    return this.inOrder<ResumeResult>(async () => {
      if (this.isDormant())
        return (await this.wake()) ? { ok: true } : { ok: false, reason: "agent_gone" };
      const refused = this.promptRefusal();
      return refused === null ? { ok: true } : { ok: false, reason: refused };
    });
  }

  /**
   * The daemon is going away; in v1 its agents go with it. Ends the agent
   * without writing an ending to the log, so the next daemon sees the turn
   * this one cut off and says so (`DAEMON_RESTART_NOTICE`).
   */
  async shutdown(): Promise<void> {
    const agent = this.agent;
    if (this.ending === "none") this.ending = "shutdown";
    if (agent !== null && !agent.hasExited) {
      agent.closeStdin();
      agent.signalGroup("SIGTERM");
      if ((await waitWithTimeout(agent.exited, this.timings.termGraceMs)) === "timeout") {
        agent.signalGroup("SIGKILL");
      }
      await this.exitHandled;
    }
    this.log.close();
  }

  /**
   * Calls `listener` after each published event and each viewer-count change,
   * without counting as a viewer. Returns the unsubscribe.
   */
  onChange(listener: () => void): () => void {
    this.changeListeners.add(listener);
    return () => {
      this.changeListeners.delete(listener);
    };
  }

  /** The oldest waiting permission's title, or null when none waits. */
  pendingPermissionTitle(): string | null {
    for (const key of this.permissions.keys()) {
      const item = this.transcript.items.find(
        (candidate) => candidate.type === "permission" && candidate.key === key,
      );
      if (item?.type === "permission") return item.title;
    }
    return null;
  }

  /**
   * Whether the last turn ended while no app viewer was attached, with none
   * attached since. The placeholder pane's own viewer does not count: it is
   * always there.
   */
  turnEndedUnviewed(): boolean {
    return this.unviewedTurnEnd;
  }

  /** Resolves once no prompt is queued and no turn is running. */
  async settled(): Promise<void> {
    for (;;) {
      const chain = this.chain;
      await chain;
      const turn = this.activeTurn;
      if (turn !== null) await turn.done;
      if (chain === this.chain && this.activeTurn === null) break;
    }
    await (this.agent?.hasExited ? this.exitHandled : Promise.resolve());
  }

  private promptRefusal(): "not_started" | "agent_gone" | "closed" | null {
    if (this.ending === "close") return "closed";
    if (this.isDormant()) return null;
    if (this.agent === null) return "not_started";
    if (this.agent.hasExited || this.rpc?.isClosed || this.ending !== "none") return "agent_gone";
    if (this.sessionId === null) return "not_started";
    return null;
  }

  /** Records the tmux pane that shows this chat, so a later daemon takes up only that pane. */
  recordPane(pane: string | null): void {
    this.pane = pane;
    this.writeMeta();
  }

  /** The pane recorded for this chat (see `recordPane`). */
  recordedPane(): string | null {
    return this.pane;
  }

  private writeMeta(): void {
    this.log.writeMeta({
      version: 1,
      chatId: this.chatId,
      harness: this.options.harness,
      cwd: this.cwd,
      acpSessionId: this.sessionId ?? this.resumeFrom?.acpSessionId ?? null,
      pane: this.pane,
    });
  }

  private isDormant(): boolean {
    return this.resumeFrom !== null && this.agent === null && this.ending === "none";
  }

  /** Starts the agent for a restored chat. On failure the chat stays dormant, so the next prompt tries again. */
  private async wake(): Promise<boolean> {
    const from = this.resumeFrom!;
    this.transcript.setStatus({ phase: "starting" });
    const started = await this.launch(from).catch(async (error: unknown) => {
      this.agent?.signalGroup("SIGKILL");
      await this.exitHandled;
      const reason = error instanceof Error ? error.message : String(error);
      this.transcript.add(this.turnCounter, {
        type: "error",
        text: `Agent start failed: ${reason}`,
      });
      this.transcript.setStatus({ phase: "stopped" });
      this.log.writeSnapshot(this.snapshot());
      return { ok: false as const, reason };
    });
    if (started.ok) {
      this.resumeFrom = null;
      return true;
    }
    await this.exitHandled;
    this.agent = null;
    this.rpc = null;
    this.sessionId = null;
    return false;
  }

  /**
   * Takes up a chat an earlier daemon owned. Its agent died with that daemon,
   * so a turn that was running is over: say so, and mark any permission it
   * was waiting on as agent gone.
   */
  private takeUp(loaded: LoadedChat, meta: ChatMeta): void {
    const status = loaded.status ?? this.transcript.status;
    this.transcript.restore({ seq: loaded.seq, status, items: loaded.items });
    for (const item of loaded.items) {
      this.turnCounter = Math.max(this.turnCounter, item.turn);
      if (item.type !== "permission") continue;
      const number = /^p(\d+)$/u.exec(item.key);
      if (number) this.nextPermission = Math.max(this.nextPermission, Number(number[1]) + 1);
      if (item.state.status === "pending") {
        this.transcript.setPermissionState(item.key, { status: "agent_gone" });
      }
    }
    const phase = status.phase;
    if (phase === "running" || phase === "waiting" || phase === "stopping") {
      this.transcript.add(this.turnCounter, { type: "notice", text: DAEMON_RESTART_NOTICE });
    }
    if (phase !== "failed") this.transcript.setStatus({ phase: "stopped" });
    this.resumeFrom = { acpSessionId: meta.acpSessionId };
    this.pane = meta.pane;
    this.log.writeSnapshot(this.snapshot());
  }

  /** A prompt during a turn steers it (owner, #895): deny a waiting permission, cancel, wait for the end. */
  private async steer(turn: ActiveTurn, viewer: ViewerId): Promise<void> {
    for (const [key, pending] of [...this.permissions]) {
      const reject =
        pending.options.find((option) => option.kind === "reject_once") ??
        pending.options.find((option) => option.kind === "reject_always");
      if (reject === undefined) {
        this.settlePermission(key, { outcome: "cancelled" }, { status: "cancelled" });
      } else {
        this.settlePermission(
          key,
          { outcome: "selected", optionId: reject.optionId },
          { status: "answered", optionId: reject.optionId, by: viewer },
        );
      }
    }
    this.sendCancel(turn);
    await turn.done;
  }

  private sendCancel(turn: ActiveTurn): void {
    if (turn.cancelSent) return;
    turn.cancelSent = true;
    this.rpc?.notify("session/cancel", { sessionId: this.sessionId });
    this.transcript.setStatus({ phase: "stopping" });
  }

  private beginTurn(viewer: ViewerId, text: string, clientMsgId: string | null): number {
    const turn = ++this.turnCounter;
    this.transcript.add(turn, { type: "user", text, clientMsgId, by: viewer });
    if (this.transcript.status.title.source === "default") {
      this.transcript.setStatus({
        title: { text: titleFromMessage(text), source: "first_message" },
      });
    }
    this.transcript.setStatus({ phase: "running" });
    const rpc = this.rpc!;
    const active: ActiveTurn = {
      turn,
      cancelSent: false,
      done: (async () => {
        try {
          const result = promptResultSchema.parse(
            await rpc.request("session/prompt", {
              sessionId: this.sessionId,
              prompt: [{ type: "text", text }],
            }),
          );
          this.finishTurn(result.stopReason);
        } catch (error) {
          if (error instanceof JsonRpcClosedError) {
            await this.exitHandled;
          } else {
            const message = error instanceof Error ? error.message : String(error);
            const signedOut =
              error instanceof JsonRpcError && error.code === AUTH_REQUIRED_CODE
                ? this.options.startHelp?.signedOut
                : undefined;
            this.transcript.add(turn, {
              type: "error",
              text: signedOut ? `Agent error: ${message}\n${signedOut}` : `Agent error: ${message}`,
            });
            this.finishTurn(null);
          }
        } finally {
          if (this.activeTurn?.turn === turn) this.activeTurn = null;
          this.log.writeSnapshot(this.snapshot());
        }
      })(),
    };
    this.activeTurn = active;
    return turn;
  }

  private finishTurn(stopReason: StopReason | null): void {
    this.transcript.endRun();
    this.cancelPendingPermissions({ status: "cancelled" });
    if (this.promptRefusal() !== null) return;
    this.unviewedTurnEnd = ![...this.viewers.values()].some(({ viewer }) => isAppViewer(viewer));
    this.transcript.setStatus({ phase: "idle", lastStopReason: stopReason });
  }

  private onNotification(method: string, params: unknown): void {
    if (method !== "session/update") return;
    const envelope = sessionUpdateParamsSchema.safeParse(params);
    if (!envelope.success || envelope.data.sessionId !== this.sessionId) return;
    const update = sessionUpdateSchema.safeParse(envelope.data.update);
    if (!update.success) return;
    this.transcript.applyUpdate(this.activeTurn?.turn ?? this.turnCounter, update.data);
  }

  private onRequest(method: string, params: unknown, id: RpcId): RequestOutcome {
    if (method !== "session/request_permission") return null;
    const request = requestPermissionParamsSchema.parse(params);
    const key = `p${this.nextPermission++}` as PermissionKey;
    const options: PermissionOption[] = request.options.map((option) => ({
      optionId: option.optionId,
      name: option.name,
      kind: option.kind,
    }));
    const turn = this.activeTurn;
    this.transcript.addPermission(turn?.turn ?? this.turnCounter, {
      key,
      toolCallId: request.toolCall.toolCallId,
      title: request.toolCall.title ?? "Permission",
      detail: describeInput(request.toolCall.rawInput),
      options,
    });
    if (turn === null || turn.cancelSent || this.ending !== "none") {
      this.transcript.setPermissionState(key, { status: "cancelled" });
      return { result: { outcome: { outcome: "cancelled" } } };
    }
    this.permissions.set(key, {
      options,
      resolve: (outcome) => this.rpc?.respond(id, { outcome }),
    });
    this.transcript.setStatus({ phase: "waiting" });
    return { deferred: true };
  }

  private settlePermission(
    key: PermissionKey,
    outcome: PermissionOutcome,
    state: PermissionState,
  ): void {
    const pending = this.permissions.get(key);
    if (pending === undefined) return;
    this.permissions.delete(key);
    pending.resolve(outcome);
    this.transcript.setPermissionState(key, state);
    if (this.permissions.size === 0 && this.transcript.status.phase === "waiting") {
      this.transcript.setStatus({ phase: "running" });
    }
  }

  private cancelPendingPermissions(state: PermissionState): void {
    for (const key of [...this.permissions.keys()]) {
      this.settlePermission(key, { outcome: "cancelled" }, state);
    }
  }

  private onAgentExit(exit: AgentExit): void {
    // AgentProcess already sent the group its last SIGKILL in the exit handler.
    this.rpc?.close();
    if (this.ending === "shutdown") {
      this.transcript.endRun();
      return;
    }
    this.cancelPendingPermissions({ status: "agent_gone" });
    this.transcript.endRun();
    if (this.ending === "force_stop") {
      this.transcript.add(this.turnCounter, {
        type: "notice",
        text: "Force stopped: the agent's process group was killed.",
      });
      this.transcript.setStatus({ phase: "stopped" });
    } else if (this.ending === "close") {
      this.transcript.setStatus({ phase: "stopped" });
    } else {
      const tail = this.agent?.stderrTail() ?? [];
      const head =
        this.protocolFailure !== null
          ? this.protocolFailure
          : exit.kind === "spawn_failed"
            ? `The agent could not start: ${exit.message}`
            : `The agent exited with ${exit.code !== null ? `code ${exit.code}` : `signal ${exit.signal}`}.`;
      const help =
        this.protocolFailure === null && !this.answered ? this.options.startHelp : undefined;
      const lines = [head, ...tail, ...(help ? [startFailureText(help, exit)] : [])];
      this.transcript.add(this.turnCounter, { type: "error", text: lines.join("\n") });
      this.transcript.setStatus({ phase: "failed" });
    }
    this.log.writeSnapshot(this.snapshot());
  }

  private catchUp(afterSeq: number | null): ViewerCatchUp {
    const seq = this.transcript.seq;
    const oldest = this.ring[0]?.seq ?? seq + 1;
    if (afterSeq !== null && afterSeq <= seq && afterSeq >= oldest - 1) {
      return { kind: "events", events: this.ring.filter((event) => event.seq > afterSeq) };
    }
    return { kind: "snapshot", snapshot: this.snapshot() };
  }

  private publish(event: ChatLoggedEvent): void {
    this.log.append(event);
    this.ring.push(event);
    if (this.ring.length > this.ringSize) this.ring.shift();
    this.tellViewers((viewer) => viewer.onEvent(event));
    this.notifyChange();
  }

  private tellViewers(tell: (viewer: Viewer) => void): void {
    for (const viewer of [...this.viewers.values()]) {
      try {
        tell(viewer);
      } catch {
        // A broken viewer must not stop the chat.
      }
    }
  }

  private notifyChange(): void {
    for (const listener of [...this.changeListeners]) {
      try {
        listener();
      } catch {
        // A broken observer must not stop the chat.
      }
    }
  }

  private broadcastViewerCount(): void {
    const event: ChatLiveEvent = { type: "viewer.count", count: this.viewers.size };
    this.tellViewers((viewer) => viewer.onEvent(event));
    this.notifyChange();
  }
}

/** The placeholder pane's viewer (`chat-viewer-socket.ts`) is always attached; the app's come and go. */
function isAppViewer(viewer: ViewerId): boolean {
  return !viewer.startsWith("placeholder:");
}

function describeInput(input: unknown): string {
  if (input === undefined || input === null) return "";
  if (typeof input === "string") return input;
  if (typeof input === "object" && "command" in input && typeof input.command === "string") {
    return input.command;
  }
  try {
    return JSON.stringify(input);
  } catch {
    return "";
  }
}
