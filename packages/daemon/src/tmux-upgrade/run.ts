/**
 * The steps of `tmux-ide servers upgrade` (#766), over an injectable io so the
 * order and every refusal are unit-tested. Nothing is killed until a snapshot
 * written to its own file, read back and parsed, covers a fresh listing of the
 * server, and the user (or `--yes`, with `--end-running-agents` when an agent
 * is mid-turn) agreed. Real io: ./io.ts.
 *
 * The kill and the restore always run in a detached worker, so the step that
 * ends the server never depends on the invoking terminal, ssh connection or
 * shell staying alive. The foreground waits for the worker's result file.
 */
import { IdeError } from "../lib/errors.ts";
import type { FleetSnapshot } from "../tui/chrome/snapshot.ts";
import type { ServerFeatures } from "../lib/tmux-server-features.ts";
import {
  incompleteAdvice,
  othersAdvice,
  retryCommand,
  type OtherSession,
} from "../restore-marks.ts";
import { sameShape } from "../restore-shape.ts";
import type { UpgradeLock } from "./lock.ts";
import {
  atRisk,
  buildUpgradePlan,
  confirmation,
  coverage,
  newSince,
  renderPlan,
  type EndingPane,
  type ServerIdentity,
  type UpgradePlan,
} from "./plan.ts";

export type ServerFacts = Omit<ServerIdentity, "host" | "features">;

/** What the detached worker needs to finish an upgrade the user agreed to. */
export interface WorkerState {
  server: ServerIdentity;
  client: string;
  snapshotPath: string;
  resumeAgents: boolean;
}

export interface UpgradeIo {
  host(): string;
  /** The validated bundled tmux, or null. Throws when the bundle is damaged. */
  bundled(): { executable: string; version: string } | null;
  configuredBinary(): string | undefined;
  /** The target server as `client` reaches it; null when none runs. Throws {@link NO_ANSWER}. */
  identify(client: string): ServerFacts | null;
  features(client: string, socket: string): ServerFeatures;
  /** Start a throwaway server from `client` on a private socket and probe it. */
  scratchFeatures(client: string): Promise<ServerFeatures>;
  /** Settings of the running server that would end every session on a new one. */
  configFaults(client: string, socket: string): string[];
  /** One upgrade per server at a time; throws when another one runs. */
  lock(socket: string): UpgradeLock;
  /** Throws when no server runs, and {@link NO_ANSWER}. */
  listPanes(client: string, socket: string): string[];
  /** Panes of sessions the snapshot skips (`_…`, `zz-…`), with what they run. */
  endingPanes(client: string, socket: string): EndingPane[];
  /** Every pane in which a shell runs a script or a command, with that. */
  shellWork(client: string, socket: string): ReadonlyMap<string, string>;
  collect(client: string, socket: string): FleetSnapshot;
  /** Write the snapshot to this run's own file (fsync'd), in place of an earlier one; returns its path. */
  saveSnapshot(snapshot: FleetSnapshot): string;
  loadSnapshot(path: string): FleetSnapshot | null;
  /** The `session:window.pane` this process runs in on that server, by process ancestry. */
  ownPane(client: string, socket: string): string | null;
  /** Whether this process runs in a pane of that server ($TMUX or process ancestry). */
  insideTarget(client: string, socket: string): boolean;
  /** Ask; the answer is No unless the user types y or yes at a terminal. */
  confirm(text: string): Promise<boolean>;
  /** Start a detached worker that runs {@link finishUpgrade} and writes its result. */
  startWorker(state: WorkerState): WorkerHandle;
  /** Wait for the worker's result; null when it exited without one or timed out. */
  waitForWorker(handle: WorkerHandle): Promise<UpgradeResult | null>;
  /** Kill exactly this server (guarded by pid and start time). Throws {@link NO_ANSWER}. */
  kill(client: string, server: ServerIdentity): void;
  /** Wait briefly; true once no server has the socket. Throws {@link NO_ANSWER}. */
  serverGone(client: string, server: ServerIdentity): boolean;
  /** Wait briefly; true once the process that {@link kill} ended is gone, and not only silent. */
  processEnded(server: ServerIdentity): boolean;
  /**
   * Rebuild the snapshot on a throwaway server from `client`, with idle panes, and
   * compare. Returns what would be missing; empty when everything came back.
   */
  rehearse(input: { client: string; snapshotPath: string }): Promise<string[]>;
  /** Called right before the server ends: from here on, nothing may stop this process halfway. */
  beforeKill?(): void;
  restore(input: {
    client: string;
    socket: string;
    snapshotPath: string;
    resumeAgents: boolean;
    /** False: on a server that did not load the user's tmux config. */
    userConfig: boolean;
    /** The old server's process is gone, and nothing answered on its socket after that. */
    serverEnded: boolean;
  }): Promise<RestoreCounts>;
  print(text: string): void;
  nowSec(): number;
}

export interface RestoreCounts {
  restored: string[];
  /** Sessions that are missing or incomplete. */
  failed: string[];
  /** Those of them whose name another session has. */
  others?: OtherSession[];
  /** What each of those misses. */
  problems: string[];
  /** Restored without the user's config: that it is not loaded, and why. */
  note?: string | null;
}

export interface WorkerHandle {
  log: string;
  resultPath: string;
  pid: number;
}

export interface UpgradeOptions {
  yes: boolean;
  endRunningAgents: boolean;
  json: boolean;
  dryRun: boolean;
  resumeAgents: boolean;
}

export type UpgradeStatus =
  | "already-full"
  | "preview"
  | "declined"
  | "refused"
  | "handed-off"
  | "upgraded"
  | "failed";

export interface UpgradeResult {
  status: UpgradeStatus;
  message: string;
  plan?: UpgradePlan;
  restored?: string[];
  failed?: string[];
}

/** The code of an error that says why nobody knows what runs, or whether tmux still does something. */
export const NO_ANSWER = "TMUX_NO_ANSWER";
const isNoAnswer = (error: unknown): error is IdeError =>
  error instanceof IdeError && error.code === NO_ANSWER;

const nothingChanged = (message: string, code: string) =>
  new IdeError(`${message} Nothing was stopped.`, { code, exitCode: 1 });

const rehearsalFailure = (version: string, missing: readonly string[]) =>
  `A trial run on tmux-ide's own tmux${version ? ` (${version})` : ""} could not rebuild everything: ${missing.join("; ")}.`;

/** Snapshot, write, read back, and prove coverage against a fresh listing. */
function pinnedSnapshot(io: UpgradeIo, client: string, socket: string) {
  const snapshot = io.collect(client, socket);
  let path: string;
  try {
    path = io.saveSnapshot(snapshot);
  } catch (error) {
    throw nothingChanged(
      `The snapshot could not be written: ${(error as Error).message}.`,
      "SNAPSHOT_WRITE",
    );
  }
  const saved = io.loadSnapshot(path);
  if (!saved)
    throw nothingChanged(`The snapshot at ${path} could not be read back.`, "SNAPSHOT_READ");
  const covered = coverage(saved, io.listPanes(client, socket));
  if (!covered.ok)
    throw nothingChanged(
      `The snapshot does not cover the server: ${covered.problems.join("; ")}.`,
      "SNAPSHOT_COVERAGE",
    );
  return { snapshot: saved, path, notRestored: covered.notRestored };
}

export async function upgradeServer(
  io: UpgradeIo,
  options: UpgradeOptions,
): Promise<UpgradeResult> {
  try {
    return await checkAndUpgrade(io, options);
  } catch (error) {
    // The worker ends the server, and reports by itself. Here nothing ended yet.
    if (isNoAnswer(error)) throw nothingChanged(error.message, NO_ANSWER);
    throw error;
  }
}

async function checkAndUpgrade(io: UpgradeIo, options: UpgradeOptions): Promise<UpgradeResult> {
  const configured = io.configuredBinary();
  const bundled = io.bundled();
  if (!bundled)
    throw nothingChanged(
      "No bundled tmux found for this machine. Reinstall tmux-ide.",
      "NO_BUNDLED_TMUX",
    );
  if (configured && configured !== bundled.executable)
    throw nothingChanged(
      `TMUX_IDE_TMUX_BIN names ${configured}, not tmux-ide's own tmux. Unset it first.`,
      "TMUX_BIN_OVERRIDE",
    );
  const client = bundled.executable;
  const facts = io.identify(client);
  if (!facts)
    throw new IdeError("No tmux server is running here.", { code: "NO_SERVER", exitCode: 1 });
  const server: ServerIdentity = {
    ...facts,
    host: io.host(),
    features: io.features(client, facts.socketPath),
  };
  if (server.features === "full")
    return {
      status: "already-full",
      message: `${server.host} (${server.socketPath}) already runs tmux-ide's own tmux.`,
    };
  const faults = io.configFaults(client, facts.socketPath);
  if (faults.length)
    throw nothingChanged(
      `Your tmux settings would end every session on the new server: ${faults.join("; ")}. Take that out of your tmux config and out of the running server (\`tmux set -gu OPTION\`, \`tmux set-hook -gu HOOK\`), then try again.`,
      "CONFIG_ENDS_SESSIONS",
    );
  const scratch = await io.scratchFeatures(client);
  if (scratch !== "full")
    throw nothingChanged(
      `A scratch server from the bundled tmux reports "${scratch}", not full features.`,
      "BUNDLE_NOT_FULL",
    );

  // A preview ends nothing, so it may run beside an upgrade.
  const lock = options.dryRun || (options.json && !options.yes) ? null : io.lock(facts.socketPath);
  try {
    return await askAndStart(io, options, { server, bundled, lock });
  } finally {
    lock?.release();
  }
}

async function askAndStart(
  io: UpgradeIo,
  options: UpgradeOptions,
  {
    server,
    bundled,
    lock,
  }: {
    server: ServerIdentity;
    bundled: { executable: string; version: string };
    lock: UpgradeLock | null;
  },
): Promise<UpgradeResult> {
  const client = bundled.executable;
  const { resumeAgents } = options;
  const selfPane = io.ownPane(client, server.socketPath);
  const look = () => {
    const { snapshot, path, notRestored } = pinnedSnapshot(io, client, server.socketPath);
    return buildUpgradePlan({
      server,
      bundled,
      snapshot,
      snapshotPath: path,
      notRestored,
      ending: io.endingPanes(client, server.socketPath),
      shellWork: io.shellWork(client, server.socketPath),
      selfPane,
      resumeAgents,
      nowSec: io.nowSec(),
    });
  };
  let plan = look();
  for (let attempt = 0; ; attempt++) {
    const { snapshotPath } = plan;
    const missing = await io.rehearse({ client, snapshotPath });
    if (missing.length)
      throw nothingChanged(
        `${rehearsalFailure(bundled.version, missing)} This server (tmux ${server.version}) keeps running as it is.`,
        "REBUILD_REHEARSAL",
      );
    const decision = confirmation({ ...options, risk: atRisk(plan) });
    if (decision.kind === "preview") return { status: "preview", message: renderPlan(plan), plan };
    if (decision.kind === "refuse") {
      if (!options.json) io.print(renderPlan(plan));
      return { status: "refused", message: decision.reason, plan };
    }
    if (decision.kind === "ask") {
      io.print(renderPlan(plan));
      if (!(await io.confirm("Restart the server and restore? [y/N] ")))
        return { status: "declined", message: "Nothing was stopped.", plan };
    }
    // The question can stay open for hours: what is restored is what runs now.
    const now = look();
    const changes = options.yes && options.endRunningAgents ? [] : newSince(plan, now, selfPane);
    plan = now;
    if (changes.length) {
      if (attempt >= 2)
        throw nothingChanged(
          "The server keeps changing; try again in a moment.",
          "SERVER_CHANGING",
        );
      io.print(`The server changed since the snapshot: ${changes.join("; ")}. Taking a new one.`);
      continue;
    }
    const retry = retryCommand(snapshotPath, server.socketPath, resumeAgents);
    // Before anything is ended, in every mode: where the snapshot is and how to use it.
    io.print(`Snapshot saved: ${snapshotPath}\nIf the sessions do not come back, run: ${retry}`);
    const inside = io.insideTarget(client, server.socketPath);
    const worker = io.startWorker({ server, client, snapshotPath, resumeAgents });
    lock?.share(worker.pid);
    io.print(`The restart runs in the background. Log: ${worker.log}`);
    if (inside)
      return {
        status: "handed-off",
        message: `This terminal runs inside that server and closes in a moment. Reopen tmux-ide or run \`tmux attach\` in a few seconds. Log: ${worker.log}`,
        plan,
      };
    const result = await io.waitForWorker(worker);
    if (!result)
      return {
        status: "failed",
        message: `The background restart did not report back. Read ${worker.log}. If the sessions are missing, run: ${retry}`,
        plan,
      };
    return { ...result, plan };
  }
}

/** The detached worker's entry: confirm it is still the same server, then finish. */
export async function finishUpgrade(io: UpgradeIo, work: WorkerState): Promise<UpgradeResult> {
  let ready: FleetSnapshot | UpgradeResult;
  try {
    ready = await lastCheck(io, work);
  } catch (error) {
    if (!isNoAnswer(error)) throw error;
    return { status: "failed", message: `${error.message} Nothing was stopped.` };
  }
  return "status" in ready ? ready : stopAndRestore(io, work, ready);
}

/** The snapshot, when the server can end now; else why not. */
async function lastCheck(io: UpgradeIo, work: WorkerState): Promise<FleetSnapshot | UpgradeResult> {
  const facts = io.identify(work.client);
  if (!facts || facts.pid !== work.server.pid || facts.startTime !== work.server.startTime)
    return {
      status: "failed",
      message: "The server changed since the prompt. Nothing was stopped.",
    };
  // Again, right before the kill: the question can stay open for hours.
  const missing = await io.rehearse({ client: work.client, snapshotPath: work.snapshotPath });
  if (missing.length)
    return { status: "failed", message: `${rehearsalFailure("", missing)} Nothing was stopped.` };
  const snapshot = io.loadSnapshot(work.snapshotPath);
  if (!snapshot || !coverage(snapshot, io.listPanes(work.client, work.server.socketPath)).ok)
    return {
      status: "failed",
      message: "The snapshot no longer covers the server. Nothing was stopped.",
    };
  return snapshot;
}

async function stopAndRestore(
  io: UpgradeIo,
  work: WorkerState,
  snapshot: FleetSnapshot,
): Promise<UpgradeResult> {
  const { server, client, snapshotPath, resumeAgents } = work;
  const line = retryCommand(snapshotPath, server.socketPath, resumeAgents);
  const retry = `Snapshot: ${snapshotPath}. Retry with: ${line}`;
  const nobodyKnows = (what: string, reason: string): UpgradeResult => ({
    status: "failed",
    message: `${reason} ${what} Snapshot: ${snapshotPath}. This command is safe either way: it brings back only what is missing, and changes nothing while tmux doesn't answer: ${line}`,
  });
  io.beforeKill?.();
  let serverEnded: boolean;
  try {
    try {
      io.kill(client, server);
    } catch (error) {
      if (!isNoAnswer(error))
        return {
          status: "failed",
          message: `The kill failed (${(error as Error).message}); the server is still running. ${retry}`,
        };
      // tmux may have done it all the same, just later.
      if (!io.processEnded(server)) throw error;
    }
    let gone = io.serverGone(client, server);
    if (!gone) {
      // Something answers on the socket. The same server: it did not end. Another
      // server (someone started one in the gap): rebuild into it; live names are skipped.
      const now = io.identify(client);
      if (now && now.pid === server.pid && now.startTime === server.startTime)
        return {
          status: "failed",
          message: `The server is still running after the kill. ${retry}`,
        };
      if (now)
        io.print(`Another server (pid ${now.pid}) now answers on the socket; restoring into it.`);
      else gone = true;
    }
    serverEnded = gone && io.processEnded(server);
  } catch (error) {
    if (!isNoAnswer(error)) throw error;
    return nobodyKnows(
      io.processEnded(server)
        ? "The old server ended, but nobody knows what runs on its socket now."
        : "Nobody knows whether the old server ended. It can still end later, together with its sessions.",
      error.message,
    );
  }
  /**
   * Why the last look at the new server told nothing. Restore knows more: that a
   * server it started has ended. So the next try goes on, or stops by itself.
   */
  let silent: string | null = null;
  /** What the server lacks of the snapshot; everything when no server answers. */
  const compare = () => {
    let listing: string[] = [];
    silent = null;
    try {
      listing = io.listPanes(client, server.socketPath);
    } catch (error) {
      // Any other error: no server.
      if (isNoAnswer(error)) silent = error.message;
    }
    return sameShape(snapshot, listing);
  };
  const names = snapshot.sessions.map(({ name }) => name);
  const absent = () => names.filter((name) => shape.includes(`session ${name} did not come back`));
  let startError: string | null = null;
  let outcome: RestoreCounts = { restored: [], failed: [], problems: [] };
  let others: OtherSession[] = [];
  let shape: string[] = [];
  /** Rebuilds what is missing. False when this tmux could not start a server. */
  const rebuild = async (executable: string, userConfig: boolean): Promise<boolean> => {
    try {
      const again = await io.restore({
        socket: server.socketPath,
        snapshotPath,
        resumeAgents,
        client: executable,
        userConfig,
        serverEnded,
      });
      const failed = outcome.failed.filter((name) => !again.restored.includes(name));
      outcome = {
        restored: [...new Set([...outcome.restored, ...again.restored])],
        failed: [...new Set([...failed, ...again.failed])],
        problems: [...new Set([...outcome.problems, ...again.problems])],
        note: again.note,
      };
      others = again.others ?? [];
      shape = compare();
      return true;
    } catch (error) {
      // The next try would wait for the same tmux, and could do a step twice.
      if (isNoAnswer(error)) throw error;
      startError = (error as Error).message;
      shape = compare();
      return false;
    }
  };
  const nothing = () => names.length > 0 && absent().length === names.length;

  let oldTmux = "";
  try {
    const started = await rebuild(client, true);
    // The new server ended halfway, or refused a session: once more for the missing ones.
    if (started && absent().length) await rebuild(client, true);
    // A line in the user's config can end every session: then without the config.
    if (!started || nothing()) await rebuild(client, false);
    if (nothing() && server.executable) {
      oldTmux = server.executable;
      await rebuild(oldTmux, true);
      if (nothing()) await rebuild(oldTmux, false);
    }
  } catch (error) {
    if (!isNoAnswer(error)) throw error;
    silent = error.message;
  }
  if (silent !== null)
    return nobodyKnows(
      "The old server ended. Nobody knows which of your sessions are back on the new one.",
      silent,
    );
  if (nothing()) {
    const why = [...new Set([...(startError ? [startError] : []), ...outcome.problems])];
    return {
      status: "failed",
      message: `No session came back${why.length ? ` (${why.join("; ")})` : ""}. ${retry}`,
      restored: [],
      failed: names,
    };
  }
  const missing = absent();
  const isOther = (name: string) => others.some((other) => other.name === name);
  const incomplete = outcome.failed.filter((name) => !missing.includes(name));
  const restored = outcome.restored.filter((name) => !missing.includes(name) && !isOther(name));
  const features = oldTmux ? null : io.features(client, server.socketPath);
  const problems = [
    ...outcome.problems.filter((line) =>
      incomplete.some(
        (name) => line.startsWith(`session ${name} `) || line.startsWith(`window ${name}:`),
      ),
    ),
    ...shape.filter((line) => !incomplete.some((name) => line.startsWith(`session ${name} `))),
    ...(features === null || features === "full"
      ? []
      : [`the new server reports "${features}", not full features`]),
  ];
  const notes = [
    ...(oldTmux
      ? [
          `tmux-ide's tmux could not keep a session${startError ? ` (${startError})` : ""}; your sessions were restored on ${oldTmux} instead.`,
        ]
      : []),
    ...(outcome.note ? [outcome.note] : []),
  ];
  if (problems.length || notes.length) {
    const target = { client: oldTmux || client, socketPath: server.socketPath, retry: line };
    // An incomplete session may run something by now, so ending it is the user's choice.
    const partial = incomplete.filter((name) => !isOther(name));
    const first = partial.length ? [incompleteAdvice(partial, target)] : [];
    const again = others.length
      ? `Snapshot: ${snapshotPath}. ${othersAdvice(others, target)}`
      : retry;
    const back = problems.length ? [`${problems.join("; ")}.`] : ["Every session is back."];
    return {
      status: "failed",
      message: [...back, ...notes, ...first, ...(problems.length ? [again] : [])].join(" "),
      restored,
      failed: outcome.failed,
    };
  }
  io.print(`Restored ${restored.length} sessions. tmux features: bundled tmux: full features.`);
  return {
    status: "upgraded",
    message: `${server.host} (${server.socketPath}) now runs tmux-ide's own tmux.`,
    restored,
    failed: outcome.failed,
  };
}
