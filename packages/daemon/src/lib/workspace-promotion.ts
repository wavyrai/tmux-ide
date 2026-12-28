/**
 * Workspace promotion — make an ordinary live tmux session ATTACHABLE by
 * admitting it into the workspace registry through an explicit, owner-initiated
 * action.
 *
 * This is a SEPARATE admission path from the m32 config-free open
 * ({@link ./workspace-open.ts}), which stays byte-identical. The two differ in
 * three ways that matter:
 *  - open CREATES a fresh single-window "Terminal" session it fully controls;
 *    promotion STAMPS an existing, arbitrary-topology session in place.
 *  - open's admission proof asserts the blessed initial-Terminal-window shape;
 *    promotion drops that assertion — a promoted session may have any number of
 *    windows and multi-pane windows. Per-pane attachability (the single-pane
 *    window rule) is enforced later, at attach time, by the semantic pane
 *    catalog — never here.
 *  - promoted sessions carry a DISTINCT provenance marker
 *    ({@link SESSION_PROMOTED_MARKER_OPTION}), never the m32 open marker.
 *
 * Identity mutations are additive: a `@tmux_ide_pane_id` stamp does not change
 * how a pane behaves, `@ide_*` are display metadata, and the session options
 * only name the workspace. Promotion sets no option tmux itself acts on, so a
 * plain client of the session sees no difference (#548). `registry.add`
 * runs ONLY after stamping and verification succeed, so a retry (which never
 * overwrites a valid identity stamp) can safely complete an interrupted pass.
 */
import type { WorkspaceAdmissionSnapshot } from "@tmux-ide/contracts";

import { createHash } from "node:crypto";
import { realpath, stat } from "node:fs/promises";

import {
  WorkspacePromoteMutationRequestSchemaZ,
  WorkspacePromoteMutationResultSchemaZ,
  type Workspace,
  type WorkspacePromoteMutationRequest,
  type WorkspacePromoteMutationResult,
  type WorkspacePromotedResource,
} from "@tmux-ide/contracts";
import { classifyTmuxError, TmuxError } from "@tmux-ide/tmux-bridge";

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
import type { NativeTmuxServerIdentity } from "./tmux-server-generation-runner.ts";
import { resumeUpdaterArgv, watchForAppArgv } from "./chrome-updater-owner.ts";
import { analyzeTrustedSemanticPaneCatalog } from "../terminal/attachments/semantic-pane-catalog.ts";
import {
  ADOPTED_OPTION,
  boundedTmuxOutput,
  PANE_SCAN_FORMAT,
  PANE_VERIFY_FORMAT,
  parseScanPanes,
  parseSessionRecords,
  parseVerifyPanes,
  SEMANTIC_PANE_OPTION,
  SEMANTIC_WINDOW_OPTION,
  SESSION_FORMAT,
  SESSION_OPERATION_OPTION,
  SESSION_PROMOTED_MARKER_OPTION,
  SESSION_WORKSPACE_OPTION,
  WorkspacePromotionError,
  type ScanPane,
  type SessionRecord,
  type VerifyPane,
} from "./workspace-promotion-inventory.ts";
import { tmuxSettingBatches, type TmuxSetting } from "./tmux-setting-batches.ts";
import { fleetSessionIdForName } from "../command-center/resources/fleet-catalog.ts";
import {
  harnessForPane,
  isAgentPane,
  resolveAgentPresentation,
  type ApplicationShellPanePresentationFacts,
} from "../command-center/resources/application-shell.ts";

export {
  ADOPTED_OPTION,
  SEMANTIC_PANE_OPTION,
  SEMANTIC_WINDOW_OPTION,
  SESSION_FORMAT,
  parseSessionRecords,
  WorkspacePromotionError,
  type WorkspacePromotionErrorCode,
} from "./workspace-promotion-inventory.ts";

const MAX_OPERATIONS = 128;
const MAX_REPLAYABLE_FAILURES = 64;

/**
 * How often a promotion stamps and proves a session whose pane inventory
 * changed between the proof's two reads, before it refuses.
 */
export const PROMOTION_PROOF_ATTEMPTS = 3;

interface WorkspacePromotionRegistry {
  list(): Workspace[];
  add(input: AddWorkspaceInput): Workspace;
  isVolatile(name: string): boolean;
  persist(name: string): Workspace;
}

/**
 * Promotion io. `runTmux` and `canonicalProjectDir` may answer synchronously
 * (unit fixtures) or asynchronously (the daemon default): the authority awaits
 * both so the many tmux round-trips a multi-pane promotion performs never run
 * on the daemon event loop synchronously, which would stall every other
 * connected client for the whole promotion.
 */
export interface WorkspacePromotionIo {
  readonly runTmux: (
    args: readonly string[],
    options?: { readonly inventory?: boolean },
  ) => string | Promise<string>;
  readonly canonicalProjectDir: (path: string) => string | Promise<string>;
  readonly isMissingTmuxTarget: (error: unknown) => boolean;
  readonly isTmuxUnavailable: (error: unknown) => boolean;
  readonly now: () => number;
}

interface PromotionIdentity {
  readonly workspaceName: string;
  readonly sessionName: string;
}

interface SuccessfulOperation {
  readonly status: "success";
  readonly fingerprint: string;
  readonly result: WorkspacePromoteMutationResult;
  readonly workspaceName: string;
  readonly sessionName: string;
}

interface FailedOperation {
  readonly status: "error";
  readonly fingerprint: string;
  readonly error: WorkspacePromotionError;
}

type OperationRecord = SuccessfulOperation | FailedOperation;

function boundedAuthorityLimit(value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < 1 || value > MAX_OPERATIONS) {
    throw new TypeError(`authority limit must be an integer from 1 to ${MAX_OPERATIONS}`);
  }
  return value;
}

function safeBaseName(name: string): string {
  const value = name
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/gu, "-")
    .replace(/-+/gu, "-")
    .replace(/^[-_]+|[-_]+$/gu, "")
    .slice(0, 64);
  return value || "session";
}

/** Strip control/DEL, collapse whitespace, clamp — a clean `@ide_name` default. */
function sanitizeLabel(value: string, fallback: string): string {
  const stripped = Array.from(value, (character) => {
    const codePoint = character.codePointAt(0)!;
    return codePoint <= 31 || (codePoint >= 127 && codePoint <= 159) ? " " : character;
  }).join("");
  const normalized = stripped.replace(/\s+/gu, " ").trim().slice(0, 80);
  return normalized || fallback;
}

/**
 * Whether a session belongs in the visible fleet. Mirrors discovery's
 * `isVisibleFleetSession`: `_`-prefixed sessions are internal plumbing and
 * `zz-`-prefixed sessions are development scratch — neither is promotable.
 */
function isInternalSession(name: string): boolean {
  return name.startsWith("_") || name.startsWith("zz-");
}

const VALID_SEMANTIC_PANE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/u;
const RESERVED_DISCOVERED_PREFIX = "terminal.discovered.";

export function hasValidPaneStamp(value: string): boolean {
  return (
    value.length > 0 &&
    value.length <= 128 &&
    VALID_SEMANTIC_PANE_ID.test(value) &&
    !value.startsWith(RESERVED_DISCOVERED_PREFIX)
  );
}

/** Derive a stable, session-keyed workspace identity for a promoted session. */
function derivePromotionIdentity(sessionName: string): PromotionIdentity {
  const key = createHash("sha256")
    .update("tmux-ide.workspace.promote.v1\0", "utf8")
    .update(sessionName, "utf8")
    .digest("hex")
    .slice(0, 32);
  return Object.freeze({
    workspaceName: `${safeBaseName(sessionName)}-${key}`,
    sessionName,
  });
}

function resource(workspaceName: string): WorkspacePromotedResource {
  return { resourceVersion: 1, workspaceName };
}

function requestFingerprint(request: WorkspacePromoteMutationRequest): string {
  return JSON.stringify(request);
}

/**
 * The daemon's pinned async runner keeps every promotion round-trip off the
 * event loop; it surfaces raw child-process failures, so classify them here
 * into the shared `TmuxError` codes the io predicates below inspect.
 */
function classifiedAsyncRunner(
  tmuxAuthority: WorkspacePaneTmuxAuthority | undefined,
): WorkspacePromotionIo["runTmux"] {
  const run = createPinnedWorkspaceTmuxAsyncRunner(
    tmuxAuthority ?? resolveWorkspacePaneTmuxAuthority(),
  );
  return (args, options) =>
    run(args, undefined, options).catch((error: unknown) => {
      throw error instanceof TmuxError ? error : classifyTmuxError(error);
    });
}

export interface WorkspacePromotionServer {
  readonly identity: NativeTmuxServerIdentity | undefined;
  readonly runTmux: WorkspacePromotionIo["runTmux"];
}

const DEFAULT_IO: Omit<WorkspacePromotionIo, "runTmux"> = {
  canonicalProjectDir: async (path) => {
    const canonical = await realpath(path);
    if (!(await stat(canonical)).isDirectory()) {
      throw new Error("project root is not a directory");
    }
    return canonical;
  },
  isMissingTmuxTarget: (error) => error instanceof TmuxError && error.code === "SESSION_NOT_FOUND",
  isTmuxUnavailable: (error) => error instanceof TmuxError && error.code === "TMUX_UNAVAILABLE",
  now: () => Date.now(),
};

/**
 * Owner-capability-gated admission that turns an ordinary live tmux session into a
 * registry workspace. Idempotent and serialized exactly like
 * {@link ../lib/workspace-open.ts}'s authority — a repeated operation id replays,
 * and an already-registered session resolves to a `replayed` outcome.
 *
 * Completed receipts are a FIFO replay window, independent of queued/in-flight
 * admission: the latest 128 successes and 64 failures are retained by default.
 * Exact-ID retries and fingerprint conflicts are guaranteed within that window;
 * replay does not extend retention. After eviction an ID is evaluated as a new
 * request against current session/registry truth, including pane-stamp repair.
 * Callers must use a fresh ID for new intent, even outside the replay window.
 */
export class WorkspacePromotionAuthority {
  readonly #daemonInstanceId: string;
  readonly #registry: WorkspacePromotionRegistry;
  readonly #io: Omit<WorkspacePromotionIo, "runTmux">;
  readonly #currentServer: () => WorkspacePromotionServer;
  /** Of the operation that runs now: operations run one at a time. */
  #server: WorkspacePromotionServer;
  readonly #knownSession: SessionRecord | null;
  readonly #completedOperations = new Map<string, SuccessfulOperation>();
  readonly #failures = new Map<string, FailedOperation>();
  readonly #maxReplayOperations: number;
  readonly #maxPendingOperations: number;
  #tail: Promise<void> = Promise.resolve();
  #pendingOperations = 0;
  #disposed = false;
  #disposePromise: Promise<void> | null = null;

  constructor(options: {
    daemonInstanceId: string;
    registry?: WorkspacePromotionRegistry;
    io?: Partial<WorkspacePromotionIo>;
    /** Retained successful receipts, not lifetime or in-flight admission capacity. */
    maxOperations?: number;
    maxPendingOperations?: number;
    tmuxAuthority?: WorkspacePaneTmuxAuthority;
    /** The tmux server to promote on, asked once for each operation. Without it, always `runTmux`. */
    server?: () => WorkspacePromotionServer;
    /** The one session this authority promotes, just read by a caller that guards its identity. */
    knownSession?: SessionRecord;
  }) {
    this.#knownSession = options.knownSession ?? null;
    this.#daemonInstanceId = options.daemonInstanceId;
    this.#registry = options.registry ?? getDefaultWorkspaceRegistry();
    this.#io = { ...DEFAULT_IO, ...options.io };
    const only: WorkspacePromotionServer = {
      identity: undefined,
      runTmux: options.io?.runTmux ?? classifiedAsyncRunner(options.tmuxAuthority),
    };
    this.#currentServer = options.server ?? (() => only);
    this.#server = this.#currentServer();
    this.#maxReplayOperations = boundedAuthorityLimit(options.maxOperations, MAX_OPERATIONS);
    this.#maxPendingOperations = boundedAuthorityLimit(
      options.maxPendingOperations,
      MAX_OPERATIONS,
    );
  }

  promote(raw: WorkspacePromoteMutationRequest): Promise<WorkspacePromoteMutationResult> {
    if (this.#disposed) return Promise.reject(this.#disposedError());
    if (this.#pendingOperations >= this.#maxPendingOperations) {
      return Promise.reject(
        new WorkspacePromotionError("operation_capacity", { reason: "admission_queue_full" }),
      );
    }
    this.#pendingOperations += 1;
    const run = this.#tail.then(
      () => this.#promote(raw),
      () => this.#promote(raw),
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
      retained: this.#completedOperations.size,
      retentionLimit: this.#maxReplayOperations,
      retentionMayBlock: false,
    });
  }

  dispose(): Promise<void> {
    this.#disposed = true;
    this.#disposePromise ??= this.#tail.then(() => {
      this.#completedOperations.clear();
      this.#failures.clear();
    });
    return this.#disposePromise;
  }

  async #promote(raw: WorkspacePromoteMutationRequest): Promise<WorkspacePromoteMutationResult> {
    this.#assertActive();
    const request = WorkspacePromoteMutationRequestSchemaZ.parse(raw);
    if (request.expectedDaemonInstanceId !== this.#daemonInstanceId) {
      throw new WorkspacePromotionError("daemon_instance_mismatch", {
        operationId: request.operationId,
      });
    }
    this.#useCurrentServer();
    const fingerprint = requestFingerprint(request);
    const existing =
      this.#completedOperations.get(request.operationId) ?? this.#failures.get(request.operationId);
    if (existing) return this.#replay(existing, request, fingerprint);

    try {
      const session = await this.#resolveSession(request.intent.sessionId);

      // Already a durable registry workspace — including an app-created (m32) session —
      // is idempotent, not an error. It is NOT automatically attachable though:
      // the registry entry is keyed by session NAME and outlives the tmux
      // server, so a session re-created under a registered name carries none of
      // the pane-local stamps (tmux options die with the panes that held them).
      // Such a workspace resolves every pane to `missing-semantic-stamp`, and
      // promotion is the app's only repair verb — so reconcile the stamps here
      // before resolving to a `replayed` outcome. Stamping is additive and never
      // overwrites a valid stamp, so a healthy session is untouched.
      const alreadyRegistered = this.#registeredSession(session.sessionName);
      if (alreadyRegistered && !this.#registry.isVolatile(alreadyRegistered.name)) {
        const registeredIdentity: PromotionIdentity = {
          workspaceName: alreadyRegistered.name,
          sessionName: session.sessionName,
        };
        const { stamped } = await this.#stampPaneInventory(request, session, registeredIdentity);
        this.#assertActive(request.operationId);
        await this.#verifyPromotedInventory(session.sessionId, registeredIdentity, stamped);
        await this.#publishFleetEnrollment(request, session, registeredIdentity);
        return this.#succeed(request, fingerprint, alreadyRegistered.name, session.sessionName, {
          replayed: true,
        });
      }

      // Live discovery is not promotion intent. Keep its published identity,
      // but stamp and durably admit it only after this explicit promotion.
      const identity = alreadyRegistered
        ? { workspaceName: alreadyRegistered.name, sessionName: session.sessionName }
        : derivePromotionIdentity(session.sessionName);
      this.#assertConflictFreeIdentity(identity);

      // Another tmux client may split or close a pane while the session is
      // being proved (an agent does it all day). The proof then cannot hold:
      // stamp what is there now and prove again, a bounded number of times.
      let canonicalRoot!: string;
      for (let attempt = 1; ; attempt += 1) {
        const stamp = await this.#stampSession(request, session, identity);
        canonicalRoot = stamp.canonicalRoot;
        this.#assertActive(request.operationId);
        try {
          await this.#verifyPromotedInventory(session.sessionId, identity, stamp.stamped);
          break;
        } catch (error) {
          if (
            attempt >= PROMOTION_PROOF_ATTEMPTS ||
            !(error instanceof WorkspacePromotionError) ||
            error.context.reason !== "inventory_changed_during_proof"
          )
            throw error;
          this.#assertActive(request.operationId);
        }
      }
      await this.#publishFleetEnrollment(request, session, identity);

      // Catalog discovery can admit this session while the native stamping
      // and verification awaits run. Reuse that exact registry identity instead
      // of publishing a second name for the same session at the commit point.
      const discovered = this.#registeredSession(session.sessionName);
      if (discovered) {
        if (discovered.name !== identity.workspaceName) {
          try {
            await this.#server.runTmux([
              "set-option",
              "-t",
              session.sessionId,
              SESSION_WORKSPACE_OPTION,
              discovered.name,
            ]);
          } catch (error) {
            throw new WorkspacePromotionError(
              "stamp_failed",
              {
                operationId: request.operationId,
                workspaceName: discovered.name,
              },
              error,
            );
          }
        }
        this.#assertActive(request.operationId);
        if (this.#registeredSession(session.sessionName)?.name !== discovered.name) {
          throw new WorkspacePromotionError("workspace_conflict", {
            operationId: request.operationId,
            workspaceName: discovered.name,
          });
        }
        const wasVolatile = this.#registry.isVolatile(discovered.name);
        this.#registry.persist(discovered.name);
        return this.#succeed(request, fingerprint, discovered.name, session.sessionName, {
          replayed: !wasVolatile,
        });
      }
      let registered: Workspace;
      try {
        registered = this.#registry.add({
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
          const raced = this.#registry
            .list()
            .find((workspace) => workspace.name === identity.workspaceName);
          if (raced && raced.sessionName === identity.sessionName) {
            return this.#succeed(request, fingerprint, raced.name, identity.sessionName, {
              replayed: true,
            });
          }
          throw new WorkspacePromotionError("workspace_conflict", {
            operationId: request.operationId,
            workspaceName: identity.workspaceName,
          });
        }
        throw error;
      }

      return this.#succeed(request, fingerprint, registered.name, identity.sessionName, {
        replayed: false,
      });
    } catch (error) {
      return this.#rememberFailure(request, fingerprint, this.#mapFailure(error, request));
    }
  }

  /** What was done on another server says nothing about a session on this one. */
  #useCurrentServer(): void {
    const { identity: before } = this.#server;
    this.#server = this.#currentServer();
    const { identity: now } = this.#server;
    if (before?.pid === now?.pid && before?.startTime === now?.startTime) return;
    this.#completedOperations.clear();
    this.#failures.clear();
  }

  async #resolveSession(sessionId: string): Promise<SessionRecord> {
    const records = this.#knownSession ? [this.#knownSession] : await this.#listSessions();
    const matches = records.filter(
      (record) => fleetSessionIdForName(record.sessionName) === sessionId,
    );
    if (matches.length !== 1) {
      throw new WorkspacePromotionError("session_not_found", { sessionId });
    }
    const match = matches[0]!;
    if (isInternalSession(match.sessionName)) {
      throw new WorkspacePromotionError("session_internal", { sessionId });
    }
    return match;
  }

  async #listSessions(): Promise<SessionRecord[]> {
    try {
      return parseSessionRecords(
        await this.#server.runTmux(["list-sessions", "-F", SESSION_FORMAT], { inventory: true }),
      );
    } catch (error) {
      if (this.#io.isTmuxUnavailable(error)) return [];
      throw error;
    }
  }

  #registeredSession(sessionName: string): Workspace | undefined {
    const candidates = this.#registry
      .list()
      .filter((workspace) => workspace.sessionName === sessionName);
    if (candidates.length > 1) {
      throw new WorkspacePromotionError("workspace_conflict", { sessionName });
    }
    return candidates[0];
  }

  #assertConflictFreeIdentity(identity: PromotionIdentity): void {
    for (const workspace of this.#registry.list()) {
      if (
        workspace.name === identity.workspaceName &&
        workspace.sessionName !== identity.sessionName
      ) {
        throw new WorkspacePromotionError("workspace_conflict", {
          workspaceName: identity.workspaceName,
        });
      }
    }
  }

  /**
   * Publish fleet enrollment only after the complete terminal inventory has
   * passed promotion verification. A pre-existing enrollment is byte-identical;
   * a newly published marker makes the soon-to-be registered workspace visible
   * to the shared FleetCatalog in the same mutation transaction.
   */
  async #publishFleetEnrollment(
    request: WorkspacePromoteMutationRequest,
    session: SessionRecord,
    identity: PromotionIdentity,
  ): Promise<void> {
    if (session.adopted) {
      // Adopted from a terminal, perhaps, and perhaps being unadopted by now.
      try {
        await this.#server.runTmux([
          ...watchForAppArgv(session.sessionId),
          ";",
          ...resumeUpdaterArgv(),
        ]);
      } catch {
        // It opens all the same.
      }
      return;
    }
    const enroll = ["set-option", "-t", session.sessionId, ADOPTED_OPTION, "1"];
    try {
      await this.#server.runTmux([...enroll, ";", ...resumeUpdaterArgv()]);
      return;
    } catch {
      // Perhaps only the updater: the session opens without it all the same.
    }
    try {
      await this.#server.runTmux(enroll);
    } catch (error) {
      throw new WorkspacePromotionError(
        "stamp_failed",
        { operationId: request.operationId, workspaceName: identity.workspaceName },
        error,
      );
    }
  }

  /**
   * Stamp the session in place — additive, never overwriting a valid pane stamp
   * — and return the canonical project dir captured from its active pane, with
   * the inventory as it stood right after the last stamp. Every `set-option`
   * failure maps to `stamp_failed`; the caller has not yet touched the
   * registry, so a failure here leaves the session harmless.
   */
  async #stampSession(
    request: WorkspacePromoteMutationRequest,
    session: SessionRecord,
    identity: PromotionIdentity,
  ): Promise<{ readonly canonicalRoot: string; readonly stamped: string }> {
    const { scanned, stamped } = await this.#stampPaneInventory(request, session, identity, [
      [SESSION_OPERATION_OPTION, request.operationId],
      [SESSION_WORKSPACE_OPTION, identity.workspaceName],
      [SESSION_PROMOTED_MARKER_OPTION, "1"],
    ]);
    return { canonicalRoot: await this.#resolveProjectDir(session, scanned), stamped };
  }

  /**
   * Stamp every pane and window of the session — additive, never overwriting a
   * valid pane stamp — and return the scanned inventory, with the proof's first
   * read taken by the last stamping command. `sessionOptions` go last; an
   * already-registered session passes none, as it may be an m32-open workspace
   * whose provenance must never acquire the promotion marker.
   */
  async #stampPaneInventory(
    request: WorkspacePromoteMutationRequest,
    session: SessionRecord,
    identity: PromotionIdentity,
    sessionOptions: readonly (readonly [option: string, value: string])[] = [],
  ): Promise<{ readonly scanned: readonly ScanPane[]; readonly stamped: string }> {
    let scanned: ScanPane[];
    try {
      scanned = parseScanPanes(
        await this.#server.runTmux(
          ["list-panes", "-s", "-t", session.sessionId, "-F", PANE_SCAN_FORMAT],
          { inventory: true },
        ),
      );
    } catch (error) {
      if (error instanceof WorkspacePromotionError) throw error;
      if (this.#io.isMissingTmuxTarget(error)) {
        throw new WorkspacePromotionError("promotion_verification_failed", {
          reason: "session_vanished_before_stamp",
        });
      }
      throw error;
    }
    if (scanned.length === 0 || scanned.some((pane) => pane.sessionId !== session.sessionId)) {
      throw new WorkspacePromotionError("promotion_verification_failed", {
        reason: "empty_or_foreign_pane_inventory",
      });
    }

    // list-panes -s repeats each backing pane once per window link. Stamp the
    // backing only once, and reject contradictory observations before writes.
    const uniqueScan = new Map<string, ScanPane>();
    for (const pane of scanned) {
      const previous = uniqueScan.get(pane.paneId);
      if (previous && JSON.stringify(previous) !== JSON.stringify(pane)) {
        throw new WorkspacePromotionError("promotion_verification_failed", {
          reason: "inconsistent_tmux_topology",
        });
      }
      uniqueScan.set(pane.paneId, pane);
    }
    scanned = [...uniqueScan.values()];
    const nowSec = Math.floor(this.#io.now() / 1000);
    const reconciledWindows = new Set<string>();
    const groups: TmuxSetting[][] = [];
    for (const pane of scanned) {
      if (!hasValidPaneStamp(pane.semanticPaneId)) {
        const setting = { scope: "pane" as const, target: pane.paneId };
        const value = `pane.promoted.${digest(`${session.sessionName}\0${pane.paneId}`)}`;
        const group: TmuxSetting[] = [{ ...setting, option: SEMANTIC_PANE_OPTION, value }];
        // Additive: only fill an empty `@ide_*`, never clobber existing intent.
        for (const [option, value] of this.#ideDefaults(pane, nowSec))
          if (value !== null) group.push({ ...setting, option, value });
        groups.push(group);
      }
      if (reconciledWindows.has(pane.windowId)) continue;
      reconciledWindows.add(pane.windowId);
      if (pane.semanticWindowId.length === 0) {
        const value = `window.promoted.${digest(`${session.sessionName}\0${pane.windowId}`)}`;
        groups.push([
          { scope: "window", target: pane.windowId, option: SEMANTIC_WINDOW_OPTION, value },
        ]);
      }
    }
    groups.push(
      sessionOptions.map(([option, value]) => ({
        scope: "session" as const,
        target: session.sessionId,
        option,
        value,
      })),
    );
    let stamped = "";
    try {
      for (const command of tmuxSettingBatches(groups, verifyInventoryArgs(session.sessionId)))
        stamped = await this.#server.runTmux(command, { inventory: true });
    } catch (error) {
      throw new WorkspacePromotionError(
        "stamp_failed",
        { operationId: request.operationId, workspaceName: identity.workspaceName },
        error,
      );
    }

    return { scanned, stamped };
  }

  /**
   * Resolve a durable project root for the workspace registry. Real fleets
   * routinely contain panes whose cwd is a DELETED directory (a pruned git
   * worktree, a removed checkout) — a dead pane cwd must never block promotion.
   * Resolution walks a bounded candidate list, taking the first that realpaths
   * to a live directory:
   *   (a) the tmux `session_path` (stable, session-level, survives pane churn);
   *   (b) then the active pane's cwd, then the remaining panes in scan order;
   *   (c) only when NOTHING resolves does promotion fail.
   */
  async #resolveProjectDir(session: SessionRecord, scanned: readonly ScanPane[]): Promise<string> {
    const active = scanned.find((pane) => pane.active);
    const candidates = [
      session.sessionPath,
      active?.currentPath ?? "",
      ...scanned.filter((pane) => pane !== active).map((pane) => pane.currentPath),
    ];
    for (const candidate of candidates) {
      if (candidate.length === 0) continue;
      try {
        return await this.#io.canonicalProjectDir(candidate);
      } catch {
        // A dead or non-directory cwd (a pruned worktree) is expected; try the
        // next candidate rather than failing the whole promotion.
      }
    }
    throw new WorkspacePromotionError("promotion_verification_failed", {
      reason: "project_directory_unavailable",
    });
  }

  #ideDefaults(pane: ScanPane, nowSec: number): ReadonlyArray<readonly [string, string | null]> {
    const facts: ApplicationShellPanePresentationFacts = {
      semanticPaneId: null,
      index: 0,
      title: "",
      currentCommand: pane.currentCommand,
      active: pane.active,
      role: pane.ideRole === "" ? null : pane.ideRole,
      name: pane.ideName === "" ? null : pane.ideName,
      type: pane.ideType === "" ? null : pane.ideType,
      agentStateRaw: pane.agentStateRaw === "" ? null : pane.agentStateRaw,
      agentStatusTextRaw: pane.agentStatusTextRaw === "" ? null : pane.agentStatusTextRaw,
      agentDisplayNameRaw: pane.agentDisplayNameRaw === "" ? null : pane.agentDisplayNameRaw,
      // Authority-only: promotion never scrapes. `null` keeps presentation on
      // the ground-truth path without a capture round-trip.
      agentScrapeState: null,
    };
    const isAgent = isAgentPane(facts);
    const type = isAgent ? "agent" : "shell";
    const role = isAgent ? "agent" : "shell";
    let name: string;
    if (isAgent) {
      const presentation = resolveAgentPresentation(facts, nowSec);
      const detected = presentation.displayName ?? pane.currentCommand;
      name = sanitizeLabel(detected, harnessForPane(facts));
    } else {
      name = "Terminal";
    }
    return [
      ["@ide_type", pane.ideType === "" ? type : null],
      ["@ide_role", pane.ideRole === "" ? role : null],
      ["@ide_name", pane.ideName === "" ? name : null],
    ];
  }

  /**
   * Promotion-mode admission. Runs the SAME catalog-integrity and topology
   * checks m32 uses (no missing/duplicate/invalid stamps, inventory unchanged
   * since `stamped`, consistent per-window shape) but WITHOUT the m32
   * initial-Terminal-window assertion — a promoted session may have any number
   * of windows and multi-pane windows.
   */
  async #verifyPromotedInventory(
    sessionId: string,
    identity: PromotionIdentity,
    stamped: string,
  ): Promise<void> {
    let panes: VerifyPane[];
    try {
      const before = boundedTmuxOutput(stamped);
      const after = boundedTmuxOutput(
        await this.#server.runTmux(verifyInventoryArgs(sessionId), { inventory: true }),
      );
      if (before !== after) {
        throw new WorkspacePromotionError("promotion_verification_failed", {
          reason: "inventory_changed_during_proof",
        });
      }
      panes = parseVerifyPanes(after);
    } catch (error) {
      if (error instanceof WorkspacePromotionError) throw error;
      if (this.#io.isMissingTmuxTarget(error)) {
        throw new WorkspacePromotionError("promotion_verification_failed", {
          reason: "session_vanished_during_proof",
        });
      }
      throw error;
    }

    if (panes.length === 0 || panes.some((pane) => pane.sessionId !== sessionId)) {
      throw new WorkspacePromotionError("promotion_verification_failed", {
        reason: "empty_or_foreign_pane_inventory",
      });
    }
    if (panes.some((pane) => pane.semanticWindowId.length === 0)) {
      throw new WorkspacePromotionError("promotion_verification_failed", {
        reason: "missing_window_stamp",
      });
    }

    // Validate links independently from their shared backing. Repeated native
    // panes are legal only across distinct links with identical backing facts.
    const links = new Map<number, VerifyPane[]>();
    const backingPanes = new Map<string, Omit<VerifyPane, "windowIndex">>();
    const semanticWindows = new Map<string, string>();
    for (const pane of panes) {
      const { windowIndex, ...backing } = pane;
      const previous = backingPanes.get(pane.paneId);
      const semanticOwner = semanticWindows.get(pane.semanticWindowId);
      const rows = links.get(windowIndex) ?? [];
      if (
        (previous && JSON.stringify(previous) !== JSON.stringify(backing)) ||
        (semanticOwner && semanticOwner !== pane.windowId) ||
        rows.some((row) => row.paneId === pane.paneId || row.windowId !== pane.windowId)
      ) {
        throw new WorkspacePromotionError("promotion_verification_failed", {
          reason: "inconsistent_tmux_topology",
        });
      }
      backingPanes.set(pane.paneId, backing);
      semanticWindows.set(pane.semanticWindowId, pane.windowId);
      rows.push(pane);
      links.set(windowIndex, rows);
    }
    const catalog = analyzeTrustedSemanticPaneCatalog(
      [...backingPanes.values()].map((pane) => ({
        workspaceName: identity.workspaceName,
        semanticPaneId: pane.semanticPaneId === "" ? null : pane.semanticPaneId,
        sessionId: pane.sessionId,
        windowId: pane.windowId,
        runtimePaneId: pane.paneId,
        windowPaneCount: pane.windowPaneCount,
        sessionWindowCount: pane.sessionWindowCount,
      })),
    );
    if (
      catalog.invalidRuntimeProof ||
      catalog.missingSemanticStamp ||
      catalog.duplicateSemanticStamp ||
      catalog.duplicateRuntimePaneBinding
    ) {
      throw new WorkspacePromotionError("promotion_verification_failed", {
        reason: "semantic_pane_catalog_rejected_inventory",
      });
    }

    const backings = new Map<string, Omit<VerifyPane, "windowIndex">[]>();
    for (const pane of backingPanes.values()) {
      const rows = backings.get(pane.windowId) ?? [];
      rows.push(pane);
      backings.set(pane.windowId, rows);
    }
    const sessionWindowCount = panes[0]!.sessionWindowCount;
    if (
      links.size !== sessionWindowCount ||
      panes.some((pane) => pane.sessionWindowCount !== sessionWindowCount) ||
      [...links.values(), ...backings.values()].some(
        (rows) =>
          rows.length !== rows[0]!.windowPaneCount ||
          rows.some(
            (row) =>
              row.windowPaneCount !== rows.length ||
              row.windowName !== rows[0]!.windowName ||
              row.semanticWindowId !== rows[0]!.semanticWindowId,
          ),
      )
    ) {
      throw new WorkspacePromotionError("promotion_verification_failed", {
        reason: "inconsistent_tmux_topology",
      });
    }
  }

  #succeed(
    request: WorkspacePromoteMutationRequest,
    fingerprint: string,
    workspaceName: string,
    sessionName: string,
    options: { readonly replayed: boolean },
  ): WorkspacePromoteMutationResult {
    const result = WorkspacePromoteMutationResultSchemaZ.parse({
      operationId: request.operationId,
      daemonInstanceId: this.#daemonInstanceId,
      outcome: options.replayed ? "replayed" : "promoted",
      resource: resource(workspaceName),
    });
    // These are completed receipts, not live workspace ownership. Retiring one
    // must never remove a workspace or prevent a fresh reconciliation request.
    if (this.#completedOperations.size >= this.#maxReplayOperations) {
      const oldest = this.#completedOperations.keys().next().value;
      if (oldest !== undefined) this.#completedOperations.delete(oldest);
    }
    this.#completedOperations.set(request.operationId, {
      status: "success",
      fingerprint,
      result,
      workspaceName,
      sessionName,
    });
    return result;
  }

  #replay(
    existing: OperationRecord,
    request: WorkspacePromoteMutationRequest,
    fingerprint: string,
  ): WorkspacePromoteMutationResult {
    if (existing.fingerprint !== fingerprint) {
      throw new WorkspacePromotionError("operation_conflict", { operationId: request.operationId });
    }
    if (existing.status === "error") throw existing.error;
    const stillRegistered = this.#registry
      .list()
      .some(
        (workspace) =>
          workspace.name === existing.workspaceName &&
          workspace.sessionName === existing.sessionName,
      );
    if (!stillRegistered) {
      throw new WorkspacePromotionError("promotion_verification_failed", {
        operationId: request.operationId,
        reason: "registry_mapping_missing",
      });
    }
    return WorkspacePromoteMutationResultSchemaZ.parse({
      ...existing.result,
      outcome: "replayed",
    });
  }

  #rememberFailure(
    request: WorkspacePromoteMutationRequest,
    fingerprint: string,
    error: WorkspacePromotionError,
  ): never {
    if (this.#failures.size >= MAX_REPLAYABLE_FAILURES) {
      const oldest = this.#failures.keys().next().value as string | undefined;
      if (oldest) this.#failures.delete(oldest);
    }
    this.#failures.set(request.operationId, { status: "error", fingerprint, error });
    throw error;
  }

  #mapFailure(error: unknown, request: WorkspacePromoteMutationRequest): WorkspacePromotionError {
    if (error instanceof WorkspacePromotionError) return error;
    return new WorkspacePromotionError(
      "promotion_verification_failed",
      { operationId: request.operationId, reason: "unexpected_failure" },
      error,
    );
  }

  #assertActive(operationId?: string): void {
    if (this.#disposed) throw this.#disposedError(operationId);
  }

  #disposedError(operationId?: string): WorkspacePromotionError {
    return new WorkspacePromotionError("promotion_verification_failed", {
      ...(operationId ? { operationId } : {}),
      reason: "authority_disposed",
    });
  }
}

function verifyInventoryArgs(sessionId: string): readonly string[] {
  return ["list-panes", "-s", "-t", sessionId, "-F", PANE_VERIFY_FORMAT];
}

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 20);
}

export type WorkspacePromotionBackend = Pick<WorkspacePromotionAuthority, "promote">;
