import { createHash, randomUUID } from "node:crypto";
import type { AutomationOperationHandle } from "@tmux-ide/contracts";

/** Of the unfinished operations of the daemon, one pane can take this many. */
export const AUTOMATION_PANE_CAPACITY = 64;
/** A pane always gets this many, so that a few frozen panes cannot shut out the rest. */
export const AUTOMATION_PANE_GUARANTEE = 4;

export type AutomationOperationStatus<T> =
  | { readonly status: "reserved" | "running" }
  | { readonly status: "completed"; readonly result: T }
  | { readonly status: "outcome-unknown" };

export class AutomationOperationUnavailableError extends Error {
  constructor() {
    super("Operation is unavailable; its effect must not be repeated with a new handle");
    this.name = "AutomationOperationUnavailableError";
  }
}

/** Too much is waiting. Nothing was done, so a handle that got this is as good as new. */
export class AutomationOperationBusyError extends Error {
  constructor() {
    super("Too many automation operations are waiting; nothing was done");
    this.name = "AutomationOperationBusyError";
  }
}

interface Entry<T> {
  readonly fingerprint: string;
  readonly paneKey: string;
  expiresAt: number;
  state: "reserved" | "running" | "completed" | "outcome-unknown";
  promise?: Promise<T>;
  result?: T;
}

/**
 * Admission for automation mutations, ahead of the existing semantic executor.
 * Only this authority mints handles. Missing, expired and previous-generation
 * handles never create work, including after bounded result retention evicts it.
 * Fingerprints cover canonical validated intent, resolved scope and source grant;
 * no input text is retained here. Adapters must never reserve on retry.
 */
export class AutomationOperationRegistry<T> {
  readonly #generation = randomUUID();
  /** Reserved or running. */
  readonly #unfinished = new Map<string, Entry<T>>();
  /** Kept for a repeated request or a status, and never in the way of new work. */
  readonly #finished = new Map<string, Entry<T>>();
  readonly #capacity: number;
  readonly #finishedCapacity: number;
  readonly #retentionMs: number;
  readonly #now: () => number;
  #disposed = false;

  constructor(
    options: {
      capacity?: number;
      finishedCapacity?: number;
      retentionMs?: number;
      now?: () => number;
    } = {},
  ) {
    this.#capacity = options.capacity ?? 256;
    this.#finishedCapacity = options.finishedCapacity ?? 4096;
    this.#retentionMs = options.retentionMs ?? 60_000;
    this.#now = options.now ?? (() => performance.now());
    if (!Number.isSafeInteger(this.#capacity) || this.#capacity < 1 || this.#capacity > 4096)
      throw new RangeError("Invalid automation operation capacity");
    if (!Number.isSafeInteger(this.#retentionMs) || this.#retentionMs < 1)
      throw new RangeError("Invalid automation operation retention");
  }

  /** `paneKey` names the existing pane that the operation is for. */
  reserve(canonicalIntent: string, paneKey: string): AutomationOperationHandle {
    if (this.#disposed) throw new AutomationOperationUnavailableError();
    this.#prune();
    let forPane = 0;
    for (const entry of this.#unfinished.values()) if (entry.paneKey === paneKey) forPane += 1;
    // Unfinished entries are never evicted. Backpressure is explicit before effects.
    if (
      forPane >= AUTOMATION_PANE_CAPACITY ||
      (this.#unfinished.size >= this.#capacity && forPane >= AUTOMATION_PANE_GUARANTEE)
    )
      throw new AutomationOperationBusyError();
    const operationId = randomUUID();
    this.#unfinished.set(operationId, {
      fingerprint: this.#fingerprint(canonicalIntent),
      paneKey,
      expiresAt: this.#now() + this.#retentionMs,
      state: "reserved",
    });
    return { generation: this.#generation, operationId };
  }

  execute(
    handle: AutomationOperationHandle,
    canonicalIntent: string,
    effect: (operationId: string) => Promise<T> | T,
  ): Promise<T> {
    const operationId = handle.operationId;
    const entry = this.#lookup(handle);
    if (!entry) return Promise.reject(new AutomationOperationUnavailableError());
    if (entry.fingerprint !== this.#fingerprint(canonicalIntent))
      return Promise.reject(
        new Error("Operation handle belongs to a different intent or authority"),
      );
    if (entry.promise) return entry.promise.then((result) => structuredClone(result));
    // Mark before any callback, including synchronous throws and reentrancy.
    entry.state = "running";
    entry.promise = Promise.resolve()
      .then(() => {
        if (this.#disposed) throw new AutomationOperationUnavailableError();
        return effect(operationId);
      })
      .then((result) => {
        entry.result = structuredClone(result);
        this.#finish(operationId, entry, "completed");
        return entry.result;
      })
      .catch((error: unknown) => {
        if (error instanceof AutomationOperationBusyError) {
          entry.state = "reserved";
          entry.promise = undefined;
          entry.expiresAt = this.#now() + this.#retentionMs;
        } else {
          // Any other error cannot prove that terminal input did not happen.
          this.#finish(operationId, entry, "outcome-unknown");
        }
        throw error;
      });
    return entry.promise.then((result) => structuredClone(result));
  }

  status(handle: AutomationOperationHandle): AutomationOperationStatus<T> {
    const entry = this.#lookup(handle);
    if (!entry) return { status: "outcome-unknown" };
    if (entry.state === "completed")
      return { status: "completed", result: structuredClone(entry.result!) };
    return { status: entry.state };
  }

  dispose(): void {
    this.#disposed = true;
    this.#unfinished.clear();
    this.#finished.clear();
  }

  #lookup(handle: AutomationOperationHandle): Entry<T> | undefined {
    if (this.#disposed || handle.generation !== this.#generation) return undefined;
    this.#prune();
    return this.#unfinished.get(handle.operationId) ?? this.#finished.get(handle.operationId);
  }

  #prune(): void {
    const now = this.#now();
    for (const [id, entry] of this.#unfinished)
      if (entry.state !== "running" && entry.expiresAt <= now) this.#unfinished.delete(id);
    // In the order in which they finished, and so in the order in which they expire.
    for (const [id, entry] of this.#finished) {
      if (entry.expiresAt > now) break;
      this.#finished.delete(id);
    }
  }

  #finish(operationId: string, entry: Entry<T>, state: "completed" | "outcome-unknown"): void {
    entry.state = state;
    if (this.#disposed) return;
    entry.expiresAt = this.#now() + this.#retentionMs;
    this.#unfinished.delete(operationId);
    this.#finished.set(operationId, entry);
    if (this.#finished.size <= this.#finishedCapacity) return;
    const [oldest] = this.#finished.keys();
    this.#finished.delete(oldest!);
  }

  #fingerprint(intent: string): string {
    return createHash("sha256").update(intent).digest("hex");
  }
}
