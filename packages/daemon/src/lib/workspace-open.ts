import type { WorkspaceAdmissionSnapshot } from "@tmux-ide/contracts";
import { createHash } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { basename, isAbsolute } from "node:path";

import {
  WorkspaceOpenMutationRequestSchemaZ,
  WorkspaceOpenMutationResultSchemaZ,
  type Workspace,
  type WorkspaceOpenMutationRequest,
  type WorkspaceOpenMutationResult,
  type WorkspaceOpenedResource,
} from "@tmux-ide/contracts";
import { TmuxError } from "@tmux-ide/tmux-bridge";
import { exactId } from "@tmux-ide/tmux-bridge/session-target";
import { TmuxReadStopped } from "./bounded-tmux-read.ts";
import {
  sessionTmuxRun,
  TmuxNotAnsweringError,
  TmuxSessionUnknownError,
  type SessionTmuxRun,
} from "./session-creation-server.ts";

import { resolveProjectConfigContext } from "./config-context.ts";
import {
  createPinnedWorkspaceTmuxAsyncRunner,
  resolveWorkspacePaneTmuxAuthority,
  type WorkspacePaneTmuxAuthority,
} from "./workspace-pane-creation.ts";
import {
  getDefaultWorkspaceRegistry,
  WorkspaceAlreadyExistsError,
  type AddWorkspaceInput,
} from "./workspace-registry.ts";
import { analyzeTrustedSemanticPaneCatalog } from "../terminal/attachments/semantic-pane-catalog.ts";
import {
  tmuxTruecolorEnvironmentCommands,
  TMUX_TRUECOLOR_INTERACTIVE_SHELL_COMMAND,
} from "./tmux-terminal-color.ts";

const MAX_OPERATIONS = 128;
const MAX_REPLAYABLE_FAILURES = 64;
const MAX_TMUX_OUTPUT_BYTES = 128 * 1024;
const SESSION_MARKER_OPTION = "@tmux_ide_workspace_open_v1";
const SESSION_WORKSPACE_OPTION = "@tmux_ide_workspace_name";
const SESSION_OPERATION_OPTION = "@tmux_ide_workspace_open_operation";
/**
 * In the environment of a session made here: the key of its project. tmux sets
 * it as it makes the session, so one whose answer never came is known too.
 */
const MADE_FOR = "TMUX_IDE_WORKSPACE_OPEN";
const SEMANTIC_PANE_OPTION = "@tmux_ide_pane_id";
const SEMANTIC_WINDOW_OPTION = "@tmux_ide_window_id";
const SESSION_FORMAT = [
  "#{session_name}",
  "#{session_id}",
  `#{${SESSION_MARKER_OPTION}}`,
  `#{${SESSION_WORKSPACE_OPTION}}`,
  `#{${SESSION_OPERATION_OPTION}}`,
].join("\t");
// No names: a person may rename the window and the pane, and still opens the
// same workspace.
const PANE_FORMAT = [
  "#{session_name}",
  "#{session_id}",
  "#{window_id}",
  "#{window_panes}",
  "#{session_windows}",
  "#{pane_id}",
  `#{${SEMANTIC_PANE_OPTION}}`,
  `#{${SEMANTIC_WINDOW_OPTION}}`,
  "#{@ide_type}",
  "#{@ide_role}",
].join("\t");

export type WorkspaceOpenErrorCode =
  | "daemon_instance_mismatch"
  | "workspace_unavailable"
  | "workspace_conflict"
  | "session_conflict"
  | "operation_conflict"
  | "operation_capacity"
  | "workspace_creation_failed"
  | "workspace_cleanup_unproven"
  | "workspace_resource_changed";

const ERROR_MESSAGES: Readonly<Record<WorkspaceOpenErrorCode, string>> = {
  daemon_instance_mismatch: "The daemon generation changed before the workspace was opened.",
  workspace_unavailable: "The selected project is not available for config-free opening.",
  workspace_conflict: "The derived workspace identity is already owned by another project.",
  session_conflict: "The derived tmux session identity is already owned by another session.",
  operation_conflict: "The operation id was already used for another workspace intent.",
  operation_capacity: "The daemon has reached its bounded workspace-open operation capacity.",
  workspace_creation_failed: "tmux could not create and verify the config-free workspace.",
  workspace_cleanup_unproven: "The failed workspace mutation could not be rolled back safely.",
  workspace_resource_changed: "The opened workspace changed outside tmux-ide before the retry.",
};

/** For a reason that says more than the code does. */
const REASON_MESSAGES: Readonly<Record<string, string>> = {
  tmux_server_removed:
    "tmux-ide's own tmux server was removed from the server list, so no project can be opened in it. Run `tmux-ide daemon restart` to add it back, then try again.",
};

export class WorkspaceOpenError extends Error {
  readonly code: WorkspaceOpenErrorCode;
  readonly context: Readonly<Record<string, string>>;

  constructor(
    code: WorkspaceOpenErrorCode,
    context: Readonly<Record<string, string>> = {},
    cause?: unknown,
  ) {
    super(
      cause instanceof TmuxNotAnsweringError
        ? cause.message
        : (REASON_MESSAGES[context.reason ?? ""] ?? ERROR_MESSAGES[code]),
      cause === undefined ? undefined : { cause },
    );
    this.name = "WorkspaceOpenError";
    this.code = code;
    this.context = Object.freeze({ ...context });
  }
}

interface WorkspaceOpenRegistry {
  list(): Workspace[];
  add(input: AddWorkspaceInput): Workspace;
  /** Whether the daemon only found it in tmux. */
  isVolatile(name: string): boolean;
  remove(name: string): void;
  renameSession(name: string, sessionName: string): Workspace;
}

export interface WorkspaceOpenIo {
  readonly resolveConfigFreeProjectDir: (projectDir: string) => Promise<string>;
  readonly canonicalRegisteredProjectDir: (projectDir: string) => string;
  readonly runTmux: SessionTmuxRun;
  readonly isMissingTmuxTarget: (error: unknown) => boolean;
  readonly isTmuxUnavailable: (error: unknown) => boolean;
}

interface DerivedIdentity {
  readonly workspaceName: string;
  readonly sessionName: string;
  readonly projectKey: string;
  readonly initialPaneId: string;
  readonly initialWindowId: string;
}

interface SessionRecord {
  readonly sessionName: string;
  readonly sessionId: string;
  readonly projectKey: string;
  readonly workspaceName: string;
  readonly operationId: string;
}

interface RuntimeIdentity {
  readonly sessionName: string;
  readonly sessionId: string;
  readonly paneId: string;
  readonly windowId: string;
  /** A pane or window made since the opening has no id of ours yet. */
  readonly unstamped: boolean;
}

interface PaneRecord {
  readonly sessionName: string;
  readonly sessionId: string;
  readonly windowId: string;
  readonly windowPaneCount: number;
  readonly sessionWindowCount: number;
  readonly paneId: string;
  readonly semanticPaneId: string;
  readonly semanticWindowId: string;
  readonly type: string;
  readonly role: string;
}

interface SuccessfulOperation {
  readonly status: "success";
  readonly fingerprint: string;
  readonly result: WorkspaceOpenMutationResult;
  readonly identity: DerivedIdentity;
  readonly runtime: RuntimeIdentity;
  readonly canonicalRoot: string;
}

interface FailedOperation {
  readonly status: "error";
  readonly fingerprint: string;
  readonly error: WorkspaceOpenError;
}

type OperationRecord = SuccessfulOperation | FailedOperation;

function boundedAuthorityLimit(value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < 1 || value > MAX_OPERATIONS) {
    throw new TypeError(`authority limit must be an integer from 1 to ${MAX_OPERATIONS}`);
  }
  return value;
}

function boundedTmuxOutput(value: string): string {
  if (value.includes("\0") || Buffer.byteLength(value, "utf8") > MAX_TMUX_OUTPUT_BYTES) {
    throw new WorkspaceOpenError("workspace_unavailable", { reason: "invalid_tmux_output" });
  }
  return value.replace(/(?:\r?\n)+$/u, "");
}

function safeBaseName(projectDir: string): string {
  const value = basename(projectDir)
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/gu, "-")
    .replace(/-+/gu, "-")
    .replace(/^[-_]+|[-_]+$/gu, "")
    .slice(0, 72);
  return value || "workspace";
}

/** Stable across path aliases because callers supply an already-canonical project root. */
export function deriveWorkspaceOpenIdentity(canonicalProjectDir: string): DerivedIdentity {
  const projectKey = createHash("sha256")
    .update("tmux-ide.workspace.open.v1\0", "utf8")
    .update(canonicalProjectDir, "utf8")
    .digest("hex")
    .slice(0, 32);
  const name = `${safeBaseName(canonicalProjectDir).slice(0, 64)}-${projectKey}`;
  return Object.freeze({
    workspaceName: name,
    sessionName: name,
    projectKey,
    initialPaneId: `pane.workspace.${projectKey}`,
    initialWindowId: `window.workspace.${projectKey}`,
  });
}

async function resolveConfigFreeProjectDir(projectDir: string): Promise<string> {
  if (!isAbsolute(projectDir)) {
    throw new WorkspaceOpenError("workspace_unavailable", {
      reason: "project_directory_not_absolute",
    });
  }
  let selected: string;
  try {
    selected = realpathSync(projectDir);
    if (!statSync(selected).isDirectory()) throw new Error("not a directory");
  } catch (cause) {
    throw new WorkspaceOpenError(
      "workspace_unavailable",
      { reason: "project_directory_unavailable" },
      cause,
    );
  }
  let context: Awaited<ReturnType<typeof resolveProjectConfigContext>>;
  try {
    context = await resolveProjectConfigContext(selected);
  } catch (cause) {
    throw new WorkspaceOpenError(
      "workspace_unavailable",
      { reason: "project_identity_unavailable" },
      cause,
    );
  }
  if (context.configKind !== "none") {
    throw new WorkspaceOpenError("workspace_unavailable", {
      reason: "project_is_not_config_free",
    });
  }
  try {
    const canonicalRoot = realpathSync(context.projectRoot);
    if (!statSync(canonicalRoot).isDirectory()) throw new Error("not a directory");
    return canonicalRoot;
  } catch (cause) {
    throw new WorkspaceOpenError(
      "workspace_unavailable",
      { reason: "project_root_unavailable" },
      cause,
    );
  }
}

const DEFAULT_IO: Omit<WorkspaceOpenIo, "runTmux"> = {
  resolveConfigFreeProjectDir,
  canonicalRegisteredProjectDir: (projectDir) => realpathSync(projectDir),
  isMissingTmuxTarget: (error) => error instanceof TmuxError && error.code === "SESSION_NOT_FOUND",
  isTmuxUnavailable: (error) => error instanceof TmuxError && error.code === "TMUX_UNAVAILABLE",
};

function requestFingerprint(request: WorkspaceOpenMutationRequest): string {
  return JSON.stringify(request);
}

function parseSessionRecords(output: string): SessionRecord[] {
  const normalized = boundedTmuxOutput(output);
  if (!normalized) return [];
  const records: SessionRecord[] = [];
  const names = new Set<string>();
  const ids = new Set<string>();
  for (const line of normalized.split("\n")) {
    const fields = line.split("\t");
    if (
      fields.length !== 5 ||
      !/^\$[0-9]+$/u.test(fields[1]!) ||
      names.has(fields[0]!) ||
      ids.has(fields[1]!)
    ) {
      throw new WorkspaceOpenError("workspace_unavailable", { reason: "invalid_tmux_output" });
    }
    names.add(fields[0]!);
    ids.add(fields[1]!);
    records.push({
      sessionName: fields[0]!,
      sessionId: fields[1]!,
      projectKey: fields[2]!,
      workspaceName: fields[3]!,
      operationId: fields[4]!,
    });
  }
  return records;
}

function parseCreatedRuntime(output: string, sessionName: string): RuntimeIdentity {
  const match = /^(\$[0-9]+)\t(%[0-9]+)\t(@[0-9]+)$/u.exec(boundedTmuxOutput(output));
  if (!match) {
    throw new WorkspaceOpenError("workspace_cleanup_unproven", {
      reason: "created_identity_unavailable",
    });
  }
  return {
    sessionName,
    sessionId: match[1]!,
    paneId: match[2]!,
    windowId: match[3]!,
    unstamped: false,
  };
}

function positiveInteger(value: string): number | null {
  if (!/^[1-9][0-9]*$/u.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

function parsePaneRecords(output: string): PaneRecord[] {
  const normalized = boundedTmuxOutput(output);
  if (!normalized) return [];
  const records: PaneRecord[] = [];
  for (const line of normalized.split("\n")) {
    const fields = line.split("\t");
    const windowPaneCount = positiveInteger(fields[3] ?? "");
    const sessionWindowCount = positiveInteger(fields[4] ?? "");
    if (
      fields.length !== 10 ||
      !/^\$[0-9]+$/u.test(fields[1]!) ||
      !/^@[0-9]+$/u.test(fields[2]!) ||
      !/^%[0-9]+$/u.test(fields[5]!) ||
      windowPaneCount === null ||
      sessionWindowCount === null
    ) {
      throw new WorkspaceOpenError("workspace_resource_changed", {
        reason: "invalid_tmux_pane_inventory",
      });
    }
    records.push({
      sessionName: fields[0]!,
      sessionId: fields[1]!,
      windowId: fields[2]!,
      windowPaneCount,
      sessionWindowCount,
      paneId: fields[5]!,
      semanticPaneId: fields[6]!,
      semanticWindowId: fields[7]!,
      type: fields[8]!,
      role: fields[9]!,
    });
  }
  return records;
}

function registryRecordIsConfigFree(workspace: Workspace): boolean {
  return (
    workspace.configKind === "none" &&
    workspace.configPath == null &&
    workspace.ideConfigPath === null &&
    workspace.hasWorkspaceConfig === false
  );
}

function resource(identity: DerivedIdentity): WorkspaceOpenedResource {
  return {
    resourceVersion: 1,
    workspaceName: identity.workspaceName,
    initialPaneId: identity.initialPaneId,
  };
}

export class WorkspaceOpenAuthority {
  readonly #daemonInstanceId: string;
  readonly #registry: WorkspaceOpenRegistry;
  readonly #io: Omit<WorkspaceOpenIo, "runTmux">;
  readonly #server: () => WorkspaceOpenIo["runTmux"] | Promise<WorkspaceOpenIo["runTmux"]>;
  /** Of the operation that runs now: operations run one at a time. */
  #runTmux: WorkspaceOpenIo["runTmux"];
  readonly #operations = new Map<string, SuccessfulOperation>();
  readonly #failures = new Map<string, FailedOperation>();
  readonly #maxOperations: number;
  readonly #maxPendingOperations: number;
  #tail: Promise<void> = Promise.resolve();
  #pendingOperations = 0;
  readonly #stampPanes: ((sessionName: string) => Promise<void>) | null;
  #disposed = false;
  #disposePromise: Promise<void> | null = null;

  constructor(options: {
    daemonInstanceId: string;
    registry?: WorkspaceOpenRegistry;
    io?: Partial<WorkspaceOpenIo>;
    maxOperations?: number;
    maxPendingOperations?: number;
    tmuxAuthority?: WorkspacePaneTmuxAuthority;
    /** The tmux server to open in, asked once for each operation. Without it, always `runTmux`. */
    server?: () => Promise<WorkspaceOpenIo["runTmux"]>;
    /**
     * Gives every pane and window of a registered session that has no id of
     * ours one, and leaves the others alone. Without it, a project with such
     * a pane is refused.
     */
    stampPanes?: (sessionName: string) => Promise<void>;
  }) {
    this.#daemonInstanceId = options.daemonInstanceId;
    this.#registry = options.registry ?? getDefaultWorkspaceRegistry();
    this.#io = { ...DEFAULT_IO, ...options.io };
    const runTmux =
      options.io?.runTmux ??
      sessionTmuxRun(
        createPinnedWorkspaceTmuxAsyncRunner(
          options.tmuxAuthority ?? resolveWorkspacePaneTmuxAuthority(),
        ),
      );
    this.#runTmux = runTmux;
    this.#stampPanes = options.stampPanes ?? null;
    this.#server = options.server ?? (() => runTmux);
    this.#maxOperations = boundedAuthorityLimit(options.maxOperations, MAX_OPERATIONS);
    this.#maxPendingOperations = boundedAuthorityLimit(
      options.maxPendingOperations,
      MAX_OPERATIONS,
    );
  }

  open(raw: WorkspaceOpenMutationRequest): Promise<WorkspaceOpenMutationResult> {
    if (this.#disposed) return Promise.reject(this.#disposedError());
    if (this.#pendingOperations >= this.#maxPendingOperations) {
      return Promise.reject(
        new WorkspaceOpenError("operation_capacity", { reason: "admission_queue_full" }),
      );
    }
    this.#pendingOperations += 1;
    const run = this.#tail.then(
      () => this.#open(raw),
      () => this.#open(raw),
    );
    const admitted = run.finally(() => {
      this.#pendingOperations -= 1;
    });
    this.#tail = admitted.then(
      () => undefined,
      () => undefined,
    );
    return admitted;
  }

  /** In-memory only: never retires receipts or probes tmux/registry state. */
  admissionSnapshot(): WorkspaceAdmissionSnapshot {
    return Object.freeze({
      pending: this.#pendingOperations,
      limit: this.#maxPendingOperations,
      disposed: this.#disposed,
      retained: this.#operations.size,
      retentionLimit: this.#maxOperations,
      retentionMayBlock: this.#operations.size >= this.#maxOperations,
    });
  }

  dispose(): Promise<void> {
    this.#disposed = true;
    this.#disposePromise ??= this.#tail.then(() => {
      this.#operations.clear();
      this.#failures.clear();
    });
    return this.#disposePromise;
  }

  async #open(raw: WorkspaceOpenMutationRequest): Promise<WorkspaceOpenMutationResult> {
    this.#assertActive();
    const request = WorkspaceOpenMutationRequestSchemaZ.parse(raw);
    if (request.expectedDaemonInstanceId !== this.#daemonInstanceId) {
      throw new WorkspaceOpenError("daemon_instance_mismatch", {
        operationId: request.operationId,
      });
    }
    try {
      this.#runTmux = await this.#server();
    } catch (error) {
      // Nothing was tried, so the same operation may be sent again.
      throw this.#mapFailure(error, request);
    }
    const fingerprint = requestFingerprint(request);
    const existing =
      this.#operations.get(request.operationId) ?? this.#failures.get(request.operationId);
    if (existing)
      return this.#replay(existing, request, fingerprint).catch((error: unknown) => {
        throw this.#isUnanswered(error) ? this.#mapUnanswered(error, request) : error;
      });
    await this.#retireClosedOperations();
    if (this.#operations.size >= this.#maxOperations) {
      throw new WorkspaceOpenError("operation_capacity", { operationId: request.operationId });
    }

    let canonicalRoot: string;
    try {
      canonicalRoot = await this.#io.resolveConfigFreeProjectDir(request.intent.projectDir);
    } catch (error) {
      return this.#rememberFailure(request, fingerprint, this.#mapFailure(error, request));
    }
    this.#assertActive(request.operationId);
    let identity = deriveWorkspaceOpenIdentity(canonicalRoot);

    let registryRecord: Workspace | null;
    try {
      registryRecord = this.#compatibleRegistryRecord(identity, canonicalRoot);
    } catch (error) {
      return this.#rememberFailure(request, fingerprint, this.#mapFailure(error, request));
    }

    let createdRuntime: RuntimeIdentity | null = null;
    try {
      // Its session can have another name by now: the marks on it stay.
      const renamed = registryRecord && (await this.#sessionByMarks(identity));
      if (renamed) identity = { ...identity, sessionName: renamed.sessionName };
      const existingSession = renamed ?? (await this.#sessionByName(identity.sessionName));
      // A session that ended took its other name with it.
      if (registryRecord && registryRecord.sessionName !== identity.sessionName)
        registryRecord = this.#registry.renameSession(registryRecord.name, identity.sessionName);
      let runtime: RuntimeIdentity;
      let outcome: "created" | "reopened";
      if (existingSession) {
        runtime = await this.#reopenSession(request, existingSession, identity);
        outcome = "reopened";
      } else {
        const opened = await this.#createOrReopenSession(request, identity, canonicalRoot);
        runtime = opened.runtime;
        createdRuntime = opened.created ? runtime : null;
        outcome = opened.created ? "created" : "reopened";
      }
      this.#assertActive(request.operationId);

      if (!registryRecord) {
        // The catalog can have found the session while it was made.
        const found = this.#foundRecord(identity);
        if (found) this.#registry.remove(found.name);
        try {
          registryRecord = this.#registry.add({
            name: identity.workspaceName,
            sessionName: identity.sessionName,
            projectDir: canonicalRoot,
            ideConfigPath: null,
            configKind: "none",
            configPath: null,
            hasWorkspaceConfig: false,
          });
        } catch (error) {
          if (error instanceof WorkspaceAlreadyExistsError) {
            registryRecord = this.#compatibleRegistryRecord(identity, canonicalRoot);
          } else {
            throw error;
          }
        }
        if (!registryRecord) {
          throw new WorkspaceOpenError("workspace_conflict", {
            operationId: request.operationId,
          });
        }
      }

      await this.#stampLaterPanes(request.operationId, runtime);

      const result = WorkspaceOpenMutationResultSchemaZ.parse({
        operationId: request.operationId,
        daemonInstanceId: this.#daemonInstanceId,
        outcome,
        resource: resource(identity),
      });
      this.#operations.set(request.operationId, {
        status: "success",
        fingerprint,
        result,
        identity,
        runtime,
        canonicalRoot,
      });
      return result;
    } catch (error) {
      // Not remembered: the same operation may be sent again once tmux answers.
      if (this.#isUnanswered(error)) throw this.#mapUnanswered(error, request);
      const mapped = this.#mapFailure(error, request);
      if (
        createdRuntime &&
        !(await this.#cleanupCreatedSession(createdRuntime, identity, request.operationId))
      ) {
        return this.#rememberFailure(
          request,
          fingerprint,
          new WorkspaceOpenError(
            "workspace_cleanup_unproven",
            { operationId: request.operationId },
            mapped,
          ),
        );
      }
      return this.#rememberFailure(request, fingerprint, mapped);
    }
  }

  /** Only found in tmux, with the session of this project: nobody opened it yet. */
  #foundRecord({ sessionName }: DerivedIdentity): Workspace | undefined {
    return this.#registry
      .list()
      .find(
        (record) => record.sessionName === sessionName && this.#registry.isVolatile(record.name),
      );
  }

  #compatibleRegistryRecord(identity: DerivedIdentity, canonicalRoot: string): Workspace | null {
    const found = this.#foundRecord(identity);
    const records = this.#registry.list().filter((record) => record !== found);
    let candidate: Workspace | null = null;
    for (const record of records) {
      const nameMatches = record.name === identity.workspaceName;
      const sessionMatches = record.sessionName === identity.sessionName;
      let recordRoot: string;
      try {
        recordRoot = this.#io.canonicalRegisteredProjectDir(record.projectDir);
      } catch (cause) {
        if (nameMatches || sessionMatches) {
          throw new WorkspaceOpenError(
            "workspace_conflict",
            { workspaceName: identity.workspaceName, reason: "registered_project_unavailable" },
            cause,
          );
        }
        // An unrelated stale registry path cannot claim this canonical project.
        continue;
      }

      const rootMatches = recordRoot === canonicalRoot;
      if (!nameMatches && !sessionMatches && !rootMatches) continue;

      const exactMatch = nameMatches && rootMatches && registryRecordIsConfigFree(record);
      if (!exactMatch || candidate) {
        throw new WorkspaceOpenError("workspace_conflict", {
          workspaceName: identity.workspaceName,
          reason: rootMatches
            ? "project_alias_registered_under_another_identity"
            : "workspace_identity_collision",
        });
      }
      candidate = record;
    }
    return candidate;
  }

  async #listSessions(): Promise<SessionRecord[]> {
    const list = async () =>
      parseSessionRecords(await this.#runTmux(["list-sessions", "-F", SESSION_FORMAT]));
    try {
      return await list();
    } catch (error) {
      if (!this.#io.isTmuxUnavailable(error)) throw error;
    }
    // A frozen server refuses with the words of a missing one. This throws for that.
    this.#runTmux = await this.#server();
    try {
      return await list();
    } catch (error) {
      if (this.#io.isTmuxUnavailable(error)) return [];
      throw error;
    }
  }

  async #sessionByName(sessionName: string): Promise<SessionRecord | null> {
    return (
      (await this.#listSessions()).find((record) => record.sessionName === sessionName) ?? null
    );
  }

  /** The one session that was opened for this project, whatever its name is. */
  async #sessionByMarks(identity: DerivedIdentity): Promise<SessionRecord | null> {
    const marked = (await this.#listSessions()).filter(
      ({ projectKey, workspaceName }) =>
        projectKey === identity.projectKey && workspaceName === identity.workspaceName,
    );
    return marked.length === 1 ? marked[0]! : null;
  }

  async #compatibleRuntime(
    session: SessionRecord,
    identity: DerivedIdentity,
  ): Promise<RuntimeIdentity> {
    if (
      session.sessionName !== identity.sessionName ||
      session.projectKey !== identity.projectKey ||
      session.workspaceName !== identity.workspaceName
    ) {
      throw new WorkspaceOpenError("session_conflict", {
        workspaceName: identity.workspaceName,
      });
    }
    let output: string;
    try {
      const args = ["list-panes", "-s", "-t", session.sessionId, "-F", PANE_FORMAT] as const;
      const before = boundedTmuxOutput(await this.#runTmux(args));
      const after = boundedTmuxOutput(await this.#runTmux(args));
      // A window that moved to another place in the session is still there.
      const listed = (inventory: string) => inventory.split("\n").sort().join("\n");
      if (listed(before) !== listed(after)) {
        throw new WorkspaceOpenError("workspace_resource_changed", {
          workspaceName: identity.workspaceName,
          reason: "tmux_pane_inventory_changed_during_proof",
        });
      }
      output = after;
    } catch (error) {
      if (this.#io.isMissingTmuxTarget(error)) {
        throw new WorkspaceOpenError("workspace_resource_changed", {
          workspaceName: identity.workspaceName,
        });
      }
      throw error;
    }
    const panes = parsePaneRecords(output);
    if (
      panes.length === 0 ||
      panes.some(
        (pane) => pane.sessionName !== identity.sessionName || pane.sessionId !== session.sessionId,
      )
    ) {
      throw new WorkspaceOpenError("workspace_resource_changed", {
        workspaceName: identity.workspaceName,
      });
    }

    const catalog = analyzeTrustedSemanticPaneCatalog(
      panes.map((pane) => ({
        workspaceName: identity.workspaceName,
        semanticPaneId: pane.semanticPaneId === "" ? null : pane.semanticPaneId,
        sessionId: pane.sessionId,
        windowId: pane.windowId,
        runtimePaneId: pane.paneId,
        windowPaneCount: pane.windowPaneCount,
        sessionWindowCount: pane.sessionWindowCount,
      })),
    );
    // Attaching needs an id on every pane, and a split or a new window of tmux
    // has none: `#stampLaterPanes` gives it one.
    const unstamped =
      catalog.missingSemanticStamp || panes.some((pane) => pane.semanticWindowId === "");
    if (
      catalog.invalidRuntimeProof ||
      (catalog.missingSemanticStamp && !this.#stampPanes) ||
      catalog.duplicateSemanticStamp ||
      catalog.duplicateRuntimePaneBinding
    ) {
      throw new WorkspaceOpenError("workspace_resource_changed", {
        workspaceName: identity.workspaceName,
        reason: "semantic_pane_catalog_rejected_inventory",
      });
    }

    const windows = new Map<string, PaneRecord[]>();
    for (const pane of panes) {
      const rows = windows.get(pane.windowId) ?? [];
      rows.push(pane);
      windows.set(pane.windowId, rows);
    }

    const sessionWindowCount = panes[0]!.sessionWindowCount;
    if (
      windows.size !== sessionWindowCount ||
      panes.some((pane) => pane.sessionWindowCount !== sessionWindowCount) ||
      [...windows.values()].some(
        (rows) =>
          rows.length !== rows[0]!.windowPaneCount ||
          rows.some(
            (row) =>
              row.windowPaneCount !== rows.length ||
              row.semanticWindowId !== rows[0]!.semanticWindowId,
          ),
      )
    ) {
      throw new WorkspaceOpenError("workspace_resource_changed", {
        workspaceName: identity.workspaceName,
        reason: "inconsistent_tmux_topology",
      });
    }

    const initialWindows = [...windows.values()].filter(
      (rows) => rows[0]!.semanticWindowId === identity.initialWindowId,
    );
    if (initialWindows.length !== 1) {
      throw new WorkspaceOpenError("workspace_resource_changed", {
        workspaceName: identity.workspaceName,
        reason: "initial_window_topology_changed",
      });
    }
    // The window may have been split since: the first pane is still in it.
    const initial = initialWindows[0]!.find(
      (pane) => pane.semanticPaneId === identity.initialPaneId,
    );
    if (!initial || initial.type !== "shell" || initial.role !== "shell") {
      throw new WorkspaceOpenError("workspace_resource_changed", {
        workspaceName: identity.workspaceName,
        reason: "initial_pane_metadata_changed",
      });
    }
    return {
      sessionName: session.sessionName,
      sessionId: session.sessionId,
      paneId: initial.paneId,
      windowId: initial.windowId,
      unstamped,
    };
  }

  /** An operation can have made it without hearing so, or stopped halfway: finish it then. */
  async #reopenSession(
    request: WorkspaceOpenMutationRequest,
    session: SessionRecord,
    identity: DerivedIdentity,
  ): Promise<RuntimeIdentity> {
    if (session.sessionName === identity.sessionName && session.workspaceName === "") {
      const environment = await this.#runTmux([
        "show-environment",
        "-t",
        exactId(session.sessionId),
      ]);
      if (environment.split("\n").includes(`${MADE_FOR}=${identity.projectKey}`)) {
        const listing = await this.#runTmux([
          "list-panes",
          "-s",
          "-t",
          session.sessionId,
          "-F",
          "#{session_id}\t#{pane_id}\t#{window_id}",
        ]);
        // The numbers of panes only go up, so the lowest is the one it began with.
        const [first] = boundedTmuxOutput(listing)
          .split("\n")
          .map((line) => parseCreatedRuntime(line, identity.sessionName))
          .sort((a, b) => Number(a.paneId.slice(1)) - Number(b.paneId.slice(1)));
        await this.#markSession(request, identity, first!);
        const marked = await this.#sessionByName(identity.sessionName);
        if (marked?.sessionId === session.sessionId)
          return this.#compatibleRuntime(marked, identity);
      }
    }
    return this.#compatibleRuntime(session, identity);
  }

  async #createOrReopenSession(
    request: WorkspaceOpenMutationRequest,
    identity: DerivedIdentity,
    canonicalRoot: string,
  ): Promise<{ readonly runtime: RuntimeIdentity; readonly created: boolean }> {
    let output: string;
    try {
      output = await this.#runTmux([
        "new-session",
        "-d",
        "-P",
        "-F",
        "#{session_id}\t#{pane_id}\t#{window_id}",
        "-e",
        `${MADE_FOR}=${identity.projectKey}`,
        "-s",
        identity.sessionName,
        "-c",
        canonicalRoot,
        "-n",
        "Terminal",
        TMUX_TRUECOLOR_INTERACTIVE_SHELL_COMMAND,
      ]);
    } catch (cause) {
      if (cause instanceof TmuxReadStopped) throw new TmuxSessionUnknownError(cause);
      try {
        const raced = await this.#sessionByName(identity.sessionName);
        if (raced)
          return { runtime: await this.#reopenSession(request, raced, identity), created: false };
      } catch (raceInspectionError) {
        if (
          raceInspectionError instanceof WorkspaceOpenError ||
          raceInspectionError instanceof TmuxNotAnsweringError
        )
          throw raceInspectionError;
      }
      throw new WorkspaceOpenError(
        "workspace_creation_failed",
        { operationId: request.operationId },
        cause,
      );
    }
    const runtime = parseCreatedRuntime(output, identity.sessionName);
    try {
      await this.#markSession(request, identity, runtime);
      const session = (await this.#listSessions()).find(
        (candidate) => candidate.sessionId === runtime.sessionId,
      );
      if (!session || session.sessionName !== identity.sessionName) {
        throw new WorkspaceOpenError("workspace_creation_failed", {
          operationId: request.operationId,
        });
      }
      const verified = await this.#compatibleRuntime(session, identity);
      if (verified.paneId !== runtime.paneId || verified.windowId !== runtime.windowId) {
        throw new WorkspaceOpenError("workspace_creation_failed", {
          operationId: request.operationId,
        });
      }
      return { runtime: { ...runtime, paneId: verified.paneId }, created: true };
    } catch (error) {
      // It stays: the next open of this project finds it by its mark and finishes it.
      if (this.#isUnanswered(error)) throw new TmuxSessionUnknownError(error);
      const mapped =
        error instanceof WorkspaceOpenError
          ? error
          : new WorkspaceOpenError(
              "workspace_creation_failed",
              { operationId: request.operationId },
              error,
            );
      if (!(await this.#cleanupCreatedSession(runtime, identity, request.operationId))) {
        throw new WorkspaceOpenError(
          "workspace_cleanup_unproven",
          { operationId: request.operationId },
          mapped,
        );
      }
      throw mapped;
    }
  }

  /** The name of the workspace comes last: it says that all the others are there. */
  async #markSession(
    request: WorkspaceOpenMutationRequest,
    identity: DerivedIdentity,
    runtime: RuntimeIdentity,
  ): Promise<void> {
    const session = ["set-option", "-t", runtime.sessionId];
    const pane = ["set-option", "-p", "-t", runtime.paneId];
    const window = ["set-option", "-w", "-t", runtime.windowId];
    for (const command of [
      // The initial shell cleared NO_COLOR in its command because tmux cannot
      // express removal with new-session -e. Persist the removal tombstone for
      // every window, split, respawn, and agent created after it.
      ...tmuxTruecolorEnvironmentCommands(exactId(runtime.sessionId)),
      [...session, SESSION_OPERATION_OPTION, request.operationId],
      [...pane, SEMANTIC_PANE_OPTION, identity.initialPaneId],
      [...pane, "@ide_type", "shell"],
      [...pane, "@ide_role", "shell"],
      [...pane, "@ide_name", "Terminal"],
      [...window, SEMANTIC_WINDOW_OPTION, identity.initialWindowId],
      ["select-pane", "-t", runtime.paneId, "-T", "Terminal"],
      [...session, SESSION_MARKER_OPTION, identity.projectKey],
      [...session, SESSION_WORKSPACE_OPTION, identity.workspaceName],
    ])
      await this.#runTmux(command);
  }

  async #cleanupCreatedSession(
    runtime: RuntimeIdentity,
    identity: DerivedIdentity,
    operationId: string,
  ): Promise<boolean> {
    try {
      const session = (await this.#listSessions()).find(
        (candidate) => candidate.sessionId === runtime.sessionId,
      );
      if (!session) return true;
      if (
        session.sessionName !== runtime.sessionName ||
        session.operationId !== operationId ||
        (session.projectKey !== "" && session.projectKey !== identity.projectKey) ||
        (session.workspaceName !== "" && session.workspaceName !== identity.workspaceName)
      ) {
        return false;
      }
      const panes = boundedTmuxOutput(
        await this.#runTmux([
          "list-panes",
          "-s",
          "-t",
          runtime.sessionId,
          "-F",
          "#{session_id}\t#{pane_id}",
        ]),
      );
      if (panes !== `${runtime.sessionId}\t${runtime.paneId}`) return false;
      try {
        await this.#runTmux(["kill-session", "-t", runtime.sessionId]);
      } catch (error) {
        if (!this.#io.isMissingTmuxTarget(error)) {
          const stillLive = (await this.#listSessions()).some(
            (candidate) => candidate.sessionId === runtime.sessionId,
          );
          if (stillLive) return false;
        }
      }
      return !(await this.#listSessions()).some(
        (candidate) => candidate.sessionId === runtime.sessionId,
      );
    } catch {
      return false;
    }
  }

  async #stampLaterPanes(operationId: string, runtime: RuntimeIdentity): Promise<void> {
    if (!runtime.unstamped || !this.#stampPanes) return;
    try {
      await this.#stampPanes(runtime.sessionName);
    } catch (cause) {
      throw new WorkspaceOpenError(
        "workspace_resource_changed",
        { operationId, reason: "later_panes_not_stamped" },
        cause,
      );
    }
    this.#assertActive(operationId);
  }

  async #replay(
    existing: OperationRecord,
    request: WorkspaceOpenMutationRequest,
    fingerprint: string,
  ): Promise<WorkspaceOpenMutationResult> {
    if (existing.fingerprint !== fingerprint) {
      throw new WorkspaceOpenError("operation_conflict", { operationId: request.operationId });
    }
    if (existing.status === "error") throw existing.error;
    let registryRecord: Workspace | null;
    try {
      registryRecord = this.#compatibleRegistryRecord(existing.identity, existing.canonicalRoot);
      if (registryRecord && registryRecord.sessionName !== existing.identity.sessionName)
        throw new Error("The workspace has another session name now");
    } catch (cause) {
      throw new WorkspaceOpenError(
        "workspace_resource_changed",
        { operationId: request.operationId, reason: "registry_mapping_changed" },
        cause,
      );
    }
    if (!registryRecord) {
      throw new WorkspaceOpenError("workspace_resource_changed", {
        operationId: request.operationId,
        reason: "registry_mapping_missing",
      });
    }
    const session = (await this.#listSessions()).find(
      (candidate) => candidate.sessionId === existing.runtime.sessionId,
    );
    if (!session) {
      throw new WorkspaceOpenError("workspace_resource_changed", {
        operationId: request.operationId,
      });
    }
    let runtime: RuntimeIdentity;
    try {
      runtime = await this.#compatibleRuntime(session, existing.identity);
    } catch (cause) {
      if (this.#isUnanswered(cause)) throw cause;
      throw new WorkspaceOpenError(
        "workspace_resource_changed",
        { operationId: request.operationId, reason: "live_workspace_proof_changed" },
        cause,
      );
    }
    if (
      runtime.paneId !== existing.runtime.paneId ||
      runtime.windowId !== existing.runtime.windowId
    ) {
      throw new WorkspaceOpenError("workspace_resource_changed", {
        operationId: request.operationId,
      });
    }
    await this.#stampLaterPanes(request.operationId, runtime);
    return WorkspaceOpenMutationResultSchemaZ.parse({
      ...existing.result,
      outcome: "replayed",
    });
  }

  async #retireClosedOperations(): Promise<void> {
    if (this.#operations.size < this.#maxOperations) return;
    let sessions: SessionRecord[];
    try {
      sessions = await this.#listSessions();
    } catch {
      return;
    }
    const live = new Set(sessions.map(({ sessionId }) => sessionId));
    for (const [operationId, operation] of this.#operations) {
      if (!live.has(operation.runtime.sessionId)) this.#operations.delete(operationId);
    }
  }

  #rememberFailure(
    request: WorkspaceOpenMutationRequest,
    fingerprint: string,
    error: WorkspaceOpenError,
  ): never {
    if (this.#failures.size >= MAX_REPLAYABLE_FAILURES) {
      const oldest = this.#failures.keys().next().value as string | undefined;
      if (oldest) this.#failures.delete(oldest);
    }
    this.#failures.set(request.operationId, { status: "error", fingerprint, error });
    throw error;
  }

  #isUnanswered(error: unknown): boolean {
    return (
      error instanceof TmuxReadStopped ||
      error instanceof TmuxNotAnsweringError ||
      this.#io.isTmuxUnavailable(error)
    );
  }

  #mapUnanswered(error: unknown, request: WorkspaceOpenMutationRequest): WorkspaceOpenError {
    const told = error instanceof TmuxNotAnsweringError ? error : new TmuxNotAnsweringError(error);
    return this.#mapFailure(told, request);
  }

  #mapFailure(error: unknown, request: WorkspaceOpenMutationRequest): WorkspaceOpenError {
    if (error instanceof WorkspaceOpenError) return error;
    return new WorkspaceOpenError(
      "workspace_unavailable",
      {
        operationId: request.operationId,
        ...(error instanceof TmuxNotAnsweringError && { reason: "tmux_not_answering" }),
      },
      error,
    );
  }

  #assertActive(operationId?: string): void {
    if (this.#disposed) throw this.#disposedError(operationId);
  }

  #disposedError(operationId?: string): WorkspaceOpenError {
    return new WorkspaceOpenError("workspace_unavailable", {
      ...(operationId ? { operationId } : {}),
      reason: "authority_disposed",
    });
  }
}

export type WorkspaceOpenBackend = Pick<WorkspaceOpenAuthority, "open">;
