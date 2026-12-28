import { noInputRefusal } from "../../lib/pane-no-input.ts";
import { paneSendKinds } from "../../lib/pane-send-text.ts";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  isOwnedNativePlanCompletion,
  type OwnedNativePlanCompletion,
} from "../../lib/owned-native-interaction-bindings.ts";
import {
  InteractionReceiptSchemaZ,
  SessionRuntimeSemanticIntentSchemaZ,
  type AuthoredInteractionOrigin,
  type InteractionReceipt,
  type InteractionPaneEndpoint,
  type SessionRuntimeSemanticIntent,
  type SessionRuntimePaneReadResult,
  type WorkspaceMultiplexerMutationResult,
} from "@tmux-ide/contracts";
import { z } from "zod";
import {
  authoredInteractionEvidence,
  type CapturedInteractionContext,
} from "./interaction-evidence-facts.ts";
import {
  sessionRuntimeInteractionFacts,
  sessionRuntimeIntentNeedsTmuxObservation,
  sessionRuntimeObservedProof,
} from "./interaction-receipt-facts.ts";
import {
  SYSTEM_SESSION_RUNTIME_SCHEDULER,
  type SessionRuntimeScheduler,
  type SessionRuntimeTimer,
} from "./runtime-scheduler.ts";
import {
  DISABLED_SESSION_RUNTIME_OBSERVABILITY,
  type SessionRuntimeObservability,
  type SessionRuntimeTraceAuthority,
  type SessionRuntimeTraceContext,
} from "./runtime-observability.ts";
import {
  semanticMutationResourceChanges,
  type SemanticMutationResourceChange,
} from "./semantic-mutation-resource-changes.ts";

export type SessionRuntimeIntentResult =
  | WorkspaceMultiplexerMutationResult
  | SessionRuntimePaneReadResult
  | void;
export type ExecutableSessionRuntimeIntent = SessionRuntimeSemanticIntent;

export interface SessionRuntimeTmuxObservation {
  readonly operationId: string;
  readonly workspaceName: string;
  readonly semanticPaneId: string;
  readonly operationKind: "workspace.pane.send" | "workspace.pane.read";
}

export interface SessionRuntimeInteractionContext {
  readonly destination: Extract<InteractionPaneEndpoint, { kind: "pane" }>;
  readonly source: {
    readonly endpoint: Extract<InteractionPaneEndpoint, { kind: "pane" }>;
    readonly bindingId: string;
  } | null;
}
export interface SessionRuntimeAutomationAuthority extends SessionRuntimeInteractionContext {
  readonly origin: "cli" | "sdk" | "mcp";
  readonly authorizeBeforeEffect: () => void;
}

export interface SessionRuntimeSubmissionAuthority {
  readonly interactionContext?: SessionRuntimeInteractionContext;
  readonly authenticatedSourceBinding?: SessionRuntimeInteractionContext["source"];
  /** Trusted submitting surface, established outside caller-authored intent JSON. */
  readonly origin: AuthoredInteractionOrigin;
  readonly authenticatedSourceSemanticPaneId?: string | null;
  readonly authorizeBeforeEffect?: () => void;
}

export type SessionRuntimeReceiptInput = Omit<InteractionReceipt, "type" | "sequence">;

/** Internal execution authority; never accepted from intent JSON. */
export interface AuthoredExecutionContext {
  readonly executionId: string;
  readonly authoredReceiptAdmissionSequence: number;
  readonly interactionContext: CapturedInteractionContext;
  readonly origin: AuthoredInteractionOrigin;
}

export interface SessionSemanticMutationExecutorOptions {
  readonly captureInteractionContext?: (
    intent: SessionRuntimeSemanticIntent,
  ) => CapturedInteractionContext;
  readonly validateInteractionContext?: (context: CapturedInteractionContext) => void;
  readonly resolveSession: (workspaceName: string) => string | null;
  readonly execute: (
    operationId: string,
    intent: ExecutableSessionRuntimeIntent,
    timing?: Readonly<{
      nowMicros(): number;
      record(operation: string, startedAtMicros: number, endedAtMicros: number): void;
    }>,
    execution?: AuthoredExecutionContext,
    /** Revalidate immediately before dispatch after any asynchronous preparation. */
    authorizeBeforeEffect?: () => void,
    /** Aborted when this daemon stops and does not wait for tmux any longer. */
    signal?: AbortSignal,
  ) => SessionRuntimeIntentResult | Promise<SessionRuntimeIntentResult>;
  /** Publishes through the daemon's existing replayable interaction journal. */
  readonly publishReceipt: (receipt: SessionRuntimeReceiptInput) => InteractionReceipt;
  /** Publishes the same replayable invalidation contract as HTTP semantic actions. */
  readonly publishResourceChange?: (change: SemanticMutationResourceChange) => void;
  readonly observationTimeoutMs?: number;
  readonly now?: () => Date;
  readonly scheduler?: SessionRuntimeScheduler;
  readonly observability?: SessionRuntimeObservability;
  readonly traceAuthority?: SessionRuntimeTraceAuthority;
}

export interface SessionSemanticMutationMetrics {
  readonly accepted: number;
  readonly observed: number;
  readonly rejected: number;
  readonly timedOut: number;
  readonly pendingObservations: number;
  readonly activeSessionLanes: number;
  readonly ledgerEntries: number;
}

/**
 * - `rejected`: tmux did not carry it out.
 * - `timed-out`: a read was carried out, but tmux never reported it.
 * - `busy`: refused before anything was done, not even a receipt.
 * - `unknown`: a send that may have arrived, or may still arrive.
 */
export type SessionRuntimeIntentOutcome = "rejected" | "timed-out" | "busy" | "unknown";

export class SessionRuntimeIntentError extends Error {
  constructor(
    readonly outcome: SessionRuntimeIntentOutcome,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "SessionRuntimeIntentError";
  }
}

interface PendingObservation {
  readonly executionId: string;
  readonly expected: SessionRuntimeTmuxObservation;
  readonly interactionContext: CapturedInteractionContext | null;
  readonly nativeCommands: readonly string[];
  resolve(): void;
  reject(error: Error): void;
}

interface OperationRecord {
  readonly fingerprint: string;
  readonly promise: Promise<SessionRuntimeIntentResult>;
}

/** Exact replay and conflict protection. Active work is never evicted. */
interface OperationLedger {
  readonly active: Map<string, OperationRecord>;
  readonly settled: Map<string, OperationRecord>;
}

interface PaneLane {
  /** Settled when all that a next send or read of this pane waits for is done. */
  tail: Promise<void>;
  /** Running and waiting. */
  unfinished: number;
}

/**
 * The order of one session. Sends and reads of one pane follow each other.
 * Every other action waits for all that came before it, and holds all after it.
 */
interface SessionLanes {
  /** The newest of the other actions. */
  barrier: Promise<void>;
  readonly panes: Map<string, PaneLane>;
  /** Running and waiting: sends and reads, and all other actions. */
  paneOperations: number;
  otherActions: number;
}

const settledQuietly = (work: Promise<unknown>): Promise<void> =>
  work.then(
    () => undefined,
    () => undefined,
  );

const UNKNOWN_SEND =
  "The text may have arrived or may still arrive; do not send it again. Read the pane first: a part of it can still be on the line.";

/** Allows hook repair and a loaded tmux server to settle without false failure. */
export const SESSION_RUNTIME_OBSERVATION_TIMEOUT_MS = 10_000;
/** Settled operations that a session remembers for replay and conflicts. */
export const SESSION_RUNTIME_OPERATION_LEDGER_CAPACITY = 256;
/** One operation runs, the rest waits. */
export const SESSION_RUNTIME_PANE_OPERATION_CAPACITY = 65;
/** Sends and reads of one session together, and apart from them its other actions. */
export const SESSION_RUNTIME_SESSION_OPERATION_CAPACITY = 256;
/** A pane always gets this many, so that a few slow panes cannot shut out the rest. */
export const SESSION_RUNTIME_PANE_OPERATION_GUARANTEE = 4;
/** How long a stop waits for sends and changes that tmux is busy with. */
export const SESSION_RUNTIME_STOP_GRACE_MS = 2_000;
const MISSING_SESSION_LEDGER = Symbol("missing-session-ledger");
type SessionLedgerKey = string | typeof MISSING_SESSION_LEDGER;

function replayedResult(result: SessionRuntimeIntentResult): SessionRuntimeIntentResult {
  if (result === undefined) return undefined;
  if (result.verb === "workspace.pane.read") return retainedResult(result);
  return { ...result, outcome: "replayed" };
}

/** Terminal contents belong only to the first caller, never the operation ledger. */
function retainedResult(result: SessionRuntimeIntentResult): SessionRuntimeIntentResult {
  return result?.verb === "workspace.pane.read"
    ? { ...result, availability: "replay-unavailable", text: null }
    : result;
}

/**
 * The single semantic mutation lane for a daemon generation.
 *
 * Order is scoped to the resolved tmux session, and for sends and reads to the
 * pane: see `SessionLanes`. A slow pane holds up another pane only when an
 * action on the whole session stands between them.
 * Receipt publication is synchronous into the existing
 * journal; consumer callbacks are always detached from execution.
 */
export class SessionSemanticMutationExecutor {
  readonly #options: SessionSemanticMutationExecutorOptions;
  readonly #scheduler: SessionRuntimeScheduler;
  readonly #observability: SessionRuntimeObservability;
  readonly #lanes = new Map<string, SessionLanes>();
  readonly #stopNow = new AbortController();
  readonly #stopEffects = new AbortController();
  readonly #pending = new Map<string, Map<string, PendingObservation>>();
  readonly #operations = new Map<SessionLedgerKey, OperationLedger>();
  readonly #listeners = new Set<(receipt: InteractionReceipt) => void>();
  #disposed = false;
  #accepted = 0;
  #observed = 0;
  #rejected = 0;
  #timedOut = 0;

  constructor(options: SessionSemanticMutationExecutorOptions) {
    this.#options = options;
    this.#scheduler = options.scheduler ?? SYSTEM_SESSION_RUNTIME_SCHEDULER;
    this.#observability = options.observability ?? DISABLED_SESSION_RUNTIME_OBSERVABILITY;
  }

  metrics(): SessionSemanticMutationMetrics {
    return Object.freeze({
      accepted: this.#accepted,
      observed: this.#observed,
      rejected: this.#rejected,
      timedOut: this.#timedOut,
      pendingObservations: [...this.#pending.values()].reduce(
        (sum, pending) => sum + pending.size,
        0,
      ),
      activeSessionLanes: this.#lanes.size,
      ledgerEntries: [...this.#operations.values()].reduce(
        (sum, ledger) => sum + ledger.active.size + ledger.settled.size,
        0,
      ),
    });
  }

  submit(
    rawOperationId: string,
    rawIntent: SessionRuntimeSemanticIntent,
    authority: SessionRuntimeSubmissionAuthority,
  ): Promise<SessionRuntimeIntentResult> {
    if (this.#disposed) {
      return Promise.reject(
        new SessionRuntimeIntentError("rejected", "Session semantic mutation executor is disposed"),
      );
    }
    const operationId = z.uuid().parse(rawOperationId);
    let intent = SessionRuntimeSemanticIntentSchemaZ.parse(rawIntent);
    // Caller JSON never decides attribution. Normalize authored send/read
    // intent before fingerprinting and before the sole synchronous effect.
    if (intent.verb === "workspace.pane.send" || intent.verb === "workspace.pane.read") {
      intent = { ...intent, origin: authority.origin };
    }
    const authenticatedSourceSemanticPaneId = authority.authenticatedSourceSemanticPaneId ?? null;
    const session =
      intent.verb === "workspace.session.kill" && intent.fleetTarget
        ? intent.fleetTarget.sessionName
        : this.#options.resolveSession(intent.workspaceName);
    // All unresolved workspace names share one bounded refusal bucket. Never
    // retain an attacker-controlled workspace-name alias as a ledger key.
    const ledger = this.#ledger(session ?? MISSING_SESSION_LEDGER);
    const origin = authority.origin;
    const paneInteraction =
      intent.verb === "workspace.pane.send" || intent.verb === "workspace.pane.read";
    let interactionContext = paneInteraction
      ? structuredClone(
          authority.interactionContext ?? this.#options.captureInteractionContext?.(intent) ?? null,
        )
      : null;
    if (interactionContext && authority.authenticatedSourceBinding)
      interactionContext = {
        ...interactionContext,
        source: structuredClone(authority.authenticatedSourceBinding),
      };
    if (paneInteraction && !interactionContext)
      return Promise.reject(
        new SessionRuntimeIntentError("rejected", "Scoped interaction evidence is unavailable"),
      );
    const fingerprint = JSON.stringify([
      intent,
      authenticatedSourceSemanticPaneId,
      origin,
      interactionContext,
    ]);
    const active = ledger.active.get(operationId);
    const existing = active ?? ledger.settled.get(operationId);
    if (existing) {
      if (existing.fingerprint !== fingerprint) {
        return Promise.reject(
          new SessionRuntimeIntentError(
            "rejected",
            "Operation id was already used for a different semantic interaction",
          ),
        );
      }
      return active ? existing.promise : existing.promise.then(replayedResult);
    }
    const paneId =
      intent.verb === "workspace.pane.send" || intent.verb === "workspace.pane.read"
        ? intent.semanticPaneId
        : null;
    if (
      session !== null &&
      !this.#hasRoom(session, paneId, interactionContext?.destination.kind === "pane")
    ) {
      return Promise.reject(
        new SessionRuntimeIntentError(
          "busy",
          "Too many actions are waiting for this pane or session; nothing was done",
        ),
      );
    }
    const accepted = this.#publish(
      operationId,
      intent,
      "accepted",
      null,
      undefined,
      origin,
      interactionContext,
    );
    if (session === null) {
      const error = new SessionRuntimeIntentError(
        "rejected",
        `Workspace ${intent.workspaceName} has no live tmux session`,
      );
      this.#publish(operationId, intent, "rejected", null, undefined, origin, interactionContext);
      const rejected = Promise.reject<SessionRuntimeIntentResult>(error);
      this.#remember(ledger, operationId, fingerprint, rejected);
      return rejected;
    }

    const result = this.#enqueue(session, paneId, () =>
      this.#run(
        session,
        operationId,
        intent,
        authenticatedSourceSemanticPaneId,
        accepted.sequence,
        authority.authorizeBeforeEffect,
        origin,
        interactionContext,
      ),
    );
    this.#remember(ledger, operationId, fingerprint, result, intent.verb === "workspace.pane.read");
    return result;
  }

  #hasRoom(session: string, paneId: string | null, paneIsKnown: boolean): boolean {
    const lanes = this.#lanes.get(session);
    if (!lanes) return true;
    if (paneId === null) return lanes.otherActions < SESSION_RUNTIME_SESSION_OPERATION_CAPACITY;
    const unfinished = lanes.panes.get(paneId)?.unfinished ?? 0;
    if (unfinished >= SESSION_RUNTIME_PANE_OPERATION_CAPACITY) return false;
    return (
      lanes.paneOperations < SESSION_RUNTIME_SESSION_OPERATION_CAPACITY ||
      // Only for panes that exist: a made-up name is no way around the limit.
      (paneIsKnown && unfinished < SESSION_RUNTIME_PANE_OPERATION_GUARANTEE)
    );
  }

  #enqueue<T>(session: string, paneId: string | null, run: () => Promise<T>): Promise<T> {
    let lanes = this.#lanes.get(session);
    if (!lanes) {
      lanes = { barrier: Promise.resolve(), panes: new Map(), paneOperations: 0, otherActions: 0 };
      this.#lanes.set(session, lanes);
    }
    const current = lanes;
    let result: Promise<T>;
    let finish: () => void;
    if (paneId === null) {
      const tails = [...current.panes.values()].map((pane) => pane.tail);
      const before: Promise<unknown> =
        tails.length === 0 ? current.barrier : Promise.all([current.barrier, ...tails]);
      result = before.then(run);
      current.barrier = settledQuietly(result);
      for (const pane of current.panes.values()) pane.tail = current.barrier;
      current.otherActions += 1;
      finish = () => {
        current.otherActions -= 1;
      };
    } else {
      const pane = current.panes.get(paneId) ?? { tail: current.barrier, unfinished: 0 };
      current.panes.set(paneId, pane);
      result = pane.tail.then(run);
      pane.tail = settledQuietly(result);
      pane.unfinished += 1;
      current.paneOperations += 1;
      finish = () => {
        pane.unfinished -= 1;
        current.paneOperations -= 1;
        if (pane.unfinished === 0) current.panes.delete(paneId);
      };
    }
    const done = () => {
      finish();
      if (current.paneOperations + current.otherActions === 0) this.#lanes.delete(session);
    };
    void result.then(done, done);
    return result;
  }

  observe(observation: SessionRuntimeTmuxObservation): boolean {
    const session = this.#options.resolveSession(observation.workspaceName);
    if (session === null) return false;
    const pending = this.#pending.get(session)?.get(observation.operationId);
    if (!pending) return false;
    const expected = pending.expected;
    if (
      expected.workspaceName !== observation.workspaceName ||
      expected.semanticPaneId !== observation.semanticPaneId ||
      expected.operationKind !== observation.operationKind
    ) {
      return false;
    }
    pending.resolve();
    return true;
  }

  /** Only the same owner's proof authority can release the existing observation barrier. */
  observeOwnedNativePlan(proof: OwnedNativePlanCompletion): boolean {
    if (!isOwnedNativePlanCompletion(proof)) return false;
    const destination = proof.authoredDestination;
    const session = this.#options.resolveSession(destination.workspaceName);
    if (session === null) return false;
    const pending = this.#pending.get(session)?.get(proof.acknowledgement.operationId);
    const context = pending?.interactionContext;
    if (
      !pending ||
      !context ||
      pending.executionId !== proof.executionId ||
      !isDeepStrictEqual(context.destination, destination)
    )
      return false;
    const source = proof.source
      ? { endpoint: proof.source.endpoint, bindingId: proof.source.bindingId }
      : null;
    if (
      !isDeepStrictEqual(context.source, source) ||
      !isDeepStrictEqual(
        pending.nativeCommands,
        proof.commands.map((command) => command.kind),
      )
    )
      return false;
    // Completion still requires the primitive result and semantic readback in #run.
    pending.resolve();
    return true;
  }

  onReceipt(listener: (receipt: InteractionReceipt) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  async dispose(): Promise<void> {
    if (this.#disposed) return;
    this.#disposed = true;
    // Whatever waits is refused as soon as its turn comes, and reads end now.
    // A change that tmux already has gets a moment, to end with a known outcome.
    this.#stopNow.abort();
    this.#rejectPending("workspace.pane.read", "rejected", "The daemon stopped during the read");
    const grace = this.#scheduler.timer(() => {
      this.#stopEffects.abort();
      this.#rejectPending("workspace.pane.send", "unknown", UNKNOWN_SEND);
    }, SESSION_RUNTIME_STOP_GRACE_MS);
    try {
      await Promise.all(
        [...this.#lanes.values()].flatMap((lanes) => [
          lanes.barrier,
          ...[...lanes.panes.values()].map((pane) => pane.tail),
        ]),
      );
    } finally {
      grace.cancel();
    }
    this.#pending.clear();
    this.#lanes.clear();
    this.#listeners.clear();
    this.#operations.clear();
  }

  #rejectPending(
    kind: SessionRuntimeTmuxObservation["operationKind"],
    outcome: SessionRuntimeIntentOutcome,
    message: string,
  ): void {
    for (const sessionPending of this.#pending.values())
      for (const pending of sessionPending.values())
        if (pending.expected.operationKind === kind)
          pending.reject(new SessionRuntimeIntentError(outcome, message));
  }

  #ledger(key: SessionLedgerKey): OperationLedger {
    const existing = this.#operations.get(key);
    if (existing) return existing;
    const ledger: OperationLedger = { active: new Map(), settled: new Map() };
    this.#operations.set(key, ledger);
    return ledger;
  }

  #remember(
    ledger: OperationLedger,
    operationId: string,
    fingerprint: string,
    promise: Promise<SessionRuntimeIntentResult>,
    containsSnapshot = false,
  ) {
    const retainedPromise = containsSnapshot ? promise.then(retainedResult) : promise;
    const record: OperationRecord = { fingerprint, promise: retainedPromise };
    ledger.active.set(operationId, record);
    const settle = () => {
      ledger.active.delete(operationId);
      ledger.settled.set(operationId, record);
      if (ledger.settled.size <= SESSION_RUNTIME_OPERATION_LEDGER_CAPACITY) return;
      const [oldest] = ledger.settled.keys();
      ledger.settled.delete(oldest!);
    };
    void retainedPromise.then(settle, settle);
  }

  async #run(
    session: string,
    operationId: string,
    intent: ExecutableSessionRuntimeIntent,
    authenticatedSourceSemanticPaneId: string | null,
    authoredReceiptAdmissionSequence: number,
    authorizeBeforeEffect?: () => void,
    origin: AuthoredInteractionOrigin = "sdk",
    interactionContext: CapturedInteractionContext | null = null,
  ): Promise<SessionRuntimeIntentResult> {
    if (this.#disposed) {
      const error = new SessionRuntimeIntentError(
        "rejected",
        "Session semantic mutation executor shut down before execution",
      );
      this.#publish(operationId, intent, "rejected", null, undefined, origin, interactionContext);
      throw error;
    }

    const executionId = randomUUID();
    const needsTmuxObservation = sessionRuntimeIntentNeedsTmuxObservation(intent);
    const isSend = intent.verb === "workspace.pane.send";
    let observed: Promise<void> | null = null;
    if (needsTmuxObservation) {
      let settleObservation!: () => void;
      let rejectObservation!: (error: Error) => void;
      observed = new Promise<void>((resolve, reject) => {
        settleObservation = resolve;
        rejectObservation = reject;
      });
      // A stop can reject it while the command itself still runs.
      observed.catch(() => undefined);
      let sessionPending = this.#pending.get(session);
      if (!sessionPending) {
        sessionPending = new Map();
        this.#pending.set(session, sessionPending);
      }
      sessionPending.set(operationId, {
        executionId,
        interactionContext: interactionContext ? structuredClone(interactionContext) : null,
        nativeCommands:
          intent.verb === "workspace.pane.read"
            ? ["capture-pane"]
            : intent.verb === "workspace.pane.send"
              ? paneSendKinds(intent)
              : ["send-keys"],
        expected: {
          operationId,
          workspaceName: intent.workspaceName,
          semanticPaneId: intent.semanticPaneId,
          operationKind: intent.verb,
        },
        resolve: settleObservation,
        reject: rejectObservation,
      });
    }

    let result: SessionRuntimeIntentResult;
    let trace: SessionRuntimeTraceContext | null = null;
    if (this.#observability.enabled && this.#options.traceAuthority) {
      try {
        trace = this.#observability.beginTrace(
          intent.verb === "workspace.pane.select" || intent.verb === "workspace.window.link.select"
            ? "window-switch"
            : "semantic-mutation",
          this.#options.traceAuthority,
          operationId,
        );
      } catch {
        trace = null;
      }
    }
    const timing = trace
      ? {
          nowMicros: () => this.#observability.nowMicros(),
          record: (operation: string, startedAtMicros: number, endedAtMicros: number) => {
            try {
              this.#observability.recordSpan(
                "tmux",
                operation,
                startedAtMicros,
                endedAtMicros,
                trace,
              );
            } catch {
              // Qualification diagnostics never own semantic mutation.
            }
          },
        }
      : undefined;
    let tmuxStarted: number | null = null;
    if (this.#observability.enabled) {
      try {
        tmuxStarted = this.#observability.nowMicros();
      } catch {
        tmuxStarted = null;
      }
    }
    let executionActive = true;
    try {
      // Admission can wait behind prior work. Revalidate the opaque principal
      // at the last synchronous boundary before tmux receives any effect.
      const revalidateBeforeEffect = () => {
        if (this.#disposed || !executionActive) {
          throw new SessionRuntimeIntentError(
            "rejected",
            "Semantic execution authority is no longer active",
          );
        }
        if (interactionContext) this.#options.validateInteractionContext?.(interactionContext);
        authorizeBeforeEffect?.();
      };
      revalidateBeforeEffect();
      result = await this.#options.execute(
        operationId,
        intent,
        timing,
        interactionContext
          ? { interactionContext, origin, executionId, authoredReceiptAdmissionSequence }
          : undefined,
        revalidateBeforeEffect,
        intent.verb === "workspace.pane.read" ? this.#stopNow.signal : this.#stopEffects.signal,
      );
    } catch (cause) {
      if (needsTmuxObservation) this.#deletePending(session, operationId);
      const code = cause && typeof cause === "object" && "code" in cause ? cause.code : null;
      const unknown = code === "outcome_unknown";
      const error = new SessionRuntimeIntentError(
        unknown ? "unknown" : "rejected",
        unknown
          ? UNKNOWN_SEND
          : code === "mutation_unverified"
            ? "Mutation outcome is uncertain; do not retry with a new operation ID."
            : (noInputRefusal(cause) ?? "tmux rejected the semantic interaction"),
        { cause },
      );
      this.#publish(
        operationId,
        intent,
        unknown ? "timed-out" : "rejected",
        null,
        undefined,
        origin,
        interactionContext,
      );
      throw error;
    } finally {
      executionActive = false;
      if (tmuxStarted !== null)
        try {
          const tmuxEnded = this.#observability.nowMicros();
          this.#observability.recordSpan(
            "tmux",
            "semantic-mutation-effect",
            tmuxStarted,
            tmuxEnded,
            trace,
          );
        } catch {
          // Qualification diagnostics never own semantic mutation.
        }
    }

    try {
      // A successful command is not completion proof. Validate the bounded,
      // verb-matched result before waiting for a hook or publishing observed.
      sessionRuntimeObservedProof(intent, result);
    } catch (cause) {
      if (needsTmuxObservation) this.#deletePending(session, operationId);
      const error = new SessionRuntimeIntentError(
        isSend ? "unknown" : "rejected",
        isSend ? UNKNOWN_SEND : "tmux returned invalid semantic mutation proof",
        { cause },
      );
      this.#publish(
        operationId,
        intent,
        isSend ? "timed-out" : "rejected",
        null,
        undefined,
        origin,
        interactionContext,
      );
      throw error;
    }

    if (needsTmuxObservation) {
      const timeoutMs =
        this.#options.observationTimeoutMs ?? SESSION_RUNTIME_OBSERVATION_TIMEOUT_MS;
      let timeout: SessionRuntimeTimer | undefined;
      try {
        await Promise.race([
          observed!,
          new Promise<never>((_, reject) => {
            timeout = this.#scheduler.timer(
              () =>
                reject(
                  isSend
                    ? new SessionRuntimeIntentError("unknown", UNKNOWN_SEND)
                    : new SessionRuntimeIntentError(
                        "timed-out",
                        "tmux did not expose the interaction through its observation hook in time",
                      ),
                ),
              timeoutMs,
            );
          }),
        ]);
      } catch (cause) {
        const error =
          cause instanceof SessionRuntimeIntentError
            ? cause
            : new SessionRuntimeIntentError("rejected", "Interaction observation was cancelled", {
                cause,
              });
        this.#publish(
          operationId,
          intent,
          error.outcome === "rejected" ? "rejected" : "timed-out",
          null,
          undefined,
          origin,
          interactionContext,
        );
        throw error;
      } finally {
        timeout?.cancel();
        this.#deletePending(session, operationId);
      }
    }

    this.#publish(
      operationId,
      intent,
      "observed",
      authenticatedSourceSemanticPaneId,
      result,
      origin,
      interactionContext,
    );
    for (const change of semanticMutationResourceChanges(result)) {
      try {
        this.#options.publishResourceChange?.(change);
      } catch {
        // A resource observer cannot roll back an already-observed tmux mutation.
      }
    }
    return result;
  }

  #deletePending(session: string, operationId: string): void {
    const pending = this.#pending.get(session);
    pending?.delete(operationId);
    if (pending?.size === 0) this.#pending.delete(session);
  }

  #publish(
    operationId: string,
    intent: ExecutableSessionRuntimeIntent,
    phase: "accepted" | "observed" | "rejected" | "timed-out",
    _authenticatedSourceSemanticPaneId: string | null = null,
    result?: SessionRuntimeIntentResult,
    authenticatedOrigin?: AuthoredInteractionOrigin,
    interactionContext: CapturedInteractionContext | null = null,
  ): InteractionReceipt {
    const facts = sessionRuntimeInteractionFacts(intent);
    const origin = authenticatedOrigin ?? ("origin" in intent ? intent.origin : "sdk");
    const at = (this.#options.now ?? (() => new Date()))().toISOString();
    const receipt = InteractionReceiptSchemaZ.parse(
      this.#options.publishReceipt({
        evidence: interactionContext
          ? authoredInteractionEvidence(operationId, intent, phase, interactionContext, at, result)
          : null,
        operationId,
        origin,
        workspaceName: intent.workspaceName,
        sourceSemanticPaneId:
          phase === "observed" &&
          intent.verb === "workspace.pane.send" &&
          interactionContext?.source?.endpoint.workspaceName === intent.workspaceName &&
          interactionContext.source.endpoint.serverScope.serverId ===
            interactionContext.destination.serverScope.serverId &&
          interactionContext.source.endpoint.serverScope.generation ===
            interactionContext.destination.serverScope.generation &&
          interactionContext.source.endpoint.environmentId ===
            interactionContext.destination.environmentId
            ? interactionContext.source.endpoint.semanticPaneId
            : null,
        target: facts.target,
        operationKind: intent.verb,
        phase,
        summary: facts.summary,
        proof: phase === "observed" ? sessionRuntimeObservedProof(intent, result) : null,
        at,
        resourceRevision: null,
      }),
    );
    if (phase === "accepted") this.#accepted += 1;
    else if (phase === "observed") this.#observed += 1;
    else if (phase === "rejected") this.#rejected += 1;
    else this.#timedOut += 1;
    for (const listener of this.#listeners) {
      this.#scheduler.microtask(() => {
        try {
          listener(receipt);
        } catch {
          // A renderer callback is never mutation backpressure.
        }
      });
    }
    return receipt;
  }
}
