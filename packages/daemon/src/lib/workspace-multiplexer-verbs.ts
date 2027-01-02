import type { AuthoredExecutionContext } from "../terminal/session-runtime/semantic-mutation-executor.ts";
import { discoverLiveSessionSummaries } from "../command-center/discovery.ts";
/**
 * The multiplexer mutation authority: split, kill, rename, zoom, select, swap
 * and resize.
 *
 * This is the tmux authority the m48 audit found missing. It follows the
 * `workspace.pane.create` discipline deliberately and in full — a pinned tmux
 * executable and socket resolved once per daemon generation, semantic-id
 * resolution that never trusts a renderer-supplied tmux target, and a read-back
 * verification after every mutation. Where creation proves a pane exists, these
 * verbs prove the thing they changed actually changed.
 *
 * Two refusals are policy rather than mechanics, and both fail closed:
 * `kill-window` on a session's last window and `kill-pane` on the last pane of
 * that last window are refused with a typed code instead of being allowed to
 * take the session down as a side effect. Killing a session is a real verb with
 * its own route and its own confirmation; a user closing a pane has not asked
 * for it, and tmux's own willingness to oblige is a trap rather than a feature.
 */
import { realpathSync, statSync } from "node:fs";

import {
  SESSION_RUNTIME_PANE_READ_MAX_BYTES,
  SESSION_RUNTIME_PANE_CAPTURE_MAX_BYTES,
  SessionRuntimePaneReadResultSchemaZ,
  type SessionRuntimePaneReadResult,
  WorkspaceMultiplexerMutationRequestSchemaZ,
  WorkspaceMultiplexerMutationResultSchemaZ,
  type WorkspaceMultiplexerIntent,
  type WorkspaceMultiplexerMutationRequest,
  type WorkspaceMultiplexerMutationResult,
  type WorkspaceMultiplexerWindowTarget,
  type SessionRuntimePaneReadIntent,
  type Workspace,
  type WindowLinkTarget,
  type WindowLinkTopology,
} from "@tmux-ide/contracts";
import { exactTargetAsync } from "@tmux-ide/tmux-bridge/session-target";

import { paneSendKinds, paneSendParts } from "./pane-send-text.ts";
import { noInputMessage } from "./pane-no-input.ts";
import {
  createPaneTmux,
  PaneCommandRefused,
  tmuxArgumentText,
  type PaneCommand,
  type PaneTmux,
} from "./pane-tmux.ts";
import {
  splitPaneCommands,
  stampPaneCommands,
  type SplitPaneStamps,
} from "./pane-split-command.ts";
import {
  createPinnedWorkspaceTmuxAsyncRunner,
  resolveWorkspacePaneTmuxAuthority,
  semanticPaneIdForOperation,
  type WorkspacePaneTmuxAuthority,
  type WorkspaceTmuxRunOptions,
} from "./workspace-pane-creation.ts";
import { tmuxTruecolorEnvironmentCommands } from "./tmux-terminal-color.ts";
import { getDefaultWorkspaceRegistry, type WorkspaceRegistry } from "./workspace-registry.ts";
import { internalInteractionOperationMarker } from "./tmux-external-interaction-observer.ts";
import {
  CARRIED_READ_MARK_PREFIX,
  INTERNAL_SEND_OPERATION_OPTION,
} from "./tmux-interaction-options.ts";
import { memorablePaneName } from "../terminal/protocol/pane-display-name.ts";

import { WindowLinkResolutionError } from "../terminal/mirror/window-link-authority.ts";

const CREATION_OPTION = "@tmux_ide_creation_id";
const SEMANTIC_PANE_OPTION = "@tmux_ide_pane_id";
const SEMANTIC_WINDOW_OPTION = "@tmux_ide_window_id";
const DISPLAY_TITLE_OPTION = "@ide_name";
const DISPLAY_NAME_SOURCE_OPTION = "@tmux_ide_name_source";

function boundedCacheIdentity(value: string): boolean {
  if (value.length === 0 || value.length > 256) return false;
  for (const character of value) {
    const codePoint = character.codePointAt(0)!;
    if (codePoint < 0x20 || codePoint === 0x7f) return false;
  }
  return true;
}

export type WorkspaceMultiplexerErrorCode =
  | "daemon_instance_mismatch"
  | "workspace_not_found"
  | "workspace_unavailable"
  | "pane_not_found"
  | "window_not_found"
  | "ambiguous_target"
  | "window_link_stale"
  | "window_link_ambiguous"
  | "window_link_session_mismatch"
  | "window_link_backing_mismatch"
  /** Refused: killing it would take the whole session with it. */
  | "last_window_refused"
  /** Refused: killing it would take the whole session with it. */
  | "last_pane_refused"
  | "mutation_failed"
  | "mutation_unverified"
  | "operation_conflict"
  /** Refused: a one-pane window has no border to move. */
  | "single_pane_window"
  /** Refused: a zoomed pane fills its window, so its size is not the layout's. */
  | "zoomed_window_refused"
  /** Refused: direct manipulation may only reorder panes inside one window. */
  | "different_window_refused"
  /** Refused before anything was sent: too much is waiting already. */
  | "busy"
  /** The text may have arrived, or may still arrive. */
  | "outcome_unknown";

const ERROR_MESSAGES: Readonly<Record<WorkspaceMultiplexerErrorCode, string>> = {
  daemon_instance_mismatch: "The daemon generation changed before the verb ran.",
  workspace_not_found: "The requested workspace is not registered.",
  workspace_unavailable: "The requested workspace is not available for multiplexer verbs.",
  pane_not_found: "No pane in this workspace carries the requested semantic identity.",
  window_not_found: "No window in this workspace carries the requested identity.",
  window_link_stale: "The window link observation is no longer current.",
  window_link_ambiguous: "Select an explicit window link for this pane.",
  window_link_session_mismatch: "The window link belongs to another session generation.",
  window_link_backing_mismatch: "The window link no longer names the expected window.",
  ambiguous_target: "The requested identity names more than one live tmux object.",
  last_window_refused:
    "This is the session's last window. Close the session instead if that is what you mean.",
  last_pane_refused:
    "This is the session's last pane. Close the session instead if that is what you mean.",
  mutation_failed: "tmux refused the requested change.",
  mutation_unverified:
    "The outcome is unknown: the change may have been made, or may still be made. Look at the panes before you try again.",
  operation_conflict: "Another live controller owns this workspace mutation.",
  single_pane_window: "This window has only one pane, so it has no border to move.",
  zoomed_window_refused: "Unzoom this window before resizing its panes.",
  different_window_refused: "Panes can only be swapped inside the same window.",
  busy: "Too many actions are waiting, or tmux does not answer. Nothing was done; try again later.",
  outcome_unknown:
    "The outcome is unknown: the text may have arrived or may still arrive. Do not send it again; read the pane first.",
};

export class WorkspaceMultiplexerError extends Error {
  readonly code: WorkspaceMultiplexerErrorCode;
  readonly context: Readonly<Record<string, string>>;

  constructor(
    code: WorkspaceMultiplexerErrorCode,
    context: Readonly<Record<string, string>> = {},
    cause?: unknown,
  ) {
    super(
      noInputMessage(context.reason) ?? ERROR_MESSAGES[code],
      cause === undefined ? undefined : { cause },
    );
    this.name = "WorkspaceMultiplexerError";
    this.code = code;
    this.context = Object.freeze({ ...context });
  }
}

/**
 * One pane of a workspace session, with the window facts the verbs need.
 *
 * Gathered in a single `list-panes -s` pass so that a decision like "is this
 * the session's last pane" is made against one consistent view rather than
 * against three queries a user could resize between.
 */
export interface MultiplexerPaneRow {
  readonly paneId: string;
  readonly paneIndex: number;
  readonly windowId: string;
  readonly semanticPaneId: string | null;
  readonly semanticWindowId: string | null;
  readonly windowPaneCount: number;
  readonly windowZoomed: boolean;
  readonly paneActive: boolean;
  readonly creationId: string | null;
  readonly nativePaneBirthId?: string | null;
  readonly width?: number;
  readonly height?: number;
}

const PANE_FIELDS = [
  "#{pane_id}",
  "#{pane_index}",
  "#{window_id}",
  `#{${SEMANTIC_PANE_OPTION}}`,
  `#{${SEMANTIC_WINDOW_OPTION}}`,
  "#{window_panes}",
  "#{?window_zoomed_flag,1,0}",
  "#{?pane_active,1,0}",
  `#{${CREATION_OPTION}}`,
  "#{pane_birth_id}",
].join("\t");

const RUNTIME_PANE = /^%(?:0|[1-9][0-9]*)$/u;
const RUNTIME_WINDOW = /^@(?:0|[1-9][0-9]*)$/u;

/**
 * Parse one `list-panes` pass. Exported for unit tests: this is where a tmux
 * output shape that no longer matches becomes a typed refusal rather than an
 * undefined that silently reads as "no panes".
 */
export function parseMultiplexerPaneRows(output: string): readonly MultiplexerPaneRow[] {
  if (output === "") return [];
  const rows: MultiplexerPaneRow[] = [];
  for (const line of output.split("\n")) {
    const fields = line.split("\t");
    if (![9, 10, 11, 12].includes(fields.length)) {
      throw new WorkspaceMultiplexerError("workspace_unavailable", {
        reason: "pane_listing_shape",
      });
    }
    const [
      paneId,
      paneIndex,
      windowId,
      paneStamp,
      windowStamp,
      paneCount,
      zoomed,
      active,
      creationId,
    ] = fields as [string, string, string, string, string, string, string, string, string];
    if (!RUNTIME_PANE.test(paneId) || !RUNTIME_WINDOW.test(windowId)) {
      throw new WorkspaceMultiplexerError("workspace_unavailable", {
        reason: "pane_listing_shape",
      });
    }
    const count = Number(paneCount);
    const index = Number(paneIndex);
    const hasBirth = fields.length === 10 || fields.length === 12;
    const birth = hasBirth ? fields[9]! : "";
    if (
      birth !== "" &&
      birth !== "0" &&
      (!/^[1-9][0-9]{0,19}$/u.test(birth) || BigInt(birth) > 18446744073709551615n)
    )
      throw new WorkspaceMultiplexerError("workspace_unavailable", {
        reason: "pane_listing_birth",
      });
    const hasGeometry = fields.length === 11 || fields.length === 12;
    const geometryOffset = hasBirth ? 10 : 9;
    const geometry = hasGeometry
      ? { width: Number(fields[geometryOffset]), height: Number(fields[geometryOffset + 1]) }
      : {};
    if (
      hasGeometry &&
      (!Number.isSafeInteger(geometry.width) ||
        geometry.width! < 1 ||
        !Number.isSafeInteger(geometry.height) ||
        geometry.height! < 1)
    )
      throw new WorkspaceMultiplexerError("workspace_unavailable", {
        reason: "pane_listing_geometry",
      });
    if (!Number.isInteger(count) || count < 1 || !Number.isInteger(index) || index < 0) {
      throw new WorkspaceMultiplexerError("workspace_unavailable", {
        reason: "pane_listing_shape",
      });
    }
    rows.push({
      paneId,
      paneIndex: index,
      windowId,
      semanticPaneId: paneStamp === "" ? null : paneStamp,
      semanticWindowId: windowStamp === "" ? null : windowStamp,
      windowPaneCount: count,
      windowZoomed: zoomed === "1",
      paneActive: active === "1",
      creationId: creationId === "" ? null : creationId,
      ...(hasBirth ? { nativePaneBirthId: birth === "" || birth === "0" ? null : birth } : {}),
      ...geometry,
    });
  }
  // list-panes -s repeats each backing for its session links. Identical native
  // rows are one pane; conflicting observations fail closed.
  const unique = new Map<string, MultiplexerPaneRow>();
  for (const row of rows) {
    const previous = unique.get(row.paneId);
    if (previous && JSON.stringify(previous) !== JSON.stringify(row)) {
      throw new WorkspaceMultiplexerError("workspace_unavailable", {
        reason: "conflicting_linked_pane_observation",
      });
    }
    unique.set(row.paneId, row);
  }
  return [...unique.values()];
}

/** Distinct windows in a pane listing, in first-seen order. */
export function windowIdsOf(rows: readonly MultiplexerPaneRow[]): readonly string[] {
  return [...new Set(rows.map((row) => row.windowId))];
}

/**
 * Resolve a semantic pane id against one listing.
 *
 * Exactly one match is required. Zero is `pane_not_found`; two is
 * `ambiguous_target` rather than a first-wins guess, because a duplicated stamp
 * means the daemon has lost track of which pane it is and killing the wrong one
 * is unrecoverable.
 */
export function resolvePaneRow(
  rows: readonly MultiplexerPaneRow[],
  semanticPaneId: string,
): MultiplexerPaneRow {
  const matches = rows.filter((row) => row.semanticPaneId === semanticPaneId);
  if (matches.length === 0) {
    throw new WorkspaceMultiplexerError("pane_not_found", { semanticPaneId });
  }
  if (matches.length > 1) {
    throw new WorkspaceMultiplexerError("ambiguous_target", { semanticPaneId });
  }
  return matches[0]!;
}

/** Whether a later listing still has the pane that a command went to. */
function samePane(before: MultiplexerPaneRow, after: MultiplexerPaneRow): boolean {
  return (
    after.paneId === before.paneId &&
    (before.nativePaneBirthId == null || after.nativePaneBirthId === before.nativePaneBirthId)
  );
}

/** Resolve a window target named either by its own stamp or by a pane inside it. */
export function resolveWindowId(
  rows: readonly MultiplexerPaneRow[],
  target: WorkspaceMultiplexerWindowTarget,
): string {
  if (target.by === "pane") {
    return resolvePaneRow(rows, target.semanticPaneId).windowId;
  }
  const matches = new Set(
    rows
      .filter((row) => row.semanticWindowId === target.semanticWindowId)
      .map((row) => row.windowId),
  );
  if (matches.size === 0) {
    throw new WorkspaceMultiplexerError("window_not_found", {
      semanticWindowId: target.semanticWindowId,
    });
  }
  if (matches.size > 1) {
    throw new WorkspaceMultiplexerError("ambiguous_target", {
      semanticWindowId: target.semanticWindowId,
    });
  }
  return [...matches][0]!;
}

/** True when the session of the pane has another window than this one. */
const hasOtherWindow = (windowId: string): string =>
  `#{!=:#{W:#{?#{==:#{window_id},${windowId}},,x}},}`;

/** Print a format on a line of its own; a user's hook can print something too. */
const readBack = (tag: string, target: string, format: string): readonly string[] => [
  ...["display-message", "-p", "-t", target, `${tag} ${format}`],
];
const taggedLines = (output: string, tag: string): readonly string[] =>
  output
    .split("\n")
    .filter((line) => line.startsWith(`${tag} `))
    .map((line) => line.slice(tag.length + 1));

const manualTitleCommands = (paneId: string, name: string): readonly (readonly string[])[] =>
  [
    [DISPLAY_TITLE_OPTION, name],
    [DISPLAY_NAME_SOURCE_OPTION, "manual"],
  ].map(([option, value]) => ["set-option", "-p", "-t", paneId, option!, value!]);

/** The client ended by itself, so tmux is done with its commands. */
const tmuxAnswered = (failure: unknown): boolean =>
  typeof (failure as { code?: unknown }).code === "number";
/** What a failed command printed before it failed. */
function answeredOutput(failure: unknown): string {
  const { stdout } = failure as { stdout?: unknown };
  return typeof stdout === "string" ? stdout : "";
}

/** tmux command arguments may still be format-expanded; `##` is a literal `#`. */
function tmuxFormatLiteral(value: string): string {
  return value.replaceAll("#", "##");
}

export interface AuthoredNativeCommandRequest extends PaneOperationControl {
  readonly operationId: string;
  readonly context: AuthoredExecutionContext;
  readonly targetPaneId: string;
  readonly targetBirthId: string;
  readonly commands: readonly (readonly string[])[];
  /** Text that the commands paste. */
  readonly buffer?: PaneCommand["buffer"];
  readonly expectedKinds: readonly (
    | "send-keys"
    | "paste-buffer"
    | "capture-pane"
    | "send-prefix"
  )[];
}

/** What the executor of an action decides while it waits for tmux. */
export interface PaneOperationControl {
  /** Throws when the caller may not do this any more. */
  readonly authorize?: () => void;
  readonly signal?: AbortSignal;
}

export interface WorkspaceMultiplexerIo {
  /** Null means unsupported before dispatch. Throwing must never trigger a retry. */
  readonly runAuthoredNative?: (
    request: AuthoredNativeCommandRequest,
  ) => Promise<{ readonly output: string } | null>;
  /** For everything that must not block the daemon. */
  readonly paneTmux: PaneTmux;
  readonly runTmux: (
    args: readonly string[],
    options?: WorkspaceTmuxRunOptions,
  ) => string | Promise<string>;
  readonly canonicalProjectDir: (path: string) => string;
}

export interface WorkspaceMultiplexerOperationTiming {
  nowMicros(): number;
  record(operation: string, startedAtMicros: number, endedAtMicros: number): void;
}

function canonicalProjectDir(path: string): string {
  const canonical = realpathSync(path);
  if (!statSync(canonical).isDirectory()) throw new Error("project root is not a directory");
  return canonical;
}

const DEFAULT_IO: Omit<WorkspaceMultiplexerIo, "runTmux" | "paneTmux"> = {
  canonicalProjectDir,
};

const MAX_CACHED_SESSIONS = 512;

export interface AuthoritativeWindowLinkAction {
  readonly action: "select" | "unlink";
  readonly target?: WindowLinkTarget;
  /** Semantic pane identity, resolved by the retained mirror authority. */
  readonly paneId?: string;
}
export interface AuthoritativeWindowLinkActionResult {
  readonly outcome: "applied" | "stale" | "native-refused" | "indeterminate";
  readonly windowLinks: WindowLinkTopology | null;
}

export class WorkspaceMultiplexerAuthority {
  readonly #daemonInstanceId: string;
  readonly #registry: WorkspaceRegistry;
  readonly #io: WorkspaceMultiplexerIo;
  readonly #paneIdentityCache = new Map<
    string,
    ReadonlyMap<string, Readonly<{ paneId: string; windowId: string }>>
  >();
  readonly #stopped = new AbortController();
  #disposed = false;

  constructor(options: {
    daemonInstanceId: string;
    registry?: WorkspaceRegistry;
    io?: Partial<WorkspaceMultiplexerIo>;
    tmuxAuthority?: WorkspacePaneTmuxAuthority;
  }) {
    this.#daemonInstanceId = options.daemonInstanceId;
    this.#registry = options.registry ?? getDefaultWorkspaceRegistry();
    const authority = () => options.tmuxAuthority ?? resolveWorkspacePaneTmuxAuthority();
    const { runTmux, paneTmux } = options.io ?? {};
    const ownRun = runTmux ? null : createPinnedWorkspaceTmuxAsyncRunner(authority());
    this.#io = {
      ...DEFAULT_IO,
      ...options.io,
      runTmux: runTmux ?? ((args, output) => ownRun!(args, undefined, output)),
      paneTmux:
        paneTmux ??
        createPaneTmux({
          // A given runner decides the server: never go to another one beside it.
          run: runTmux
            ? async (args, _signal, output) => runTmux(args, output)
            : createPinnedWorkspaceTmuxAsyncRunner(authority()),
          server: null,
        }),
    };
  }

  /**
   * Execute immediately in the caller's already-serialized semantic lane.
   * The returned promise is only an API envelope: no second queue or replay
   * ledger is allowed below SessionSemanticMutationExecutor.
   *
   * It never blocks on tmux. The conditions, the effect and the read-back are
   * one tmux command, so a person's own tmux commands can't come in between.
   * An effect without an answer is `mutation_unverified` and is not repeated.
   */
  mutate(
    raw: WorkspaceMultiplexerMutationRequest,
    timing?: WorkspaceMultiplexerOperationTiming,
    control: PaneOperationControl = {},
  ): Promise<WorkspaceMultiplexerMutationResult> {
    return this.#mutate(raw, timing, control);
  }

  /** Retained control transport; owned by the same serialized semantic lane. */
  async mutateResize(
    raw: WorkspaceMultiplexerMutationRequest,
    transport: (session: string) => (args: readonly string[]) => Promise<string>,
  ): Promise<WorkspaceMultiplexerMutationResult> {
    if (this.#disposed) throw new WorkspaceMultiplexerError("workspace_unavailable");
    const request = WorkspaceMultiplexerMutationRequestSchemaZ.parse(raw);
    if (request.expectedDaemonInstanceId !== this.#daemonInstanceId)
      throw new WorkspaceMultiplexerError("daemon_instance_mismatch");
    const intent = request.intent;
    if (intent.verb !== "workspace.pane.resize") throw new TypeError("Expected pane resize");
    const workspace = this.#registry.get(intent.workspaceName);
    if (!workspace) throw new WorkspaceMultiplexerError("workspace_not_found");
    const envelope = {
      operationId: request.operationId,
      daemonInstanceId: this.#daemonInstanceId,
      workspaceName: intent.workspaceName,
    };
    try {
      const run = transport(workspace.sessionName);
      // The transport puts its own session here: it takes no other name.
      const steps = this.#resizeSteps(intent, `=${workspace.sessionName}:`, envelope);
      let next = steps.next();
      while (!next.done) {
        if (this.#disposed) throw new WorkspaceMultiplexerError("workspace_unavailable");
        const observed = await run(next.value);
        if (this.#disposed) throw new WorkspaceMultiplexerError("workspace_unavailable");
        next = steps.next(observed);
      }
      return WorkspaceMultiplexerMutationResultSchemaZ.parse(next.value);
    } catch (cause) {
      if (cause instanceof WorkspaceMultiplexerError) throw cause;
      // A missing reply may follow an effect. Never fall back or replay.
      throw new WorkspaceMultiplexerError(
        "mutation_unverified",
        { operationId: request.operationId },
        cause,
      );
    }
  }

  /** Runs only inside the existing semantic mutation lane; never rediscovers a stale link. */
  async mutateWindowLink(
    raw: WorkspaceMultiplexerMutationRequest,
    execute: (
      session: string,
      action: AuthoritativeWindowLinkAction,
    ) => Promise<AuthoritativeWindowLinkActionResult>,
    timing?: WorkspaceMultiplexerOperationTiming,
  ): Promise<WorkspaceMultiplexerMutationResult> {
    if (this.#disposed) throw new WorkspaceMultiplexerError("workspace_unavailable");
    const request = WorkspaceMultiplexerMutationRequestSchemaZ.parse(raw);
    if (request.expectedDaemonInstanceId !== this.#daemonInstanceId)
      throw new WorkspaceMultiplexerError("daemon_instance_mismatch");
    const intent = request.intent;
    if (
      intent.verb !== "workspace.window.link.select" &&
      intent.verb !== "workspace.window.link.unlink" &&
      intent.verb !== "workspace.pane.select"
    )
      throw new TypeError("Expected a window-link selection or unlink intent");
    const now = () => {
      try {
        return timing?.nowMicros() ?? null;
      } catch {
        return null;
      }
    };
    const record = (operation: string, start: number | null) => {
      const end = now();
      if (start !== null && end !== null) {
        try {
          timing?.record(operation, start, end);
        } catch {
          /* Diagnostics cannot own selection. */
        }
      }
    };
    const lookupStarted = now();
    const workspace = this.#registry.get(intent.workspaceName);
    record("semantic-workspace-lookup", lookupStarted);
    if (!workspace) throw new WorkspaceMultiplexerError("workspace_not_found");
    const envelope = {
      operationId: request.operationId,
      daemonInstanceId: this.#daemonInstanceId,
      workspaceName: intent.workspaceName,
    };
    try {
      const effectStarted = now();
      const result = await execute(
        workspace.sessionName,
        intent.verb === "workspace.pane.select"
          ? {
              action: "select",
              ...(intent.windowLink ? { target: intent.windowLink } : {}),
              paneId: intent.semanticPaneId,
            }
          : {
              action: intent.verb === "workspace.window.link.unlink" ? "unlink" : "select",
              target: intent.target,
            },
      );
      record("window-link-effect-proof", effectStarted);
      if (result.outcome !== "applied") {
        throw new WorkspaceMultiplexerError(
          result.outcome === "stale"
            ? "window_link_stale"
            : result.outcome === "native-refused"
              ? "mutation_failed"
              : "mutation_unverified",
          { reason: result.outcome },
        );
      }
      return WorkspaceMultiplexerMutationResultSchemaZ.parse(
        intent.verb === "workspace.pane.select"
          ? {
              ...envelope,
              verb: intent.verb,
              outcome: "applied",
              semanticPaneId: intent.semanticPaneId,
            }
          : { ...envelope, verb: intent.verb, outcome: "applied", target: intent.target },
      );
    } catch (error) {
      if (error instanceof WorkspaceMultiplexerError) throw error;
      if (error instanceof WindowLinkResolutionError)
        throw new WorkspaceMultiplexerError(
          error.reason,
          { operationId: request.operationId },
          error,
        );
      throw new WorkspaceMultiplexerError(
        "mutation_unverified",
        { operationId: request.operationId },
        error,
      );
    }
  }

  /**
   * Capture a semantically addressed pane once and return that bounded snapshot.
   * Native command completion and post-capture identity checks prove the response;
   * the separate stock after-capture hook is command-observation evidence only.
   * SessionRuntimeRegistry serializes this lane with authored sends.
   */
  async readPane(
    operationId: string,
    intent: SessionRuntimePaneReadIntent,
    execution?: AuthoredExecutionContext,
    control: PaneOperationControl = {},
  ): Promise<SessionRuntimePaneReadResult> {
    if (this.#disposed) {
      throw new WorkspaceMultiplexerError("workspace_unavailable", {
        reason: "authority_disposed",
      });
    }
    const workspace = this.#registry.get(intent.workspaceName);
    if (!workspace) {
      throw new WorkspaceMultiplexerError("workspace_not_found", {
        operationId,
        workspaceName: intent.workspaceName,
      });
    }
    const pane = resolvePaneRow(
      await this.#listPanes(workspace.sessionName, control.signal),
      intent.semanticPaneId,
    );
    const capture = ["capture-pane", "-p", "-e", "-J", "-S", "-2000", "-t", pane.paneId];
    const marker = internalInteractionOperationMarker(this.#daemonInstanceId, operationId);
    let captured: string;
    try {
      captured = await this.#runAuthored({
        operationId,
        execution,
        control,
        pane,
        expectedKinds: ["capture-pane"],
        commands: [capture],
        stockCommands: [[...capture, "-b", CARRIED_READ_MARK_PREFIX + marker]],
      });
    } catch (error) {
      if (error instanceof PaneCommandRefused && error.reason === "not-authorized")
        throw error.cause;
      // Child-process errors can contain private stdout/stderr; do not expose them.
      throw new WorkspaceMultiplexerError("mutation_failed", {
        operationId,
        reason: "pane_capture_failed",
      });
    }
    const bytes = Buffer.from(captured, "utf8");
    if (bytes.byteLength > SESSION_RUNTIME_PANE_CAPTURE_MAX_BYTES) {
      throw new WorkspaceMultiplexerError("mutation_failed", {
        operationId,
        reason: "pane_capture_output_limit",
      });
    }
    const observed = resolvePaneRow(
      await this.#listPanes(workspace.sessionName, control.signal),
      intent.semanticPaneId,
    );
    if (!samePane(pane, observed)) {
      throw new WorkspaceMultiplexerError("mutation_unverified", {
        operationId,
        reason: "pane_identity_changed_during_read",
      });
    }
    // The caller may have lost its right to this text while tmux was busy.
    control.authorize?.();
    // Retain the latest output, never split a UTF-8 code point at the cut.
    let start = Math.max(0, bytes.byteLength - SESSION_RUNTIME_PANE_READ_MAX_BYTES);
    while (start < bytes.byteLength && (bytes[start]! & 0xc0) === 0x80) start++;
    const text = bytes.subarray(start).toString("utf8");
    return SessionRuntimePaneReadResultSchemaZ.parse({
      verb: "workspace.pane.read",
      operationId,
      daemonInstanceId: this.#daemonInstanceId,
      workspaceName: intent.workspaceName,
      semanticPaneId: intent.semanticPaneId,
      format: "ansi",
      availability: "available",
      text,
      byteCount: bytes.byteLength - start,
      capturedByteCount: bytes.byteLength,
      truncated: start > 0,
    });
  }

  dispose(): Promise<void> {
    this.#disposed = true;
    this.#stopped.abort();
    this.#paneIdentityCache.clear();
    return Promise.resolve();
  }

  /**
   * Adopt one complete, generation-owned inventory projection. Selection never
   * performs discovery itself: a missing candidate is a pre-effect refusal.
   */
  adoptPaneInventory(
    rows: readonly {
      readonly sessionName: string;
      readonly semanticPaneId: string | null;
      readonly runtimePaneId: string;
      readonly windowId: string;
    }[],
  ): void {
    if (this.#disposed) return;
    const bySession = new Map<string, (typeof rows)[number][]>();
    for (const row of rows) {
      const current = bySession.get(row.sessionName);
      if (current) current.push(row);
      else bySession.set(row.sessionName, [row]);
    }
    this.#paneIdentityCache.clear();
    for (const [sessionName, sessionRows] of bySession) {
      const identities = new Map<string, { paneId: string; windowId: string }>();
      const ambiguous = new Set<string>();
      for (const row of sessionRows) {
        if (row.semanticPaneId === null) continue;
        if (identities.has(row.semanticPaneId)) {
          identities.delete(row.semanticPaneId);
          ambiguous.add(row.semanticPaneId);
        } else if (!ambiguous.has(row.semanticPaneId)) {
          identities.set(
            row.semanticPaneId,
            Object.freeze({ paneId: row.runtimePaneId, windowId: row.windowId }),
          );
        }
      }
      this.#setPaneIdentities(sessionName, identities);
    }
  }

  /**
   * Replace one exact session's generation-owned inventory without evicting
   * unrelated sessions. Trusted retained-mirror projections use this path;
   * malformed or ambiguous projections invalidate only the target session.
   */
  adoptSessionPaneInventory(
    sessionName: string,
    rows: readonly {
      readonly sessionName: string;
      readonly semanticPaneId: string | null;
      readonly runtimePaneId: string;
      readonly windowId: string;
    }[],
  ): boolean {
    if (this.#disposed || !boundedCacheIdentity(sessionName)) return false;
    const refuse = (): false => {
      this.#paneIdentityCache.delete(sessionName);
      return false;
    };
    if (rows.length === 0 || rows.length > 512) return refuse();
    const identities = new Map<string, { paneId: string; windowId: string }>();
    const runtimePaneIds = new Set<string>();
    for (const row of rows) {
      if (
        row.sessionName !== sessionName ||
        typeof row.semanticPaneId !== "string" ||
        !boundedCacheIdentity(row.semanticPaneId) ||
        !/^%(0|[1-9][0-9]*)$/u.test(row.runtimePaneId) ||
        !/^@(0|[1-9][0-9]*)$/u.test(row.windowId) ||
        identities.has(row.semanticPaneId) ||
        runtimePaneIds.has(row.runtimePaneId)
      )
        return refuse();
      identities.set(
        row.semanticPaneId,
        Object.freeze({ paneId: row.runtimePaneId, windowId: row.windowId }),
      );
      runtimePaneIds.add(row.runtimePaneId);
    }
    this.#setPaneIdentities(sessionName, identities);
    return true;
  }

  #setPaneIdentities(
    sessionName: string,
    identities: ReadonlyMap<string, Readonly<{ paneId: string; windowId: string }>>,
  ): void {
    this.#paneIdentityCache.delete(sessionName);
    this.#paneIdentityCache.set(sessionName, identities);
    while (this.#paneIdentityCache.size > MAX_CACHED_SESSIONS) {
      const oldest = this.#paneIdentityCache.keys().next().value;
      if (typeof oldest !== "string") break;
      this.#paneIdentityCache.delete(oldest);
    }
  }

  #request(raw: WorkspaceMultiplexerMutationRequest): WorkspaceMultiplexerMutationRequest {
    if (this.#disposed) {
      throw new WorkspaceMultiplexerError("workspace_unavailable", {
        reason: "authority_disposed",
      });
    }
    const request = WorkspaceMultiplexerMutationRequestSchemaZ.parse(raw);
    if (request.expectedDaemonInstanceId !== this.#daemonInstanceId) {
      throw new WorkspaceMultiplexerError("daemon_instance_mismatch", {
        operationId: request.operationId,
      });
    }
    return request;
  }

  #workspace(request: WorkspaceMultiplexerMutationRequest): Workspace {
    const workspace = this.#registry.get(request.intent.workspaceName);
    if (!workspace) {
      throw new WorkspaceMultiplexerError("workspace_not_found", {
        operationId: request.operationId,
        workspaceName: request.intent.workspaceName,
      });
    }
    return workspace;
  }

  async #mutate(
    raw: WorkspaceMultiplexerMutationRequest,
    timing: WorkspaceMultiplexerOperationTiming | undefined,
    control: PaneOperationControl,
  ): Promise<WorkspaceMultiplexerMutationResult> {
    const request = this.#request(raw);
    const { operationId, intent } = request;
    try {
      if (intent.verb === "workspace.session.kill" && intent.fleetTarget)
        return await this.#killFleetSession(request, intent.fleetTarget, control);
      const workspace = this.#workspace(request);
      return WorkspaceMultiplexerMutationResultSchemaZ.parse(
        await this.#perform(request, workspace, timing, control),
      );
    } catch (error) {
      if (error instanceof WorkspaceMultiplexerError) throw error;
      if (error instanceof PaneCommandRefused) {
        if (error.reason === "not-authorized") throw error.cause;
        throw new WorkspaceMultiplexerError(
          "mutation_failed",
          { operationId, workspaceName: intent.workspaceName, reason: error.reason },
          error,
        );
      }
      // tmux may have done it, or may still do it.
      throw new WorkspaceMultiplexerError("mutation_unverified", { operationId }, error);
    }
  }

  async #listPanes(
    sessionName: string,
    signal: AbortSignal | undefined,
  ): Promise<readonly MultiplexerPaneRow[]> {
    let output: string;
    try {
      output = await this.#io.paneTmux.listPanes(sessionName, PANE_FIELDS, signal);
    } catch (cause) {
      throw new WorkspaceMultiplexerError(
        "workspace_unavailable",
        { sessionName, reason: "session_unreachable" },
        cause,
      );
    }
    return this.#adoptPanes(sessionName, output);
  }

  #adoptPanes(sessionName: string, output: string): readonly MultiplexerPaneRow[] {
    const rows = parseMultiplexerPaneRows(output);
    const identities = new Map<string, { paneId: string; windowId: string }>();
    const ambiguous = new Set<string>();
    for (const row of rows) {
      if (row.semanticPaneId === null) continue;
      if (identities.has(row.semanticPaneId)) {
        identities.delete(row.semanticPaneId);
        ambiguous.add(row.semanticPaneId);
      } else if (!ambiguous.has(row.semanticPaneId)) {
        identities.set(
          row.semanticPaneId,
          Object.freeze({ paneId: row.paneId, windowId: row.windowId }),
        );
      }
    }
    this.#setPaneIdentities(sessionName, identities);
    return rows;
  }

  async #perform(
    request: WorkspaceMultiplexerMutationRequest,
    workspace: Workspace,
    timing: WorkspaceMultiplexerOperationTiming | undefined,
    control: PaneOperationControl,
  ): Promise<WorkspaceMultiplexerMutationResult> {
    const intent = request.intent;
    const sessionName = workspace.sessionName;
    const envelope = {
      operationId: request.operationId,
      daemonInstanceId: this.#daemonInstanceId,
      workspaceName: intent.workspaceName,
    } as const;

    switch (intent.verb) {
      case "workspace.window.split.resize":
        throw new WorkspaceMultiplexerError("workspace_unavailable");
      case "workspace.window.link.select":
      case "workspace.window.link.unlink":
        throw new WorkspaceMultiplexerError("workspace_unavailable", {
          reason: "window_link_authority_required",
        });
      case "workspace.window.split":
        return this.#split(request, workspace, envelope, control);
      case "workspace.window.kill":
        return this.#killWindow(intent, sessionName, envelope, control);
      case "workspace.pane.kill":
        return this.#killPane(intent, sessionName, envelope, control);
      case "workspace.session.kill":
        return this.#killSession(
          sessionName,
          // By id: another session can take the name before tmux gets the command.
          await this.#sessionId(sessionName, control),
          envelope,
          control,
        );
      case "workspace.rename":
        return this.#rename(intent, workspace, envelope, control);
      case "workspace.pane.zoom.toggle":
        return this.#zoom(intent, sessionName, envelope, control);
      case "workspace.pane.select":
        return this.#select(intent, sessionName, envelope, timing);
      case "workspace.pane.send":
        // It waits for tmux, so it has its own way in: `sendToPane`.
        throw new TypeError("Expected a synchronous verb");
      case "workspace.pane.swap":
        return this.#swap(intent, sessionName, envelope, control);
      case "workspace.pane.resize":
        return this.#resize(intent, sessionName, envelope);
    }
  }

  /** Run an effect on a pane that must still carry its semantic id. */
  #onPane(
    pane: MultiplexerPaneRow,
    control: PaneOperationControl,
    command: Pick<PaneCommand, "commands" | "require" | "sessionName" | "removesPane">,
  ): Promise<string> {
    return this.#io.paneTmux.run({
      ...command,
      paneId: pane.paneId,
      require: [
        `#{==:#{${SEMANTIC_PANE_OPTION}},${pane.semanticPaneId}}`,
        ...(command.require ?? []),
      ],
      ordered: false,
      ...control,
    });
  }

  // -------------------------------------------------------------------------
  // split
  // -------------------------------------------------------------------------

  async #split(
    request: WorkspaceMultiplexerMutationRequest,
    workspace: Workspace,
    envelope: { operationId: string; daemonInstanceId: string; workspaceName: string },
    control: PaneOperationControl,
  ): Promise<WorkspaceMultiplexerMutationResult> {
    const intent = request.intent;
    if (intent.verb !== "workspace.window.split") throw new TypeError("wrong intent");
    const sessionName = workspace.sessionName;
    const semanticPaneId = semanticPaneIdForOperation(request.operationId);
    const displayTitle = intent.displayTitle ?? memorablePaneName(semanticPaneId);
    const displayNameSource = intent.displayTitle ? "manual" : "generated";

    const rows = await this.#listPanes(sessionName, control.signal);
    // Crash recovery: a split whose stamping completed but whose answer never
    // reached the host is a completed operation, not a reason to split twice.
    const already = rows.find((row) => row.creationId === request.operationId);
    if (already) {
      return {
        ...envelope,
        verb: "workspace.window.split",
        outcome: "replayed",
        direction: intent.direction,
        semanticPaneId: already.semanticPaneId ?? semanticPaneId,
        displayTitle,
      };
    }

    const source = resolvePaneRow(rows, intent.semanticPaneId);
    let directory: string;
    try {
      directory = this.#io.canonicalProjectDir(workspace.projectDir);
    } catch (error) {
      throw new WorkspaceMultiplexerError(
        "mutation_failed",
        { operationId: request.operationId, workspaceName: intent.workspaceName },
        error,
      );
    }
    const tag = `split-${request.operationId}`;
    const target = await this.#io.paneTmux.sessionTarget(sessionName, control.signal);
    // The same stamps as a created pane, so that every route finds this one too.
    const stamps: SplitPaneStamps = {
      semanticId: [SEMANTIC_PANE_OPTION, semanticPaneId],
      others: [
        [CREATION_OPTION, request.operationId],
        ["@ide_type", "shell"],
        ["@ide_role", "shell"],
        [DISPLAY_TITLE_OPTION, displayTitle],
        [DISPLAY_NAME_SOURCE_OPTION, displayNameSource],
      ],
    };
    /** The semantic id of the new pane, once tmux shows that it has all stamps. */
    const stamped = (output: string, paneId: string): string | null => {
      const [, semantic, ...others] =
        taggedLines(output, tag)
          .map((line) => line.split("\t"))
          .find((fields) => fields.length > 1 && fields[0] === paneId) ?? [];
      return semantic && others.join("\t") === stamps.others.map(([, value]) => value).join("\t")
        ? semantic
        : null;
    };

    let output: string;
    let failure: unknown = null;
    try {
      output = await this.#onPane(source, control, {
        commands: [
          ...tmuxTruecolorEnvironmentCommands(target),
          ...splitPaneCommands({
            ...{ tag, stamps, directory },
            source: source.paneId,
            direction: intent.direction,
          }),
        ],
      });
    } catch (error) {
      if (error instanceof PaneCommandRefused) throw error;
      failure = error;
      output = answeredOutput(error);
    }
    // tmux prints it before any hook runs, so a slow hook can't hide it.
    const paneId = taggedLines(output, tag).find((line) => RUNTIME_PANE.test(line));
    if (!paneId) {
      if (failure !== null && tmuxAnswered(failure))
        throw new WorkspaceMultiplexerError(
          "mutation_failed",
          { operationId: request.operationId, reason: "split_refused" },
          failure,
        );
      throw new WorkspaceMultiplexerError(
        "mutation_unverified",
        { operationId: request.operationId, reason: "split_output_unparseable" },
        failure ?? undefined,
      );
    }
    const created =
      stamped(output, paneId) ?? (await this.#finishSplit(paneId, tag, stamps, control, stamped));

    return {
      ...envelope,
      verb: "workspace.window.split",
      outcome: "applied",
      direction: intent.direction,
      semanticPaneId: created,
      displayTitle,
    };
  }

  /**
   * Mark a new pane that the split itself couldn't mark: a hook moved it, or
   * took too long. When that fails too, the pane goes away again.
   */
  async #finishSplit(
    paneId: string,
    tag: string,
    stamps: SplitPaneStamps,
    { signal }: PaneOperationControl,
    stamped: (output: string, paneId: string) => string | null,
  ): Promise<string> {
    const { paneTmux } = this.#io;
    const operationId = stamps.others[0]![1];
    let failure: unknown;
    try {
      const commands = stampPaneCommands(tag, paneId, stamps);
      const output = await paneTmux.run({ paneId, commands, ordered: false, signal });
      const semanticPaneId = stamped(output, paneId);
      if (semanticPaneId) return semanticPaneId;
      failure = new Error("The new pane does not carry its stamps");
    } catch (error) {
      failure = error;
    }
    try {
      await paneTmux.run({
        paneId,
        // Only ever close a pane that this operation is proven to own.
        require: [`#{==:#{${CREATION_OPTION}},${operationId}}`],
        commands: [["kill-pane", "-t", paneId]],
        removesPane: true,
        ordered: false,
        signal,
      });
    } catch {
      throw new WorkspaceMultiplexerError(
        "mutation_unverified",
        { operationId, reason: "split_stamp_mismatch" },
        failure,
      );
    }
    throw new WorkspaceMultiplexerError(
      "mutation_failed",
      { operationId, reason: "split_stamp_mismatch" },
      failure,
    );
  }

  // -------------------------------------------------------------------------
  // kill
  // -------------------------------------------------------------------------

  async #killWindow(
    intent: Extract<WorkspaceMultiplexerIntent, { verb: "workspace.window.kill" }>,
    sessionName: string,
    envelope: { operationId: string; daemonInstanceId: string; workspaceName: string },
    control: PaneOperationControl,
  ): Promise<WorkspaceMultiplexerMutationResult> {
    const rows = await this.#listPanes(sessionName, control.signal);
    const windowId = resolveWindowId(rows, intent.target);
    const windows = windowIdsOf(rows);
    if (windows.length <= 1) {
      throw new WorkspaceMultiplexerError("last_window_refused", {
        operationId: envelope.operationId,
        workspaceName: envelope.workspaceName,
      });
    }
    await this.#io.paneTmux.run({
      paneId: rows.find((row) => row.windowId === windowId)!.paneId,
      sessionName,
      require: [`#{==:#{window_id},${windowId}}`, hasOtherWindow(windowId)],
      commands: [["kill-window", "-t", windowId]],
      removesPane: true,
      ordered: false,
      ...control,
    });
    const after = windowIdsOf(await this.#panesAfterEffect(sessionName, envelope, control));
    if (after.includes(windowId)) {
      throw new WorkspaceMultiplexerError("mutation_unverified", {
        operationId: envelope.operationId,
        reason: "window_still_present",
      });
    }
    return {
      ...envelope,
      verb: "workspace.window.kill",
      outcome: "applied",
      remainingWindowCount: after.length,
    };
  }

  async #killPane(
    intent: Extract<WorkspaceMultiplexerIntent, { verb: "workspace.pane.kill" }>,
    sessionName: string,
    envelope: { operationId: string; daemonInstanceId: string; workspaceName: string },
    control: PaneOperationControl,
  ): Promise<WorkspaceMultiplexerMutationResult> {
    const rows = await this.#listPanes(sessionName, control.signal);
    const pane = resolvePaneRow(rows, intent.semanticPaneId);
    const windows = windowIdsOf(rows);
    // Killing the last pane of a window closes that window — which is fine
    // unless it is also the session's last, in which case tmux would end the
    // session. That is a different verb and it needs its own confirmation.
    const closesWindow = pane.windowPaneCount === 1;
    if (closesWindow && windows.length <= 1) {
      throw new WorkspaceMultiplexerError("last_pane_refused", {
        operationId: envelope.operationId,
        workspaceName: envelope.workspaceName,
      });
    }
    await this.#onPane(pane, control, {
      sessionName,
      require: [
        `#{==:#{window_id},${pane.windowId}}`,
        closesWindow ? hasOtherWindow(pane.windowId) : "#{!=:#{window_panes},1}",
      ],
      commands: [["kill-pane", "-t", pane.paneId]],
      removesPane: true,
    });
    const after = await this.#panesAfterEffect(sessionName, envelope, control);
    if (after.some((row) => row.paneId === pane.paneId)) {
      throw new WorkspaceMultiplexerError("mutation_unverified", {
        operationId: envelope.operationId,
        reason: "pane_still_present",
      });
    }
    return {
      ...envelope,
      verb: "workspace.pane.kill",
      outcome: "applied",
      windowClosed: closesWindow,
      remainingWindowCount: windowIdsOf(after).length,
    };
  }

  async #killFleetSession(
    request: WorkspaceMultiplexerMutationRequest,
    target: NonNullable<
      Extract<WorkspaceMultiplexerIntent, { verb: "workspace.session.kill" }>["fleetTarget"]
    >,
    control: PaneOperationControl,
  ): Promise<WorkspaceMultiplexerMutationResult> {
    const { operationId } = request;
    if (target.daemonInstanceId !== this.#daemonInstanceId)
      throw new WorkspaceMultiplexerError("daemon_instance_mismatch", { operationId });
    const row = await this.#sessionFacts(
      target.sessionName,
      "#{pid}\t#{session_id}\t#{session_created}\t#{session_name}",
      control,
    );
    const session = row === null ? undefined : discoverLiveSessionSummaries(() => row)[0];
    if (
      row === null ||
      session?.liveSessionId !== target.liveSessionId ||
      session.sessionName !== target.sessionName
    )
      throw new WorkspaceMultiplexerError("workspace_not_found", {
        reason: "session_incarnation_changed",
      });
    // Runtime session IDs are never reused by a live tmux server, and a replaced
    // server is refused; a name can therefore never retarget this kill.
    return this.#killSession(
      target.sessionName,
      row.split("\t")[1]!,
      {
        operationId,
        daemonInstanceId: this.#daemonInstanceId,
        workspaceName: request.intent.workspaceName,
      },
      control,
    );
  }

  /** The id of the session with this name now, or null when there is none. */
  async #sessionId(sessionName: string, control: PaneOperationControl): Promise<string | null> {
    // Not display-message: a user's hook on that can fail or print by itself.
    const output = await this.#readSession(
      sessionName,
      (target) => ["list-panes", "-s", "-t", target, "-F", "#{session_id}"],
      control,
    );
    if (output === null) return null;
    const id = /^\$[0-9]+$/mu.exec(output)?.[0];
    if (id) return id;
    throw new WorkspaceMultiplexerError("workspace_unavailable", {
      sessionName,
      reason: "session_unreachable",
    });
  }

  /** What a session says about itself, or null when it isn't there. */
  #sessionFacts(
    sessionName: string,
    format: string,
    control: PaneOperationControl,
    sessionId?: string,
  ): Promise<string | null> {
    const read = (target: string) => ["display-message", "-p", "-t", target, format];
    return this.#readSession(sessionName, read, control, sessionId);
  }

  async #readSession(
    sessionName: string,
    command: (target: string) => readonly string[],
    { signal }: PaneOperationControl,
    sessionId?: string,
  ): Promise<string | null> {
    try {
      const target = sessionId
        ? `${sessionId}:`
        : await this.#io.paneTmux.sessionTarget(sessionName, signal);
      return await this.#io.paneTmux.runOnSession({
        ...{ sessionName, sessionId, signal },
        commands: [command(target)],
      });
    } catch (error) {
      if (error instanceof PaneCommandRefused && error.reason === "session-missing") return null;
      throw new WorkspaceMultiplexerError(
        "workspace_unavailable",
        { sessionName, reason: "session_unreachable" },
        error,
      );
    }
  }

  async #killSession(
    sessionName: string,
    sessionId: string | null,
    envelope: { operationId: string; daemonInstanceId: string; workspaceName: string },
    control: PaneOperationControl,
  ): Promise<WorkspaceMultiplexerMutationResult> {
    let existed = sessionId !== null;
    try {
      if (sessionId)
        await this.#io.paneTmux.runOnSession({
          ...{ sessionName, sessionId },
          commands: [["kill-session", "-t", sessionId]],
          ...control,
        });
    } catch (error) {
      if (!(error instanceof PaneCommandRefused) || error.reason !== "session-missing") throw error;
      existed = false;
    }
    this.#paneIdentityCache.delete(sessionName);
    return {
      ...envelope,
      verb: "workspace.session.kill",
      // `unchanged` is the honest answer for a session that was already gone:
      // the user's goal holds, but this call is not what achieved it.
      outcome: existed ? "applied" : "unchanged",
    };
  }

  // -------------------------------------------------------------------------
  // rename
  // -------------------------------------------------------------------------

  async #rename(
    intent: Extract<WorkspaceMultiplexerIntent, { verb: "workspace.rename" }>,
    workspace: Workspace,
    envelope: { operationId: string; daemonInstanceId: string; workspaceName: string },
    control: PaneOperationControl,
  ): Promise<WorkspaceMultiplexerMutationResult> {
    const sessionName = workspace.sessionName;
    if (intent.scope === "session") {
      if (sessionName === intent.name) {
        return {
          ...envelope,
          verb: "workspace.rename",
          outcome: "unchanged",
          scope: "session",
          name: intent.name,
        };
      }
      const name = await this.#renameSession(sessionName, intent.name, envelope, control);
      // The registry must follow or the workspace is orphaned on next load.
      // One that was only discovered may be gone: a listing in between has
      // replaced it with the new name's.
      if (this.#registry.has(workspace.name)) this.#registry.renameSession(workspace.name, name);
      const cached = this.#paneIdentityCache.get(sessionName);
      this.#paneIdentityCache.delete(sessionName);
      if (cached) this.#paneIdentityCache.set(name, cached);
      return {
        ...envelope,
        verb: "workspace.rename",
        outcome: "applied",
        scope: "session",
        name,
      };
    }

    if (intent.scope === "pane") {
      const pane = resolvePaneRow(
        await this.#listPanes(sessionName, control.signal),
        intent.semanticPaneId,
      );
      const { paneId } = pane;
      const output = await this.#onPane(pane, control, {
        commands: [
          ...manualTitleCommands(paneId, intent.name),
          ["select-pane", "-t", paneId, "-T", tmuxArgumentText(intent.name)],
          readBack(
            envelope.operationId,
            paneId,
            `#{${DISPLAY_TITLE_OPTION}}\t#{${DISPLAY_NAME_SOURCE_OPTION}}\t#{pane_title}`,
          ),
        ],
      });
      const [observed] = taggedLines(output, envelope.operationId);
      if (observed !== `${intent.name}\tmanual\t${intent.name}`) {
        throw new WorkspaceMultiplexerError("mutation_unverified", {
          operationId: envelope.operationId,
          reason: "pane_name_mismatch",
        });
      }
      return {
        ...envelope,
        verb: "workspace.rename",
        outcome: "applied",
        scope: "pane",
        name: intent.name,
      };
    }

    const rows = await this.#listPanes(sessionName, control.signal);
    const windowId = resolveWindowId(rows, intent.target);
    const panesOfWindow = rows.filter((row) => row.windowId === windowId);
    const { paneId } = panesOfWindow[0]!;
    const output = await this.#io.paneTmux.run({
      paneId,
      require: [`#{==:#{window_id},${windowId}}`, `#{==:#{window_panes},${panesOfWindow.length}}`],
      commands: [
        ["rename-window", "-t", windowId, tmuxArgumentText(intent.name)],
        // The display-title record is per-PANE. Following it on rename is right for
        // a single-pane window, where the window and its one pane are the same
        // object to the user; on a split window each pane keeps its own title
        // rather than being overwritten by the window's.
        ...(panesOfWindow.length === 1 ? manualTitleCommands(paneId, intent.name) : []),
        readBack(envelope.operationId, paneId, "#{window_name}"),
      ],
      ordered: false,
      ...control,
    });
    if (taggedLines(output, envelope.operationId)[0] !== intent.name) {
      throw new WorkspaceMultiplexerError("mutation_unverified", {
        operationId: envelope.operationId,
        reason: "window_name_mismatch",
      });
    }
    return {
      ...envelope,
      verb: "workspace.rename",
      outcome: "applied",
      scope: "window",
      name: intent.name,
    };
  }

  /** Rename a session and return the name that tmux gave it. */
  async #renameSession(
    sessionName: string,
    name: string,
    { operationId }: { operationId: string },
    control: PaneOperationControl,
  ): Promise<string> {
    const sessionId = await this.#sessionId(sessionName, control);
    if (!sessionId)
      throw new WorkspaceMultiplexerError("workspace_unavailable", {
        sessionName,
        reason: "session_unreachable",
      });
    let observed: string | null | undefined;
    let failure: unknown;
    try {
      const output = await this.#io.paneTmux.runOnSession({
        ...{ sessionName, sessionId },
        commands: [
          ["rename-session", "-t", sessionId, tmuxArgumentText(name)],
          readBack(operationId, `${sessionId}:`, "#{session_name}"),
        ],
        ...control,
      });
      observed = taggedLines(output, operationId)[0];
    } catch (error) {
      if (error instanceof PaneCommandRefused) throw error;
      failure = error;
      // Look what became of it: with an old name in the registry the workspace is lost.
      observed = await this.#sessionFacts(sessionName, "#{session_name}", control, sessionId).catch(
        () => null,
      );
      // For example because the name is taken.
      if (observed === sessionName && tmuxAnswered(error))
        throw new WorkspaceMultiplexerError(
          "mutation_failed",
          { operationId, reason: "rename_refused" },
          error,
        );
    }
    // Another tmux version can replace a character of the name.
    if (observed && observed !== sessionName) return observed;
    throw new WorkspaceMultiplexerError(
      "mutation_unverified",
      { operationId, reason: "session_name_mismatch" },
      failure,
    );
  }

  /** The listing after an effect: tmux did the effect, so no answer isn't a failure of it. */
  async #panesAfterEffect(
    sessionName: string,
    { operationId }: { operationId: string },
    { signal }: PaneOperationControl,
  ): Promise<readonly MultiplexerPaneRow[]> {
    try {
      return await this.#listPanes(sessionName, signal);
    } catch (error) {
      throw new WorkspaceMultiplexerError(
        "mutation_unverified",
        { operationId, reason: "session_unreachable" },
        error,
      );
    }
  }

  // -------------------------------------------------------------------------
  // zoom / select
  // -------------------------------------------------------------------------

  async #zoom(
    intent: Extract<WorkspaceMultiplexerIntent, { verb: "workspace.pane.zoom.toggle" }>,
    sessionName: string,
    envelope: { operationId: string; daemonInstanceId: string; workspaceName: string },
    control: PaneOperationControl,
  ): Promise<WorkspaceMultiplexerMutationResult> {
    const rows = await this.#listPanes(sessionName, control.signal);
    const pane = resolvePaneRow(rows, intent.semanticPaneId);
    const target = intent.desired === "toggle" ? !pane.windowZoomed : intent.desired === "zoomed";
    if (target === pane.windowZoomed) {
      return {
        ...envelope,
        verb: "workspace.pane.zoom.toggle",
        outcome: "unchanged",
        semanticPaneId: intent.semanticPaneId,
        zoomed: pane.windowZoomed,
      };
    }
    const flag = "#{?window_zoomed_flag,1,0}";
    const output = await this.#onPane(pane, control, {
      // The command toggles: on a window that changed meanwhile it does the opposite.
      require: [`#{==:${flag},${pane.windowZoomed ? 1 : 0}}`],
      commands: [
        ["resize-pane", "-Z", "-t", pane.paneId],
        readBack(envelope.operationId, pane.paneId, flag),
      ],
    });
    const zoomed = taggedLines(output, envelope.operationId)[0] === "1";
    if (zoomed !== target) {
      throw new WorkspaceMultiplexerError("mutation_unverified", {
        operationId: envelope.operationId,
        reason: "zoom_state_mismatch",
      });
    }
    return {
      ...envelope,
      verb: "workspace.pane.zoom.toggle",
      outcome: "applied",
      semanticPaneId: intent.semanticPaneId,
      zoomed,
    };
  }

  async #select(
    intent: Extract<WorkspaceMultiplexerIntent, { verb: "workspace.pane.select" }>,
    sessionName: string,
    envelope: { operationId: string; daemonInstanceId: string; workspaceName: string },
    timing?: WorkspaceMultiplexerOperationTiming,
  ): Promise<WorkspaceMultiplexerMutationResult> {
    if (intent.windowLink)
      throw new WorkspaceMultiplexerError("workspace_unavailable", {
        reason: "window_link_authority_required",
      });
    const timed = async <T>(operation: string, run: () => T): Promise<Awaited<T>> => {
      if (!timing) return await run();
      let startedAtMicros: number;
      try {
        startedAtMicros = timing.nowMicros();
      } catch {
        return await run();
      }
      try {
        return await run();
      } finally {
        try {
          timing.record(operation, startedAtMicros, timing.nowMicros());
        } catch {
          // Detailed diagnostics never own the tmux selection.
        }
      }
    };
    const cached = await timed("semantic-pane-inventory-lookup", () =>
      this.#paneIdentityCache.get(sessionName)?.get(intent.semanticPaneId),
    );
    const pane = await timed("semantic-pane-resolution", () => cached);
    if (!pane) {
      throw new WorkspaceMultiplexerError("workspace_unavailable", {
        operationId: envelope.operationId,
        reason: "pane_inventory_not_ready",
      });
    }
    const semanticMatchPaneIdsFormat = `#{W:#{P:#{?#{==:#{${SEMANTIC_PANE_OPTION}},${tmuxFormatLiteral(intent.semanticPaneId)}},#{pane_id},}}}`;
    const precondition = [
      pane.paneId,
      pane.windowId,
      intent.semanticPaneId,
      // One matching pane expands to its cached native ID. Missing, duplicate,
      // or remapped stamps cannot satisfy the in-server mutation guard.
      pane.paneId,
    ].join("\t");
    const preconditionFormat = [
      "#{pane_id}",
      "#{window_id}",
      `#{${SEMANTIC_PANE_OPTION}}`,
      semanticMatchPaneIdsFormat,
    ].join("\t");
    const selectCommand = `select-window -t ${pane.windowId} ; select-pane -t ${pane.paneId}`;
    const observations = await timed("tmux-selection-effect-proof", async () =>
      this.#io.runTmux([
        "display-message",
        "-p",
        "-t",
        pane.paneId,
        `${preconditionFormat}\t#{?pane_active,1,0}\t#{?window_active,1,0}`,
        ";",
        // Resolve once from an authoritative inventory, then keep the semantic
        // stamp and both native IDs as an exact in-server precondition. A stale
        // cache entry may observe, but it cannot mutate.
        "if-shell",
        "-F",
        "-t",
        pane.paneId,
        `#{==:${preconditionFormat},${tmuxFormatLiteral(precondition)}}`,
        selectCommand,
        "",
        ";",
        "display-message",
        "-p",
        "-t",
        pane.paneId,
        `${preconditionFormat}\t#{?pane_active,1,0}\t#{?window_active,1,0}`,
      ]),
    );
    const [before = "", observed = ""] = observations.split("\n");
    if (!before.startsWith(`${precondition}\t`)) {
      this.#paneIdentityCache.delete(sessionName);
      throw new WorkspaceMultiplexerError("mutation_unverified", {
        operationId: envelope.operationId,
        reason: "pane_identity_changed_before_select",
      });
    }
    const wasActive = before === `${precondition}\t1\t1`;
    if (observed !== `${precondition}\t1\t1`) {
      this.#paneIdentityCache.delete(sessionName);
      throw new WorkspaceMultiplexerError("mutation_unverified", {
        operationId: envelope.operationId,
        reason: "pane_not_active",
      });
    }
    return {
      ...envelope,
      verb: "workspace.pane.select",
      outcome: wasActive ? "unchanged" : "applied",
      semanticPaneId: intent.semanticPaneId,
    };
  }

  // -------------------------------------------------------------------------
  // send
  // -------------------------------------------------------------------------

  /**
   * Run one send or read on a pane. The native path completes the executor
   * directly; only the stock after-hook bridge needs commands with a mark.
   */
  async #runAuthored(command: {
    readonly operationId: string;
    readonly execution: AuthoredExecutionContext | undefined;
    readonly control: PaneOperationControl;
    readonly pane: MultiplexerPaneRow;
    readonly expectedKinds: AuthoredNativeCommandRequest["expectedKinds"];
    readonly commands: readonly (readonly string[])[];
    readonly stockCommands: readonly (readonly string[])[];
    /** What a failure can leave on the pane and in the server. */
    readonly sendMarker?: string;
    readonly buffer?: PaneCommand["buffer"];
  }): Promise<string> {
    const { operationId, execution, control, pane, buffer } = command;
    let marker = command.sendMarker ?? null;
    try {
      if (execution && pane.nativePaneBirthId && this.#io.runAuthoredNative) {
        marker = null;
        const result = await this.#io.runAuthoredNative({
          operationId,
          context: execution,
          targetPaneId: pane.paneId,
          targetBirthId: pane.nativePaneBirthId,
          commands: command.commands,
          expectedKinds: command.expectedKinds,
          ...(buffer ? { buffer } : {}),
          ...control,
        });
        // Null alone permits the stock path: nothing was dispatched.
        if (result !== null) return result.output;
        marker = command.sendMarker ?? null;
      }
      return await this.#io.paneTmux.run({
        paneId: pane.paneId,
        commands: command.stockCommands,
        ordered: true,
        types: command.sendMarker !== undefined,
        ...(buffer ? { buffer } : {}),
        ...control,
        output: { preserveTrailingNewlines: true },
      });
    } catch (error) {
      if (!(error instanceof PaneCommandRefused && error.reason === "not-authorized"))
        this.#cleanUp(pane.paneId, marker, buffer?.name ?? null);
      throw error;
    }
  }

  /**
   * Remove what a failed command may have left, without holding up the pane.
   * By now the pane can carry the mark of a next command: that one stays.
   */
  #cleanUp(paneId: string, marker: string | null, buffer: string | null): void {
    const commands: (readonly string[])[] = [];
    if (marker)
      commands.push([
        ...["if-shell", "-F", "-t", paneId, `#{==:#{${INTERNAL_SEND_OPERATION_OPTION}},${marker}}`],
        `set-option -pu -t ${paneId} ${INTERNAL_SEND_OPERATION_OPTION}`,
      ]);
    // Last, because it fails when the paste already removed the buffer.
    if (buffer) commands.push(["delete-buffer", "-b", buffer]);
    if (commands.length === 0) return;
    void this.#io.paneTmux
      .run({ paneId, commands, ordered: false, signal: this.#stopped.signal })
      .catch(() => {
        // The pane or the server may have gone with the failed command.
      });
  }

  /**
   * Deliver literal bytes to a semantically addressed pane. A successful tmux
   * command plus a post-send identity read-back proves that the resolved pane
   * survived the operation; terminal output remains the independent observation
   * lane and is intentionally not parsed for prompt content.
   *
   * Once tmux may have the text, every failure is `outcome_unknown`: the text
   * can have arrived, or still arrive until a later send or read of that pane.
   */
  async sendToPane(
    raw: WorkspaceMultiplexerMutationRequest,
    execution?: AuthoredExecutionContext,
    control: PaneOperationControl = {},
  ): Promise<WorkspaceMultiplexerMutationResult> {
    const request = this.#request(raw);
    const workspace = this.#workspace(request);
    const intent = request.intent;
    if (intent.verb !== "workspace.pane.send") throw new TypeError("Expected pane send");
    const { operationId } = request;
    const { sessionName } = workspace;
    const rows = await this.#listPanes(sessionName, control.signal);
    const pane = resolvePaneRow(rows, intent.semanticPaneId);
    const sourcePane = intent.sourceSemanticPaneId
      ? resolvePaneRow(rows, intent.sourceSemanticPaneId)
      : null;
    // `send-keys -l` treats a trailing carriage return as literal input rather
    // than the Enter key. For submitted text, paste the caller bytes from a
    // private one-shot tmux buffer, then mark and send exactly one Enter key.
    // tmux reads the buffer from its client's standard input: no quoting, no
    // limit of 16 KB, and the text isn't in the list of processes.
    // This preserves literal-data safety and gives the after-send hook exactly
    // one authoritative completion edge. Non-submitted input is one marked
    // literal send; of a long one, all but the last character is pasted first,
    // with `-r -S`: byte for byte, as `-l` does.
    const { pasted, typed } = paneSendParts(intent);
    const sendMarker = internalInteractionOperationMarker(this.#daemonInstanceId, operationId);
    const mark = ["set-option", "-p", "-t", pane.paneId, INTERNAL_SEND_OPERATION_OPTION];
    const buffer = { name: `tmux-ide-send-${operationId}`, text: pasted };
    const paste = ["paste-buffer", "-d", "-b", buffer.name, "-t", pane.paneId];
    const before = pasted ? [intent.submit ? paste : [...paste, "-r", "-S"]] : [];
    const keys = intent.submit
      ? ["send-keys", "-t", pane.paneId, "Enter"]
      : ["send-keys", "-t", pane.paneId, "-l", "--", typed];
    try {
      await this.#runAuthored({
        ...{ operationId, execution, control, pane, sendMarker },
        expectedKinds: paneSendKinds(intent),
        commands: [...before, keys],
        stockCommands: [...before, [...mark, sendMarker], keys],
        ...(pasted ? { buffer } : {}),
      });
    } catch (error) {
      if (!(error instanceof PaneCommandRefused))
        throw new WorkspaceMultiplexerError("outcome_unknown", { operationId }, error);
      if (error.reason === "not-authorized") throw error.cause;
      throw new WorkspaceMultiplexerError(
        "mutation_failed",
        { operationId, workspaceName: intent.workspaceName, reason: error.reason },
        error,
      );
    }

    try {
      const observed = resolvePaneRow(
        await this.#listPanes(sessionName, control.signal),
        intent.semanticPaneId,
      );
      if (!samePane(pane, observed)) throw new Error("The pane changed during the send");
    } catch (error) {
      throw new WorkspaceMultiplexerError(
        "outcome_unknown",
        { operationId, reason: "pane_identity_changed_during_send" },
        error,
      );
    }
    return WorkspaceMultiplexerMutationResultSchemaZ.parse({
      operationId,
      daemonInstanceId: this.#daemonInstanceId,
      workspaceName: intent.workspaceName,
      verb: "workspace.pane.send",
      outcome: "applied",
      sourceSemanticPaneId: sourcePane?.semanticPaneId ?? null,
      semanticPaneId: intent.semanticPaneId,
      origin: intent.origin,
      characterCount: Array.from(intent.text).length,
      byteCount: Buffer.byteLength(intent.text, "utf8"),
      submitted: intent.submit,
    });
  }

  // -------------------------------------------------------------------------
  // swap
  // -------------------------------------------------------------------------

  /** Exchange two semantic panes without exposing a tmux target to the caller. */
  async #swap(
    intent: Extract<WorkspaceMultiplexerIntent, { verb: "workspace.pane.swap" }>,
    sessionName: string,
    envelope: { operationId: string; daemonInstanceId: string; workspaceName: string },
    control: PaneOperationControl,
  ): Promise<WorkspaceMultiplexerMutationResult> {
    const rows = await this.#listPanes(sessionName, control.signal);
    const source = resolvePaneRow(rows, intent.sourceSemanticPaneId);
    const target = resolvePaneRow(rows, intent.targetSemanticPaneId);
    if (source.paneId === target.paneId) {
      return {
        ...envelope,
        verb: "workspace.pane.swap",
        outcome: "unchanged",
        sourceSemanticPaneId: intent.sourceSemanticPaneId,
        targetSemanticPaneId: intent.targetSemanticPaneId,
      };
    }
    if (source.windowId !== target.windowId) {
      throw new WorkspaceMultiplexerError("different_window_refused", {
        sourceSemanticPaneId: intent.sourceSemanticPaneId,
        targetSemanticPaneId: intent.targetSemanticPaneId,
      });
    }

    const place = "#{pane_id} #{window_id} #{pane_index}";
    const at = (pane: MultiplexerPaneRow, index: number) =>
      `${pane.paneId} ${pane.windowId} ${index}`;
    const targetNow = `#{P:#{?#{==:#{pane_id},${target.paneId}},#{pane_index} #{${SEMANTIC_PANE_OPTION}},}}`;
    const output = await this.#onPane(source, control, {
      require: [
        `#{==:#{window_id} #{pane_index},${source.windowId} ${source.paneIndex}}`,
        `#{==:${targetNow},${target.paneIndex} ${intent.targetSemanticPaneId}}`,
      ],
      commands: [
        ["swap-pane", "-s", source.paneId, "-t", target.paneId],
        readBack(envelope.operationId, source.paneId, place),
        readBack(envelope.operationId, target.paneId, place),
      ],
    });

    // Prove the two exact runtime panes exchanged positions. Their semantic
    // stamps follow their processes, while the indices are the layout slots a
    // direct-manipulation surface asked to exchange.
    const [sourceAfter, targetAfter] = taggedLines(output, envelope.operationId);
    if (
      sourceAfter !== at(source, target.paneIndex) ||
      targetAfter !== at(target, source.paneIndex)
    ) {
      throw new WorkspaceMultiplexerError("mutation_unverified", {
        operationId: envelope.operationId,
        reason: "pane_positions_not_swapped",
      });
    }
    return {
      ...envelope,
      verb: "workspace.pane.swap",
      outcome: "applied",
      sourceSemanticPaneId: intent.sourceSemanticPaneId,
      targetSemanticPaneId: intent.targetSemanticPaneId,
    };
  }

  // -------------------------------------------------------------------------
  // resize
  // -------------------------------------------------------------------------

  /** The pane's own size on one axis, in cells, read straight from tmux. */
  #paneCells(observed: string | number | undefined): number {
    const cells = Number(observed);
    if (!Number.isInteger(cells) || cells < 1) {
      throw new WorkspaceMultiplexerError("mutation_unverified", { reason: "pane_size_shape" });
    }
    return cells;
  }

  /**
   * Move one pane border.
   *
   * The result reports what tmux SETTLED ON rather than what was asked for. A
   * layout has a per-pane minimum and a fixed total, so tmux clamps constantly —
   * and a drag that hit a floor has to read as having stopped there. Reporting
   * the requested number instead would make the view disagree with the layout
   * frame that arrives a moment later, which is the class of divergence this
   * whole view exists to remove.
   */
  async #resize(
    intent: Extract<WorkspaceMultiplexerIntent, { verb: "workspace.pane.resize" }>,
    sessionName: string,
    envelope: { operationId: string; daemonInstanceId: string; workspaceName: string },
  ): Promise<WorkspaceMultiplexerMutationResult> {
    const target = await exactTargetAsync(async (args) => this.#io.runTmux(args), sessionName);
    const steps = this.#resizeSteps(intent, target, envelope);
    let next = steps.next();
    while (!next.done) next = steps.next(await this.#io.runTmux(next.value));
    return next.value;
  }

  *#resizeSteps(
    intent: Extract<WorkspaceMultiplexerIntent, { verb: "workspace.pane.resize" }>,
    sessionTarget: string,
    envelope: { operationId: string; daemonInstanceId: string; workspaceName: string },
  ): Generator<readonly string[], WorkspaceMultiplexerMutationResult, string> {
    const output = yield [
      "list-panes",
      "-s",
      "-t",
      sessionTarget,
      "-F",
      `${PANE_FIELDS}\t#{pane_width}\t#{pane_height}`,
    ];
    const rows = parseMultiplexerPaneRows(output);
    const pane = resolvePaneRow(rows, intent.semanticPaneId);
    if (pane.windowPaneCount < 2) {
      throw new WorkspaceMultiplexerError("single_pane_window", {
        semanticPaneId: intent.semanticPaneId,
      });
    }
    if (pane.windowZoomed) {
      // A zoomed pane fills its window; tmux has no border to move, and the size
      // it would report belongs to the zoom rather than to the layout.
      throw new WorkspaceMultiplexerError("zoomed_window_refused", {
        semanticPaneId: intent.semanticPaneId,
      });
    }
    const before = this.#paneCells(intent.axis === "cols" ? pane.width : pane.height);
    if (before === intent.cells) {
      return {
        ...envelope,
        verb: "workspace.pane.resize",
        outcome: "unchanged",
        semanticPaneId: intent.semanticPaneId,
        axis: intent.axis,
        cells: before,
      };
    }
    // Keep mutation and authoritative readback in one tmux command queue.
    // Avoid two extra synchronous client processes on every pointer update.
    const observed = yield [
      "resize-pane",
      "-t",
      pane.paneId,
      intent.axis === "cols" ? "-x" : "-y",
      String(intent.cells),
      ";",
      "display-message",
      "-p",
      "-t",
      pane.paneId,
      intent.axis === "cols" ? "#{pane_width}" : "#{pane_height}",
    ];
    const after = this.#paneCells(observed);
    return {
      ...envelope,
      verb: "workspace.pane.resize",
      outcome: after === before ? "unchanged" : "applied",
      semanticPaneId: intent.semanticPaneId,
      axis: intent.axis,
      cells: after,
    };
  }
}
