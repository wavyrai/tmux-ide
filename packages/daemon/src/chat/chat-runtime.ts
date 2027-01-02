import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, isAbsolute } from "node:path";
import { runProgram } from "@tmux-ide/tmux-bridge";
import type { WorkspaceChatCreateArguments, WorkspaceChatCreateResult } from "@tmux-ide/contracts";
import {
  ChatPaneCreateError,
  type ChatPaneBackend,
} from "../command-center/actions/handlers/workspace-chat-create.ts";
import { ChatAgentStamper } from "./chat-agent-state.js";
import type { ChatId, HarnessId } from "./chat-model.js";
import {
  CHAT_PANE_OPTION,
  ChatPaneWatcher,
  createChatPane,
  type ChatPaneTarget,
  type DiscoveredChatPane,
  type TmuxRun,
  type TmuxRunAsync,
} from "./chat-panes.js";
import { resolveCliCommand } from "../lib/cli-command.ts";
import { workInStat } from "../lib/process-work.ts";
import { semanticPaneIdForOperation } from "../lib/workspace-pane-creation.ts";
import { getDefaultWorkspaceRegistry } from "../lib/workspace-registry.ts";
import { resolveRuntimeNamespace, runtimeNamespaceEnvironment } from "../lib/runtime-namespace.ts";
import { bindChatPane, isBoundChatPane, unbindChatPane } from "../terminal/protocol/chat-option.ts";
import type { ChatService } from "./chat-service.js";
import type { ChatSession } from "./chat-session.js";
import {
  defaultChatSocketPath,
  startChatViewerSocket,
  type ChatViewerSocket,
} from "./chat-viewer-socket.js";

/**
 * The daemon's chats as tmux panes (#893): the placeholder panes that show
 * each chat, and the socket the placeholders talk to, over the daemon's one
 * ChatService (the same instance S2's lane serves; the runtime never makes
 * its own).
 *
 * - A chat is created together with its pane. The pane runs
 *   `tmux-ide chat <id>` and carries `@tmux_ide_chat` tied to that process.
 * - The pane watcher respawns a placeholder that died and closes a chat whose
 *   pane is gone (the user closed it).
 * - On start, every pane that still carries a chat stamp brings its chat back
 *   from the log, dormant until its next prompt (`ChatService.restore`).
 * - `dispose` is the daemon stopping: agents end, logs stay, panes stay.
 */

/** The tmux server the chat panes are on, and everything that reaches it. */
export interface ChatTmuxServer {
  /** One server process, never reused; null where the caller has only one (tests). */
  readonly identity: string | null;
  /** Must refuse to run on any other server process: pane ids repeat across servers. */
  readonly run: TmuxRun;
  /** The same tmux as `run`, without blocking; see `ChatRuntimeOptions.runAsync`. */
  readonly runAsync?: TmuxRunAsync;
  readonly workspaces?: ChatWorkspaces;
}

/** The server in use now. Null before the first one, and after one ended without a next one. */
interface ServerSlot {
  current: ChatTmuxServer | null;
}

function runOn(slot: ServerSlot): TmuxRun {
  return (args) => {
    if (slot.current === null) throw new Error("no tmux server is running yet");
    return slot.current.run(args);
  };
}

function runAsyncOn(slot: ServerSlot): TmuxRunAsync {
  return async (args, signal) => {
    if (slot.current === null) throw new Error("no tmux server is running yet");
    return tmuxAsync(slot.current, args, signal);
  };
}

export interface ChatRuntimeOptions {
  /** The daemon's one ChatService, shared with the chat lane. */
  readonly service: ChatService;
  /** The placeholders' socket, normally `<runtimeDir>/chat/chat.sock`. */
  readonly socketPath: string;
  /** The daemon's pinned tmux runner; null when no server runs yet (`useServer` gives one). */
  readonly run: TmuxRun | null;
  /** The server process `run` is fenced to. */
  readonly serverIdentity?: string;
  /** The placeholder's argv before `chat <id>`, e.g. `[node, cli.js]`. */
  readonly cli: readonly string[];
  /** The placeholder pane's whole environment (runtime namespace, PATH, HOME…). */
  readonly paneEnv: Readonly<Record<string, string>>;
  readonly watchIntervalMs?: number;
  /** Where the runtime reports what it could not do; the daemon passes its log. */
  readonly log?: (message: string) => void;
  /**
   * The daemon's workspaces, for a target named by workspace and semantic
   * pane (#922): the workspace's tmux session and its project directory.
   */
  readonly workspaces?: ChatWorkspaces;
  /** A process's terminal foreground group (`ps -o tpgid=`), or null; tests pass their own. */
  readonly foregroundGroup?: (pid: string) => string | null;
  /** A process's command line, for the take-up check; defaults to `ps`. Tests pass their own. */
  readonly commandLine?: (pid: number) => string | null;
  /**
   * The name of a stopped process below `pid` (a Ctrl-Z'd job), null when
   * there is none, undefined when `ps` can't say. Defaults to `ps`.
   */
  readonly stoppedChild?: (pid: string) => string | null | undefined;
  /** The children of `pid` with their command lines, or null; defaults to `ps`. */
  readonly shellChildren?: (pid: string) => Array<{ pid: string; command: string }> | null;
  /** How long ago `pid` started, in ms, or null; defaults to `ps -o etime=`. */
  readonly processAgeMs?: (pid: string) => number | null;
  /** What `pid` did so far, or null when nobody can say; defaults to `ps` or `/proc`. */
  readonly workDone?: (pid: string) => string | null;
  /**
   * The same tmux as `run`, without blocking: `here`'s busy check, its
   * startup wait, the pane watcher and the agent stamps go through it, so
   * they never stall other panes' streams. Without it they fall back to `run`.
   */
  readonly runAsync?: TmuxRunAsync;
  /** The clock and timer of the panes' agent stamps (S6); tests pass their own. */
  readonly agentStamps?: {
    readonly nowSec?: () => number;
    readonly every?: (ms: number, fn: () => void) => () => void;
  };
}

export interface ChatWorkspaces {
  get(name: string): { readonly sessionName: string; readonly projectDir: string } | null;
}

/** The pane stamp every semantic route addresses a pane by. */
const SEMANTIC_PANE_OPTION = "@tmux_ide_pane_id";
/** Shells a pane idles at, for `placement: "here"` (a login shell shows as `-zsh`). */
const COMMON_SHELLS: ReadonlySet<string> = new Set([
  "sh",
  "bash",
  "zsh",
  "fish",
  "dash",
  "ksh",
  "mksh",
  "tcsh",
  "csh",
  "nu",
  "elvish",
  "xonsh",
  "pwsh",
]);

/** A semantic pane id's shape (the contract's portable id); safe inside a tmux format. */
const SEMANTIC_PANE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/u;

export interface CreateChatPaneRequest {
  readonly harness: HarnessId;
  /** Stamped on the new pane as `@tmux_ide_pane_id`, so clients can address it. */
  readonly semanticPaneId?: string;
  readonly target: ChatPaneTarget;
  readonly split?: "right" | "down";
  readonly size?: number;
  /** The agent's working directory; also the pane's. */
  readonly cwd: string;
}

export type CreateChatPaneResult =
  | {
      readonly ok: true;
      readonly chatId: ChatId;
      readonly pane: string;
      readonly session: string;
      readonly window: string;
    }
  | { readonly ok: false; readonly stage: "agent" | "pane"; readonly reason: string };

/**
 * This runtime's entries in S2's binding registry (`bindChatPane`): the
 * placeholder pid it started (or took up) for each chat. A badge counts only
 * for a bound pid, so a pane that stamps itself is not a chat pane.
 */
class PaneBindings {
  private readonly pids = new Map<ChatId, number>();

  bind(chatId: ChatId, pid: number): void {
    this.pids.set(chatId, pid);
    bindChatPane(chatId, pid);
  }

  unbind(chatId: ChatId): void {
    const pid = this.pids.get(chatId);
    this.pids.delete(chatId);
    if (pid !== undefined) unbindChatPane(chatId, pid);
  }

  unbindAll(): void {
    for (const chatId of [...this.pids.keys()]) this.unbind(chatId);
  }
}

/** How long a stopping daemon waits for the panes' last stamps. */
export const RELEASE_LIMIT_MS = 2_000;

/**
 * S6 (#896): each chat pane's agent stamp (`@agent_state` and its texts), so
 * Home and the sidebar list the chat like any agent.
 */
class PaneStamps {
  private readonly stampers = new Map<ChatId, ChatAgentStamper>();
  private released = false;

  constructor(
    private readonly options: ChatRuntimeOptions,
    private readonly run: TmuxRunAsync,
  ) {}

  start(session: ChatSession, pane: string): void {
    if (this.released) return;
    this.stop(session.chatId);
    const log = this.options.log;
    this.stampers.set(
      session.chatId,
      new ChatAgentStamper({
        run: this.run,
        pane,
        facts: () => {
          const status = session.status();
          return {
            phase: status.phase,
            title: status.title.text,
            pendingPermissionTitle: session.pendingPermissionTitle(),
            turnEndedUnviewed: session.turnEndedUnviewed(),
          };
        },
        subscribe: (listener) => session.onChange(listener),
        ...(this.options.agentStamps?.nowSec && { nowSec: this.options.agentStamps.nowSec }),
        ...(this.options.agentStamps?.every && { every: this.options.agentStamps.every }),
        ...(log && { log: (message: string) => log(`chat ${session.chatId}: ${message}`) }),
      }),
    );
  }

  moveTo(chatId: ChatId, pane: string): void {
    this.stampers.get(chatId)?.moveTo(pane);
  }

  stop(chatId: ChatId): void {
    this.stampers.get(chatId)?.stop();
    this.stampers.delete(chatId);
  }

  /**
   * The daemon is stopping and its agents with it: every pane says idle. A
   * tmux that does not answer holds this up for {@link RELEASE_LIMIT_MS} in all:
   * its cancelled clients end by themselves. No stamp starts after this.
   */
  async releaseAll(): Promise<void> {
    this.released = true;
    const stampers = [...this.stampers.values()];
    this.stampers.clear();
    let limit: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      Promise.all(stampers.map((stamper) => stamper.release())),
      new Promise<void>((resolve) => (limit = setTimeout(resolve, RELEASE_LIMIT_MS))),
    ]);
    clearTimeout(limit);
    for (const stamper of stampers) stamper.stop();
  }
}

/**
 * Takes up the chats whose panes are on the server the watcher runs on, from
 * this daemon's records. Each session comes back dormant, tracked and bound.
 */
function takeUpPanes(
  options: ChatRuntimeOptions,
  panes: ChatPaneWatcher,
  bindings: PaneBindings,
): { session: ChatSession; pane: string }[] {
  const { service } = options;
  const log = options.log ?? (() => {});
  let discovered: DiscoveredChatPane[] = [];
  try {
    discovered = panes.discover();
  } catch (error) {
    log(`chat panes: tmux could not be listed, so no chat was restored: ${String(error)}`);
  }
  const taken: { session: ChatSession; pane: string }[] = [];
  const commandLine = options.commandLine ?? psCommandLine;
  for (const found of discovered) {
    // Take up only the pane this daemon recorded for the chat, and only
    // while it runs our placeholder for that chat (#893 review, PM decision).
    // A pane that stamped itself is left alone: never tracked, never bound.
    if (service.recordedPane(found.chatId) !== found.pane) {
      log(`chat pane ${found.pane}: not the pane recorded for ${found.chatId}; left alone`);
      continue;
    }
    if (
      found.pid !== null &&
      !isPlaceholderFor(commandLine(found.pid), options.cli, found.chatId)
    ) {
      log(`chat pane ${found.pane}: its process is not the placeholder of ${found.chatId}`);
      continue;
    }
    const session = service.restore({ chatId: found.chatId });
    if (session === null) {
      log(`chat pane ${found.pane}: no record of ${found.chatId} on this machine`);
      continue;
    }
    panes.track(found.chatId, found.harness, found.pane);
    // A dead pane is bound when the watcher respawns it.
    if (found.pid !== null) bindings.bind(found.chatId, found.pid);
    taken.push({ session, pane: found.pane });
  }
  return taken;
}

const NO_SERVER = "No tmux server is running yet.";

/** How many recent `workspace.chat.create` operations a retry can replay. */
const REMEMBERED_OPERATIONS = 64;

export class ChatRuntime implements ChatPaneBackend {
  private disposed = false;
  private readonly operations = new Map<
    string,
    { readonly intent: string; readonly result: Promise<WorkspaceChatCreateResult> }
  >();

  private constructor(
    readonly service: ChatService,
    readonly panes: ChatPaneWatcher,
    private readonly socket: ChatViewerSocket,
    private readonly options: ChatRuntimeOptions,
    /** The chats taken up from an earlier daemon when this one started. */
    readonly restored: readonly ChatSession[],
    /** The chats this runtime bound in S2's registry, so dispose can unbind them. */
    private readonly bindings: PaneBindings,
    private readonly stamps: PaneStamps,
    private readonly server: ServerSlot,
  ) {}

  /**
   * Whether `panePid` is the placeholder this daemon started (or took up after
   * a restart) for `chatId`. The `@tmux_ide_chat` stamp alone is not proof:
   * any process of the user can stamp its own pane with its own pid. S2's
   * badge asks this before it paints a chat.
   */
  isBoundChatPane(chatId: ChatId, panePid: number | string): boolean {
    const pid = Number(panePid);
    return Number.isSafeInteger(pid) && isBoundChatPane(chatId, pid);
  }

  static async start(options: ChatRuntimeOptions): Promise<ChatRuntime> {
    const log = options.log ?? (() => {});
    const service = options.service;
    const bindings = new PaneBindings();
    const server: ServerSlot = {
      current:
        options.run === null
          ? null
          : {
              identity: options.serverIdentity ?? null,
              run: options.run,
              ...(options.runAsync && { runAsync: options.runAsync }),
              ...(options.workspaces && { workspaces: options.workspaces }),
            },
    };
    const run = runOn(server);
    const stamps = new PaneStamps(options, runAsyncOn(server));
    const panes = new ChatPaneWatcher({
      run,
      runAsync: runAsyncOn(server),
      command: (chatId) => placeholderCommand(options.cli, chatId),
      env: () => options.paneEnv,
      cwd: (chatId) => service.get(chatId)?.cwd ?? homedir(),
      onRespawned: (chatId, pane, pid) => {
        bindings.bind(chatId, pid);
        stamps.moveTo(chatId, pane);
      },
      onClosed: (chatId) => {
        bindings.unbind(chatId);
        stamps.stop(chatId);
        void service.close(chatId).catch((error: unknown) => {
          log(`chat ${chatId}: close after its pane went away failed: ${String(error)}`);
        });
      },
      ...(options.watchIntervalMs !== undefined && { intervalMs: options.watchIntervalMs }),
    });
    const taken = server.current === null ? [] : takeUpPanes(options, panes, bindings);
    const restored = [...new Set(taken.map(({ session }) => session))];
    const socket = await startChatViewerSocket({ path: options.socketPath, chats: service });
    for (const { session, pane } of taken) stamps.start(session, pane);
    panes.start();
    return new ChatRuntime(service, panes, socket, options, restored, bindings, stamps, server);
  }

  /**
   * The daemon's tmux server is now `next`: its first one, or another one in
   * the old one's place. The chats of another server ended with their panes.
   * They are let go before anything runs on `next`, where a pane can have the
   * same id. Then the chats whose panes are on `next` are taken up, as at start.
   */
  useServer(next: ChatTmuxServer): void {
    if (this.disposed) return;
    const previous = this.server.current;
    if (previous !== null && previous.identity !== null && previous.identity === next.identity) {
      this.server.current = next;
      return;
    }
    this.letChatsGo();
    this.server.current = next;
    for (const { session, pane } of takeUpPanes(this.options, this.panes, this.bindings)) {
      this.stamps.start(session, pane);
    }
  }

  /**
   * The daemon's tmux server ended and there is no other one yet. Its chats
   * ended with their panes. Only for a server whose process is gone: one that
   * is slow, or lost its socket file, still has the panes.
   */
  serverEnded(): void {
    if (this.disposed) return;
    this.letChatsGo();
    this.server.current = null;
  }

  private letChatsGo(): void {
    const log = this.options.log ?? (() => {});
    for (const chatId of this.panes.trackedChats()) {
      this.panes.untrack(chatId);
      this.bindings.unbind(chatId);
      this.stamps.stop(chatId);
      void this.service.close(chatId).catch((error: unknown) => {
        log(`chat ${chatId}: close after its tmux server went away failed: ${String(error)}`);
      });
    }
  }

  /** Starts a chat and splits its placeholder pane. A pane that can't be made closes the chat. */
  async createChat(request: CreateChatPaneRequest): Promise<CreateChatPaneResult> {
    const server = this.server.current;
    if (server === null) return { ok: false, stage: "pane", reason: NO_SERVER };
    return this.createChatOn(server, request);
  }

  private async createChatOn(
    server: ChatTmuxServer,
    request: CreateChatPaneRequest,
  ): Promise<CreateChatPaneResult> {
    const created = await this.service.create({ harness: request.harness, cwd: request.cwd });
    if (!created.ok) {
      if (created.session !== null) await this.service.close(created.session.chatId);
      return { ok: false, stage: "agent", reason: created.reason };
    }
    const chatId = created.session.chatId;
    try {
      // The agent took a while to start. The target is a pane of `server`.
      if (this.server.current?.identity !== server.identity) {
        throw new Error("The tmux server was replaced while the chat started.");
      }
      const pane = createChatPane({
        run: server.run,
        chatId,
        harness: request.harness,
        target: request.target,
        ...(request.split && { split: request.split }),
        ...(request.size !== undefined && { size: request.size }),
        cwd: request.cwd,
        env: this.options.paneEnv,
        command: placeholderCommand(this.options.cli, chatId),
      });
      if (request.semanticPaneId !== undefined) {
        try {
          server.run([
            "set-option",
            "-p",
            "-t",
            pane.pane,
            SEMANTIC_PANE_OPTION,
            request.semanticPaneId,
          ]);
        } catch (error) {
          // A pane this chat split is removed; a pane it took over is the user's.
          if (!("inPlace" in request.target)) {
            try {
              server.run(["kill-pane", "-t", pane.pane]);
            } catch {
              // The pane is gone already.
            }
          }
          throw error;
        }
      }
      this.panes.track(chatId, request.harness, pane.pane);
      created.session.recordPane(pane.pane);
      this.bindings.bind(chatId, pane.pid);
      this.stamps.start(created.session, pane.pane);
      return { ok: true, chatId, pane: pane.pane, session: pane.session, window: pane.window };
    } catch (error) {
      await this.service.close(chatId);
      return {
        ok: false,
        stage: "pane",
        reason: error instanceof Error ? error.message : String(error),
      };
    }
  }

  /**
   * `workspace.chat.create`. A retried operation id gets the first attempt's
   * answer instead of a second agent; a failed attempt may be retried.
   */
  create(request: {
    readonly operationId: string;
    readonly intent: WorkspaceChatCreateArguments;
  }): Promise<WorkspaceChatCreateResult> {
    const intent = JSON.stringify(request.intent);
    const held = this.operations.get(request.operationId);
    if (held !== undefined) {
      if (held.intent !== intent) {
        return Promise.reject(
          new ChatPaneCreateError("bad_request", "That operation id was used for another chat."),
        );
      }
      return held.result;
    }
    const result = this.createForIntent(request.intent, request.operationId);
    this.operations.set(request.operationId, { intent, result });
    while (this.operations.size > REMEMBERED_OPERATIONS) {
      this.operations.delete(this.operations.keys().next().value!);
    }
    result.catch(() => {
      if (this.operations.get(request.operationId)?.result === result) {
        this.operations.delete(request.operationId);
      }
    });
    return result;
  }

  private async createForIntent(
    intent: WorkspaceChatCreateArguments,
    operationId: string,
  ): Promise<WorkspaceChatCreateResult> {
    const { target } = intent;
    // One server for the whole request: its pane ids mean nothing on another.
    const server = this.server.current;
    if (server === null) throw new ChatPaneCreateError("bad_request", NO_SERVER);
    let workspace: { readonly sessionName: string; readonly projectDir: string } | null = null;
    let targetPane: string;
    if ("pane" in target) {
      targetPane = target.pane;
    } else {
      workspace = (server.workspaces ?? getDefaultWorkspaceRegistry()).get(target.workspaceName);
      if (workspace === null) {
        throw new ChatPaneCreateError(
          "bad_request",
          `There is no workspace ${target.workspaceName}.`,
        );
      }
      targetPane = this.semanticPane(server, workspace.sessionName, target.semanticPaneId);
    }
    const factsFormat = [
      "display-message",
      "-p",
      "-t",
      targetPane,
      [
        "#{session_id}",
        "#{window_id}",
        "#{pane_id}",
        "#{session_path}",
        "#{pane_current_path}",
        "#{pane_current_command}",
        `#{${SEMANTIC_PANE_OPTION}}`,
        `#{${CHAT_PANE_OPTION}}`,
        "#{pane_pid}",
        "#{pane_start_command}",
      ].join("\t"),
    ];
    let facts: string[];
    try {
      facts = server.run(factsFormat).replace(/\n$/u, "").split("\t");
    } catch {
      throw new ChatPaneCreateError("bad_request", `There is no pane ${targetPane}.`);
    }
    const [
      session = "",
      window = "",
      pane = "",
      sessionPath = "",
      panePath = "",
      foreground = "",
      paneStamp = "",
      chatStamp = "",
      panePid = "",
      ...startWords
    ] = facts;
    const startCommand = startWords.join("\t");
    if (pane !== targetPane || !/^\$\d+$/u.test(session) || !/^@\d+$/u.test(window)) {
      throw new ChatPaneCreateError("bad_request", `There is no pane ${targetPane}.`);
    }
    // The session's project (#922): the workspace's directory, else the
    // directory tmux started the session in, else where the pane is now.
    const cwd =
      [workspace?.projectDir, sessionPath, panePath].find(
        (path): path is string => path !== undefined && isAbsolute(path),
      ) ?? homedir();
    const here = intent.placement === "here";
    if (here && chatStamp !== "") {
      throw new ChatPaneCreateError("bad_request", `Pane ${pane} is a chat already.`);
    }
    // `here` replaces the pane's process, so it takes only a pane idle at its
    // shell: the picker's fresh pane is, once its shell has started; a
    // running program never is.
    if (here) {
      const busy = await this.settledBusyProgram(
        server,
        foreground,
        panePid,
        startCommand,
        factsFormat,
      );
      if (busy !== null) {
        throw new ChatPaneCreateError(
          "bad_request",
          `That pane is busy: ${busy} is running in it.`,
        );
      }
    }
    // A pane taken over keeps the id it has; a new pane gets the split verb's.
    const kept = here && paneStamp !== "" ? paneStamp : null;
    const semanticPaneId = kept ?? semanticPaneIdForOperation(operationId);
    const created = await this.createChatOn(server, {
      harness: intent.harness,
      target: here
        ? { session, window, pane, inPlace: true }
        : intent.placement === "window"
          ? { session, newWindow: true }
          : { session, window, sourcePane: pane },
      split: intent.placement === "down" ? "down" : "right",
      cwd,
      ...(kept === null && { semanticPaneId }),
    });
    if (!created.ok) {
      throw new ChatPaneCreateError(
        created.stage === "agent" ? "harness_unavailable" : "pane_creation_failed",
        created.reason,
      );
    }
    return {
      chatId: created.chatId,
      pane: created.pane,
      session: created.session,
      window: created.window,
      semanticPaneId,
    };
  }

  /**
   * What keeps a pane from being taken over, or null when it is idle. While
   * the pane's shell is younger than SHELL_START_MS its startup files may
   * still run in front (Ubuntu's `locale`, a slow rc), so the check is
   * re-read until the pane is idle or that time is up (#922 N4).
   *
   * One idle look isn't enough: between two rounds of a loop the shell is in
   * front as well, and the chat would end that loop. So it must look idle
   * QUIET_LOOKS times in a row, and have done no work in between (#1198).
   * Every read here is asynchronous (`runAsync`,
   * `execFile`), so the wait never blocks the daemon's other panes.
   */
  private async settledBusyProgram(
    server: ChatTmuxServer,
    foreground: string,
    panePid: string,
    startCommand: string,
    format: readonly string[],
  ): Promise<string | null> {
    let busyUntil: number | undefined;
    let idleSince: number | undefined;
    let quiet = 0;
    let before: string | null = null;
    for (;;) {
      const look = await this.busyProgram(server, foreground, panePid, startCommand);
      const work = "shell" in look ? await this.shellWork(look.shell) : null;
      quiet = work === null ? 0 : work === before ? quiet + 1 : 1;
      before = work;
      if (quiet === QUIET_LOOKS) return null;
      const busy = "busy" in look ? look.busy : "a program";
      if (work === null && busyUntil === undefined) {
        const age = this.options.processAgeMs
          ? this.options.processAgeMs(panePid)
          : await psAgeMs(panePid);
        busyUntil = Date.now() + SHELL_START_MS - (age ?? SHELL_START_MS);
      }
      if (work === null && Date.now() >= busyUntil!) return busy;
      // It looks idle but goes on working. Slow looks alone are no reason to give up.
      if (work !== null) idleSince ??= Date.now();
      if (quiet === 1 && Date.now() >= idleSince! + SHELL_START_MS) return busy;
      await new Promise((resolve) => setTimeout(resolve, 100));
      let facts: string[];
      try {
        facts = (await tmuxAsync(server, format)).replace(/\n$/u, "").split("\t");
      } catch {
        return busy;
      }
      const [, , , , , now = "", , , pid = "", ...start] = facts;
      if (pid !== panePid) return busy;
      foreground = now;
      startCommand = start.join("\t");
    }
  }

  private async shellWork(pid: string): Promise<string | null> {
    return this.options.workDone ? this.options.workDone(pid) : workDoneAsync(pid);
  }

  /**
   * The program that keeps a pane from being idle at its shell, else that shell.
   *
   * A pane is idle at its shell (#922 reviews 3 and 4) when its foreground
   * is a shell; it was started as a bare shell (no command, or a shell with
   * only options); its own command line is a bare shell too, because
   * `exec bash -c '<script>'` keeps the pane's pid and foreground group; and
   * the terminal's foreground process group is the shell itself, so no job
   * it started runs in front. No job of it may be stopped either: a
   * suspended editor with unsaved work must never be killed (PM decision,
   * 3 Dec).
   *
   * Known limits, which no process check can see or which the PM accepted
   * (3 Dec): a running background job (`cmd &`, and `wait` on one), `read`
   * at the prompt, a loop of builtins in the shell itself, and a shell that
   * runs a script without job control (`exec bash < script.sh`, a script as
   * `ENV` of `exec sh`), whose children stay in the shell's own group.
   * Prompt helpers (a zsh async worker, a helper an rc starts with `&`) are
   * running children too, and must not make a fresh pane busy.
   */
  private async busyProgram(
    server: ChatTmuxServer,
    foreground: string,
    panePid: string,
    startCommand: string,
  ): Promise<{ readonly busy: string } | { readonly shell: string }> {
    const busy = { busy: foreground || "a program" };
    let configured = "";
    try {
      configured = basename(
        (await tmuxAsync(server, ["show-options", "-gqv", "default-shell"])).trim(),
      );
    } catch {
      configured = "";
    }
    const isShell = (command: string): boolean => {
      const name = command.replace(/^-/u, "");
      return name !== "" && (name === configured || COMMON_SHELLS.has(name));
    };
    if (!isShell(foreground) || !/^[1-9]\d*$/u.test(panePid)) return busy;
    if (startCommand.trim() !== "" && !isBareShell(startCommand, isShell)) return busy;
    const line = this.options.commandLine
      ? this.options.commandLine(Number(panePid))
      : await psCommandLineAsync(Number(panePid));
    if (line === null) return busy;
    // The shell itself: the pane's process, or the one child of the
    // `sh -c <shell>` that Ubuntu's dash forks it from instead of exec'ing
    // it (#513 CI). That child must be the very bare shell the wrapper runs.
    let shellPid = panePid;
    if (!isBareShell(line, isShell)) {
      const shell = wrappedShell(line, isShell);
      if (shell === null) return busy;
      const children = this.options.shellChildren
        ? this.options.shellChildren(panePid)
        : await psChildrenAsync(panePid);
      if (children === null || children.length !== 1) return busy;
      const [child] = children;
      if (!child || child.command.trim() !== shell || !/^[1-9]\d*$/u.test(child.pid)) return busy;
      shellPid = child.pid;
    }
    const group = this.options.foregroundGroup
      ? this.options.foregroundGroup(shellPid)
      : await psForegroundGroupAsync(shellPid);
    if (group === null || group !== shellPid) return busy;
    const stopped = this.options.stoppedChild
      ? this.options.stoppedChild(panePid)
      : await psStoppedChildAsync(panePid);
    if (stopped === undefined) return { busy: "a program" };
    return stopped === null ? { shell: shellPid } : { busy: stopped };
  }

  /**
   * The one pane in `sessionName` stamped `semanticPaneId`. The session is
   * named exactly (`=name:`, so tmux never falls back to a prefix match), and
   * tmux compares the stamps itself, so a stamp's text never reaches the
   * output: only pane ids do (#922 review).
   */
  private semanticPane(
    server: ChatTmuxServer,
    sessionName: string,
    semanticPaneId: string,
  ): string {
    if (!SEMANTIC_PANE_ID.test(semanticPaneId)) {
      throw new ChatPaneCreateError("bad_request", `There is no pane ${semanticPaneId}.`);
    }
    let listing: string;
    try {
      listing = server.run([
        "list-panes",
        "-s",
        "-t",
        `=${sessionName}:`,
        "-F",
        `#{?#{==:#{${SEMANTIC_PANE_OPTION}},${semanticPaneId}},#{pane_id},}`,
      ]);
    } catch {
      throw new ChatPaneCreateError("bad_request", `There is no session ${sessionName}.`);
    }
    const panes = new Set(listing.split("\n").filter((line) => /^%\d+$/u.test(line)));
    if (panes.size !== 1) {
      throw new ChatPaneCreateError("bad_request", `There is no pane ${semanticPaneId}.`);
    }
    return [...panes][0]!;
  }

  /** The daemon is stopping. Agents end (v1); logs and panes stay for the next daemon. */
  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.panes.stop();
    const released = this.stamps.releaseAll();
    this.bindings.unbindAll();
    await this.socket.close();
    await this.service.shutdown();
    await released;
  }
}

/** A tmux call that never blocks: `runAsync` when the daemon gives one. */
function tmuxAsync(
  server: ChatTmuxServer,
  args: readonly string[],
  signal?: AbortSignal,
): Promise<string> {
  if (server.runAsync) return server.runAsync(args, signal);
  return new Promise((resolve) => resolve(server.run(args)));
}

/** How long a fresh pane's shell may run its startup files in front (#922 N4). */
const SHELL_START_MS = 3000;
/** Looks in a row, 0.1 s apart, at which a shell must be idle and have done nothing. */
const QUIET_LOOKS = 5;

/** `ps` with `args`, without blocking; null when it fails. */
async function psAsync(args: readonly string[]): Promise<string | null> {
  try {
    return await runProgram("ps", args, { limitMs: 2000 });
  } catch {
    return null;
  }
}

/** `ps`'s command line for `pid`, or null when it has none. */
async function psCommandLineAsync(pid: number): Promise<string | null> {
  const out = (await psAsync(["-ww", "-o", "command=", "-p", String(pid)]))?.trim() ?? "";
  return out.length > 0 ? out : null;
}

/** The terminal foreground process group of `pid`, or null when `ps` can't say. */
async function psForegroundGroupAsync(pid: string): Promise<string | null> {
  return (await psAsync(["-o", "tpgid=", "-p", pid]))?.trim() ?? null;
}

/**
 * A shell with only options after it (`zsh -l`, `-zsh`, `bash --norc`):
 * no script, no command, no short option cluster holding `c`, and no long
 * option with a value (`--command=<cmd>`).
 */
function isBareShell(commandLine: string, isShell: (command: string) => boolean): boolean {
  const [first = "", ...rest] = commandLine
    .trim()
    .replace(/^"(.*)"$/u, "$1")
    .split(/\s+/u);
  return (
    isShell(basename(first)) &&
    rest.every((word) => /^--[a-z][a-z-]*$/u.test(word) || /^-[abd-z]+$/u.test(word))
  );
}

/**
 * The bare shell a `<shell> -c <bare shell>` line runs, or null: tmux runs a
 * default-command through the default shell's -c, and Ubuntu's dash forks
 * it as a child instead of exec'ing it (#513 CI).
 */
function wrappedShell(line: string, isShell: (command: string) => boolean): string | null {
  const match = /^(\S+) -c (.+)$/u.exec(line.trim());
  if (!match) return null;
  const [, runner = "", command = ""] = match;
  if (!isShell(basename(runner))) return null;
  return isBareShell(command, isShell) ? command.trim() : null;
}

/** The children of `pid` with their command lines, or null when `ps` can't say. */
async function psChildrenAsync(
  pid: string,
): Promise<Array<{ pid: string; command: string }> | null> {
  const out = await psAsync(["-A", "-ww", "-o", "pid=,ppid=,command="]);
  if (out === null) return null;
  return out
    .split("\n")
    .map((row) => /^\s*(\d+)\s+(\d+)\s+(.*)$/u.exec(row))
    .filter((match): match is RegExpExecArray => match !== null && match[2] === pid)
    .map(([, child = "", , command = ""]) => ({ pid: child, command }));
}

/**
 * What `pid` did so far, or null when nobody can say. macOS counts CPU time in
 * hundredths of a second.
 */
async function workDoneAsync(pid: string): Promise<string | null> {
  if (process.platform !== "linux")
    return (await psAsync(["-o", "time=", "-p", pid]))?.trim() || null;
  return readFile(`/proc/${pid}/stat`, "utf8").then(workInStat, () => null);
}

/** How long ago `pid` started, from `ps -o etime=` ([[dd-]hh:]mm:ss), or null. */
async function psAgeMs(pid: string): Promise<number | null> {
  try {
    const out = ((await psAsync(["-o", "etime=", "-p", pid])) ?? "").trim();
    const match = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/u.exec(out);
    if (!match) return null;
    const [, days = "0", hours = "0", minutes = "0", seconds = "0"] = match;
    return (
      (((Number(days) * 24 + Number(hours)) * 60 + Number(minutes)) * 60 + Number(seconds)) * 1000
    );
  } catch {
    return null;
  }
}

const psStoppedChildAsync = async (pid: string) =>
  stoppedChildIn(await psAsync(["-A", "-o", "pid=,ppid=,stat=,comm="]), pid);

/**
 * PURE. The name of a stopped process below `pid` (`ps` state T), null when
 * none is, undefined when `ps` can't say: also when its list lacks `pid`.
 */
export function stoppedChildIn(out: string | null, pid: string): string | null | undefined {
  if (out === null) return undefined;
  const rows = out
    .split("\n")
    .map((line) => /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/u.exec(line))
    .filter((match): match is RegExpExecArray => match !== null);
  if (!rows.some(([, id]) => id === pid)) return undefined;
  const below = new Set([pid]);
  for (let grew = true; grew; ) {
    grew = false;
    for (const [, child = "", parent = ""] of rows)
      if (!below.has(child) && below.has(parent)) {
        below.add(child);
        grew = true;
      }
  }
  const stopped = rows.find(
    ([, child = "", , stat = ""]) => child !== pid && below.has(child) && stat.startsWith("T"),
  );
  return stopped ? basename((stopped[4] ?? "").trim()) || "a program" : null;
}

/** `ps`'s command line for `pid`, or null when it has none. */
function psCommandLine(pid: number): string | null {
  try {
    const out = execFileSync("ps", ["-ww", "-o", "command=", "-p", String(pid)], {
      encoding: "utf8",
      timeout: 2000,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return out.length > 0 ? out : null;
  } catch {
    return null;
  }
}

/**
 * Whether a command line is a placeholder for `chatId`: `ps` prints argv
 * joined by spaces, so it must end in ` chat <chatId>` and name the CLI entry
 * by its file name (`cli.js`). The file name, not the whole path: a daemon
 * upgraded to a new install directory still takes up the placeholders the old
 * one started.
 */
export function isPlaceholderFor(
  commandLine: string | null,
  cli: readonly string[],
  chatId: ChatId,
): boolean {
  if (commandLine === null || !commandLine.endsWith(` chat ${chatId}`)) return false;
  const entry = basename(cli.at(-1) ?? "");
  if (entry.length === 0) return false;
  const words = commandLine.slice(0, -` chat ${chatId}`.length).split(" ");
  return words.some((word) => basename(word) === entry);
}

export function placeholderCommand(cli: readonly string[], chatId: ChatId): string[] {
  return [...cli, "chat", chatId];
}

/** The pane environment keys a placeholder takes from the daemon, as the reader pane's do. */
const PANE_ENV_KEYS = [
  "PATH",
  "HOME",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_STATE_HOME",
  "XDG_CACHE_HOME",
  "XDG_RUNTIME_DIR",
] as const;

/**
 * The daemon's chat runtime on its own namespace: chats under
 * `<stateHome>/chats`, the socket at `<runtimeDir>/chat.sock`, placeholders
 * run as `<this CLI> chat <id>`. Returns null, after logging why, when it
 * can't start; the daemon then runs without chats.
 */
export async function startChatRuntime(options: {
  readonly service: ChatService;
  readonly run: TmuxRun | null;
  readonly serverIdentity?: string;
  readonly runAsync?: TmuxRunAsync;
  readonly cli?: readonly string[];
  readonly workspaces?: ChatWorkspaces;
  readonly log: (message: string) => void;
}): Promise<ChatRuntime | null> {
  try {
    const namespace = runtimeNamespaceEnvironment(resolveRuntimeNamespace());
    const paneEnv: Record<string, string> = { ...namespace };
    for (const key of PANE_ENV_KEYS) {
      const value = process.env[key];
      if (value !== undefined) paneEnv[key] = value;
    }
    return await ChatRuntime.start({
      service: options.service,
      socketPath: defaultChatSocketPath(),
      run: options.run,
      ...(options.serverIdentity !== undefined && { serverIdentity: options.serverIdentity }),
      ...(options.runAsync && { runAsync: options.runAsync }),
      cli: options.cli ?? resolveCliCommand(),
      paneEnv,
      log: options.log,
      ...(options.workspaces && { workspaces: options.workspaces }),
    });
  } catch (error) {
    options.log(`chats are off in this daemon: ${String(error)}`);
    return null;
  }
}
