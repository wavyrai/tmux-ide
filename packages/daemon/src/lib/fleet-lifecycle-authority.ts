import { exactId, exactTarget, type ExactTarget } from "@tmux-ide/tmux-bridge/session-target";
import { liveSessionIdForNativeIdentity } from "./live-session-identity.ts";
import { createHash, randomUUID } from "node:crypto";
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
import { readAdoptedFleet } from "../command-center/discovery.ts";
import type { FleetSessionFacts } from "../command-center/discovery.ts";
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
import { TmuxNotAnsweringError } from "./session-creation-server.ts";
import { serverNotRunning } from "./tmux-server-presence.ts";
import {
  prepareTmuxTruecolorEnvironment,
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
/** What the system says of a folder that is gone, closed off or no folder. */
const FOLDER_FAULTS = ["ENOENT", "ENOTDIR", "EACCES", "EPERM", "ELOOP", "ENAMETOOLONG"];
const IDENTITY_FORMAT = "#{pid}\t#{session_id}\t#{session_created}";
type Run = (args: readonly string[]) => string;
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
  readonly #runTmux: (args: readonly string[]) => string;
  readonly #sessionServer: () => Promise<(args: readonly string[]) => string>;
  readonly #ensureChromeUpdater: boolean;
  readonly #readFleet: () => FleetSessionFacts[] | null;
  readonly #operations = new Map<string, { fingerprint: string; result: unknown }>();
  #tail: Promise<void> = Promise.resolve();

  constructor(options: {
    daemonInstanceId: string;
    productVersion: string;
    startedAt: string;
    registry: Pick<WorkspaceRegistry, "list" | "add" | "renameSession" | "persist">;
    runTmux: (args: readonly string[]) => string;
    /** The server a new session goes to; by default the one of `runTmux`. */
    sessionServer?: () => Promise<(args: readonly string[]) => string>;
    readFleet?: () => FleetSessionFacts[] | null;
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
    this.#readFleet = options.readFleet ?? (() => readAdoptedFleet(this.#registry));
  }

  createSession(
    operationId: string,
    generation: string,
    input: WorkspaceSessionCreateArguments,
  ): Promise<WorkspaceSessionCreateResult> {
    return this.#exclusive(() => this.#createSession(operationId, generation, input));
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
    // server is never asked twice; without one, whatever the socket has is
    // asked once more.
    const onServer = async <T>(act: (run: Run) => T): Promise<T> => {
      try {
        return act(run);
      } catch (error) {
        // That tmux doesn't answer says more than the command's own error.
        const next = await this.#sessionServer().catch((reason) => {
          throw reason instanceof TmuxNotAnsweringError ? reason : error;
        });
        if (next === run) throw error;
        run = next;
        return act(run);
      }
    };
    const createdBy = `${operationId}/${identity.workspaceName}`;
    const made = await onServer((run) => this.#findCreated(run, operationId));
    if (made) {
      // The code at the end comes from the folder's real path, which a folder
      // that is gone since no longer tells.
      const same = cwd === null ? createdBy.slice(0, -FOLDER_CODE_LENGTH) : createdBy;
      if (!made.createdBy.startsWith(same))
        throw new FleetLifecycleAuthorityError("operation_conflict", "Operation id was reused.");
      this.#markCreated(run, exactId(made.id));
      const result: WorkspaceSessionCreateResult = {
        operationId,
        daemonInstanceId: this.#daemonInstanceId,
        outcome: "replayed",
        ...(input.includeLiveSessionId ? { liveSessionId: made.liveSessionId } : {}),
        fleetSessionId: fleetSessionIdForName(made.sessionName),
        workspaceName: this.#registerCreated(
          made.createdBy.slice(operationId.length + 1),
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
        run(["has-session", "-t", this.#target(existing.sessionName, run)]);
        prepareTmuxTruecolorEnvironment(run, existing.sessionName);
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
      } catch {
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
      const createdId = (await onServer((run) => run(newSession))).trim().split("\t");
      liveSessionId = liveSessionIdOf(createdId);
      sessionId = createdId[1] ?? "";
      this.#markCreated(run, exactId(sessionId));
      // A person's hook can have given it another name by now.
      const named = ["-u", "display-message", "-p", "-t", exactId(sessionId), "#{session_name}"];
      sessionName = run(named).replace(/\n$/u, "");
      workspaceName = this.#registerCreated(identity.workspaceName, sessionName, cwd);
    } catch (error) {
      if (sessionId)
        try {
          run(["kill-session", "-t", exactId(sessionId)]);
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

  /** The session that this request made, under whatever name it has now. */
  #findCreated(run: Run, operationId: string) {
    let listing: string;
    try {
      listing = run([
        "-u",
        "list-sessions",
        "-F",
        `${IDENTITY_FORMAT}\t#{${CREATED_BY}}\t#{session_name}`,
      ]);
    } catch (error) {
      // Any other failure says nothing about the sessions, and then none is made.
      if (serverNotRunning(error)) return null;
      throw error;
    }
    for (const line of listing.split("\n")) {
      const [pid, id, at, createdBy, ...name] = line.split("\t");
      const liveSessionId = liveSessionIdOf([pid, id, at]);
      if (!id || !liveSessionId || !createdBy?.startsWith(`${operationId}/`)) continue;
      // The list shows tmux's global value for a session without its own. A
      // tmux that was started inside a session made here has one.
      const own = run(["-u", "show-environment", "-t", exactId(id)]).split("\n");
      if (own.includes(`${CREATED_BY}=${createdBy}`))
        return { id, liveSessionId, createdBy, sessionName: name.join("\t") };
    }
    return null;
  }
  #markCreated(run: Run, target: ExactTarget): void {
    for (const args of tmuxTruecolorEnvironmentCommands(target)) run(args);
    run(["set-environment", "-t", target, "TMUX_IDE", "1"]);
    run(adoptMarkArgv(target));
    if (this.#ensureChromeUpdater) run(startUpdaterArgv());
  }
  /** Returns the workspace of the session, which is made or follows its name. */
  #registerCreated(name: string, sessionName: string, projectDir: string): string {
    const workspaces = this.#registry.list();
    const known = workspaces.find((workspace) => workspace.sessionName === sessionName);
    // The daemon may only have found it in tmux, and not saved it.
    if (known) return this.#registry.persist(known.name).name;
    if (workspaces.some((workspace) => workspace.name === name))
      this.#registry.renameSession(name, sessionName);
    else
      this.#registry.add({
        name,
        sessionName,
        projectDir,
        ideConfigPath: null,
        configKind: "none",
        configPath: null,
        hasWorkspaceConfig: false,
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
    const facts = this.#requireFleet();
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
    if (input.mutation === "stop") await this.#stopAgent(pane.runtimePaneId);
    else if (input.mutation === "restart") {
      prepareTmuxTruecolorEnvironment(this.#runTmux, session.name);
      const catalogSession = resource.sessions.find(
        (item) => item.sessionId === input.fleetSessionId,
      )!;
      const catalogAgent = catalogSession.agents.find((item) => item.agentId === input.agentId)!;
      await this.#restartAgent(pane.runtimePaneId, launchCommandForHarness(catalogAgent.harness));
    } else this.#runTmux(["kill-pane", "-t", pane.runtimePaneId]);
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

    const before = this.#requireFleet();
    if (fleetCatalogRevisionForFacts(before) !== input.expectedCatalogRevision)
      throw new FleetLifecycleAuthorityError(
        "catalog_changed",
        "Fleet catalog changed; refresh and retry.",
      );

    let sessionName: string;
    let workspaceName: string;
    let cwd: string;
    let paneId: string;
    let createdSession = false;
    let run = this.#runTmux;
    if (input.target.kind === "new-session") {
      cwd = await this.#canonicalDir(input.target.cwd);
      const identity = this.#sessionIdentity(input.target.displayName, cwd);
      sessionName = identity.sessionName;
      workspaceName = identity.workspaceName;
      if (this.#registry.list().some((workspace) => workspace.sessionName === sessionName))
        throw new FleetLifecycleAuthorityError(
          "workspace_conflict",
          "The requested session already exists.",
        );
      run = await this.#sessionServer();
      paneId = run([
        "new-session",
        "-d",
        ...TMUX_TRUECOLOR_ENVIRONMENT_ARGS,
        "-s",
        sessionName,
        "-P",
        "-F",
        "#{pane_id}",
        "-c",
        cwd,
        truecolorShellCommand(input.command),
      ]).trim();
      createdSession = true;
      prepareTmuxTruecolorEnvironment(run, sessionName);
      run(["set-environment", "-t", this.#target(sessionName, run), "TMUX_IDE", "1"]);
      run(adoptMarkArgv(this.#target(sessionName, run)));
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
      sessionName = session.name;
      prepareTmuxTruecolorEnvironment(run, sessionName);
      workspaceName =
        this.#registry.list().find((workspace) => workspace.sessionName === sessionName)?.name ??
        sessionName;
      const targetPane = target.targetSemanticPaneId
        ? session.panes.find((pane) => pane.semanticPaneId === target.targetSemanticPaneId)
        : undefined;
      if (target.placement !== "window" && !targetPane)
        throw new FleetLifecycleAuthorityError("pane_not_found", "Target pane is no longer live.");
      cwd = target.inheritTargetCwd
        ? targetPane!.currentPath
        : await this.#canonicalDir(target.cwd ?? session.cwd);
      const command =
        target.placement === "window"
          ? ["new-window", "-t", this.#target(sessionName, run), "-P", "-F", "#{pane_id}"]
          : [
              "split-window",
              target.placement === "split-h" ? "-h" : "-v",
              "-t",
              targetPane!.runtimePaneId,
              "-P",
              "-F",
              "#{pane_id}",
            ];
      paneId = run([
        ...command,
        ...TMUX_TRUECOLOR_ENVIRONMENT_ARGS,
        "-c",
        cwd,
        truecolorShellCommand(input.command),
      ]).trim();
    }

    if (!/^%[0-9]+$/u.test(paneId)) {
      if (createdSession) this.#tryKillSession(sessionName, run);
      throw new FleetLifecycleAuthorityError(
        "spawn_failed",
        "tmux did not return a pane identity.",
      );
    }
    const semanticPaneId = `pane.agent.${randomUUID()}`;
    try {
      // The new pane names its session by id, whatever the session is called.
      if (!createdSession) run(watchForAppArgv(paneId));
      run(["set-option", "-p", "-t", paneId, "@tmux_ide_pane_id", semanticPaneId]);
      run(["set-option", "-p", "-t", paneId, "@agent_launch", input.command]);
      run(["set-option", "-p", "-t", paneId, "@agent_hint", input.harness]);
      run(["select-pane", "-t", paneId, "-T", input.displayTitle]);
      if (this.#ensureChromeUpdater) {
        run(startUpdaterArgv());
      }
    } catch (error) {
      if (createdSession) this.#tryKillSession(sessionName, run);
      else this.#tryTmux(["kill-pane", "-t", paneId], run);
      throw error;
    }
    const after = this.#requireFleet();
    const sessionFacts = after.find((item) => item.name === sessionName);
    const paneFacts = sessionFacts?.panes.find((pane) => pane.semanticPaneId === semanticPaneId);
    if (!sessionFacts || !paneFacts) {
      if (createdSession) this.#tryKillSession(sessionName, run);
      else this.#tryTmux(["kill-pane", "-t", paneId], run);
      throw new FleetLifecycleAuthorityError(
        "spawn_unconfirmed",
        "Spawned pane was not confirmed.",
      );
    }
    if (createdSession)
      try {
        this.#registry.add({
          name: workspaceName,
          sessionName,
          projectDir: cwd,
          ideConfigPath: null,
          configKind: "none",
          configPath: null,
          hasWorkspaceConfig: false,
        });
      } catch (error) {
        this.#tryKillSession(sessionName, run);
        throw error;
      }
    const result: FleetAgentProvisionResult = {
      operationId,
      daemonInstanceId: this.#daemonInstanceId,
      outcome: "created",
      fleetSessionId: fleetSessionIdForName(sessionName),
      agentId: fleetAgentIdForPane(sessionName, paneFacts),
      catalogRevision: fleetCatalogRevisionForFacts(after),
      workspaceName,
    };
    this.#remember(operationId, fingerprint, result);
    return result;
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

  #requireFleet(): FleetSessionFacts[] {
    const fleet = this.#readFleet();
    if (fleet === null)
      throw new FleetLifecycleAuthorityError(
        "fleet_unavailable",
        "Fleet observation is unavailable; refresh and retry.",
      );
    return fleet;
  }
  #replay<T>(operationId: string, fingerprint: string): T | null {
    const prior = this.#operations.get(operationId);
    if (!prior) return null;
    if (prior.fingerprint !== fingerprint)
      throw new FleetLifecycleAuthorityError("operation_conflict", "Operation id was reused.");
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
  #tryTmux(args: readonly string[], run = this.#runTmux): void {
    try {
      run(args);
    } catch {
      /* pane disappearance is an ordinary race */
    }
  }
  #paneStartAndPath(paneId: string): { start: string; path: string } {
    let output: string;
    try {
      output = this.#runTmux([
        "display-message",
        "-p",
        "-t",
        paneId,
        "#{pane_start_command}\t#{pane_current_path}",
      ]);
    } catch {
      throw new FleetLifecycleAuthorityError("agent_not_found", "Agent pane disappeared.");
    }
    const [start = "", path = ""] = output.split("\t");
    return { start, path };
  }
  async #stopAgent(paneId: string): Promise<void> {
    this.#paneStartAndPath(paneId);
    this.#tryTmux(interruptArgs(paneId));
    await sleep(INTERRUPT_TAP_GAP_MS);
    this.#tryTmux(interruptArgs(paneId));
    for (const args of clearAuthorityArgs(paneId)) this.#tryTmux(args);
  }
  async #restartAgent(paneId: string, command: string): Promise<void> {
    const live = this.#paneStartAndPath(paneId);
    if (paneStartHostsShell(live.start)) {
      await this.#stopAgent(paneId);
      await sleep(RESTART_GRACE_MS);
      for (const args of relaunchArgs(paneId, command)) this.#tryTmux(args);
      return;
    }
    for (const args of clearAuthorityArgs(paneId)) this.#tryTmux(args);
    await respawnPaneHeld(
      this.#runTmux,
      paneId,
      respawnArgs(paneId, command, live.path || null),
    ).catch(() => {
      /* pane disappearance is an ordinary race */
    });
  }
  /** The session named exactly this: a bare name can reach another one. */
  #target(sessionName: string, run = this.#runTmux): ExactTarget {
    return exactTarget((args) => run(args), sessionName);
  }
  #tryKillSession(sessionName: string, run: (args: readonly string[]) => string): void {
    try {
      run(["kill-session", "-t", this.#target(sessionName, run)]);
    } catch {
      /* best effort rollback */
    }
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
