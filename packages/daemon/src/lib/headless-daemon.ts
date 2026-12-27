import {
  assertCanonicalDaemonServerIntent,
  daemonServerProofPending,
  type CanonicalDaemonBootstrapDependencies,
} from "./canonical-daemon-bootstrap.ts";
import { resolveTmuxServerIntent } from "./runtime-namespace.ts";
import {
  canonicalDaemonUrl,
  matchesCanonicalDaemonPredecessor,
  type CanonicalDaemonPredecessor,
  getCanonicalDaemonInfoPath,
  prepareCanonicalDaemonInfoForBootstrap,
  isCanonicalDaemonAlive,
  isCanonicalDaemonRecordOwnerProvenDead,
  probeCanonicalDaemonHealth,
  probeCanonicalDaemonIdentity,
  warnOnDaemonVersionSkew,
  type CanonicalDaemonInfoState,
  type CanonicalDaemonInfo,
} from "./canonical-daemon.ts";
import {
  DAEMON_WIRE_PROTOCOL_VERSION,
  isDaemonWireProtocolCompatible,
  type DaemonHealth,
  type DaemonIdentity,
} from "@tmux-ide/contracts";
import {
  startEmbeddedDaemon,
  type EmbeddedDaemonHandle,
  type EmbeddedDaemonOptions,
} from "./daemon-embed.ts";
import { DaemonBootstrapError } from "@tmux-ide/daemon-client/bootstrap-coordinator";
import { DaemonStartupError, IdeError } from "./errors.ts";
import { logger, reserveStdoutForProtocol } from "./log.ts";
import { generateAuthToken } from "./auth-token.ts";
import type { DaemonRestartRequest } from "./daemon-restart-request.ts";
import type { CrashSnapshotSource } from "./daemon-crash-snapshot.ts";

export interface HeadlessDaemonOptions {
  readonly tmuxServerIntent?: ReturnType<typeof resolveTmuxServerIntent>;
  readonly supervisionId?: string;
  /** Managed launch receipt, only after this process wins election and is attachable. */
  readonly onOwnedReady?: (info: CanonicalDaemonInfo) => void;
  readonly port?: string | number;
  readonly json?: boolean;
  /** @internal Compatibility only for the retired per-session daemon entrypoint. */
  readonly sessionName?: string;
  /** Product version is diagnostic only; protocol compatibility is authoritative. */
  readonly expectedVersion?: string;
  /** The crash snapshot's file and builder, from the chrome adapter (#783). */
  readonly crashSnapshotSource?: CrashSnapshotSource;
}

export interface HeadlessDaemonDependencies {
  readonly inspectCanonicalDaemonInfo: () => CanonicalDaemonInfoState;
  readonly isCanonicalDaemonAlive: (info: CanonicalDaemonInfo) => Promise<boolean>;
  readonly isCanonicalDaemonRecordOwnerProvenDead: (
    state: Exclude<CanonicalDaemonInfoState, { status: "missing" }>,
  ) => Promise<boolean>;
  readonly probeCanonicalDaemonHealth: (info: CanonicalDaemonInfo) => Promise<DaemonHealth | null>;
  readonly probeCanonicalDaemonIdentity: (
    info: CanonicalDaemonInfo,
    signal?: AbortSignal,
    includeTmuxServerProof?: boolean,
  ) => Promise<DaemonIdentity | null>;
  readonly startEmbeddedDaemon: (opts: EmbeddedDaemonOptions) => Promise<EmbeddedDaemonHandle>;
  readonly writeStdout: (line: string) => void;
  readonly onSignal: (signal: NodeJS.Signals, listener: () => void) => void;
  readonly offSignal: (signal: NodeJS.Signals, listener: () => void) => void;
  /** Ends the process when a signalled stop misses its deadline. Defaults to process.exit. */
  readonly exit?: (code: number) => void;
  /** How long a signalled stop may go without progress. Defaults to SIGNAL_STOP_DEADLINE_MS. */
  readonly signalStopDeadlineMs?: number;
  /** How long a signalled stop may take in all. Defaults to SIGNAL_STOP_MAX_MS. */
  readonly signalStopMaxMs?: number;
  /** This side's proof of the requested tmux server. Defaults to the bootstrap's own tmux read. */
  readonly serverProof?: CanonicalDaemonBootstrapDependencies["serverProof"];
  /** How long a just-published generation may take to become attachable. Defaults to 15 s. */
  readonly attachabilityTimeoutMs?: number;
  /** The pause before a generation that could not prove its server is started again. */
  readonly delay?: (ms: number) => Promise<void>;
}

/**
 * A SIGTERM or SIGINT is a promise to the supervisor that this process ends.
 * A teardown that has not finished by then is abandoned: the daemon says what
 * was still open, withdraws daemon.json and exits non-zero (#839).
 */
export const SIGNAL_STOP_DEADLINE_MS = 10_000;
/**
 * A slow stop that still completes teardown steps is not hung: the deadline
 * above counts from the last step that settled, and this bounds the whole
 * stop. So a teardown that hangs exits 10 s after its last progress, and one
 * that keeps moving exits at 25 s at the latest. That stays under the 30 s the
 * launchd and systemd units grant before they kill the process themselves.
 */
export const SIGNAL_STOP_MAX_MS = 25_000;
export const SIGNAL_STOP_TIMEOUT_EXIT_CODE = 1;

interface HeadlessLifecycle {
  restart?: DaemonRestartRequest;
  predecessor?: CanonicalDaemonPredecessor;
  generations: number;
  /** Why the next generation starts: "initial", or what retired the previous one. */
  startReason: string;
  /** Consecutive restarts of a generation that could not prove its own tmux server. */
  ownServerProofRestarts?: number;
  /**
   * The port the previous generation served on. A restart in place keeps it
   * when it can, so a client reconnects where it was instead of having to
   * find the daemon again.
   */
  lastPort?: number;
}

function activeResourceCounts(): Record<string, number> {
  const counts: Record<string, number> = {};
  try {
    for (const name of process.getActiveResourcesInfo()) counts[name] = (counts[name] ?? 0) + 1;
  } catch {
    /* Diagnostics only. */
  }
  return counts;
}

const defaultDependencies: HeadlessDaemonDependencies = {
  inspectCanonicalDaemonInfo: prepareCanonicalDaemonInfoForBootstrap,
  isCanonicalDaemonAlive,
  isCanonicalDaemonRecordOwnerProvenDead,
  probeCanonicalDaemonHealth,
  probeCanonicalDaemonIdentity,
  startEmbeddedDaemon,
  writeStdout: (line) => process.stdout.write(`${line}\n`),
  onSignal: (signal, listener) => process.on(signal, listener),
  offSignal: (signal, listener) => process.off(signal, listener),
};

function parsePort(value: string | number | undefined): number | undefined {
  if (value == null) return undefined;
  const port = typeof value === "number" ? value : Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new IdeError(`Invalid daemon port: ${String(value)}`, {
      code: "USAGE",
      exitCode: 2,
    });
  }
  return port;
}

function emitStatus(
  deps: HeadlessDaemonDependencies,
  json: boolean,
  status: "ready" | "already-running",
  info: Pick<CanonicalDaemonInfo, "pid" | "port" | "bindHostname">,
): void {
  const apiBaseUrl = canonicalDaemonUrl("http", info.bindHostname, info.port);
  if (json) {
    deps.writeStdout(JSON.stringify({ status, pid: info.pid, port: info.port, apiBaseUrl }));
    return;
  }
  if (status === "already-running") {
    deps.writeStdout(`Canonical daemon already running: ${apiBaseUrl} (pid ${info.pid})`);
  } else {
    deps.writeStdout(`Canonical daemon ready: ${apiBaseUrl} (pid ${info.pid})`);
  }
}

function assertProtocolCompatible(info: CanonicalDaemonInfo, health: DaemonHealth): void {
  if (info.protocolVersion !== health.protocolVersion) {
    throw new IdeError(
      `Canonical daemon protocol disagreement: daemon.json reports ${info.protocolVersion}, ` +
        `/health reports ${health.protocolVersion}. Refusing takeover.`,
      { code: "DAEMON_PROTOCOL_MISMATCH", exitCode: 2 },
    );
  }
  if (!isDaemonWireProtocolCompatible(info.protocolVersion)) {
    throw new IdeError(
      `Canonical daemon protocol ${info.protocolVersion} is incompatible with ` +
        `this CLI (expected ${DAEMON_WIRE_PROTOCOL_VERSION}). Refusing takeover.`,
      { code: "DAEMON_PROTOCOL_MISMATCH", exitCode: 2 },
    );
  }
}

function assertIdentityMatches(info: CanonicalDaemonInfo, identity: DaemonIdentity): void {
  if (
    identity.instanceId !== info.instanceId ||
    identity.pid !== info.pid ||
    identity.protocolVersion !== info.protocolVersion ||
    identity.startedAt !== info.startedAt
  ) {
    throw new IdeError(
      "Canonical daemon identity probe does not match daemon.json. Refusing takeover or reuse.",
      { code: "DAEMON_IDENTITY_MISMATCH", exitCode: 2 },
    );
  }
  if (identity.productVersion !== info.productVersion) {
    console.warn(
      `[tmux-ide] canonical daemon product-version metadata differs: daemon.json reports ` +
        `"${info.productVersion}" but /identity reports "${identity.productVersion}". ` +
        `Product version is diagnostic; compatibility is governed by protocol and instance identity.`,
    );
  }
}

async function assertAttachableDaemon(
  deps: HeadlessDaemonDependencies,
  info: CanonicalDaemonInfo,
  options: HeadlessDaemonOptions,
): Promise<void> {
  const identity = await deps.probeCanonicalDaemonIdentity(
    info,
    undefined,
    Boolean(options.tmuxServerIntent),
  );
  if (!identity) {
    throw new IdeError(
      `Canonical daemon PID ${info.pid} is alive but its identity endpoint is unavailable. ` +
        "Refusing takeover.",
      { code: "DAEMON_IDENTITY_UNAVAILABLE", exitCode: 1 },
    );
  }
  assertIdentityMatches(info, identity);
  // The first read is the one just made; the proof's own retries read again,
  // or they would only ever see this identity without its proof.
  let first = true;
  await assertCanonicalDaemonServerIntent(info, options.tmuxServerIntent ?? null, {
    ...(deps.serverProof ? { serverProof: deps.serverProof } : {}),
    identity: async () => {
      if (first) {
        first = false;
        return identity;
      }
      return deps.probeCanonicalDaemonIdentity(info, undefined, true);
    },
  });
  const health = await deps.probeCanonicalDaemonHealth(info);
  if (!health) {
    throw new IdeError(
      `Canonical daemon PID ${info.pid} is alive but its health endpoint is unavailable. ` +
        `Refusing takeover.`,
      { code: "DAEMON_UNHEALTHY", exitCode: 1 },
    );
  }
  assertProtocolCompatible(info, health);
  if (options.expectedVersion) warnOnDaemonVersionSkew(info, options.expectedVersion);
  if (health.productVersion !== info.productVersion) {
    console.warn(
      `[tmux-ide] canonical daemon product-version metadata differs: daemon.json reports ` +
        `"${info.productVersion}" but /health reports "${health.productVersion}". ` +
        `Wire compatibility is governed independently by protocolVersion.`,
    );
  }
}

async function findLiveCanonicalDaemon(
  deps: HeadlessDaemonDependencies,
  options: HeadlessDaemonOptions,
  predecessor?: CanonicalDaemonPredecessor,
): Promise<CanonicalDaemonInfo | null> {
  const existing = deps.inspectCanonicalDaemonInfo();
  if (options.supervisionId) {
    const binding =
      existing.status === "reserved"
        ? existing.reservation.supervisionId
        : existing.status === "valid"
          ? existing.info.supervisionId
          : undefined;
    if (binding !== options.supervisionId)
      throw new IdeError("Matching supervisor reservation is required before startup", {
        code: "DAEMON_SUPERVISOR_RESERVATION_REQUIRED",
        exitCode: 1,
      });
    if (
      existing.status === "reserved" ||
      matchesCanonicalDaemonPredecessor(existing, predecessor, options.supervisionId)
    )
      return null;
  }
  if (existing.status === "missing") return null;
  if (existing.status === "invalid" || existing.status === "reserved") {
    if (await deps.isCanonicalDaemonRecordOwnerProvenDead(existing)) {
      // The process which wins the atomic startup claim removes stale state.
      return null;
    }
    throw new IdeError(
      `Canonical daemon metadata at ${getCanonicalDaemonInfoPath()} is ${existing.reason}. ` +
        (existing.recoveryDetail
          ? `Permission recovery refused: ${existing.recoveryDetail}. `
          : "") +
        "Its owner is not proven dead, so another daemon will not be started.",
      { code: "DAEMON_INFO_INVALID", exitCode: 1 },
    );
  }
  if (!(await deps.isCanonicalDaemonAlive(existing.info))) {
    // The process which wins the atomic startup claim removes stale state.
    return null;
  }
  await assertAttachableDaemon(deps, existing.info, options);
  return existing.info;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** How often a restarted generation that cannot prove its own tmux server is started again. */
export const OWN_SERVER_PROOF_RESTARTS = 4;

/**
 * A generation this daemon just started and published could not prove its
 * own tmux server in the handshake: the proof timed out on a slow tmux, or was
 * read while the server was being replaced (soak o3: the first generation of a
 * restarted daemon; the kill-server harness: the first generation and restarts
 * in place). That is not another daemon managing another server, so the
 * process must not exit at once: the generation is started again after a
 * short, growing pause, a bounded number of times. A server intent that is
 * really wrong still ends the process, after the last try. A proof that names
 * another server (mismatch) is not retried: it ends the process at once, as
 * before.
 */
export function ownServerProofRetry(
  error: unknown,
  state: { readonly startReason: string; readonly restarts: number },
): { delayMs: number } | null {
  if (
    !(error instanceof DaemonBootstrapError) ||
    error.reason !== "tmux-server-unproven" ||
    state.restarts >= OWN_SERVER_PROOF_RESTARTS
  )
    return null;
  return { delayMs: 250 * (state.restarts + 1) };
}

/** How often a restart in place is tried again before its failure ends the process. */
const RESTART_TRIES = 3;

const DAEMON_ATTACHABILITY_TIMEOUT_MS = 15_000;
const DAEMON_ATTACHABILITY_POLL_MS = 25;

function isTransientAttachabilityError(error: unknown): boolean {
  return (
    (error instanceof IdeError &&
      (error.code === "DAEMON_IDENTITY_UNAVAILABLE" || error.code === "DAEMON_UNHEALTHY")) ||
    // A generation started on a replaced tmux server proves it a moment
    // later (soak o3: the daemon exited at startup instead of waiting).
    daemonServerProofPending(error)
  );
}

async function waitForAttachableDaemon(
  deps: HeadlessDaemonDependencies,
  info: CanonicalDaemonInfo,
  options: HeadlessDaemonOptions,
  timeoutMs = DAEMON_ATTACHABILITY_TIMEOUT_MS,
  shouldAbort: (error: unknown) => boolean = () => false,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    try {
      await assertAttachableDaemon(deps, info, options);
      return;
    } catch (error) {
      if (!isTransientAttachabilityError(error)) throw error;
      if (shouldAbort(error) || Date.now() >= deadline) throw error;
    }
    await delay(DAEMON_ATTACHABILITY_POLL_MS);
  }
}

function publishedStartupGraceMs(state: CanonicalDaemonInfoState): number {
  if (state.status !== "valid") return 0;
  const startedAt = Date.parse(state.info.startedAt);
  if (!Number.isFinite(startedAt)) return 0;
  return Math.max(0, DAEMON_ATTACHABILITY_TIMEOUT_MS - Math.max(0, Date.now() - startedAt));
}

async function waitForCanonicalWinner(
  deps: HeadlessDaemonDependencies,
  options: HeadlessDaemonOptions,
  timeoutMs = 15_000,
): Promise<CanonicalDaemonInfo | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const winner = await findLiveCanonicalDaemon(deps, options);
      if (winner) return winner;
    } catch (error) {
      if (!isTransientAttachabilityError(error)) throw error;
      // The claim winner has published enough metadata to identify its PID but
      // has not completed the endpoint handshake yet.
    }
    await delay(25);
  }
  return null;
}

/**
 * Own the canonical daemon in the current foreground process.
 *
 * This function never forks. A desktop host should spawn the installed
 * executable with argv `["--headless"]`, wait for daemon.json + `/health`, and
 * retain the child as its daemon owner. SIGINT/SIGTERM and the daemon shutdown
 * action converge on the same idempotent EmbeddedDaemonHandle.stop() path.
 */
export async function runHeadlessDaemon(
  options: HeadlessDaemonOptions = {},
  deps: HeadlessDaemonDependencies = defaultDependencies,
): Promise<"stopped" | "already-running"> {
  options = {
    ...options,
    tmuxServerIntent:
      options.tmuxServerIntent === undefined ? resolveTmuxServerIntent() : options.tmuxServerIntent,
  };
  let restoreTmuxWorkspaces = false;
  // With --json, stdout is the status document for whoever started the
  // daemon; log records, also warnings and "stream closed", go to stderr.
  if (options.json === true) reserveStdoutForProtocol();
  const lifecycle: HeadlessLifecycle = { generations: 0, startReason: "initial" };
  while (true) {
    const result = await runHeadlessDaemonGeneration(
      options,
      deps,
      restoreTmuxWorkspaces,
      lifecycle,
    );
    if (result !== "restart") return result;
    restoreTmuxWorkspaces = true;
  }
}

async function runHeadlessDaemonGeneration(
  options: HeadlessDaemonOptions,
  deps: HeadlessDaemonDependencies,
  restoreTmuxWorkspaces: boolean,
  lifecycle: HeadlessLifecycle,
): Promise<"stopped" | "already-running" | "restart"> {
  const requestedPort = parsePort(lifecycle.restart?.port ?? options.port);
  // Nobody asked for a port: prefer the one the previous generation had.
  let port = requestedPort ?? lifecycle.lastPort;
  const generation = (lifecycle.generations += 1);
  const startReason = lifecycle.startReason;
  const generationStartedAt = performance.now();
  let restartRequested = false;
  let stopStarted = false;
  let handle: EmbeddedDaemonHandle | null = null;
  let signalRequested = false;
  /** What asked this generation to retire; logged with the timings. */
  let retireTrigger: string | null = null;
  const deadlineMs = deps.signalStopDeadlineMs ?? SIGNAL_STOP_DEADLINE_MS;
  let deadlineTimer: ReturnType<typeof setInterval> | null = null;
  let rejectDeadline!: (error: Error) => void;
  const deadlineExceeded = new Promise<never>((_resolve, reject) => {
    rejectDeadline = reject;
  });
  deadlineExceeded.catch(() => undefined);
  const maxMs = Math.max(deadlineMs, deps.signalStopMaxMs ?? SIGNAL_STOP_MAX_MS);
  let signalledAt = 0;
  let lastProgress = "";
  let lastProgressAt = 0;
  const readStop = () => {
    try {
      return handle?.stopDiagnostics?.() ?? null;
    } catch {
      return null; // Diagnostics never block the exit.
    }
  };
  const progressOf = (stop: ReturnType<typeof readStop>): string =>
    stop ? `${stop.completed.length}:${stop.stepsSettled}` : "";
  const abandonStop = (
    signal: NodeJS.Signals | "restart",
    stop: ReturnType<typeof readStop>,
  ): void => {
    const now = performance.now();
    logger.error("daemon-lifecycle", "stop missed the signal deadline; exiting anyway", {
      signal,
      trigger: retireTrigger,
      deadlineMs,
      maxMs,
      waitedMs: Math.round(now - signalledAt),
      sinceLastProgressMs: Math.round(now - lastProgressAt),
      generation,
      startReason,
      generationInstanceId: handle?.instanceId ?? null,
      phase: !handle ? "starting" : stopStarted ? "stopping" : "running",
      stuckStage: stop?.stage ?? null,
      stuckStageMs: stop?.stageMs ?? null,
      openSteps: stop?.openSteps ?? [],
      stepsSettled: stop?.stepsSettled ?? 0,
      completedStages: stop?.completed ?? [],
      activeResources: activeResourceCounts(),
    });
    try {
      handle?.abandon?.();
    } catch {
      /* The exit below still ends the owner. */
    }
    (deps.exit ?? ((code: number) => process.exit(code)))(SIGNAL_STOP_TIMEOUT_EXIT_CODE);
    rejectDeadline(
      new IdeError(`Daemon stop did not finish within its deadline after ${signal}`, {
        code: "DAEMON_STOP_TIMEOUT",
        exitCode: SIGNAL_STOP_TIMEOUT_EXIT_CODE,
      }),
    );
  };
  /** Looked at a few times per deadline: has the teardown moved, and how long has it been? */
  const watchStop = (signal: NodeJS.Signals | "restart"): void => {
    const stop = readStop();
    const now = performance.now();
    const progress = progressOf(stop);
    if (progress !== lastProgress) {
      lastProgress = progress;
      lastProgressAt = now;
    }
    if (now - lastProgressAt < deadlineMs && now - signalledAt < maxMs) return;
    if (deadlineTimer) clearInterval(deadlineTimer);
    abandonStop(signal, stop);
  };
  /**
   * Start the watch over a stop. A signal starts it, and so does a restart in
   * place: a restart whose teardown hangs would otherwise leave a process that
   * serves nothing and waits for ever, with no signal to end it.
   * Armed once; repeating the signal buys no time.
   */
  const watchThisStop = (cause: NodeJS.Signals | "restart"): void => {
    if (deadlineTimer) return;
    signalledAt = lastProgressAt = performance.now();
    lastProgress = progressOf(readStop());
    // Deliberately not unref'd: a hung teardown must not outlive the deadline.
    deadlineTimer = setInterval(
      () => watchStop(cause),
      Math.max(1, Math.min(1_000, Math.floor(deadlineMs / 8))),
    );
  };
  const requestStop = (signal: NodeJS.Signals): void => {
    signalRequested = true;
    retireTrigger ??= `signal:${signal}`;
    watchThisStop(signal);
    if (handle) void handle.stop().catch(() => undefined);
  };
  const onSigint = (): void => requestStop("SIGINT");
  const onSigterm = (): void => requestStop("SIGTERM");
  deps.onSignal("SIGINT", onSigint);
  deps.onSignal("SIGTERM", onSigterm);
  const runGeneration = async (): Promise<"stopped" | "already-running" | "restart"> => {
    let existing: CanonicalDaemonInfo | null;
    try {
      existing = await findLiveCanonicalDaemon(deps, options, lifecycle.predecessor);
    } catch (error) {
      if (!isTransientAttachabilityError(error)) throw error;

      // A freshly published owner may still be starting its HTTP accept loop,
      // especially when many CLI bundles cold-start together. Give only that
      // young generation a bounded stabilization window; an older unhealthy
      // owner remains a fail-fast error and is never silently replaced.
      const startupGraceMs = publishedStartupGraceMs(deps.inspectCanonicalDaemonInfo());
      if (startupGraceMs <= 0) throw error;
      existing = await waitForCanonicalWinner(deps, options, startupGraceMs);
      if (!existing) {
        // Distinguish a winner which died during startup (safe to claim) from
        // one which remains alive but unavailable (must still be refused).
        existing = await findLiveCanonicalDaemon(deps, options, lifecycle.predecessor);
      }
    }
    if (existing) {
      emitStatus(deps, options.json === true, "already-running", existing);
      return "already-running";
    }

    let restartTries = 0;
    for (let startAttempt = 0; startAttempt < 2 && !handle; startAttempt += 1) {
      try {
        handle = await deps.startEmbeddedDaemon({
          launcher: "headless",
          plugins: true,
          ...(options.crashSnapshotSource
            ? { crashSnapshotSource: options.crashSnapshotSource }
            : {}),
          ...(options.supervisionId
            ? { supervisionId: options.supervisionId, predecessor: lifecycle.predecessor }
            : {}),
          ...(restoreTmuxWorkspaces ? { restoreTmuxWorkspaces: true } : {}),
          port,
          // Always: other machines reach this daemon through SSH.
          bindHostname: "127.0.0.1",
          requestRestart: async (request) => {
            if (!handle || stopStarted || signalRequested) return;
            lifecycle.restart = request;
            restartRequested = true;
            retireTrigger ??= `restart-request:${request.kind}`;
            watchThisStop("restart");
            await handle.stop();
          },
          // Persisted only in the owner-only daemon record.
          localBypassToken: generateAuthToken(),
          silent: true,
          ...(options.sessionName ? { sessionName: options.sessionName } : {}),
          ...(options.expectedVersion ? { productVersion: options.expectedVersion } : {}),
        });
      } catch (error) {
        // A restart follows a new tmux server, which can end again while the
        // daemon starts on it. The next try finds the one that is there then.
        if (
          generation > 1 &&
          restartTries < RESTART_TRIES &&
          !(error instanceof DaemonStartupError) &&
          (error as { code?: unknown } | null)?.code !== "EADDRINUSE"
        ) {
          restartTries += 1;
          logger.warn("daemon-lifecycle", "restart failed; trying again", {
            generation,
            startReason,
            tries: restartTries,
            error: error instanceof Error ? error.message.slice(0, 200) : String(error),
          });
          await (deps.delay ?? delay)(250 * restartTries);
          if (signalRequested) return "stopped";
          startAttempt -= 1;
          continue;
        }
        // The remembered port is a preference, not a requirement: if the new
        // generation cannot start on it, it starts on a free one as before.
        if (requestedPort === undefined && port !== undefined) {
          logger.warn("daemon-lifecycle", "could not keep the previous port; picking a free one", {
            generation,
            port,
            error: error instanceof Error ? error.message.slice(0, 200) : String(error),
          });
          port = undefined;
          lifecycle.lastPort = undefined;
          startAttempt -= 1;
          continue;
        }
        // Another process may hold the complete startup claim before its
        // daemon.json and endpoints are visible. Wait for that exact winner;
        // if it dies before publication, retry the claim once.
        if (
          error instanceof DaemonStartupError &&
          (error.reason === "canonical_already_running" || error.reason === "canonical_claim_busy")
        ) {
          const winner = await waitForCanonicalWinner(deps, options);
          if (winner) {
            emitStatus(deps, options.json === true, "already-running", winner);
            return "already-running";
          }
          if (startAttempt === 0) continue;
        }
        throw error;
      }
    }
    if (!handle) {
      throw new IdeError("Canonical daemon startup claim did not produce an owner", {
        code: "DAEMON_STARTUP_TIMEOUT",
        exitCode: 1,
      });
    }

    let resolveStopped!: () => void;
    const stopped = new Promise<void>((resolve) => {
      resolveStopped = resolve;
    });
    let stopFailure: unknown;
    let ownedPublication: CanonicalDaemonPredecessor | undefined;
    const originalStop = handle.stop.bind(handle);
    const mutableHandle = handle as { stop: EmbeddedDaemonHandle["stop"] };
    mutableHandle.stop = async (stopOptions) => {
      if (!stopStarted) {
        retireTrigger ??= "stop-requested";
        // An ordinary stop is routine (debug); an in-place restart is not (info).
        logger[restartRequested && !signalRequested ? "info" : "debug"](
          "daemon-lifecycle",
          "generation retiring",
          {
            generation,
            generationInstanceId: handle?.instanceId ?? null,
            trigger: retireTrigger,
            uptimeMs: Math.round(performance.now() - generationStartedAt),
          },
        );
      }
      stopStarted = true;
      try {
        await originalStop(
          restartRequested && !signalRequested ? { ...stopOptions, restarting: true } : stopOptions,
        );
        if (restartRequested && !signalRequested && options.supervisionId && ownedPublication)
          lifecycle.predecessor = ownedPublication;
      } catch (error) {
        stopFailure = error;
        throw error;
      } finally {
        resolveStopped();
      }
    };

    if (signalRequested) {
      await handle.stop();
      if (stopFailure) throw stopFailure;
      return "stopped";
    }

    const published = deps.inspectCanonicalDaemonInfo();
    if (published.status !== "valid") {
      await handle.stop().catch(() => undefined);
      throw new IdeError("Canonical daemon started without publishing daemon.json", {
        code: "DAEMON_INFO_MISSING",
        exitCode: 1,
      });
    }
    const info = published.info;
    if (
      info.instanceId !== handle.instanceId ||
      info.pid !== handle.pid ||
      info.port !== handle.port
    ) {
      await handle.stop().catch(() => undefined);
      throw new IdeError("Started daemon handle does not own the canonical published instance", {
        code: "DAEMON_IDENTITY_MISMATCH",
        exitCode: 2,
      });
    }
    if (options.supervisionId && info.supervisionId !== options.supervisionId) {
      await handle.stop().catch(() => undefined);
      throw new IdeError("Published supervisor binding differs from startup", {
        code: "DAEMON_IDENTITY_MISMATCH",
        exitCode: 2,
      });
    }
    ownedPublication = structuredClone(published);
    lifecycle.predecessor = undefined;
    // This generation can prove only the server it started on. Once that is
    // gone no wait helps, but the next generation starts on what is there then.
    const ownServerGone = (error: unknown): boolean =>
      daemonServerProofPending(error) && handle?.ownTmuxServerGone?.() === true;
    try {
      // Publication precedes the external handshake. Under CPU or module-load
      // contention, one 750ms loopback probe is not a sound reason for the
      // elected owner to tear itself down and trigger generation churn.
      await waitForAttachableDaemon(
        deps,
        info,
        options,
        deps.attachabilityTimeoutMs ?? DAEMON_ATTACHABILITY_TIMEOUT_MS,
        (error) => signalRequested || ownServerGone(error),
      );
      options.onOwnedReady?.(info);
    } catch (error) {
      const gone = ownServerGone(error);
      await handle.stop().catch(() => undefined);
      // A supervised stop keeps the record; without this the next generation
      // takes it for another daemon that is still alive.
      if (options.supervisionId && !stopFailure && !signalRequested)
        lifecycle.predecessor = ownedPublication;
      if (signalRequested) {
        if (stopFailure) throw stopFailure;
        return "stopped";
      }
      if (gone) {
        // Not counted below: every such restart takes a server that really ended.
        logger.info("daemon-lifecycle", "its tmux server ended during the start; starting again", {
          generation,
          startReason,
        });
        await (deps.delay ?? delay)(250);
        if (signalRequested) return "stopped";
        lifecycle.startReason = "tmux-server-gone";
        return "restart";
      }
      const retry = ownServerProofRetry(error, {
        startReason,
        restarts: lifecycle.ownServerProofRestarts ?? 0,
      });
      if (!retry) throw error;
      lifecycle.ownServerProofRestarts = (lifecycle.ownServerProofRestarts ?? 0) + 1;
      logger.warn(
        "daemon-lifecycle",
        "generation could not prove its own tmux server; starting it again",
        {
          generation,
          startReason,
          reason: (error as DaemonBootstrapError).reason,
          restart: lifecycle.ownServerProofRestarts,
          delayMs: retry.delayMs,
        },
      );
      await (deps.delay ?? delay)(retry.delayMs);
      if (signalRequested) return "stopped";
      lifecycle.startReason = "tmux-server-unproven";
      return "restart";
    }
    lifecycle.ownServerProofRestarts = 0;

    lifecycle.lastPort = info.port;
    emitStatus(deps, options.json === true, "ready", info);
    // The first generation already says so with its status line on stdout.
    logger[generation > 1 ? "info" : "debug"]("daemon-lifecycle", "generation ready", {
      generation,
      startReason,
      generationInstanceId: info.instanceId,
      port: info.port,
      startMs: Math.round(performance.now() - generationStartedAt),
    });
    let probing = false;
    const timer = handle.tmuxAuthorityReplaced
      ? setInterval(() => {
          if (probing || stopStarted) return;
          probing = true;
          void handle!.tmuxAuthorityReplaced!()
            .then((replaced) => {
              if (!replaced || stopStarted || signalRequested) return;
              restartRequested = true;
              retireTrigger ??= "tmux-authority-replaced";
              watchThisStop("restart");
              return handle!.stop();
            })
            .catch(() => undefined)
            .finally(() => {
              probing = false;
            });
        }, 1_000)
      : null;
    timer?.unref();
    try {
      await stopped;
    } finally {
      if (timer) clearInterval(timer);
    }
    if (stopFailure) throw stopFailure;
    const outcome = restartRequested && !signalRequested ? "restart" : "stopped";
    if (outcome === "restart") lifecycle.startReason = retireTrigger ?? "restart";
    return outcome;
  };
  try {
    return await Promise.race([runGeneration(), deadlineExceeded]);
  } finally {
    if (deadlineTimer) clearInterval(deadlineTimer);
    deps.offSignal("SIGINT", onSigint);
    deps.offSignal("SIGTERM", onSigterm);
  }
}
