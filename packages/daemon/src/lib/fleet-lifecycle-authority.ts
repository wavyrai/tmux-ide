import { exactId, exactTargetAsync, type ExactTarget } from "@tmux-ide/tmux-bridge/session-target";
import { TmuxError } from "@tmux-ide/tmux-bridge";
import { TmuxReadStopped } from "./bounded-tmux-read.ts";
import { liveSessionIdForNativeIdentity } from "./live-session-identity.ts";
import { createHash } from "node:crypto";
import { isAbsolute, resolve } from "node:path";
import { realpath, stat } from "node:fs/promises";
import {
  DAEMON_WIRE_PROTOCOL_VERSION,
  type FleetAgentMutateArguments,
  type FleetAgentMutateResult,
  type FleetAgentProvisionArguments,
  type FleetAgentProvisionResult,
  type WorkspaceSessionCreateArguments,
  type WorkspaceSessionCreateResult,
} from "@tmux-ide/contracts";
import type { WorkspaceRegistry } from "./workspace-registry.ts";
import type { FleetPaneFacts, FleetSessionFacts } from "../command-center/discovery.ts";
import {
  fleetAgentIdForPane,
  fleetCatalogRevisionForFacts,
  fleetSessionIdForName,
  projectFleetCatalog,
} from "../command-center/resources/fleet-catalog.ts";
import { adoptMarkArgv } from "./chrome-front-door.ts";
import { startUpdaterArgv, watchForAppArgv } from "./chrome-updater-owner.ts";
import {
  INTERRUPT_TAP_GAP_MS,
  RESTART_GRACE_MS,
  clearAuthorityArgs,
  interruptArgs,
  launchCommandForHarness,
  paneStartHostsShell,
  relaunchArgs,
  respawnArgs,
} from "./fleet-agent-lifecycle.ts";
import { respawnPaneHeld } from "./respawn-pane-held.ts";
import {
  askedFor,
  madeJustNow,
  unfinishedMark,
  CREATION_OPTION,
  markCommands,
  markCurrent,
  SEMANTIC_PANE_OPTION,
  UNFINISHED_OPTION,
} from "./pane-request-marks.ts";
import { tmuxCommandLine } from "./tmux-command-line.ts";
import {
  saidByTmux,
  TmuxNotAnsweringError,
  TmuxOutcomeUnknownError,
  TmuxSessionUnknownError,
  tmuxUnanswered,
  type SessionTmuxRun as Run,
} from "./tmux-unanswered.ts";
import { serverNotRunning } from "./tmux-server-presence.ts";
import {
  prepareTmuxTruecolorEnvironmentAsync,
  tmuxTruecolorEnvironmentCommands,
  TMUX_TRUECOLOR_ENVIRONMENT_ARGS,
  TMUX_TRUECOLOR_INTERACTIVE_SHELL_COMMAND,
  truecolorShellCommand,
} from "./tmux-terminal-color.ts";

const MAX_REPLAY_OPERATIONS = 128;
const FOLDER_CODE_LENGTH = 20;
/**
 * In the environment of a session made here: the request that asked for it, and
 * its workspace. tmux sets it as it makes the session, so no hook and no lost
 * answer leaves one without it. It stays when this daemon restarts and when the
 * session gets another name, so the same request never makes a second one
 * (#1245, #1256).
 */
const CREATED_BY = "TMUX_IDE_SESSION_REQUEST";
/**
 * In the environment of a session made for an agent, until its pane has the
 * marks of `pane-request-marks.ts`: the operation, and what was asked for and when.
 */
const AGENT_FOR = "TMUX_IDE_AGENT_REQUEST";
/** What the system says of a folder that is gone, closed off or no folder. */
const FOLDER_FAULTS = ["ENOENT", "ENOTDIR", "EACCES", "EPERM", "ELOOP", "ENAMETOOLONG"];
const IDENTITY_FORMAT = "#{pid}\t#{session_id}\t#{session_created}";
/** In the command line of every agent that starts in a pane of its own. */
const AGENT_START = truecolorShellCommand("").trim();
const PANE_GONE = "tmux-ide-pane-gone";
const SAY_GONE = `display-message -p '${PANE_GONE}'`;
/** The same after a lost answer and a restart of the daemon. */
const agentPaneId = (creationId: string) => `pane.agent.${creationId}`;

/** A pane made for an agent, by the operation `creationId`. */
interface AgentPane {
  readonly sessionId: string;
  readonly paneId: string;
  readonly creationId: string;
  /** Empty once all its marks are there. */
  readonly unfinished: string;
}
/** What an action does to the pane of one agent. False means that the pane has gone. */
interface AgentChange {
  readonly paneId: string;
  run(commands: readonly string[][]): Promise<boolean>;
  respawn(respawn: string[]): Promise<boolean>;
  /** What a failure says about the agent. */
  told(error: unknown): unknown;
}
const sleep = (milliseconds: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, milliseconds));

function liveSessionIdOf([pid, id, at]: readonly (string | undefined)[]): string | undefined {
  return pid && /^\d+$/u.test(pid) && id && /^\$\d+$/u.test(id) && at && /^\d+$/u.test(at)
    ? liveSessionIdForNativeIdentity(pid, id, at)
    : undefined;
}

export class FleetLifecycleAuthorityError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export class FleetLifecycleAuthority {
  readonly #daemonInstanceId: string;
  readonly #productVersion: string;
  readonly #startedAt: string;
  readonly #registry: Pick<WorkspaceRegistry, "list" | "add" | "renameSession" | "persist">;
  readonly #runTmux: Run;
  readonly #sessionServer: () => Promise<Run>;
  readonly #ensureChromeUpdater: boolean;
  readonly #readFleet: () => Promise<FleetSessionFacts[] | null>;
  readonly #operations = new Map<string, { fingerprint: string; result: unknown }>();
  /** The agents that nobody knows of whether they were made: by which operation, and its mark. */
  readonly #unknownAgents = new Map<string, string>();
  #tail: Promise<void> = Promise.resolve();

  constructor(options: {
    daemonInstanceId: string;
    productVersion: string;
    startedAt: string;
    registry: Pick<WorkspaceRegistry, "list" | "add" | "renameSession" | "persist">;
    runTmux: Run;
    /** The server a new session goes to; by default the one of `runTmux`. */
    sessionServer?: () => Promise<Run>;
    /** Null when tmux gave no answer. */
    readFleet: () => Promise<FleetSessionFacts[] | null>;
    /** Independent visual owners do not need an additional chrome updater process. */
    ensureChromeUpdater?: boolean;
  }) {
    this.#daemonInstanceId = options.daemonInstanceId;
    this.#productVersion = options.productVersion;
    this.#startedAt = options.startedAt;
    this.#registry = options.registry;
    this.#ensureChromeUpdater = options.ensureChromeUpdater ?? true;
    this.#runTmux = options.runTmux;
    this.#sessionServer = options.sessionServer ?? (async () => options.runTmux);
    this.#readFleet = options.readFleet;
  }

  createSession(
    operationId: string,
    generation: string,
    input: WorkspaceSessionCreateArguments,
  ): Promise<WorkspaceSessionCreateResult> {
    return this.#exclusive(() =>
      this.#createSession(operationId, generation, input).catch((error: unknown) => {
        throw error instanceof TmuxReadStopped ? new TmuxNotAnsweringError(error) : error;
      }),
    );
  }

  async #createSession(
    operationId: string,
    generation: string,
    input: WorkspaceSessionCreateArguments,
  ): Promise<WorkspaceSessionCreateResult> {
    this.#assertGeneration(generation);
    const fingerprint = JSON.stringify(["create", input]);
    const replay = this.#replay<WorkspaceSessionCreateResult>(operationId, fingerprint);
    if (replay) return { ...replay, outcome: "replayed" };
    const asked = input.cwd ?? process.cwd();
    const cwd = await this.#canonicalDir(asked).catch((error: { code?: string }) => {
      const unusable =
        FOLDER_FAULTS.includes(error.code ?? "") ||
        (error.code === "invalid_path" && isAbsolute(asked));
      if (input.cwd === undefined || !unusable) throw error;
      return null;
    });
    const identity = this.#sessionIdentity(input.displayName, cwd ?? asked);
    const existing = this.#registry
      .list()
      .find(
        (workspace) =>
          workspace.name === identity.workspaceName ||
          workspace.sessionName === identity.sessionName,
      );
    let run = await this.#sessionServer();
    // The server can end between that answer and a command. The daemon's own
    // server only gets a question twice, never a change; without one, whatever
    // the socket has is asked once more. A change that tmux didn't answer can
    // still come, so it isn't repeated anywhere.
    const onServer = async <T>(kind: "question" | "change", act: (run: Run) => Promise<T>) => {
      try {
        return await act(run);
      } catch (error) {
        if (error instanceof TmuxReadStopped) throw error;
        // That tmux doesn't answer says more than the command's own error.
        const next = await this.#sessionServer().catch((reason) => {
          throw reason instanceof TmuxNotAnsweringError ? reason : error;
        });
        if (kind === "change" && next === run) throw error;
        run = next;
        return act(run);
      }
    };
    const createdBy = `${operationId}/${identity.workspaceName}`;
    const made = await onServer("question", (run) =>
      this.#findCreated(run, operationId, cwd === null ? null : identity),
    ).catch((error: unknown) => {
      // Any other failure says nothing about the sessions, and then none is made.
      if (serverNotRunning(error)) return null;
      throw error;
    });
    if (made) {
      // The code at the end comes from the folder's real path, which a folder
      // that is gone since no longer tells.
      const same = cwd === null ? createdBy.slice(0, -FOLDER_CODE_LENGTH) : createdBy;
      if (made.byRequest && !made.createdBy.startsWith(same))
        throw new FleetLifecycleAuthorityError("operation_conflict", "Operation id was reused.");
      await this.#markCreated(run, exactId(made.id));
      const result: WorkspaceSessionCreateResult = {
        operationId,
        daemonInstanceId: this.#daemonInstanceId,
        outcome: made.byRequest ? "replayed" : "adopted",
        ...(input.includeLiveSessionId && made.byRequest
          ? { liveSessionId: made.liveSessionId }
          : {}),
        fleetSessionId: fleetSessionIdForName(made.sessionName),
        workspaceName: this.#registerCreated(
          made.byRequest ? made.createdBy.slice(operationId.length + 1) : identity.workspaceName,
          made.sessionName,
          cwd ?? asked,
        ),
        displayName: input.displayName,
      };
      this.#remember(operationId, fingerprint, result);
      return result;
    }
    // Only now: this answer says that the request made no session (#1256).
    if (cwd === null)
      throw new FleetLifecycleAuthorityError("folder_unavailable", "The folder can't be used.");
    if (existing) {
      let existingCwd: string;
      try {
        existingCwd = await this.#canonicalDir(existing.projectDir);
      } catch {
        throw new FleetLifecycleAuthorityError(
          "workspace_conflict",
          "The registered workspace directory is unavailable.",
        );
      }
      if (existingCwd !== cwd)
        throw new FleetLifecycleAuthorityError(
          "workspace_conflict",
          "The requested session identity is already registered for another directory.",
        );
      try {
        await run(["has-session", "-t", await exactTargetAsync(run, existing.sessionName)]);
        await prepareTmuxTruecolorEnvironmentAsync(run, existing.sessionName);
        const result: WorkspaceSessionCreateResult = {
          operationId,
          daemonInstanceId: this.#daemonInstanceId,
          outcome: "adopted",
          fleetSessionId: fleetSessionIdForName(existing.sessionName),
          workspaceName: existing.name,
          displayName: input.displayName,
        };
        this.#remember(operationId, fingerprint, result);
        return result;
      } catch (error) {
        const gone = error instanceof TmuxError && error.code === "SESSION_NOT_FOUND";
        if (!gone && !serverNotRunning(error)) throw error;
        // Durable intent outlived tmux. Recreate the same canonical route below.
      }
    }
    let sessionId: string | undefined;
    let liveSessionId: string | undefined;
    let sessionName: string;
    let workspaceName: string;
    try {
      const newSession = [
        "new-session",
        "-d",
        "-P",
        "-F",
        IDENTITY_FORMAT,
        ...TMUX_TRUECOLOR_ENVIRONMENT_ARGS,
        "-e",
        `${CREATED_BY}=${createdBy}`,
        "-s",
        identity.sessionName,
        "-n",
        "workspace",
        "-c",
        cwd,
        TMUX_TRUECOLOR_INTERACTIVE_SHELL_COMMAND,
      ];
      const createdId = (await onServer("change", (run) => run(newSession))).trim().split("\t");
      liveSessionId = liveSessionIdOf(createdId);
      sessionId = createdId[1] ?? "";
      await this.#markCreated(run, exactId(sessionId));
      // A person's hook can have given it another name by now.
      const named = ["-u", "display-message", "-p", "-t", exactId(sessionId), "#{session_name}"];
      sessionName = (await run(named)).replace(/\n$/u, "");
      workspaceName = this.#registerCreated(identity.workspaceName, sessionName, cwd);
    } catch (error) {
      // It stays: the same request finds it by its mark and finishes it.
      if (error instanceof TmuxReadStopped || (sessionId && serverNotRunning(error)))
        throw new TmuxSessionUnknownError(error);
      if (sessionId)
        try {
          await run(["kill-session", "-t", exactId(sessionId)]);
        } catch {
          /* best effort rollback */
        }
      throw error;
    }
    const result: WorkspaceSessionCreateResult = {
      operationId,
      daemonInstanceId: this.#daemonInstanceId,
      outcome: "created",
      ...(input.includeLiveSessionId && liveSessionId ? { liveSessionId } : {}),
      fleetSessionId: fleetSessionIdForName(sessionName),
      workspaceName,
      displayName: input.displayName,
    };
    this.#remember(operationId, fingerprint, result);
    return result;
  }

  /**
   * The session that this request made, under whatever name it has now. Else
   * the one that another request made for the same name and folder: tmux can
   * have finished that after we stopped waiting (#1238).
   */
  async #findCreated(
    run: Run,
    operationId: string,
    wanted: { readonly workspaceName: string; readonly sessionName: string } | null,
  ) {
    const listing = await run([
      "-u",
      "list-sessions",
      "-F",
      `${IDENTITY_FORMAT}\t#{${CREATED_BY}}\t#{session_name}`,
    ]);
    let same = null;
    for (const line of listing.split("\n")) {
      const [pid, id, at, createdBy, ...name] = line.split("\t");
      const liveSessionId = liveSessionIdOf([pid, id, at]);
      if (!id || !liveSessionId || !createdBy) continue;
      const sessionName = name.join("\t");
      const byRequest = createdBy.startsWith(`${operationId}/`);
      const forSame =
        sessionName === wanted?.sessionName && createdBy.endsWith(`/${wanted.workspaceName}`);
      if (!byRequest && !forSame) continue;
      // The list shows tmux's global value for a session without its own. A
      // tmux that was started inside a session made here has one.
      const own = (await run(["-u", "show-environment", "-t", exactId(id)])).split("\n");
      if (!own.includes(`${CREATED_BY}=${createdBy}`)) continue;
      const found = { id, liveSessionId, createdBy, sessionName, byRequest };
      if (byRequest) return found;
      same = found;
    }
    return same;
  }
  async #markCreated(run: Run, target: ExactTarget): Promise<void> {
    for (const args of tmuxTruecolorEnvironmentCommands(target)) await run(args);
    await run(["set-environment", "-t", target, "TMUX_IDE", "1"]);
    await run(adoptMarkArgv(target));
    if (this.#ensureChromeUpdater) await run(startUpdaterArgv());
  }
  /** Returns the workspace of the session, which is made or follows its name. */
  #registerCreated(name: string, sessionName: string, projectDir: string): string {
    const workspaces = this.#registry.list();
    const config = {
      ideConfigPath: null,
      configKind: "none",
      configPath: null,
      hasWorkspaceConfig: false,
    } as const;
    const known = workspaces.find((workspace) => workspace.sessionName === sessionName);
    // The daemon may only have found it in tmux, and not saved it.
    if (known) return this.#registry.persist(known.name, config).name;
    if (workspaces.some((workspace) => workspace.name === name))
      this.#registry.renameSession(name, sessionName);
    else
      this.#registry.add({
        name,
        sessionName,
        projectDir,
        ...config,
      });
    return name;
  }

  mutateAgent(
    operationId: string,
    generation: string,
    input: FleetAgentMutateArguments,
  ): Promise<FleetAgentMutateResult> {
    return this.#exclusive(() => this.#mutateAgent(operationId, generation, input));
  }

  async #mutateAgent(
    operationId: string,
    generation: string,
    input: FleetAgentMutateArguments,
  ): Promise<FleetAgentMutateResult> {
    this.#assertGeneration(generation);
    const fingerprint = JSON.stringify(["agent", input]);
    const replay = this.#replay<FleetAgentMutateResult>(operationId, fingerprint);
    if (replay) return { ...replay, outcome: "replayed" };
    const facts = await this.#requireFleet();
    const resource = projectFleetCatalog(
      facts,
      {
        protocolVersion: DAEMON_WIRE_PROTOCOL_VERSION,
        productVersion: this.#productVersion,
        instanceId: this.#daemonInstanceId,
        startedAt: this.#startedAt,
      },
      Math.floor(Date.now() / 1000),
    );
    const revision = fleetCatalogRevisionForFacts(facts);
    if (revision !== input.expectedCatalogRevision)
      throw new FleetLifecycleAuthorityError(
        "catalog_changed",
        "Fleet catalog changed; refresh and retry.",
      );
    const session = facts.find((item) => fleetSessionIdForName(item.name) === input.fleetSessionId);
    const pane = session?.panes.find(
      (item) => fleetAgentIdForPane(session.name, item) === input.agentId,
    );
    if (!session || !pane)
      throw new FleetLifecycleAuthorityError(
        "agent_not_found",
        "Agent identity is no longer live.",
      );
    // #896: a chat pane is an agent through its stamp, but its placeholder is
    // not the agent. Stop and restart would interrupt or replace the
    // placeholder and clear the chat's stamp; the chat's own Stop and close
    // stop it. Killing the pane stays: it is the chat's close path.
    if (pane.chat && input.mutation !== "kill")
      throw new FleetLifecycleAuthorityError(
        "chat_pane",
        "Chats are stopped from the chat itself.",
      );
    const change = this.#changing(pane, input.mutation);
    try {
      if (input.mutation === "stop") await this.#stopAgent(change);
      else if (input.mutation === "restart") {
        const live = await this.#paneStartAndPath(pane);
        await prepareTmuxTruecolorEnvironmentAsync(this.#runTmux, session.name);
        const catalogSession = resource.sessions.find(
          (item) => item.sessionId === input.fleetSessionId,
        )!;
        const catalogAgent = catalogSession.agents.find((item) => item.agentId === input.agentId)!;
        const command = launchCommandForHarness(catalogAgent.harness);
        await this.#restartAgent(change, live, command);
      } else if (!(await change.run([["kill-pane", "-t", pane.runtimePaneId]])))
        throw this.#agentGone();
    } catch (error) {
      const told = change.told(error);
      // tmux may have done it, so this request never does it again.
      if (told instanceof TmuxOutcomeUnknownError) this.#remember(operationId, fingerprint, told);
      throw told;
    }
    const result: FleetAgentMutateResult = {
      operationId,
      daemonInstanceId: this.#daemonInstanceId,
      outcome: "applied",
      fleetSessionId: input.fleetSessionId,
      agentId: input.agentId,
      catalogRevision: revision,
      mutation: input.mutation,
    };
    this.#remember(operationId, fingerprint, result);
    return result;
  }

  provisionAgent(
    operationId: string,
    generation: string,
    input: FleetAgentProvisionArguments,
  ): Promise<FleetAgentProvisionResult> {
    return this.#exclusive(() => this.#provisionAgent(operationId, generation, input));
  }

  async #provisionAgent(
    operationId: string,
    generation: string,
    input: FleetAgentProvisionArguments,
  ): Promise<FleetAgentProvisionResult> {
    this.#assertGeneration(generation);
    const fingerprint = JSON.stringify(["provision", input]);
    const replay = this.#replay<FleetAgentProvisionResult>(operationId, fingerprint);
    if (replay) return { ...replay, outcome: "replayed" };

    const { expectedCatalogRevision, ...wanted } = input;
    const asked = askedFor(wanted);
    let pane: AgentPane | null;
    let run = this.#runTmux;
    try {
      if (input.target.kind === "new-session") run = await this.#sessionServer();
      pane = await this.#findAgent(run, operationId, asked, input.harness);
    } catch (error) {
      throw tmuxUnanswered(error) ? this.#notAnswering(error) : error;
    }
    const found = pane;
    if (!pane) {
      const before = await this.#requireFleet();
      if (fleetCatalogRevisionForFacts(before) !== expectedCatalogRevision)
        throw new FleetLifecycleAuthorityError(
          "catalog_changed",
          "Fleet catalog changed; refresh and retry.",
        );
      pane = await this.#startAgent(run, operationId, asked, input, before);
    }
    let after: FleetSessionFacts[];
    let sessionFacts: FleetSessionFacts | undefined;
    let paneFacts: FleetPaneFacts | undefined;
    let workspaceName: string;
    try {
      if (pane.unfinished) await this.#finishAgent(run, pane, input);
      after = await this.#requireFleet();
      const semanticPaneId = agentPaneId(pane.creationId);
      for (const session of after) {
        paneFacts = session.panes.find((item) => item.semanticPaneId === semanticPaneId);
        sessionFacts = session;
        if (paneFacts) break;
      }
      if (!sessionFacts || !paneFacts)
        throw new FleetLifecycleAuthorityError(
          "spawn_unconfirmed",
          "Spawned pane was not confirmed.",
        );
      const { name } = sessionFacts;
      if (input.target.kind === "new-session") {
        const cwd = await this.#canonicalDir(input.target.cwd).catch(() => sessionFacts!.cwd);
        const identity = this.#sessionIdentity(input.target.displayName, cwd);
        workspaceName = this.#registerCreated(identity.workspaceName, name, cwd);
      } else
        workspaceName =
          this.#registry.list().find((workspace) => workspace.sessionName === name)?.name ?? name;
    } catch (error) {
      const unavailable =
        error instanceof FleetLifecycleAuthorityError && error.code === "fleet_unavailable";
      if (tmuxUnanswered(error) || unavailable) {
        // It stays: the next request for the same agent finds it and finishes it.
        this.#agentUnknown(pane);
        throw new TmuxOutcomeUnknownError(error, "the agent was started");
      }
      // What was there before this request isn't closed.
      if (!found) await run(["kill-pane", "-t", pane.paneId]).catch(() => undefined);
      throw error;
    }
    // Only a request that was answered before is a replay: nobody hears of that again.
    const answered = !this.#unknownAgents.delete(pane.creationId) && found?.unfinished === "";
    const result: FleetAgentProvisionResult = {
      operationId,
      daemonInstanceId: this.#daemonInstanceId,
      outcome: answered ? "replayed" : "created",
      fleetSessionId: fleetSessionIdForName(sessionFacts.name),
      agentId: fleetAgentIdForPane(sessionFacts.name, paneFacts),
      catalogRevision: fleetCatalogRevisionForFacts(after),
      workspaceName,
    };
    this.#remember(operationId, fingerprint, result);
    return result;
  }

  /**
   * The agent that this request made before, or one that another request for
   * the same agent didn't finish, or never heard of again. Not one that a
   * person made something else of.
   */
  async #findAgent(
    run: Run,
    operationId: string,
    asked: string,
    harness: string,
  ): Promise<AgentPane | null> {
    const unknown = [...this.#unknownAgents].filter(([, mark]) => madeJustNow(mark, asked));
    const made = [operationId, ...unknown.map(([id]) => id)];
    const wanted = [
      ...made.map((id) => `#{==:#{${CREATION_OPTION}},${id}}`),
      `#{m:${asked}.*,#{${UNFINISHED_OPTION}}}`,
      `#{m:*/${asked}.*,#{${AGENT_FOR}}}`,
    ].reduceRight((rest, condition) => `#{||:${condition},${rest}}`);
    const listing = await run([
      "-u",
      "list-panes",
      "-a",
      "-f",
      wanted,
      "-F",
      [
        "#{session_id}",
        "#{pane_id}",
        `#{${CREATION_OPTION}}`,
        `#{${UNFINISHED_OPTION}}`,
        `#{${SEMANTIC_PANE_OPTION}}`,
        `#{${AGENT_FOR}}`,
        "#{pane_dead}",
        "#{@agent_hint}",
        "#{pane_start_command}",
      ].join("\t"),
    ]);
    let same: AgentPane | null = null;
    for (const line of listing.split("\n")) {
      const [sessionId, paneId, marked, unfinished, semanticId, session, dead, hint, ...start] =
        line.split("\t");
      if (!sessionId || !/^%\d+$/u.test(paneId ?? "")) continue;
      let [creationId = "", madeFor = ""] = [marked, unfinished];
      if (!creationId && !semanticId && start.join("\t").includes(AGENT_START)) {
        // The list shows tmux's global value for a session without its own.
        const own = await run(["-u", "show-environment", "-t", exactId(sessionId)]);
        if (own.split("\n").includes(`${AGENT_FOR}=${session}`))
          [creationId = "", madeFor = ""] = session!.split("/");
      }
      const byRequest = creationId === operationId;
      if (!creationId || (!made.includes(creationId) && !madeJustNow(madeFor, asked))) continue;
      const changed =
        (semanticId && semanticId !== agentPaneId(creationId)) || (hint && hint !== harness);
      if (byRequest && changed)
        throw new FleetLifecycleAuthorityError(
          "agent_changed",
          "The agent of this request was changed since it was made.",
        );
      if (changed || (dead === "1" && !byRequest)) continue;
      const pane = { sessionId, paneId: paneId!, creationId, unfinished: madeFor };
      if (byRequest) return pane;
      same ??= pane;
    }
    return same;
  }

  async #startAgent(
    run: Run,
    operationId: string,
    asked: string,
    input: FleetAgentProvisionArguments,
    before: readonly FleetSessionFacts[],
  ): Promise<AgentPane> {
    const made = ["-P", "-F", "#{session_id}\t#{pane_id}"];
    const command = truecolorShellCommand(input.command);
    const unfinished = unfinishedMark(asked);
    let output: string;
    let begun = false;
    let newSession = "";
    const start = (args: readonly string[]) => {
      begun = true;
      return run(args);
    };
    try {
      if (input.target.kind === "new-session") {
        const cwd = await this.#canonicalDir(input.target.cwd);
        const { sessionName } = this.#sessionIdentity(input.target.displayName, cwd);
        if (this.#registry.list().some((workspace) => workspace.sessionName === sessionName))
          throw this.#sessionExists(sessionName);
        newSession = sessionName;
        output = await start([
          "new-session",
          "-d",
          ...made,
          ...TMUX_TRUECOLOR_ENVIRONMENT_ARGS,
          "-e",
          `${AGENT_FOR}=${operationId}/${unfinished}`,
          "-s",
          sessionName,
          "-c",
          cwd,
          command,
        ]);
      } else {
        const target = input.target;
        const session = before.find(
          (item) => fleetSessionIdForName(item.name) === target.fleetSessionId,
        );
        if (!session)
          throw new FleetLifecycleAuthorityError(
            "session_not_found",
            "Fleet session is no longer live.",
          );
        const targetPane = target.targetSemanticPaneId
          ? session.panes.find((pane) => pane.semanticPaneId === target.targetSemanticPaneId)
          : undefined;
        if (target.placement !== "window" && !targetPane)
          throw new FleetLifecycleAuthorityError(
            "pane_not_found",
            "Target pane is no longer live.",
          );
        const cwd = target.inheritTargetCwd
          ? targetPane!.currentPath
          : await this.#canonicalDir(target.cwd ?? session.cwd);
        await prepareTmuxTruecolorEnvironmentAsync(run, session.name);
        const place =
          target.placement === "window"
            ? ["new-window", "-t", await exactTargetAsync(run, session.name)]
            : [
                "split-window",
                target.placement === "split-h" ? "-h" : "-v",
                "-t",
                targetPane!.runtimePaneId,
              ];
        const semanticPaneId = agentPaneId(operationId);
        output = await start([
          ...place,
          ...made,
          ...TMUX_TRUECOLOR_ENVIRONMENT_ARGS,
          "-c",
          cwd,
          command,
          ...markCurrent({ creationId: operationId, unfinished, semanticPaneId }),
        ]);
      }
    } catch (error) {
      // Once tmux makes it, its mark says what it is for: nothing to remember here.
      if (begun && error instanceof TmuxReadStopped)
        throw new TmuxOutcomeUnknownError(error, "the agent was started");
      if (begun && /duplicate session/u.test(saidByTmux(error)))
        // Nobody may see it in the app: an agent that wasn't finished isn't there.
        throw this.#sessionExists(
          newSession,
          ` If you don't need it, end it and what runs in it with: tmux kill-session -t "=${newSession}"`,
        );
      throw tmuxUnanswered(error) ? this.#notAnswering(error) : error;
    }
    const [sessionId = "", paneId = ""] = output.trim().split("\t");
    if (!/^\$\d+$/u.test(sessionId) || !/^%\d+$/u.test(paneId))
      throw new FleetLifecycleAuthorityError(
        "spawn_failed",
        "tmux did not return a pane identity.",
      );
    return { sessionId, paneId, creationId: operationId, unfinished };
  }

  /** Each of these commands can run twice. The mark that it isn't finished goes last. */
  async #finishAgent(
    run: Run,
    { sessionId, paneId, creationId, unfinished }: AgentPane,
    input: FleetAgentProvisionArguments,
  ): Promise<void> {
    const session = exactId(sessionId);
    const pane = ["set-option", "-p", "-t", paneId];
    const marks = { creationId, unfinished, semanticPaneId: agentPaneId(creationId) };
    const fresh = input.target.kind === "new-session";
    const marked = [
      ...markCommands(marks, paneId),
      // From here on the pane says whose it is.
      ...(fresh ? [["set-environment", "-u", "-t", exactId(sessionId), AGENT_FOR]] : []),
    ];
    for (const command of [
      marked.flatMap((mark, index) => (index ? [";", ...mark] : mark)),
      ...(fresh
        ? [
            ...tmuxTruecolorEnvironmentCommands(session),
            ["set-environment", "-t", exactId(sessionId), "TMUX_IDE", "1"],
            adoptMarkArgv(session),
          ]
        : // The pane names its session by id, whatever the session is called.
          [watchForAppArgv(paneId)]),
      [...pane, "@agent_launch", input.command],
      [...pane, "@agent_hint", input.harness],
      ["select-pane", "-t", paneId, "-T", input.displayTitle],
      ...(this.#ensureChromeUpdater ? [startUpdaterArgv()] : []),
      ["set-option", "-p", "-u", "-t", paneId, UNFINISHED_OPTION],
    ])
      await run(command);
  }

  #agentUnknown({ creationId, unfinished }: AgentPane): void {
    const mark = unfinished || (this.#unknownAgents.get(creationId) ?? "");
    this.#unknownAgents.delete(creationId);
    this.#unknownAgents.set(creationId, mark);
    for (const oldest of this.#unknownAgents.keys()) {
      if (this.#unknownAgents.size <= MAX_REPLAY_OPERATIONS) break;
      this.#unknownAgents.delete(oldest);
    }
  }

  #sessionExists(sessionName: string, orElse = ""): FleetLifecycleAuthorityError {
    return new FleetLifecycleAuthorityError(
      "workspace_conflict",
      `The session "${sessionName}" already exists. Use another name.${orElse}`,
    );
  }

  #notAnswering(error: unknown): TmuxNotAnsweringError {
    return error instanceof TmuxNotAnsweringError ? error : new TmuxNotAnsweringError(error);
  }

  async #exclusive<T>(run: () => Promise<T>): Promise<T> {
    const predecessor = this.#tail;
    let release!: () => void;
    this.#tail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await predecessor;
    try {
      return await run();
    } finally {
      release();
    }
  }

  #assertGeneration(generation: string): void {
    if (generation !== this.#daemonInstanceId)
      throw new FleetLifecycleAuthorityError("generation_mismatch", "Daemon generation changed.");
  }

  async #requireFleet(): Promise<FleetSessionFacts[]> {
    const fleet = await this.#readFleet();
    if (fleet === null)
      throw new FleetLifecycleAuthorityError(
        "fleet_unavailable",
        "tmux doesn't say which agents there are, so nothing was changed. Try again when tmux answers.",
      );
    return fleet;
  }
  #replay<T>(operationId: string, fingerprint: string): T | null {
    const prior = this.#operations.get(operationId);
    if (!prior) return null;
    if (prior.fingerprint !== fingerprint)
      throw new FleetLifecycleAuthorityError("operation_conflict", "Operation id was reused.");
    if (prior.result instanceof Error) throw prior.result;
    return prior.result as T;
  }
  #remember(operationId: string, fingerprint: string, result: unknown): void {
    while (this.#operations.size >= MAX_REPLAY_OPERATIONS) {
      const oldest = this.#operations.keys().next().value as string | undefined;
      if (!oldest) break;
      this.#operations.delete(oldest);
    }
    this.#operations.set(operationId, { fingerprint, result });
  }
  #agentGone(): FleetLifecycleAuthorityError {
    return new FleetLifecycleAuthorityError("agent_not_found", "Agent identity is no longer live.");
  }
  /**
   * Changes the pane of one agent, and remembers whether tmux may have done
   * something. tmux checks in the same command that the pane still has the
   * process that was listed: a command can reach it late.
   */
  #changing(pane: FleetPaneFacts, mutation: FleetAgentMutateArguments["mutation"]): AgentChange {
    const { runtimePaneId: paneId, incarnation } = pane;
    let begun = false;
    const guarded = (commands: readonly string[][]) => [
      ...["if-shell", "-F", "-t", paneId, `#{==:#{pane_pid},${incarnation}}`],
      tmuxCommandLine(commands.flatMap((args, index) => (index ? [";", ...args] : args))),
      SAY_GONE,
    ];
    const attempt = async (args: readonly string[]): Promise<string> => {
      try {
        const output = await this.#runTmux(args);
        begun = true;
        return output;
      } catch (error) {
        // Refused, tmux never heard of it.
        if (error instanceof TmuxReadStopped) begun = true;
        throw error;
      }
    };
    const there = async (output: Promise<string>): Promise<boolean> => {
      try {
        return (await output).trim() !== PANE_GONE;
      } catch (error) {
        if (error instanceof TmuxError && error.code === "SESSION_NOT_FOUND") return false;
        throw error;
      }
    };
    return {
      paneId,
      run: (commands) => there(attempt(guarded(commands))),
      respawn: (respawn) =>
        there(
          respawnPaneHeld(
            (args) => (args.includes(SAY_GONE) ? attempt(args) : this.#runTmux(args)),
            paneId,
            guarded([respawn]),
          ),
        ),
      told: (error: unknown): unknown => {
        if (!tmuxUnanswered(error)) return error;
        const done = { stop: "stopped", restart: "restarted", kill: "closed" }[mutation];
        return begun
          ? new TmuxOutcomeUnknownError(error, `the agent was ${done}`)
          : new TmuxNotAnsweringError(error, `the agent was not ${done}`);
      },
    };
  }
  async #paneStartAndPath(pane: FleetPaneFacts): Promise<{ start: string; path: string }> {
    let output: string;
    try {
      output = await this.#runTmux([
        "display-message",
        "-p",
        "-t",
        pane.runtimePaneId,
        "#{pane_start_command}\t#{pane_current_path}",
      ]);
    } catch (error) {
      if (tmuxUnanswered(error)) throw error;
      throw this.#agentGone();
    }
    const [start = "", path = ""] = output.split("\t");
    return { start, path };
  }
  async #stopAgent(change: AgentChange): Promise<void> {
    if (!(await change.run([interruptArgs(change.paneId)]))) throw this.#agentGone();
    await sleep(INTERRUPT_TAP_GAP_MS);
    // From here on a pane that closes is an agent that stopped.
    await change.run([interruptArgs(change.paneId), ...clearAuthorityArgs(change.paneId)]);
  }
  async #restartAgent(
    change: AgentChange,
    live: { start: string; path: string },
    command: string,
  ): Promise<void> {
    const { paneId } = change;
    let started: boolean;
    if (paneStartHostsShell(live.start)) {
      await this.#stopAgent(change);
      await sleep(RESTART_GRACE_MS);
      started = await change.run(relaunchArgs(paneId, command));
    } else
      started =
        (await change.run(clearAuthorityArgs(paneId))) &&
        (await change.respawn(respawnArgs(paneId, command, live.path || null)));
    if (!started) throw this.#agentGone();
  }
  async #canonicalDir(value: string): Promise<string> {
    if (!isAbsolute(value))
      throw new FleetLifecycleAuthorityError("invalid_path", "cwd must be absolute");
    const canonical = await realpath(resolve(value));
    if (!(await stat(canonical)).isDirectory())
      throw new FleetLifecycleAuthorityError("invalid_path", "cwd must be a directory");
    return canonical;
  }
  #sessionIdentity(
    displayName: string,
    cwd: string,
  ): { workspaceName: string; sessionName: string } {
    const slug =
      displayName
        .normalize("NFKD")
        .replace(/[\u0300-\u036f]/gu, "")
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/gu, "-")
        .replace(/-+/gu, "-")
        .replace(/^[-_]+|[-_]+$/gu, "")
        .slice(0, 56) || "session";
    const key = createHash("sha256")
      .update("tmux-ide.workspace.session.create.v1\0", "utf8")
      .update(displayName, "utf8")
      .update("\0", "utf8")
      .update(cwd, "utf8")
      .digest("hex")
      .slice(0, FOLDER_CODE_LENGTH);
    const workspaceName = `${slug}-${key}`;
    return { workspaceName, sessionName: workspaceName };
  }
}
