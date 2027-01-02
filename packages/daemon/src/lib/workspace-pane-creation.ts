import { boundedTmuxRead, TmuxReadStopped } from "./bounded-tmux-read.ts";
import { accessSync, constants, realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, sep } from "node:path";

import {
  WorkspacePaneCreateMutationRequestSchemaZ,
  WorkspacePaneCreateMutationResultSchemaZ,
  type Workspace,
  type WorkspaceHarnessProfile,
  type WorkspacePaneCreateMutationRequest,
  type WorkspacePaneCreateMutationResult,
  type WorkspacePaneCreatedResource,
} from "@tmux-ide/contracts";
import { runTmuxBinary, TmuxError } from "@tmux-ide/tmux-bridge";
import { exactTargetAsync, type ExactTarget } from "@tmux-ide/tmux-bridge/session-target";
import { createTmuxSocketFence } from "./tmux-socket-fence.ts";
import {
  resolveTmuxExecutable as resolvePinnedTmuxExecutable,
  tmuxClientEnvironment,
} from "./tmux-client-execution.ts";

import { probeProjectReadiness } from "./project-readiness-probe.ts";
import { agentHintForCommand } from "./agent-kind.ts";
import {
  loadWorkspaceConfig,
  WorkspaceConfigLoadError,
  type WorkspaceConfigSourceMetadata,
} from "./workspace-config-loader.ts";
import { getDefaultWorkspaceRegistry, type WorkspaceRegistry } from "./workspace-registry.ts";
import { memorablePaneName } from "../terminal/protocol/pane-display-name.ts";
import { shellEscape } from "./shell.ts";
import { MissionRepository } from "./mission-repository.ts";
import { resolveRuntimeNamespace, resolveTmuxServerIntent } from "./runtime-namespace.ts";
import { prepareTmuxTruecolorEnvironmentAsync } from "./tmux-terminal-color.ts";
import {
  askedFor,
  madeJustNow,
  unfinishedMark,
  CREATION_OPTION,
  markedSplit,
  markWindow,
  PANE_MOVED,
  SEMANTIC_PANE_OPTION,
  UNFINISHED_OPTION,
  type PanePlace,
} from "./pane-request-marks.ts";
import {
  saidByTmux,
  sessionTmuxRun,
  TmuxNotAnsweringError,
  TmuxOutcomeUnknownError,
  tmuxUnanswered,
  type SessionTmuxRun,
} from "./tmux-unanswered.ts";
import { captureUnixSocketIdentity } from "./unix-socket-authority.ts";

const MAX_LIVE_OR_UNSAFE_OPERATIONS = 128;
const MAX_REPLAYABLE_FAILURES = 64;
const MAX_COMMAND_ARGUMENTS = 64;
const MAX_COMMAND_ARGUMENT_BYTES = 4_096;
const MAX_COMMAND_BYTES = 32 * 1024;
const MAX_ENVIRONMENT_ENTRIES = 64;
const MAX_ENVIRONMENT_BYTES = 64 * 1024;
const TMUX_OUTPUT_BYTES = 64 * 1024;
/** A listing with a line per pane; long paths make 200 panes well over 64 KiB (#1041). */
export const TMUX_INVENTORY_OUTPUT_BYTES = 1024 * 1024;

const HARNESS_OPTION = "@tmux_ide_harness";
const MISSION_OPTION = "@tmux_ide_mission";

export type WorkspacePaneCreationErrorCode =
  | "daemon_instance_mismatch"
  | "workspace_not_found"
  | "workspace_unavailable"
  | "harness_not_allowed"
  | "harness_unavailable"
  | "mission_not_found"
  | "pane_not_found"
  | "ambiguous_target"
  | "operation_conflict"
  | "operation_capacity"
  | "pane_creation_failed"
  | "pane_cleanup_unproven"
  | "pane_resource_changed";

const NO_ROOM = "no_room";
/** tmux's own refusal of a split, before it makes anything. */
const noRoom = (error: unknown): boolean => /no space for (?:a )?new pane/u.test(saidByTmux(error));

const ERROR_MESSAGES: Readonly<Record<WorkspacePaneCreationErrorCode, string>> = {
  daemon_instance_mismatch: "The daemon generation changed before the pane was created.",
  workspace_not_found: "The requested workspace is not registered.",
  workspace_unavailable: "The requested workspace is not available for pane creation.",
  harness_not_allowed: "The requested harness is not in the workspace capability catalog.",
  harness_unavailable: "The requested harness is not currently launchable.",
  mission_not_found: "The requested mission is not present in the workspace mission repository.",
  pane_not_found: "The requested split target is no longer present in this workspace.",
  ambiguous_target: "The requested split target does not have a unique live identity.",
  operation_conflict: "The operation id was already used for a different pane intent.",
  operation_capacity: "The daemon has reached its bounded pane-creation operation capacity.",
  pane_creation_failed: "tmux could not create and verify the requested pane.",
  pane_cleanup_unproven: "The failed pane mutation could not be cleaned up safely.",
  pane_resource_changed: "The created pane changed outside tmux-ide before the retry.",
};

export class WorkspacePaneCreationError extends Error {
  readonly code: WorkspacePaneCreationErrorCode;
  readonly context: Readonly<Record<string, string>>;

  constructor(
    code: WorkspacePaneCreationErrorCode,
    context: Readonly<Record<string, string>> = {},
    cause?: unknown,
  ) {
    super(
      cause instanceof TmuxNotAnsweringError
        ? cause.message
        : context.reason === NO_ROOM
          ? "There is no room for another pane there. Nothing was made."
          : ERROR_MESSAGES[code],
      cause === undefined ? undefined : { cause },
    );
    this.name = "WorkspacePaneCreationError";
    this.code = code;
    this.context = Object.freeze({ ...context });
  }
}

interface ResolvedHarnessLaunch {
  readonly id: string;
  readonly label: string;
  readonly command: readonly string[];
  readonly environment: Readonly<Record<string, string>>;
}

interface RuntimePaneIdentity {
  readonly paneId: string;
  readonly windowId: string;
  readonly creationId: string;
  readonly scope: "window" | "pane";
  readonly provisionalWindowName: string | null;
  readonly ownershipProof: "create-output" | "creation-marker";
  /** What was asked for and when, while the pane still waits for its other marks. */
  readonly unfinished?: string;
}

interface ProvisionalRuntimeIdentity {
  readonly paneId: string;
  readonly windowId: string;
}

interface SuccessfulOperation {
  readonly fingerprint: string;
  readonly status: "success";
  readonly result: WorkspacePaneCreateMutationResult;
  readonly runtime: RuntimePaneIdentity;
}

interface FailedOperation {
  readonly fingerprint: string;
  readonly status: "error";
  readonly error: WorkspacePaneCreationError;
}

type OperationRecord = SuccessfulOperation | FailedOperation;

export interface WorkspacePaneCreationIo {
  readonly canonicalProjectDir: (path: string) => string;
  readonly runTmux: SessionTmuxRun;
  readonly resolveHarness: (
    workspace: Workspace,
    canonicalProjectDir: string,
    harnessProfileId: string,
  ) => Promise<ResolvedHarnessLaunch>;
  readonly resolveMission: (
    workspace: Workspace,
    canonicalProjectDir: string,
    missionId: string,
  ) => Promise<string>;
  readonly isMissingTmuxTarget: (error: unknown) => boolean;
  readonly creationFailureCannotHaveMutated: (error: unknown) => boolean;
}

export interface WorkspacePaneTmuxAuthority {
  readonly executablePath: string;
  readonly socketSelector:
    | { readonly kind: "path"; readonly path: string }
    | { readonly kind: "name"; readonly name: string };
}

function canonicalProjectDir(path: string): string {
  const canonical = realpathSync(path);
  if (!statSync(canonical).isDirectory()) throw new Error("project root is not a directory");
  return canonical;
}

function canonicalWorkspaceFile(
  workspace: Workspace,
  canonicalRoot: string,
  candidate: string,
  source: "base" | "local",
): string {
  let canonicalConfig: string;
  try {
    canonicalConfig = realpathSync(candidate);
    if (!statSync(canonicalConfig).isFile()) throw new Error("config is not a file");
  } catch (cause) {
    throw new WorkspacePaneCreationError(
      "workspace_unavailable",
      {
        workspaceName: workspace.name,
        reason: `${source}_config_provenance_unavailable`,
      },
      cause,
    );
  }
  const ownedRelativePath = relative(canonicalRoot, canonicalConfig);
  if (
    ownedRelativePath === "" ||
    ownedRelativePath === ".." ||
    ownedRelativePath.startsWith(`..${sep}`) ||
    isAbsolute(ownedRelativePath)
  ) {
    throw new WorkspacePaneCreationError("workspace_unavailable", {
      workspaceName: workspace.name,
      reason: `${source}_config_outside_workspace`,
    });
  }
  return canonicalConfig;
}

function workspaceWithTrustedConfig(workspace: Workspace, canonicalRoot: string): Workspace {
  const candidate = workspace.configPath ?? workspace.ideConfigPath;
  if (!candidate) {
    return { ...workspace, configPath: null, ideConfigPath: null };
  }
  const canonicalConfig = canonicalWorkspaceFile(workspace, canonicalRoot, candidate, "base");
  return {
    ...workspace,
    configPath: canonicalConfig,
    ideConfigPath: canonicalConfig,
  };
}

function assertEffectiveConfigProvenance(
  workspace: Workspace,
  canonicalRoot: string,
  source: WorkspaceConfigSourceMetadata,
): void {
  canonicalWorkspaceFile(workspace, canonicalRoot, source.basePath, "base");
  if (source.localPath !== null) {
    canonicalWorkspaceFile(workspace, canonicalRoot, source.localPath, "local");
  }
}

function resolveTmuxExecutable(): string {
  // Preserve development artifact qualification errors instead of masking them.
  if (resolveRuntimeNamespace().development) return resolvePinnedTmuxExecutable();
  try {
    return resolvePinnedTmuxExecutable();
  } catch {
    throw new WorkspacePaneCreationError("workspace_unavailable", {
      reason: "tmux_executable_unavailable",
    });
  }
}

function tmuxSocketFromEnvironment(): string | null {
  const match = /^(.*),[0-9]+,[0-9]+$/u.exec(process.env.TMUX ?? "");
  return match?.[1] || null;
}

export function resolveWorkspacePaneTmuxAuthority(): WorkspacePaneTmuxAuthority {
  const namespace = resolveRuntimeNamespace();
  const executablePath = resolveTmuxExecutable();
  if (resolveTmuxServerIntent()?.source === "explicit")
    return Object.freeze({ executablePath, socketSelector: namespace.tmuxSocket });
  const environmentSocket = tmuxSocketFromEnvironment();
  if (environmentSocket) {
    let socket;
    try {
      socket = captureUnixSocketIdentity(environmentSocket);
    } catch (error) {
      throw new WorkspacePaneCreationError(
        "workspace_unavailable",
        {
          reason: "tmux_socket_unavailable",
        },
        error,
      );
    }
    return Object.freeze({
      executablePath,
      socketSelector: { kind: "path" as const, path: socket.path },
    });
  }
  // A sessionless daemon may start before the default tmux server exists. Pin
  // the daemon's default socket *name* and captured environment rather than
  // consulting a later request's TMUX/PATH.
  return Object.freeze({ executablePath, socketSelector: namespace.tmuxSocket });
}

function assertTmuxSocketSelector(selector: WorkspacePaneTmuxAuthority["socketSelector"]): void {
  if (selector.kind === "name" && !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/u.test(selector.name))
    throw new TypeError("Pinned tmux socket is invalid.");
}

/** Execute mutations only through the daemon-generation-pinned tmux authority. */
export interface WorkspaceTmuxRunOptions {
  /** Capture responses retain tmux's exact trailing newline bytes. */
  readonly preserveTrailingNewlines?: boolean;
  /** What a command such as `load-buffer -` reads. */
  readonly input?: string;
  /** The output grows with the panes: allow {@link TMUX_INVENTORY_OUTPUT_BYTES}. */
  readonly inventory?: boolean;
}

/** Async capture may include two bounded private metadata lines before terminal output. */
export interface WorkspaceTmuxAsyncRunOptions extends WorkspaceTmuxRunOptions {
  readonly maxOutputBytes?: number;
}

/**
 * Every synchronous tmux call blocks the daemon's only thread: requests,
 * signal handlers and deadlines all wait for it. A tmux client that never
 * returns must therefore never be waited for without a bound. Callers may
 * pass their own; nobody gets "no timeout".
 */
export const PINNED_SYNC_TMUX_TIMEOUT_MS = 5_000;

export function createPinnedWorkspaceTmuxRunner(
  authority: WorkspacePaneTmuxAuthority,
  options: Readonly<{
    timeoutMs?: number;
    /**
     * Its first `new-session` may start the server. Only after `askTmuxAsync`
     * said "no-server": tmux takes a server that refuses for none (#1241).
     */
    mayStartServer?: boolean;
  }> = {},
): (args: readonly string[], options?: WorkspaceTmuxRunOptions) => string {
  const executablePath = realpathSync(authority.executablePath);
  accessSync(executablePath, constants.X_OK);
  if (!isAbsolute(executablePath) || !statSync(executablePath).isFile()) {
    throw new TypeError("Pinned tmux executable is invalid.");
  }
  if (
    options.timeoutMs !== undefined &&
    (!Number.isSafeInteger(options.timeoutMs) || options.timeoutMs < 1)
  ) {
    throw new TypeError("Pinned tmux timeout is invalid.");
  }
  assertTmuxSocketSelector(authority.socketSelector);
  const environment = Object.freeze(tmuxClientEnvironment(process.env, executablePath));
  const fence = createTmuxSocketFence(authority, executablePath, environment);
  let mayStartServer = options.mayStartServer === true;
  return (args, runOptions) => {
    const starts = mayStartServer && args[0] === "new-session";
    if (starts) mayStartServer = false;
    const selector = fence.resolve();
    const output = String(
      // Machine-readable formats contain tabs and Unicode even under LC_ALL=C.
      // -u controls this client's output encoding without changing pane locale.
      runTmuxBinary(executablePath, [...selector, ...(starts ? [] : ["-N"]), "-u", ...args], {
        encoding: "utf8",
        env: environment,
        maxBuffer: runOptions?.inventory ? TMUX_INVENTORY_OUTPUT_BYTES : TMUX_OUTPUT_BYTES,
        ...(runOptions?.input === undefined
          ? { stdio: ["ignore", "pipe", "pipe"] }
          : { input: runOptions.input, stdio: "pipe" }),
        timeout: options.timeoutMs ?? PINNED_SYNC_TMUX_TIMEOUT_MS,
        // A client that ignores TERM must not outlive the bound.
        killSignal: "SIGKILL",
      }),
    );
    fence.answered();
    return runOptions?.preserveTrailingNewlines ? output : output.replace(/(?:\r?\n)+$/u, "");
  };
}

/** Execute read-only observer work without blocking the daemon event loop. */
export function createPinnedWorkspaceTmuxAsyncRunner(
  authority: WorkspacePaneTmuxAuthority,
  options: Readonly<{
    timeoutMs?: number;
    /** As for {@link createPinnedWorkspaceTmuxRunner}. */
    mayStartServer?: boolean;
  }> = {},
): (
  args: readonly string[],
  signal?: AbortSignal,
  runOptions?: WorkspaceTmuxAsyncRunOptions,
) => Promise<string> {
  let mayStartServer = options.mayStartServer === true;
  const timeoutMs = options.timeoutMs ?? 5_000;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 300_000)
    throw new TypeError("Pinned async tmux timeout is invalid.");
  const executablePath = realpathSync(authority.executablePath);
  accessSync(executablePath, constants.X_OK);
  if (!isAbsolute(executablePath) || !statSync(executablePath).isFile()) {
    throw new TypeError("Pinned tmux executable is invalid.");
  }
  assertTmuxSocketSelector(authority.socketSelector);
  const environment = Object.freeze(tmuxClientEnvironment(process.env, executablePath));
  const fence = createTmuxSocketFence(authority, executablePath, environment);
  return (args, signal, runOptions) => {
    const maxBuffer = runOptions?.maxOutputBytes ?? TMUX_OUTPUT_BYTES;
    const preserveTrailingNewlines = runOptions?.preserveTrailingNewlines === true;
    if (!Number.isSafeInteger(maxBuffer) || maxBuffer < 1 || maxBuffer > TMUX_OUTPUT_BYTES + 2050)
      throw new TypeError("Pinned async tmux output bound is invalid.");
    const outputBytes = runOptions?.inventory === true ? TMUX_INVENTORY_OUTPUT_BYTES : maxBuffer;
    const starts = mayStartServer && args[0] === "new-session";
    if (starts) mayStartServer = false;
    const execute = (selector: string[]) =>
      boundedTmuxRead(executablePath, [...selector, ...(starts ? [] : ["-N"]), "-u", ...args], {
        env: environment,
        maxBuffer: outputBytes,
        timeoutMs,
        signal,
        input: runOptions?.input,
      }).then((stdout) => (preserveTrailingNewlines ? stdout : stdout.replace(/(?:\r?\n)+$/u, "")));
    return fence
      .resolveAsync(signal)
      .then(execute)
      .then(async (output) => {
        await fence.answeredAsync(signal);
        return output;
      });
  };
}

function profileCommand(profile: WorkspaceHarnessProfile): readonly string[] {
  return Array.isArray(profile.command)
    ? [...profile.command]
    : ["/bin/sh", "-lc", profile.command];
}

async function resolveHarness(
  workspace: Workspace,
  canonicalRoot: string,
  harnessProfileId: string,
): Promise<ResolvedHarnessLaunch> {
  let configuredProfiles: Readonly<Record<string, WorkspaceHarnessProfile>> = {};
  try {
    const loaded = await loadWorkspaceConfig(canonicalRoot, {
      explicitConfigPath: workspace.configPath ?? workspace.ideConfigPath,
    });
    assertEffectiveConfigProvenance(workspace, canonicalRoot, loaded.source);
    configuredProfiles = loaded.config.harnesses ?? {};
  } catch (error) {
    if (!(error instanceof WorkspaceConfigLoadError)) throw error;
    const configIsOptional =
      workspace.configKind !== "workspace" &&
      workspace.hasWorkspaceConfig !== true &&
      error.code === "WORKSPACE_CONFIG_REQUIRED";
    if (!configIsOptional) {
      throw new WorkspacePaneCreationError("workspace_unavailable", {
        workspaceName: workspace.name,
      });
    }
  }

  const customProfiles = Object.entries(configuredProfiles).map(([id, profile]) => ({
    id,
    label: id,
    command: profileCommand(profile),
    source: "workspace" as const,
    authentication: "not-required" as const,
    commandReadiness: "ready" as const,
  }));
  const probe = await probeProjectReadiness(canonicalRoot, { customHarnesses: customProfiles });
  const matches = probe.harnesses.filter((candidate) => candidate.id === harnessProfileId);
  if (matches.length !== 1) {
    throw new WorkspacePaneCreationError("harness_not_allowed", {
      workspaceName: workspace.name,
      harnessProfileId,
    });
  }
  const capability = matches[0]!;
  if (
    capability.kind === "shell" ||
    capability.installation !== "available" ||
    capability.commandReadiness !== "ready"
  ) {
    throw new WorkspacePaneCreationError("harness_unavailable", {
      workspaceName: workspace.name,
      harnessProfileId,
    });
  }
  const configured = configuredProfiles[harnessProfileId];
  const resolved: ResolvedHarnessLaunch = {
    id: capability.id,
    label: capability.label,
    command: [...capability.command],
    environment: Object.freeze({ ...(configured?.env ?? {}) }),
  };
  assertBoundedLaunch(resolved);
  return resolved;
}

async function resolveMission(
  workspace: Workspace,
  canonicalRoot: string,
  missionId: string,
): Promise<string> {
  const repository = await MissionRepository.open(canonicalRoot, {
    explicitConfigPath: workspace.configPath ?? workspace.ideConfigPath,
  });
  const mission = repository.get(missionId);
  if (!mission) {
    throw new WorkspacePaneCreationError("mission_not_found", {
      workspaceName: workspace.name,
      missionId,
    });
  }
  return mission.id;
}

const DEFAULT_IO: Omit<WorkspacePaneCreationIo, "runTmux"> = {
  canonicalProjectDir,
  resolveHarness,
  resolveMission,
  isMissingTmuxTarget: (error) => error instanceof TmuxError && error.code === "SESSION_NOT_FOUND",
  creationFailureCannotHaveMutated: (error) =>
    error instanceof TmuxError &&
    (error.code === "SESSION_NOT_FOUND" || error.code === "TMUX_UNAVAILABLE"),
};

function assertBoundedLaunch(launch: ResolvedHarnessLaunch): void {
  if (launch.command.length === 0 || launch.command.length > MAX_COMMAND_ARGUMENTS) {
    throw new WorkspacePaneCreationError("harness_unavailable", {
      harnessProfileId: launch.id,
    });
  }
  let commandBytes = 0;
  for (const argument of launch.command) {
    const bytes = Buffer.byteLength(argument);
    if (argument.length === 0 || argument.includes("\0") || bytes > MAX_COMMAND_ARGUMENT_BYTES) {
      throw new WorkspacePaneCreationError("harness_unavailable", {
        harnessProfileId: launch.id,
      });
    }
    commandBytes += bytes;
  }
  if (commandBytes > MAX_COMMAND_BYTES) {
    throw new WorkspacePaneCreationError("harness_unavailable", {
      harnessProfileId: launch.id,
    });
  }
  const environment = Object.entries(launch.environment);
  if (environment.length > MAX_ENVIRONMENT_ENTRIES) {
    throw new WorkspacePaneCreationError("harness_unavailable", {
      harnessProfileId: launch.id,
    });
  }
  let environmentBytes = 0;
  for (const [key, value] of environment) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(key) || value.includes("\0")) {
      throw new WorkspacePaneCreationError("harness_unavailable", {
        harnessProfileId: launch.id,
      });
    }
    environmentBytes += Buffer.byteLength(key) + Buffer.byteLength(value);
  }
  if (environmentBytes > MAX_ENVIRONMENT_BYTES) {
    throw new WorkspacePaneCreationError("harness_unavailable", {
      harnessProfileId: launch.id,
    });
  }
}

/**
 * The one semantic-pane-id scheme. Exported because the multiplexer split verb
 * also creates panes and must stamp them from the same generator — two schemes
 * would mean a pane whose identity depended on which route made it.
 */
export function semanticPaneIdForOperation(operationId: string): string {
  return `pane.${operationId.replaceAll("-", "")}`;
}

function semanticPaneId(operationId: string): string {
  return semanticPaneIdForOperation(operationId);
}

function provisionalWindowName(operationId: string): string {
  return `tmux-ide-${operationId.replaceAll("-", "").slice(0, 24)}`;
}

/** tmux command arguments may still be format-expanded; `##` is a literal `#`. */
function tmuxFormatLiteral(value: string): string {
  return value.replaceAll("#", "##");
}

function fingerprint(request: WorkspacePaneCreateMutationRequest): string {
  return JSON.stringify(request);
}

function parseCreatedRuntime(
  output: string,
  creationId: string,
  scope: RuntimePaneIdentity["scope"],
  provisionalName: string | null,
): RuntimePaneIdentity {
  const match = /^(%[0-9]+)\t(@[0-9]+)$/u.exec(output);
  if (!match) throw new WorkspacePaneCreationError("pane_creation_failed");
  return {
    paneId: match[1]!,
    windowId: match[2]!,
    creationId,
    scope,
    provisionalWindowName: provisionalName,
    ownershipProof: "create-output",
  };
}

function defaultTitle(
  request: WorkspacePaneCreateMutationRequest,
  harness: ResolvedHarnessLaunch | null,
): string {
  const intent = request.intent;
  if (intent.displayTitle) return intent.displayTitle;
  if (intent.kind === "agent") return (harness?.label ?? intent.harnessProfileId).slice(0, 80);
  return memorablePaneName(semanticPaneId(request.operationId));
}

function nameSource(intent: WorkspacePaneCreateMutationRequest["intent"]): string {
  if (intent.displayTitle) return "manual";
  return intent.kind === "agent" ? "agent" : "generated";
}

function resourceFor(
  request: WorkspacePaneCreateMutationRequest,
  title: string,
  resolvedMissionId: string | null,
): WorkspacePaneCreatedResource {
  const intent = request.intent;
  const common = {
    resourceVersion: 1,
    workspaceName: intent.workspaceName,
    semanticPaneId: semanticPaneId(request.operationId),
    displayTitle: title,
  } as const;
  if (intent.kind === "agent") {
    return {
      ...common,
      kind: "agent",
      harnessProfileId: intent.harnessProfileId,
      role: intent.role,
      missionId: resolvedMissionId,
    };
  }
  return {
    ...common,
    kind: "terminal",
    harnessProfileId: null,
    role: null,
    missionId: null,
  };
}

function expectedPaneFacts(resource: WorkspacePaneCreatedResource, creationId: string): string[] {
  return [
    resource.semanticPaneId,
    creationId,
    resource.kind === "agent" ? "agent" : "shell",
    resource.role ?? "shell",
    resource.displayTitle,
    resource.harnessProfileId ?? "",
    resource.missionId ?? "",
  ];
}

function inspectArgs(runtime: RuntimePaneIdentity): readonly string[] {
  return [
    "display-message",
    "-p",
    "-t",
    runtime.paneId,
    [
      "#{pane_id}",
      "#{window_id}",
      `#{${SEMANTIC_PANE_OPTION}}`,
      `#{${CREATION_OPTION}}`,
      "#{@ide_type}",
      "#{@ide_role}",
      "#{@ide_name}",
      `#{${HARNESS_OPTION}}`,
      `#{${MISSION_OPTION}}`,
      runtime.scope === "window" ? "#{window_name}" : "#{pane_title}",
    ].join("\t"),
  ];
}

function inspectMatches(
  output: string,
  runtime: RuntimePaneIdentity,
  resource: WorkspacePaneCreatedResource,
): boolean {
  const fields = output.split("\t");
  return (
    fields.length === 10 &&
    fields[0] === runtime.paneId &&
    fields[1] === runtime.windowId &&
    fields
      .slice(2, 9)
      .every((value, index) => value === expectedPaneFacts(resource, runtime.creationId)[index]) &&
    fields[9] === resource.displayTitle
  );
}

function boundedAuthorityLimit(value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < 1 || value > MAX_LIVE_OR_UNSAFE_OPERATIONS) {
    throw new TypeError(
      `authority limit must be an integer from 1 to ${MAX_LIVE_OR_UNSAFE_OPERATIONS}`,
    );
  }
  return value;
}

export class WorkspacePaneCreationAuthority {
  readonly #daemonInstanceId: string;
  readonly #registry: WorkspaceRegistry;
  readonly #io: WorkspacePaneCreationIo;
  readonly #operations = new Map<string, OperationRecord>();
  readonly #replayableFailures = new Map<string, FailedOperation>();
  /** The panes that nobody knows of whether they were made: by which operation, and its mark. */
  readonly #unknownPanes = new Map<string, string>();
  readonly #maxLiveOrUnsafeOperations: number;
  readonly #maxPendingOperations: number;
  #tail: Promise<void> = Promise.resolve();
  #pendingOperations = 0;
  #disposed = false;
  #disposePromise: Promise<void> | null = null;

  constructor(options: {
    daemonInstanceId: string;
    registry?: WorkspaceRegistry;
    io?: Partial<WorkspacePaneCreationIo>;
    maxLiveOrUnsafeOperations?: number;
    maxPendingOperations?: number;
    tmuxAuthority?: WorkspacePaneTmuxAuthority;
  }) {
    this.#daemonInstanceId = options.daemonInstanceId;
    this.#registry = options.registry ?? getDefaultWorkspaceRegistry();
    this.#io = {
      ...DEFAULT_IO,
      ...options.io,
      runTmux:
        options.io?.runTmux ??
        sessionTmuxRun(
          createPinnedWorkspaceTmuxAsyncRunner(
            options.tmuxAuthority ?? resolveWorkspacePaneTmuxAuthority(),
          ),
        ),
    };
    this.#maxLiveOrUnsafeOperations = boundedAuthorityLimit(
      options.maxLiveOrUnsafeOperations,
      MAX_LIVE_OR_UNSAFE_OPERATIONS,
    );
    this.#maxPendingOperations = boundedAuthorityLimit(
      options.maxPendingOperations,
      MAX_LIVE_OR_UNSAFE_OPERATIONS,
    );
  }

  create(raw: WorkspacePaneCreateMutationRequest): Promise<WorkspacePaneCreateMutationResult> {
    if (this.#disposed) return Promise.reject(this.#disposedError());
    if (this.#pendingOperations >= this.#maxPendingOperations) {
      return Promise.reject(
        new WorkspacePaneCreationError("operation_capacity", { reason: "admission_queue_full" }),
      );
    }
    this.#pendingOperations += 1;
    const run = this.#tail.then(
      () => this.#create(raw),
      () => this.#create(raw),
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

  /**
   * Stop admitting mutations immediately and wait for the serialized authority
   * queue to quiesce. In-flight async capability resolution observes the
   * disposed state before it is allowed to mutate tmux.
   */
  dispose(): Promise<void> {
    this.#disposed = true;
    this.#disposePromise ??= this.#tail.then(() => {
      this.#operations.clear();
      this.#replayableFailures.clear();
      this.#unknownPanes.clear();
    });
    return this.#disposePromise;
  }

  async #create(
    raw: WorkspacePaneCreateMutationRequest,
  ): Promise<WorkspacePaneCreateMutationResult> {
    this.#assertActive();
    const request = WorkspacePaneCreateMutationRequestSchemaZ.parse(raw);
    if (request.expectedDaemonInstanceId !== this.#daemonInstanceId) {
      throw new WorkspacePaneCreationError("daemon_instance_mismatch", {
        operationId: request.operationId,
      });
    }
    const requestFingerprint = fingerprint(request);
    const existing =
      this.#operations.get(request.operationId) ??
      this.#replayableFailures.get(request.operationId);
    if (existing) return await this.#replay(existing, request, requestFingerprint);
    if (this.#operations.size >= this.#maxLiveOrUnsafeOperations) {
      await this.#retireClosedResources(request);
    }
    if (this.#operations.size >= this.#maxLiveOrUnsafeOperations) {
      throw new WorkspacePaneCreationError("operation_capacity", {
        operationId: request.operationId,
      });
    }

    const workspace = this.#registry.get(request.intent.workspaceName);
    if (!workspace) {
      return this.#rememberFailure(
        request,
        requestFingerprint,
        new WorkspacePaneCreationError("workspace_not_found", {
          operationId: request.operationId,
          workspaceName: request.intent.workspaceName,
        }),
      );
    }

    const asked = askedFor(request.intent);
    const mark = unfinishedMark(asked);
    let runtime: RuntimePaneIdentity | null = null;
    let created = false;
    try {
      const canonicalRoot = this.#io.canonicalProjectDir(workspace.projectDir);
      const trustedWorkspace = workspaceWithTrustedConfig(workspace, canonicalRoot);
      await this.#io.runTmux(["has-session", "-t", await this.#target(workspace.sessionName)]);
      const harness =
        request.intent.kind === "agent"
          ? await this.#io.resolveHarness(
              trustedWorkspace,
              canonicalRoot,
              request.intent.harnessProfileId,
            )
          : null;
      this.#assertActive(request.operationId);
      if (harness) assertBoundedLaunch(harness);
      const resolvedMissionId =
        request.intent.kind === "agent" && request.intent.missionId
          ? await this.#io.resolveMission(trustedWorkspace, canonicalRoot, request.intent.missionId)
          : null;
      this.#assertActive(request.operationId);
      const placement = request.intent.placement ?? ({ kind: "window" } as const);
      const runtimeScope = placement.kind === "window" ? "window" : "pane";
      const marked = await this.#markedRuntime(
        workspace.sessionName,
        request.operationId,
        asked,
        runtimeScope,
        // An agent isn't started twice. A second empty terminal does no harm,
        // but the first one can be somebody's by now.
        request.intent.kind === "agent" ? "same" : "own",
      );
      // The operation that made the pane also gave it its name.
      const described = (operationId: string) => {
        const maker = { ...request, operationId };
        return resourceFor(maker, defaultTitle(maker, harness), resolvedMissionId);
      };
      let resource = described(request.operationId);
      let recoveredSuccess: RuntimePaneIdentity | null = null;
      if (marked) {
        const found = described(marked.creationId);
        const complete = inspectMatches(await this.#io.runTmux(inspectArgs(marked)), marked, found);
        if (complete && !marked.unfinished) {
          recoveredSuccess = marked;
          resource = found;
        } else if (complete || (await this.#canResumeMarkedRuntime(marked, found))) {
          runtime = marked;
          resource = found;
        } else if (marked.creationId === request.operationId) {
          throw new WorkspacePaneCreationError("pane_resource_changed", {
            operationId: request.operationId,
            workspaceName: workspace.name,
          });
        }
        // Else a person made something else of it, and this request gets its own.
      } else {
        recoveredSuccess = await this.#completedRuntime(
          workspace.sessionName,
          request.operationId,
          resource,
          runtimeScope,
        );
      }
      if (recoveredSuccess) {
        // Only a request that was answered before is a replay: nobody hears of that again.
        const answered = !this.#unknownPanes.delete(recoveredSuccess.creationId);
        const result = WorkspacePaneCreateMutationResultSchemaZ.parse({
          operationId: request.operationId,
          daemonInstanceId: this.#daemonInstanceId,
          outcome: answered ? "replayed" : "created",
          resource,
        });
        this.#operations.set(request.operationId, {
          fingerprint: requestFingerprint,
          status: "success",
          result,
          runtime: recoveredSuccess,
        });
        return result;
      }
      const provisionalName =
        placement.kind === "window" ? provisionalWindowName(request.operationId) : null;
      if (!runtime) {
        if (
          provisionalName !== null &&
          (
            await this.#provisionalRuntimes(
              workspace.sessionName,
              provisionalName,
              request.operationId,
            )
          ).length > 0
        ) {
          throw new WorkspacePaneCreationError("pane_resource_changed", {
            operationId: request.operationId,
            workspaceName: workspace.name,
          });
        }
        await prepareTmuxTruecolorEnvironmentAsync(this.#io.runTmux, workspace.sessionName);
        const session = await this.#target(workspace.sessionName);
        const resolveSource = async () =>
          placement.kind === "split"
            ? this.#resolveSemanticPane(workspace.sessionName, placement.targetSemanticPaneId)
            : null;
        let source = await resolveSource();
        const createArgs =
          placement.kind === "window"
            ? [
                "new-window",
                "-d",
                "-P",
                "-F",
                "#{pane_id}\t#{window_id}",
                "-t",
                session,
                "-c",
                canonicalRoot,
                "-n",
                provisionalName!,
              ]
            : [
                "split-window",
                placement.direction === "right" ? "-h" : "-v",
                "-d",
                "-P",
                "-F",
                "#{pane_id}\t#{window_id}",
                "-t",
                source!.paneId,
                "-c",
                canonicalRoot,
              ];
        for (const [key, value] of Object.entries(harness?.environment ?? {}).sort(([a], [b]) =>
          a.localeCompare(b),
        )) {
          // Terminal presentation is owned by tmux-ide. In particular an
          // inherited/profile NO_COLOR must not override the removal tombstone
          // installed immediately above, and TERM remains tmux-owned.
          if (key === "NO_COLOR" || key === "COLORTERM" || key === "TERM") continue;
          createArgs.push("-e", `${key}=${value}`);
        }
        if (harness) createArgs.push(harness.command.map(shellEscape).join(" "));
        // In the same tmux command line, so that a lost answer or the end of
        // the daemon cannot turn a retry into a second pane.
        const marks = {
          creationId: request.operationId,
          unfinished: mark,
          semanticPaneId: resource.semanticPaneId,
        };
        const create = (): Promise<string> => {
          this.#assertActive(request.operationId);
          created = true;
          return this.#io.runTmux(
            source
              ? markedSplit(createArgs, source.paneId, source, marks)
              : [...createArgs, ...markWindow(session, provisionalName!, marks)],
          );
        };
        let createOutput: string | null = null;
        try {
          createOutput = await create();
          // Somebody changed the window in between. tmux did nothing.
          for (let again = 0; createOutput === PANE_MOVED && again < 3; again += 1) {
            source = await resolveSource();
            createOutput = await create();
          }
        } catch (error) {
          // Once tmux makes it, its mark says what it is for: nothing to remember here.
          if (error instanceof TmuxReadStopped)
            throw new TmuxOutcomeUnknownError(error, "the new pane was made");
          if (tmuxUnanswered(error)) throw error;
          runtime = await this.#markedRuntime(
            workspace.sessionName,
            request.operationId,
            asked,
            runtimeScope,
            "own",
          );
          if (!runtime) {
            if (this.#io.creationFailureCannotHaveMutated(error)) throw error;
            if (noRoom(error))
              throw new WorkspacePaneCreationError(
                "pane_creation_failed",
                {
                  operationId: request.operationId,
                  workspaceName: workspace.name,
                  reason: NO_ROOM,
                },
                error,
              );
            throw new WorkspacePaneCreationError(
              "pane_cleanup_unproven",
              { operationId: request.operationId, workspaceName: workspace.name },
              error,
            );
          }
        }
        if (createOutput === PANE_MOVED)
          throw new WorkspacePaneCreationError("pane_creation_failed", {
            operationId: request.operationId,
            reason: "pane_moved",
          });
        if (!runtime) {
          try {
            runtime = parseCreatedRuntime(
              createOutput!,
              request.operationId,
              runtimeScope,
              provisionalName,
            );
          } catch (error) {
            throw new WorkspacePaneCreationError(
              "pane_cleanup_unproven",
              { operationId: request.operationId, workspaceName: workspace.name },
              error,
            );
          }
        }
      }
      this.#assertActive(request.operationId);

      const options: ReadonlyArray<readonly [string, string]> = [
        [CREATION_OPTION, runtime.creationId],
        [UNFINISHED_OPTION, runtime.unfinished ?? mark],
        [SEMANTIC_PANE_OPTION, resource.semanticPaneId],
        ["@ide_type", resource.kind === "agent" ? "agent" : "shell"],
        ["@ide_role", resource.role ?? "shell"],
        ["@ide_name", resource.displayTitle],
        ["@tmux_ide_name_source", nameSource(request.intent)],
        ["@agent_hint", agentHintForCommand(harness?.command.join(" ")) ?? ""],
        [HARNESS_OPTION, resource.harnessProfileId ?? ""],
        [MISSION_OPTION, resource.missionId ?? ""],
      ];
      for (const [option, value] of options) {
        await this.#io.runTmux(["set-option", "-p", "-t", runtime.paneId, option, value]);
      }
      if (runtime.scope === "window") {
        await this.#io.runTmux([
          "rename-window",
          "-t",
          runtime.windowId,
          tmuxFormatLiteral(resource.displayTitle),
        ]);
      } else {
        await this.#io.runTmux([
          "select-pane",
          "-t",
          runtime.paneId,
          "-T",
          tmuxFormatLiteral(resource.displayTitle),
        ]);
      }
      const inspected = await this.#io.runTmux(inspectArgs(runtime));
      if (!inspectMatches(inspected, runtime, resource)) {
        throw new WorkspacePaneCreationError("pane_creation_failed", {
          operationId: request.operationId,
          workspaceName: workspace.name,
        });
      }
      await this.#io.runTmux(["set-option", "-p", "-u", "-t", runtime.paneId, UNFINISHED_OPTION]);
      this.#assertActive(request.operationId);
      this.#unknownPanes.delete(runtime.creationId);

      const result = WorkspacePaneCreateMutationResultSchemaZ.parse({
        operationId: request.operationId,
        daemonInstanceId: this.#daemonInstanceId,
        outcome: "created",
        resource,
      });
      this.#operations.set(request.operationId, {
        fingerprint: requestFingerprint,
        status: "success",
        result,
        runtime,
      });
      return result;
    } catch (error) {
      // Not remembered: the same operation may be sent again once tmux answers.
      if (tmuxUnanswered(error)) {
        if (!runtime) throw this.#unanswered(error, request);
        // It stays: the next request for the same pane finds it and finishes it.
        this.#paneUnknown(runtime.creationId, runtime.unfinished ?? mark);
        const unknown = new TmuxOutcomeUnknownError(error, "the new pane was made");
        throw this.#unanswered(unknown, request);
      }
      const mapped =
        error instanceof WorkspacePaneCreationError
          ? error
          : new WorkspacePaneCreationError(
              runtime ? "pane_creation_failed" : "workspace_unavailable",
              {
                operationId: request.operationId,
                workspaceName: request.intent.workspaceName,
              },
              error,
            );
      // What was there before this request isn't closed.
      if (runtime && created && !(await this.#cleanupOwnedRuntime(runtime))) {
        return this.#rememberFailure(
          request,
          requestFingerprint,
          new WorkspacePaneCreationError(
            "pane_cleanup_unproven",
            {
              operationId: request.operationId,
              workspaceName: request.intent.workspaceName,
            },
            mapped,
          ),
        );
      }
      return this.#rememberFailure(request, requestFingerprint, mapped);
    }
  }

  #unanswered(
    error: unknown,
    request: WorkspacePaneCreateMutationRequest,
  ): WorkspacePaneCreationError {
    return new WorkspacePaneCreationError(
      "workspace_unavailable",
      {
        operationId: request.operationId,
        workspaceName: request.intent.workspaceName,
        reason: "tmux_not_answering",
      },
      error instanceof TmuxNotAnsweringError ? error : new TmuxNotAnsweringError(error),
    );
  }

  #paneUnknown(creationId: string, mark: string): void {
    this.#unknownPanes.delete(creationId);
    this.#unknownPanes.set(creationId, mark);
    for (const oldest of this.#unknownPanes.keys()) {
      if (this.#unknownPanes.size <= MAX_LIVE_OR_UNSAFE_OPERATIONS) break;
      this.#unknownPanes.delete(oldest);
    }
  }

  #assertActive(operationId?: string): void {
    if (this.#disposed) throw this.#disposedError(operationId);
  }

  #disposedError(operationId?: string): WorkspacePaneCreationError {
    return new WorkspacePaneCreationError("workspace_unavailable", {
      ...(operationId ? { operationId } : {}),
      reason: "authority_disposed",
    });
  }

  async #replay(
    existing: OperationRecord,
    request: WorkspacePaneCreateMutationRequest,
    requestFingerprint: string,
  ): Promise<WorkspacePaneCreateMutationResult> {
    if (existing.fingerprint !== requestFingerprint) {
      throw new WorkspacePaneCreationError("operation_conflict", {
        operationId: request.operationId,
      });
    }
    if (existing.status === "error") throw existing.error;
    try {
      const inspected = await this.#io.runTmux(inspectArgs(existing.runtime));
      if (!inspectMatches(inspected, existing.runtime, existing.result.resource)) throw new Error();
    } catch (cause) {
      if (tmuxUnanswered(cause)) throw this.#unanswered(cause, request);
      const changed = new WorkspacePaneCreationError(
        "pane_resource_changed",
        {
          operationId: request.operationId,
          workspaceName: request.intent.workspaceName,
        },
        cause,
      );
      this.#operations.set(request.operationId, {
        fingerprint: requestFingerprint,
        status: "error",
        error: changed,
      });
      throw changed;
    }
    return WorkspacePaneCreateMutationResultSchemaZ.parse({
      ...existing.result,
      outcome: "replayed",
    });
  }

  #target(sessionName: string): Promise<ExactTarget> {
    return exactTargetAsync((args) => this.#io.runTmux(args), sessionName);
  }

  async #resolveSemanticPane(
    sessionName: string,
    semanticPaneId: string,
  ): Promise<PanePlace & { readonly paneId: string }> {
    const output = await this.#io.runTmux([
      "list-panes",
      "-s",
      "-t",
      await this.#target(sessionName),
      "-F",
      `#{pane_id}\t#{window_id}\t#{pane_index}\t#{${SEMANTIC_PANE_OPTION}}`,
    ]);
    const matches = output
      .split("\n")
      .filter(Boolean)
      .flatMap((line) => {
        const [paneId = "", windowId = "", index = "", semanticId, extra] = line.split("\t");
        if (extra !== undefined || !/^%\d+ @\d+ \d+$/u.test(`${paneId} ${windowId} ${index}`)) {
          throw new WorkspacePaneCreationError("workspace_unavailable", {
            reason: "pane_listing_shape",
          });
        }
        return semanticId === semanticPaneId ? [{ paneId, windowId, index: Number(index) }] : [];
      });
    if (matches.length === 0) {
      throw new WorkspacePaneCreationError("pane_not_found", { semanticPaneId });
    }
    if (matches.length > 1) {
      throw new WorkspacePaneCreationError("ambiguous_target", { semanticPaneId });
    }
    return matches[0]!;
  }

  async #cleanupOwnedRuntime(runtime: RuntimePaneIdentity): Promise<boolean> {
    if (runtime.scope === "pane") return this.#cleanupOwnedPane(runtime);
    try {
      const proof = await this.#io.runTmux([
        "list-panes",
        "-t",
        runtime.windowId,
        "-F",
        `#{pane_id}\t#{${CREATION_OPTION}}\t#{window_name}\t#{window_panes}`,
      ]);
      const [paneId, marker, windowName, paneCount, extra] = proof.split("\t");
      const markerProvesOwnership = marker === runtime.creationId;
      const provisionalNameProvesPreMarkerOwnership =
        runtime.ownershipProof === "create-output" &&
        marker === "" &&
        runtime.provisionalWindowName !== null &&
        windowName === runtime.provisionalWindowName;
      if (
        extra !== undefined ||
        paneId !== runtime.paneId ||
        paneCount !== "1" ||
        (!markerProvesOwnership && !provisionalNameProvesPreMarkerOwnership)
      ) {
        return false;
      }
      // Its window closes with it, but never a pane that somebody adds right now.
      await this.#io.runTmux(["kill-pane", "-t", runtime.paneId]);
      return true;
    } catch {
      // If the exact window is already gone, no created process remains to clean.
      try {
        await this.#io.runTmux(["display-message", "-p", "-t", runtime.windowId, "#{window_id}"]);
        return false;
      } catch (error) {
        return this.#io.isMissingTmuxTarget(error);
      }
    }
  }

  async #cleanupOwnedPane(runtime: RuntimePaneIdentity): Promise<boolean> {
    try {
      const proof = await this.#io.runTmux([
        "display-message",
        "-p",
        "-t",
        runtime.paneId,
        `#{pane_id}\t#{window_id}\t#{${CREATION_OPTION}}`,
      ]);
      if (proof !== `${runtime.paneId}\t${runtime.windowId}\t${runtime.creationId}`) return false;
      await this.#io.runTmux(["kill-pane", "-t", runtime.paneId]);
      return true;
    } catch {
      try {
        await this.#io.runTmux(["display-message", "-p", "-t", runtime.paneId, "#{pane_id}"]);
        return false;
      } catch (error) {
        return this.#io.isMissingTmuxTarget(error);
      }
    }
  }

  /**
   * The pane that this operation made. With "same" also one that another
   * operation just made for the same intent and didn't finish, or never heard
   * of again.
   */
  async #markedRuntime(
    sessionName: string,
    operationId: string,
    asked: string,
    scope: RuntimePaneIdentity["scope"],
    which: "same" | "own",
  ): Promise<RuntimePaneIdentity | null> {
    const output = await this.#io.runTmux([
      "list-panes",
      "-s",
      "-t",
      await this.#target(sessionName),
      "-F",
      `#{pane_id}\t#{window_id}\t#{${CREATION_OPTION}}\t#{${UNFINISHED_OPTION}}\t#{pane_dead}`,
    ]);
    const own: RuntimePaneIdentity[] = [];
    const same: RuntimePaneIdentity[] = [];
    for (const line of output.split("\n").filter(Boolean)) {
      const [paneId, windowId, creationId = "", unfinished = "", dead, extra] = line.split("\t");
      if (
        extra !== undefined ||
        !/^%[0-9]+$/u.test(paneId ?? "") ||
        !/^@[0-9]+$/u.test(windowId ?? "")
      ) {
        throw new WorkspacePaneCreationError("pane_resource_changed", { creationId: operationId });
      }
      if (!creationId) continue;
      const byRequest = creationId === operationId;
      const mark = unfinished || (this.#unknownPanes.get(creationId) ?? "");
      if (!byRequest && (which === "own" || dead === "1" || !madeJustNow(mark, asked))) continue;
      (byRequest ? own : same).push({
        paneId: paneId!,
        windowId: windowId!,
        creationId,
        scope,
        provisionalWindowName: scope === "window" ? provisionalWindowName(creationId) : null,
        ownershipProof: "creation-marker",
        ...(unfinished && { unfinished }),
      });
    }
    if (own.length > 1) {
      throw new WorkspacePaneCreationError("pane_resource_changed", { creationId: operationId });
    }
    return own[0] ?? same[0] ?? null;
  }

  async #canResumeMarkedRuntime(
    runtime: RuntimePaneIdentity,
    resource: WorkspacePaneCreatedResource,
  ): Promise<boolean> {
    const output = await this.#io.runTmux([
      "display-message",
      "-p",
      "-t",
      runtime.paneId,
      [
        "#{pane_id}",
        "#{window_id}",
        `#{${SEMANTIC_PANE_OPTION}}`,
        `#{${CREATION_OPTION}}`,
        "#{@ide_type}",
        "#{@ide_role}",
        "#{@ide_name}",
        `#{${HARNESS_OPTION}}`,
        `#{${MISSION_OPTION}}`,
        "#{window_name}",
      ].join("\t"),
    ]);
    const fields = output.split("\t");
    const name = fields[9];
    if (
      fields.length !== 10 ||
      // Somebody gave the window a name of their own.
      (runtime.scope === "window" &&
        name !== runtime.provisionalWindowName &&
        name !== resource.displayTitle) ||
      fields[0] !== runtime.paneId ||
      fields[1] !== runtime.windowId ||
      fields[3] !== runtime.creationId
    ) {
      return false;
    }
    const expected = expectedPaneFacts(resource, runtime.creationId);
    return fields.slice(2, 9).every((value, index) => value === "" || value === expected[index]);
  }

  async #completedRuntime(
    sessionName: string,
    creationId: string,
    resource: WorkspacePaneCreatedResource,
    scope: RuntimePaneIdentity["scope"],
  ): Promise<RuntimePaneIdentity | null> {
    const output = await this.#io.runTmux([
      "list-panes",
      "-s",
      "-t",
      await this.#target(sessionName),
      "-F",
      ["#{pane_id}", "#{window_id}", `#{${CREATION_OPTION}}`, `#{${SEMANTIC_PANE_OPTION}}`].join(
        "\t",
      ),
    ]);
    if (!output) return null;
    const candidates: RuntimePaneIdentity[] = [];
    for (const line of output.split("\n")) {
      const [paneId, windowId, marker, semanticPaneId, extra] = line.split("\t");
      if (marker !== creationId && semanticPaneId !== resource.semanticPaneId) continue;
      if (
        extra !== undefined ||
        !/^%[0-9]+$/u.test(paneId ?? "") ||
        !/^@[0-9]+$/u.test(windowId ?? "")
      ) {
        throw new WorkspacePaneCreationError("pane_resource_changed", { creationId });
      }
      candidates.push({
        paneId: paneId!,
        windowId: windowId!,
        creationId,
        scope,
        provisionalWindowName: scope === "window" ? provisionalWindowName(creationId) : null,
        ownershipProof: "creation-marker",
      });
    }
    if (candidates.length === 0) return null;
    if (candidates.length !== 1) {
      throw new WorkspacePaneCreationError("pane_resource_changed", { creationId });
    }
    const runtime = candidates[0]!;
    const inspected = await this.#io.runTmux(inspectArgs(runtime));
    if (!inspectMatches(inspected, runtime, resource)) {
      throw new WorkspacePaneCreationError("pane_resource_changed", { creationId });
    }
    if (scope === "window") {
      const topology = await this.#io.runTmux([
        "list-panes",
        "-t",
        runtime.windowId,
        "-F",
        "#{pane_id}\t#{window_panes}",
      ]);
      if (topology !== `${runtime.paneId}\t1`) {
        throw new WorkspacePaneCreationError("pane_resource_changed", { creationId });
      }
    }
    return runtime;
  }

  async #provisionalRuntimes(
    sessionName: string,
    expectedWindowName: string,
    creationId: string,
  ): Promise<ProvisionalRuntimeIdentity[]> {
    const output = await this.#io.runTmux([
      "list-windows",
      "-t",
      await this.#target(sessionName),
      "-F",
      "#{window_id}\t#{window_name}\t#{window_panes}\t#{pane_id}",
    ]);
    if (!output) return [];
    const matches: ProvisionalRuntimeIdentity[] = [];
    for (const line of output.split("\n")) {
      const [windowId, windowName, paneCount, paneId, extra] = line.split("\t");
      if (windowName !== expectedWindowName) continue;
      if (
        extra !== undefined ||
        !/^@[0-9]+$/u.test(windowId ?? "") ||
        !/^%[0-9]+$/u.test(paneId ?? "") ||
        paneCount !== "1"
      ) {
        throw new WorkspacePaneCreationError("pane_cleanup_unproven", { creationId });
      }
      matches.push({
        windowId: windowId!,
        paneId: paneId!,
      });
    }
    if (matches.length > 1) {
      throw new WorkspacePaneCreationError("pane_cleanup_unproven", { creationId });
    }
    return matches;
  }

  async #retireClosedResources(request: WorkspacePaneCreateMutationRequest): Promise<void> {
    for (const [operationId, record] of this.#operations) {
      if (record.status !== "success") continue;
      try {
        // A mismatched-but-present pane is retained and will fail closed on
        // replay. Only a typed exact-target absence can retire idempotency.
        const inspected = await this.#io.runTmux(inspectArgs(record.runtime));
        if (inspectMatches(inspected, record.runtime, record.result.resource)) continue;
        await this.#io.runTmux([
          "list-panes",
          "-t",
          record.runtime.windowId,
          "-F",
          "#{pane_id}\t#{window_id}",
        ]);
      } catch (error) {
        // Each question would take the whole time limit.
        if (tmuxUnanswered(error)) throw this.#unanswered(error, request);
        if (this.#io.isMissingTmuxTarget(error)) this.#operations.delete(operationId);
      }
    }
  }

  #rememberFailure(
    request: WorkspacePaneCreateMutationRequest,
    requestFingerprint: string,
    error: WorkspacePaneCreationError,
  ): never {
    const failure: FailedOperation = {
      fingerprint: requestFingerprint,
      status: "error",
      error,
    };
    if (error.code === "pane_cleanup_unproven" || error.code === "pane_resource_changed") {
      this.#operations.set(request.operationId, failure);
    } else {
      this.#replayableFailures.delete(request.operationId);
      this.#replayableFailures.set(request.operationId, failure);
      while (this.#replayableFailures.size > MAX_REPLAYABLE_FAILURES) {
        const oldest = this.#replayableFailures.keys().next().value as string | undefined;
        if (oldest === undefined) break;
        this.#replayableFailures.delete(oldest);
      }
    }
    throw error;
  }
}
