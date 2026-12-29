import {
  createPinnedWorkspaceTmuxAsyncRunner,
  resolveWorkspacePaneTmuxAuthority,
} from "../lib/workspace-pane-creation.ts";

import {
  diffChangedSessions,
  diffTurnCompletions,
  type AgentStateReading,
  type AgentTurnCompletion,
} from "./agent-status-watch.ts";
import { isVisibleFleetSession, type AgentPaneStateReading } from "./discovery.ts";
import { onFleetFactsReadRequested, type FleetFactsReadTiming } from "./fleet-facts-trigger.ts";

export type FleetFactsDemand = "sessions" | "adopted" | "agents";

export interface SessionCompositionFacts {
  readonly sessions: readonly string[];
  readonly adopted: readonly string[];
  /** Agent-free topology/stamp proof used by terminal-runtime invalidation. */
  readonly terminalTopology?: readonly string[];
}

export interface DaemonFleetFactsObserverOptions {
  readonly readSessions: (signal?: AbortSignal) => Promise<SessionCompositionFacts | null>;
  readonly readAgents: (signal?: AbortSignal) => Promise<AgentStateReading | null>;
  readonly onSessionsChanged: () => void;
  readonly onTerminalTopologyChanged?: () => void;
  readonly onAdoptedChanged: () => void;
  readonly onAgentSessionsChanged: (sessions: readonly string[]) => void;
  readonly onAgentTurnCompleted: (completion: AgentTurnCompletion) => void;
  readonly intervalMs?: number;
  /** Interval after {@link FLEET_FACTS_UNCHANGED_TICKS_BEFORE_BACKOFF} unchanged ticks. */
  readonly idleIntervalMs?: number;
  /** Interval after {@link FLEET_FACTS_UNCHANGED_TICKS_BEFORE_DEEP_IDLE} unchanged ticks. */
  readonly deepIdleIntervalMs?: number;
  /** Subscribe to {@link requestFleetFactsRead} triggers. Defaults to true. */
  readonly readOnRequest?: boolean;
  readonly readTimeoutMs?: number;
  readonly setTimer?: (callback: () => void, delayMs: number) => ReturnType<typeof setTimeout>;
  readonly clearTimer?: (timer: ReturnType<typeof setTimeout>) => void;
  readonly diagnostics?: {
    readonly nowMicros: () => number;
    readonly createTraceId: () => string;
    readonly publish: (event: DaemonFleetFactsObserverDiagnostic) => void;
    readonly queueMicrotask?: (callback: () => void) => void;
  };
}

export interface DaemonFleetFactsObserverDiagnostic {
  readonly operation: "fleet-cycle";
  readonly phase: "begin" | "event-loop-sentinel" | "end";
  readonly traceId: string;
  readonly processId: string;
  readonly clockId: "node-performance-now";
  readonly clockKind: "performance-now";
  readonly atMicros: number;
  readonly activeOperations: number;
  readonly sessions: boolean;
  readonly agents: boolean;
  readonly succeeded?: boolean;
  readonly freshness?: ReturnType<DaemonFleetFactsObserver["freshnessSnapshot"]>;
}

interface ReadyWaiter {
  readonly demands: ReadonlySet<FleetFactsDemand>;
  readonly resolve: () => void;
}

/** One demand-unioned, async and non-overlapping tmux fleet observer. */
export class DaemonFleetFactsObserver {
  readonly #options: DaemonFleetFactsObserverOptions;
  readonly #intervalMs: number;
  readonly #idleIntervalMs: number;
  readonly #deepIdleIntervalMs: number;
  #unchangedTicks = 0;
  #changedThisTick = false;
  #rereadRequested = false;
  /** A notice already set the pending timer; later notices keep its time. */
  #noticePending = false;
  #releaseTrigger: (() => void) | null = null;
  readonly #setTimer: NonNullable<DaemonFleetFactsObserverOptions["setTimer"]>;
  readonly #clearTimer: NonNullable<DaemonFleetFactsObserverOptions["clearTimer"]>;
  readonly #refs = new Map<FleetFactsDemand, number>();
  readonly #demandEpochs = new Map<FleetFactsDemand, number>();
  readonly #baselined = new Set<FleetFactsDemand>();
  readonly #waiters = new Set<ReadyWaiter>();
  readonly #pendingReads = new Map<"sessions" | "agents", Promise<unknown>>();
  readonly #freshness = {
    adopted: { status: "unknown", lastSuccessAt: null as number | null },
    sessions: { status: "unknown", lastSuccessAt: null as number | null },
    agents: { status: "unknown", lastSuccessAt: null as number | null },
  };
  #controller: AbortController | null = null;
  #sessionNames: readonly string[] | null = null;
  #adoptedNames: readonly string[] | null = null;
  #terminalTopology: readonly string[] | null = null;
  #agentFacts: AgentStateReading | null = null;
  #timer: ReturnType<typeof setTimeout> | null = null;
  #running: Promise<void> | null = null;
  #startQueued = false;
  #generation = 0;
  #demandVersion = 0;
  #diagnosticActiveOperations = 0;

  constructor(options: DaemonFleetFactsObserverOptions) {
    this.#options = options;
    this.#intervalMs = options.intervalMs ?? FLEET_FACTS_POLL_MS;
    this.#idleIntervalMs = Math.max(
      this.#intervalMs,
      options.idleIntervalMs ?? FLEET_FACTS_IDLE_POLL_MS,
    );
    this.#deepIdleIntervalMs = Math.max(
      this.#idleIntervalMs,
      options.deepIdleIntervalMs ?? FLEET_FACTS_DEEP_IDLE_POLL_MS,
    );
    this.#setTimer =
      options.setTimer ??
      ((callback, delayMs) => {
        const timer = setTimeout(callback, delayMs);
        timer.unref?.();
        return timer;
      });
    this.#clearTimer = options.clearTimer ?? clearTimeout;
  }

  acquire(demands: readonly FleetFactsDemand[]): { ready: Promise<void>; release: () => void } {
    const unique = new Set(demands);
    for (const demand of unique) {
      const previous = this.#refs.get(demand) ?? 0;
      this.#refs.set(demand, previous + 1);
      if (previous === 0) {
        this.#bumpDemandEpoch(demand);
        this.#demandVersion += 1;
      }
    }
    let resolveReady!: () => void;
    const ready = new Promise<void>((resolve) => {
      resolveReady = resolve;
    });
    const waiter = { demands: unique, resolve: resolveReady };
    // A new subscriber is activity: poll at the base rate again.
    this.#unchangedTicks = 0;
    this.#waiters.add(waiter);
    this.#settleWaiters();
    if (this.#options.readOnRequest !== false)
      this.#releaseTrigger ??= onFleetFactsReadRequested((timing) => this.requestRead(timing));
    this.#queueStart();
    let released = false;
    return {
      ready,
      release: () => {
        if (released) return;
        released = true;
        this.#waiters.delete(waiter);
        waiter.resolve();
        for (const demand of unique) {
          const next = Math.max(0, (this.#refs.get(demand) ?? 0) - 1);
          if (next === 0) {
            this.#refs.delete(demand);
            this.#bumpDemandEpoch(demand);
            this.#baselined.delete(demand);
            this.#freshness[demand].status = "inactive";
            if (demand === "sessions") this.#sessionNames = null;
            else if (demand === "adopted") this.#adoptedNames = null;
            else this.#agentFacts = null;
          } else this.#refs.set(demand, next);
        }
        if (this.#refs.size === 0) this.stop();
      },
    };
  }

  runOnce(): Promise<void> {
    return this.#runOnce(false);
  }

  /**
   * #979: read "now" instead of at the next tick (an agent flip or the
   * daemon's own mutation), or, for a tmux window or session notice, one base
   * interval after the first notice ("next-poll", #1034). A read already in
   * flight is followed by one more, so a change made during it is not missed.
   * Any trigger returns the poll to its base interval.
   */
  requestRead(timing: FleetFactsReadTiming = "now"): void {
    if (this.#refs.size === 0) return;
    this.#unchangedTicks = 0;
    if (timing === "next-poll") {
      if (this.#startQueued || this.#noticePending) return;
      this.#noticePending = true;
      // The poll that follows a running read is this notice's read.
      if (this.#running) return;
      if (this.#timer) this.#clearTimer(this.#timer);
      this.#schedulePoll(this.#intervalMs);
      return;
    }
    if (this.#running) {
      this.#rereadRequested = true;
      return;
    }
    if (this.#timer) {
      this.#clearTimer(this.#timer);
      this.#timer = null;
    }
    this.#queueStart();
  }

  #runOnce(onlyUnbaselined: boolean): Promise<void> {
    this.#startQueued = false;
    if (this.#running) return this.#running;
    this.#noticePending = false;
    if (this.#timer) {
      this.#clearTimer(this.#timer);
      this.#timer = null;
    }
    if (this.#refs.size === 0) return Promise.resolve();
    const generation = this.#generation;
    const demandVersion = this.#demandVersion;
    const wantsSessions =
      (this.#refs.has("sessions") && (!onlyUnbaselined || !this.#baselined.has("sessions"))) ||
      (this.#refs.has("adopted") && (!onlyUnbaselined || !this.#baselined.has("adopted")));
    const wantsAgents =
      this.#refs.has("agents") && (!onlyUnbaselined || !this.#baselined.has("agents"));
    const demandEpochs = new Map(this.#demandEpochs);
    this.#running = this.#cycle(generation, demandEpochs, wantsSessions, wantsAgents).finally(
      () => {
        this.#running = null;
        this.#controller = null;
        if (this.#refs.size === 0) return;
        // A connection can release the final demand and a replacement can
        // acquire the same observer while the retired tmux read is still in
        // flight. `stop()` generation-fences that read; once it settles, the
        // replacement must get its own baseline cycle instead of inheriting a
        // permanently pending readiness Promise.
        if (generation !== this.#generation) {
          this.#queueStart();
          return;
        }
        if (demandVersion !== this.#demandVersion && this.#hasUnbaselinedDemand()) {
          void this.#runOnce(true);
          return;
        }
        // Back off while nothing changes (perf F6); any change resets it.
        this.#unchangedTicks = this.#changedThisTick ? 0 : this.#unchangedTicks + 1;
        this.#changedThisTick = false;
        if (this.#rereadRequested) {
          this.#rereadRequested = false;
          this.#unchangedTicks = 0;
          this.#queueStart();
          return;
        }
        this.#schedulePoll(
          this.#unchangedTicks >= FLEET_FACTS_UNCHANGED_TICKS_BEFORE_DEEP_IDLE
            ? this.#deepIdleIntervalMs
            : this.#unchangedTicks >= FLEET_FACTS_UNCHANGED_TICKS_BEFORE_BACKOFF
              ? this.#idleIntervalMs
              : this.#intervalMs,
        );
      },
    );
    return this.#running;
  }

  #schedulePoll(delayMs: number): void {
    this.#timer = this.#setTimer(() => {
      this.#timer = null;
      void this.runOnce();
    }, delayMs);
  }

  #queueStart(): void {
    if (this.#running || this.#startQueued) return;
    this.#startQueued = true;
    queueMicrotask(() => {
      if (!this.#startQueued) return;
      this.#startQueued = false;
      void this.runOnce();
    });
  }

  stop(): void {
    this.#generation += 1;
    this.#releaseTrigger?.();
    this.#releaseTrigger = null;
    this.#rereadRequested = false;
    this.#noticePending = false;
    this.#controller?.abort();
    this.#freshness.sessions.status = "stopped";
    this.#freshness.adopted.status = "stopped";
    this.#freshness.agents.status = "stopped";
    if (this.#timer) this.#clearTimer(this.#timer);
    this.#timer = null;
    this.#startQueued = false;
    this.#refs.clear();
    this.#baselined.clear();
    this.#sessionNames = null;
    this.#adoptedNames = null;
    this.#terminalTopology = null;
    this.#agentFacts = null;
    for (const waiter of this.#waiters) waiter.resolve();
    this.#waiters.clear();
  }

  demandSnapshot(): Readonly<Record<FleetFactsDemand, number>> {
    return {
      sessions: this.#refs.get("sessions") ?? 0,
      adopted: this.#refs.get("adopted") ?? 0,
      agents: this.#refs.get("agents") ?? 0,
    };
  }

  /** Passive freshness only; never probes or starts a cycle. */
  freshnessSnapshot() {
    return {
      sessions: { ...this.#freshness.sessions },
      adopted: { ...this.#freshness.adopted },
      agents: { ...this.#freshness.agents },
      pendingReads: this.#pendingReads.size,
    };
  }

  async #read<T>(
    kind: "sessions" | "agents",
    read: (signal?: AbortSignal) => Promise<T | null>,
    signal: AbortSignal,
    generation: number,
    demandEpochs: ReadonlyMap<FleetFactsDemand, number>,
  ): Promise<T | null> {
    const mark = (status: string) => {
      for (const demand of kind === "sessions"
        ? (["sessions", "adopted"] as const)
        : (["agents"] as const)) {
        if (generation !== this.#generation || !this.#sameDemandEpoch(demand, demandEpochs))
          continue;
        this.#freshness[demand].status = status;
      }
    };
    if (this.#pendingReads.has(kind)) {
      mark("blocked");
      return null; // quarantine noncooperative injected readers
    }
    let done!: () => void;
    let timedOut = false;
    const cancelled = new Promise<null>((resolve) => {
      done = () => resolve(null);
    });
    const controller = new AbortController();
    const abort = () => {
      controller.abort();
      done();
    };
    signal.addEventListener("abort", abort, { once: true });
    const timer = setTimeout(() => {
      timedOut = true;
      abort();
    }, this.#options.readTimeoutMs ?? 6000);
    timer.unref?.();
    let pending: Promise<T | null>;
    try {
      pending = Promise.resolve(read(controller.signal)).catch(() => null);
    } catch {
      pending = Promise.resolve(null);
    }
    this.#pendingReads.set(kind, pending);
    void pending.finally(() => {
      if (this.#pendingReads.get(kind) === pending) this.#pendingReads.delete(kind);
    });
    if (signal.aborted) abort();
    try {
      const value = await Promise.race([pending, cancelled]);
      if (generation !== this.#generation || signal.aborted) return null;
      if (value === null) mark(timedOut ? "deadline" : "failed");
      return value;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
    }
  }

  async #cycle(
    generation: number,
    demandEpochs: ReadonlyMap<FleetFactsDemand, number>,
    wantsSessions: boolean,
    wantsAgents: boolean,
  ): Promise<void> {
    const controller = new AbortController();
    this.#controller = controller;
    const finish = this.#beginDiagnostic(wantsSessions, wantsAgents);
    let sessions: SessionCompositionFacts | null;
    let agents: AgentStateReading | null;
    try {
      [sessions, agents] = await Promise.all([
        wantsSessions
          ? this.#read(
              "sessions",
              this.#options.readSessions,
              controller.signal,
              generation,
              demandEpochs,
            )
          : Promise.resolve(null),
        wantsAgents
          ? this.#read(
              "agents",
              this.#options.readAgents,
              controller.signal,
              generation,
              demandEpochs,
            )
          : Promise.resolve(null),
      ]);
    } catch (error) {
      finish(false);
      throw error;
    }
    try {
      if (generation !== this.#generation) {
        finish(true);
        return;
      }
      if (wantsSessions && sessions) {
        const acceptSessions = this.#sameDemandEpoch("sessions", demandEpochs);
        const acceptAdopted = this.#sameDemandEpoch("adopted", demandEpochs);
        if (acceptSessions) {
          this.#baselined.add("sessions");
          this.#freshness.sessions = { status: "fresh", lastSuccessAt: Date.now() };
        }
        if (acceptAdopted) {
          this.#baselined.add("adopted");
          this.#freshness.adopted = { status: "fresh", lastSuccessAt: Date.now() };
        }
        this.#acceptSessions(sessions, acceptSessions, acceptAdopted);
      }
      if (wantsAgents && agents && this.#sameDemandEpoch("agents", demandEpochs)) {
        this.#baselined.add("agents");
        this.#freshness.agents = { status: "fresh", lastSuccessAt: Date.now() };
        this.#acceptAgents(agents);
      }
      this.#settleWaiters();
      finish((!wantsSessions || sessions !== null) && (!wantsAgents || agents !== null));
    } catch (error) {
      finish(false);
      throw error;
    }
  }

  #beginDiagnostic(wantsSessions: boolean, wantsAgents: boolean): (succeeded: boolean) => void {
    const diagnostics = this.#options.diagnostics;
    if (!diagnostics) return () => undefined;
    let traceId: string;
    let startedAtMicros: number;
    try {
      traceId = diagnostics.createTraceId();
      startedAtMicros = diagnostics.nowMicros();
    } catch {
      return () => undefined;
    }
    this.#diagnosticActiveOperations += 1;
    const publish = (
      phase: DaemonFleetFactsObserverDiagnostic["phase"],
      atMicros: number,
      succeeded?: boolean,
    ): void => {
      try {
        diagnostics.publish({
          operation: "fleet-cycle",
          phase,
          traceId,
          processId: `daemon:${process.pid}`,
          clockId: "node-performance-now",
          clockKind: "performance-now",
          atMicros,
          activeOperations: this.#diagnosticActiveOperations,
          sessions: wantsSessions,
          agents: wantsAgents,
          ...(succeeded === undefined ? {} : { succeeded }),
          ...(phase === "end" ? { freshness: this.freshnessSnapshot() } : {}),
        });
      } catch {
        // Fleet observation remains authoritative when diagnostics fail.
      }
    };
    publish("begin", startedAtMicros);
    try {
      (diagnostics.queueMicrotask ?? queueMicrotask)(() => {
        try {
          publish("event-loop-sentinel", diagnostics.nowMicros());
        } catch {
          // Diagnostics are fail-open.
        }
      });
    } catch {
      // Diagnostics are fail-open.
    }
    let finished = false;
    return (succeeded) => {
      if (finished) return;
      finished = true;
      let atMicros = startedAtMicros;
      try {
        atMicros = diagnostics.nowMicros();
      } catch {
        // The operation still settles if the optional clock fails.
      }
      publish("end", atMicros, succeeded);
      this.#diagnosticActiveOperations = Math.max(0, this.#diagnosticActiveOperations - 1);
    };
  }

  #acceptSessions(
    next: SessionCompositionFacts,
    acceptSessions: boolean,
    acceptAdopted: boolean,
  ): void {
    if (acceptSessions) {
      const previous = this.#sessionNames;
      const previousTopology = this.#terminalTopology;
      if (!previous) this.#changedThisTick = true;
      this.#sessionNames = next.sessions;
      this.#terminalTopology = next.terminalTopology ?? next.sessions;
      if (previous && JSON.stringify(previous) !== JSON.stringify(next.sessions)) {
        this.#changedThisTick = true;
        this.#options.onSessionsChanged();
      }
      if (
        previousTopology &&
        JSON.stringify(previousTopology) !== JSON.stringify(this.#terminalTopology)
      ) {
        this.#changedThisTick = true;
        this.#options.onTerminalTopologyChanged?.();
      }
    }
    if (acceptAdopted) {
      const previous = this.#adoptedNames;
      this.#adoptedNames = next.adopted;
      if (previous && JSON.stringify(previous) !== JSON.stringify(next.adopted)) {
        this.#changedThisTick = true;
        this.#options.onAdoptedChanged();
      }
    }
  }

  #acceptAgents(next: AgentStateReading): void {
    const previous = this.#agentFacts;
    this.#agentFacts = next;
    if (!previous) {
      // A baseline read is not an idle tick.
      this.#changedThisTick = true;
      return;
    }
    const changed = diffChangedSessions(previous, next);
    if (changed.length > 0) {
      this.#changedThisTick = true;
      this.#options.onAgentSessionsChanged(changed);
    }
    for (const completion of diffTurnCompletions(previous, next))
      this.#options.onAgentTurnCompleted(completion);
  }

  #settleWaiters(): void {
    for (const waiter of this.#waiters) {
      if (![...waiter.demands].every((demand) => this.#baselined.has(demand))) continue;
      this.#waiters.delete(waiter);
      waiter.resolve();
    }
  }

  #hasUnbaselinedDemand(): boolean {
    for (const demand of this.#refs.keys()) {
      if (!this.#baselined.has(demand)) return true;
    }
    return false;
  }

  #bumpDemandEpoch(demand: FleetFactsDemand): void {
    this.#demandEpochs.set(demand, (this.#demandEpochs.get(demand) ?? 0) + 1);
  }

  #sameDemandEpoch(
    demand: FleetFactsDemand,
    captured: ReadonlyMap<FleetFactsDemand, number>,
  ): boolean {
    return (
      this.#refs.has(demand) &&
      (captured.get(demand) ?? 0) === (this.#demandEpochs.get(demand) ?? 0)
    );
  }
}

export function parseSessionCompositionFacts(raw: string): SessionCompositionFacts {
  const sessions = new Set<string>();
  const adopted = new Set<string>();
  const terminalTopology: string[] = [];
  for (const line of raw.split("\n")) {
    if (!line) continue;
    const [name = "", adoptedFlag = ""] = line.split("\t");
    if (!name) continue;
    sessions.add(name);
    if (adoptedFlag === "1" && isVisibleFleetSession(name)) adopted.add(name);
    terminalTopology.push(line);
  }
  return {
    sessions: [...sessions].sort(),
    adopted: [...adopted].sort(),
    terminalTopology: terminalTopology.sort(),
  };
}

export function parseAgentStateFacts(raw: string): AgentStateReading {
  const result = new Map<string, Map<string, AgentPaneStateReading>>();
  for (const line of raw.split("\n")) {
    const fields = line.split("\t");
    if (fields.length < 4 || fields.length > 5 || !fields[0] || !/^%[0-9]+$/u.test(fields[1] ?? ""))
      continue;
    let panes = result.get(fields[0]);
    if (!panes) {
      panes = new Map();
      result.set(fields[0], panes);
    }
    panes.set(fields[1]!, {
      paneStamp: fields[2] || null,
      state: fields[3] ?? "",
      command: fields[4] ?? "",
    });
  }
  return result;
}

/** One lazy authority pin per observer generation, with genuinely asynchronous reads. */
export function createDefaultFleetFactsReaders(): Pick<
  DaemonFleetFactsObserverOptions,
  "readSessions" | "readAgents"
> {
  let runner: ReturnType<typeof createPinnedWorkspaceTmuxAsyncRunner> | null = null;
  const execute = async (args: readonly string[], signal?: AbortSignal) => {
    try {
      runner ??= createPinnedWorkspaceTmuxAsyncRunner(resolveWorkspacePaneTmuxAuthority());
      return await runner(args, signal);
    } catch {
      return null;
    }
  };
  return createSharedFleetFactsReaders(execute);
}

/**
 * How often subscribed clients' tmux facts (sessions, panes, agent stamps) are
 * read. Hook-stamped agent changes reach clients within one tick, so 500 ms
 * keeps a state flip visible within 1 s (#716). One `list-panes -a` per tick,
 * only while a client is subscribed.
 */
export const FLEET_FACTS_POLL_MS = 500;
/**
 * After this many ticks in a row with no change, re-read every
 * {@link FLEET_FACTS_IDLE_POLL_MS} instead (perf F6). With the app connected
 * and nothing happening, the 500 ms poll was most of the daemon's idle CPU.
 * Any change returns to 500 ms on the next tick, and 1 s still keeps an agent
 * flip visible within about 1 s (#716).
 */
export const FLEET_FACTS_UNCHANGED_TICKS_BEFORE_BACKOFF = 10;
export const FLEET_FACTS_IDLE_POLL_MS = 1_000;
/**
 * #979: after this many unchanged ticks in a row (about a minute), re-read
 * every {@link FLEET_FACTS_DEEP_IDLE_POLL_MS}. Sessions with an open control
 * channel still see an agent flip at once through the `@agent_state`
 * subscription, and the daemon's own mutations trigger a read. A window or
 * session notice reads within 500 ms; any change or trigger returns to 500 ms.
 */
export const FLEET_FACTS_UNCHANGED_TICKS_BEFORE_DEEP_IDLE = 60;
export const FLEET_FACTS_DEEP_IDLE_POLL_MS = 5_000;

export const SESSION_COMPOSITION_TMUX_ARGS = [
  "list-panes",
  "-a",
  "-F",
  [
    "#{session_name}",
    "#{@tmux_ide_adopted}",
    "#{pid}",
    "#{session_id}",
    "#{session_created}",
    "#{window_id}",
    "#{pane_id}",
    "#{window_panes}",
    "#{session_windows}",
    "#{@tmux_ide_pane_id}",
    "#{@tmux_ide_window_id}",
  ].join("\t"),
] as const;

export async function readSessionCompositionFacts(
  signal?: AbortSignal,
): Promise<SessionCompositionFacts | null> {
  return createDefaultFleetFactsReaders().readSessions(signal);
}

export const AGENT_STATE_TMUX_ARGS = [
  "list-panes",
  "-a",
  "-F",
  "#{session_name}\t#{pane_id}\t#{@tmux_ide_pane_id}\t#{@agent_state}\t#{pane_current_command}",
] as const;

export async function readAgentStateFacts(signal?: AbortSignal): Promise<AgentStateReading | null> {
  return createDefaultFleetFactsReaders().readAgents(signal);
}

/** Agent columns are excluded from the session topology projection. */
export const FLEET_FACTS_TMUX_ARGS = [
  "list-panes",
  "-a",
  "-F",
  `${SESSION_COMPOSITION_TMUX_ARGS[3]}\t#{@agent_state}\t#{pane_current_command}`,
] as const;

/** Share only an outstanding read; completed snapshots are never cached. */
export function createSharedFleetFactsReaders(
  run: (args: readonly string[], signal?: AbortSignal) => string | null | Promise<string | null>,
  isAbsentServer: (error: unknown) => boolean | Promise<boolean> = () => false,
): Pick<DaemonFleetFactsObserverOptions, "readSessions" | "readAgents"> {
  interface Pending {
    controller: AbortController;
    result: Promise<string | null>;
    readers: number;
  }
  let pending: Pending | null = null;
  const read = async (signal?: AbortSignal): Promise<string | null> => {
    if (signal?.aborted) return null;
    if (!pending) {
      const controller = new AbortController();
      const entry: Pending = {
        controller,
        readers: 0,
        result: Promise.resolve().then(() => run(FLEET_FACTS_TMUX_ARGS, controller.signal)),
      };
      entry.result = entry.result.finally(() => {
        if (pending === entry) pending = null;
      });
      pending = entry;
    }
    const entry = pending;
    entry.readers += 1;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      entry.readers -= 1;
      if (entry.readers === 0) {
        if (pending === entry) pending = null;
        entry.controller.abort();
      }
    };
    signal?.addEventListener("abort", release, { once: true });
    try {
      // Keep the promise outstanding for a noncooperative runner so the
      // observer's per-kind quarantine remains effective after cancellation.
      const raw = await entry.result;
      return signal?.aborted ? null : raw;
    } catch (error) {
      if (signal?.aborted) return null;
      throw error;
    } finally {
      signal?.removeEventListener("abort", release);
      release();
    }
  };
  return {
    readSessions: async (signal) => {
      try {
        const raw = await read(signal);
        return raw === null
          ? null
          : parseSessionCompositionFacts(
              raw
                .split("\n")
                .map((line) => line.split("\t").slice(0, 11).join("\t"))
                .join("\n"),
            );
      } catch (error) {
        // No server is an authoritative empty catalog; a failed read is not.
        return (await isAbsentServer(error)) && !signal?.aborted
          ? parseSessionCompositionFacts("")
          : null;
      }
    },
    readAgents: async (signal) => {
      try {
        const raw = await read(signal);
        return raw === null
          ? null
          : parseAgentStateFacts(
              raw
                .split("\n")
                .map((line) => {
                  const fields = line.split("\t");
                  if (fields.length !== 13) return "";
                  return [fields[0], fields[6], fields[9], fields[11], fields[12]].join("\t");
                })
                .join("\n"),
            );
      } catch (error) {
        // The same for agents, so a subscriber gets its answer (#1085). That
        // completes no turn: a completed turn needs its pane in both reads.
        return (await isAbsentServer(error)) && !signal?.aborted ? new Map() : null;
      }
    },
  };
}
