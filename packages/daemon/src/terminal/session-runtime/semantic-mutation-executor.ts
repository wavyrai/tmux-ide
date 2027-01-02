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
import type { SessionKey } from "./session-key.ts";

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
/**
 * Throws, or rejects, when the caller may not do this any more. Only the pane
 * reads and sends may give a promise: nothing else waits for it, and a split
 * resize refuses it (authorizeNow).
 */
export type AuthorizeBeforeEffect = () => void | Promise<void>;
export interface SessionRuntimeAutomationAuthority extends SessionRuntimeInteractionContext {
  readonly origin: "cli" | "sdk" | "mcp";
  readonly authorizeBeforeEffect: AuthorizeBeforeEffect;
}

export interface SessionRuntimeSubmissionAuthority {
  readonly interactionContext?: SessionRuntimeInteractionContext;
  readonly authenticatedSourceBinding?: SessionRuntimeInteractionContext["source"];
  /** Trusted submitting surface, established outside caller-authored intent JSON. */
  readonly origin: AuthoredInteractionOrigin;
  readonly authenticatedSourceSemanticPaneId?: string | null;
  readonly authorizeBeforeEffect?: AuthorizeBeforeEffect;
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
  /** The key of a session that this daemon is attached to now, else null. */
  readonly knownSessionKey: (sessionName: string) => SessionKey | null;
  /** Asks tmux for all its sessions. */
  readonly findSessionKeys: (signal: AbortSignal) => Promise<ReadonlyMap<string, SessionKey>>;
  readonly execute: (
    operationId: string,
    intent: ExecutableSessionRuntimeIntent,
    timing?: Readonly<{
      nowMicros(): number;
      record(operation: string, startedAtMicros: number, endedAtMicros: number): void;
    }>,
    execution?: AuthoredExecutionContext,
    /** Revalidate immediately before dispatch after any asynchronous preparation. */
    authorizeBeforeEffect?: AuthorizeBeforeEffect,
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
  readonly workspaceName: string;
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

/** An action that waits until tmux has said which session its name stands for. */
interface Admission {
  readonly sessionName: string;
  readonly workspaceName: string;
  /** Null when tmux has no session with that name. */
  admit(key: SessionKey | null): void;
  refuse(error: SessionRuntimeIntentError): void;
}

const settledQuietly = (work: Promise<unknown>): Promise<void> =>
  work.then(
    () => undefined,
    () => undefined,
  );

const stoppedBeforeStart = () =>
  new SessionRuntimeIntentError("rejected", "The daemon stopped; nothing was done");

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
/** How long an action waits for tmux to say which session its name stands for. */
export const SESSION_RUNTIME_SESSION_KEY_TIMEOUT_MS = 3_000;
/** Sessions whose settled operations are remembered, also after they are gone. */
export const SESSION_RUNTIME_LEDGER_CAPACITY = 256;
const MISSING_SESSION_LEDGER = Symbol("missing-session-ledger");
type SessionLedgerKey = SessionKey | typeof MISSING_SESSION_LEDGER;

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
 * Order is scoped to the tmux session itself, not to its name, which a rename
 * changes and another session can take over. For sends and reads it is scoped
 * to the pane: see `SessionLanes`. A slow pane holds up another pane only when an
 * action on the whole session stands between them.
 * Receipt publication is synchronous into the existing
 * journal; consumer callbacks are always detached from execution.
 */
export class SessionSemanticMutationExecutor {
  readonly #options: SessionSemanticMutationExecutorOptions;
  readonly #scheduler: SessionRuntimeScheduler;
  readonly #observability: SessionRuntimeObservability;
  readonly #lanes = new Map<SessionKey, SessionLanes>();
  /** In the order they came. Empty as long as every name is known. */
  readonly #admissions: Admission[] = [];
  #admitting = false;
  /** Workspaces whose session this daemon renames now: tmux and the registry can differ. */
  readonly #renaming = new Map<string, SessionKey>();
  readonly #stopNow = new AbortController();
  readonly #stopEffects = new AbortController();
  readonly #pending = new Map<SessionKey, Map<string, PendingObservation>>();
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
    const admit = (key: SessionKey | null) =>
      this.#admit(key, {
        operationId,
        intent,
        fingerprint,
        authenticatedSourceSemanticPaneId,
        authorizeBeforeEffect: authority.authorizeBeforeEffect,
        origin,
        interactionContext,
      });
    const fleetTarget = intent.verb === "workspace.session.kill" ? intent.fleetTarget : undefined;
    const sessionName =
      fleetTarget?.sessionName ?? this.#options.resolveSession(intent.workspaceName);
    if (sessionName === null) return admit(null);
    const { workspaceName } = intent;
    const fleetKey = (fleetTarget?.liveSessionId ?? null) as SessionKey | null;
    const known = fleetKey ?? this.#knownKey(sessionName, workspaceName);
    // Behind those that still wait: one of them can be for the same session.
    if (known !== null && this.#admissions.length === 0) return admit(known);
    if (this.#admissions.length >= SESSION_RUNTIME_SESSION_OPERATION_CAPACITY)
      return Promise.reject(
        new SessionRuntimeIntentError(
          "busy",
          "Too many actions are waiting for tmux; nothing was done",
        ),
      );
    return new Promise((resolve, reject) => {
      this.#admissions.push({
        sessionName,
        workspaceName,
        admit: (key) => {
          try {
            // A key known at the start stays the right one, whatever the name stands for now.
            resolve(admit(known ?? key));
          } catch (error) {
            reject(error);
          }
        },
        refuse: reject,
      });
      void this.#answerAdmissions();
    });
  }

  #knownKey(sessionName: string, workspaceName: string): SessionKey | null {
    return this.#renaming.get(workspaceName) ?? this.#options.knownSessionKey(sessionName);
  }

  /** One question to tmux serves all that wait. They go on in the order they came. */
  async #answerAdmissions(): Promise<void> {
    if (this.#admitting) return;
    this.#admitting = true;
    while (this.#admissions.length > 0) {
      const waiting = [...this.#admissions];
      const answer = await this.#askSessionKeys();
      for (const admission of waiting) {
        if (answer instanceof SessionRuntimeIntentError) admission.refuse(answer);
        else
          admission.admit(
            this.#knownKey(admission.sessionName, admission.workspaceName) ??
              answer.get(admission.sessionName) ??
              null,
          );
      }
      this.#admissions.splice(0, waiting.length);
    }
    this.#admitting = false;
  }

  /** Never throws: without an answer nothing is done, and never by name alone. */
  async #askSessionKeys(): Promise<ReadonlyMap<string, SessionKey> | SessionRuntimeIntentError> {
    if (this.#disposed) return stoppedBeforeStart();
    const timeout = new AbortController();
    const signal = AbortSignal.any([timeout.signal, this.#stopNow.signal]);
    let timer: SessionRuntimeTimer | undefined;
    let stop!: () => void;
    try {
      return await Promise.race([
        this.#options.findSessionKeys(signal),
        new Promise<never>((_, reject) => {
          stop = () => reject(new Error("The daemon stopped"));
          this.#stopNow.signal.addEventListener("abort", stop, { once: true });
          timer = this.#scheduler.timer(() => {
            timeout.abort();
            reject(new Error("tmux did not answer in time"));
          }, SESSION_RUNTIME_SESSION_KEY_TIMEOUT_MS);
        }),
      ]);
    } catch (cause) {
      return this.#disposed
        ? stoppedBeforeStart()
        : new SessionRuntimeIntentError(
            "busy",
            "tmux did not say which session this is; nothing was done",
            { cause },
          );
    } finally {
      timer?.cancel();
      this.#stopNow.signal.removeEventListener("abort", stop);
    }
  }

  /** Without a pause between the replay, the room, the receipt and the place in the queue. */
  #admit(
    session: SessionKey | null,
    request: {
      readonly operationId: string;
      readonly intent: ExecutableSessionRuntimeIntent;
      readonly fingerprint: string;
      readonly authenticatedSourceSemanticPaneId: string | null;
      readonly authorizeBeforeEffect: AuthorizeBeforeEffect | undefined;
      readonly origin: AuthoredInteractionOrigin;
      readonly interactionContext: CapturedInteractionContext | null;
    },
  ): Promise<SessionRuntimeIntentResult> {
    const { operationId, intent, fingerprint, origin, interactionContext } = request;
    if (this.#disposed) return Promise.reject(stoppedBeforeStart());
    // All unresolved workspace names share one bounded refusal bucket. Never
    // retain an attacker-controlled workspace-name alias as a ledger key.
    const ledger = this.#ledger(session ?? MISSING_SESSION_LEDGER);
    const { workspaceName } = intent;
    const active = this.#recordOf(ledger, operationId, workspaceName, "active");
    const existing = active ?? this.#recordOf(ledger, operationId, workspaceName, "settled");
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
      this.#remember(ledger, operationId, workspaceName, fingerprint, rejected);
      return rejected;
    }

    const result = this.#enqueue(session, paneId, () =>
      this.#run(
        session,
        operationId,
        intent,
        request.authenticatedSourceSemanticPaneId,
        accepted.sequence,
        request.authorizeBeforeEffect,
        origin,
        interactionContext,
      ),
    );
    this.#remember(
      ledger,
      operationId,
      workspaceName,
      fingerprint,
      result,
      intent.verb === "workspace.pane.read",
    );
    return result;
  }

  #hasRoom(session: SessionKey, paneId: string | null, paneIsKnown: boolean): boolean {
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

  #enqueue<T>(session: SessionKey, paneId: string | null, run: () => Promise<T>): Promise<T> {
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
    const pending = this.#pendingWith(
      observation.operationId,
      ({ expected }) =>
        expected.workspaceName === observation.workspaceName &&
        expected.semanticPaneId === observation.semanticPaneId &&
        expected.operationKind === observation.operationKind,
    );
    pending?.resolve();
    return pending !== null;
  }

  /** Only the same owner's proof authority can release the existing observation barrier. */
  observeOwnedNativePlan(proof: OwnedNativePlanCompletion): boolean {
    if (!isOwnedNativePlanCompletion(proof)) return false;
    const destination = proof.authoredDestination;
    const pending = this.#pendingWith(
      proof.acknowledgement.operationId,
      ({ executionId }) => executionId === proof.executionId,
    );
    const context = pending?.interactionContext;
    if (!pending || !context || !isDeepStrictEqual(context.destination, destination)) return false;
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

  /** By what the operation itself says, not by its session's name: that can change meanwhile. */
  #pendingWith(
    operationId: string,
    matches: (pending: PendingObservation) => boolean,
  ): PendingObservation | null {
    for (const sessionPending of this.#pending.values()) {
      const pending = sessionPending.get(operationId);
      if (pending && matches(pending)) return pending;
    }
    return null;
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
    const ledger = this.#operations.get(key) ?? { active: new Map(), settled: new Map() };
    // The one used longest ago comes first.
    this.#operations.delete(key);
    this.#operations.set(key, ledger);
    if (this.#operations.size > SESSION_RUNTIME_LEDGER_CAPACITY)
      for (const [oldKey, old] of this.#operations)
        if (oldKey !== key && old.active.size === 0) {
          this.#operations.delete(oldKey);
          break;
        }
    return ledger;
  }

  /**
   * What this session remembers of the id, or any session under this workspace
   * name: by the time a request is repeated, the name can stand for another one.
   * Not the refusals for want of a session: nothing was done for those, so the
   * id may run once the workspace has one.
   */
  #recordOf(
    own: OperationLedger,
    operationId: string,
    workspaceName: string,
    state: keyof OperationLedger,
  ): OperationRecord | null {
    const record = own[state].get(operationId);
    if (record) return record;
    for (const [key, ledger] of this.#operations) {
      if (key === MISSING_SESSION_LEDGER) continue;
      const other = ledger[state].get(operationId);
      if (other?.workspaceName === workspaceName) return other;
    }
    return null;
  }

  #remember(
    ledger: OperationLedger,
    operationId: string,
    workspaceName: string,
    fingerprint: string,
    promise: Promise<SessionRuntimeIntentResult>,
    containsSnapshot = false,
  ) {
    const retainedPromise = containsSnapshot ? promise.then(retainedResult) : promise;
    const record: OperationRecord = { workspaceName, fingerprint, promise: retainedPromise };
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

  /** A stop does not wait for an answer before which nothing happens. */
  #untilStop(asked: Promise<void>): Promise<void> {
    const { signal } = this.#stopNow;
    return new Promise((resolve, reject) => {
      const stop = () => reject(stoppedBeforeStart());
      if (signal.aborted) stop();
      signal.addEventListener("abort", stop, { once: true });
      void asked.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
    });
  }

  async #run(
    session: SessionKey,
    operationId: string,
    intent: ExecutableSessionRuntimeIntent,
    authenticatedSourceSemanticPaneId: string | null,
    authoredReceiptAdmissionSequence: number,
    authorizeBeforeEffect?: AuthorizeBeforeEffect,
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
    const renamesSession = intent.verb === "workspace.rename" && intent.scope === "session";
    try {
      // Admission can wait behind prior work. Revalidate the opaque principal
      // at the last boundary before tmux receives any effect.
      const assertActive = () => {
        if (this.#disposed || !executionActive) {
          throw new SessionRuntimeIntentError(
            "rejected",
            "Semantic execution authority is no longer active",
          );
        }
        if (interactionContext) this.#options.validateInteractionContext?.(interactionContext);
      };
      const revalidateBeforeEffect = (): void | Promise<void> => {
        assertActive();
        const asked = authorizeBeforeEffect?.();
        // All of this can have changed while tmux was asked.
        if (asked instanceof Promise) return this.#untilStop(asked).then(assertActive);
      };
      const asked = revalidateBeforeEffect();
      if (asked) await asked;
      if (renamesSession) this.#renaming.set(intent.workspaceName, session);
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
      if (renamesSession) this.#renaming.delete(intent.workspaceName);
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

  #deletePending(session: SessionKey, operationId: string): void {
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
