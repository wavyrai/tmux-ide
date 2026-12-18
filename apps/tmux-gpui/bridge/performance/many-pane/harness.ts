/**
 * Many-pane benchmark runner (card #974).
 *
 *   node --import tsx apps/tmux-gpui/bridge/performance/many-pane/harness.ts \
 *     --output <new dir> [--panes 4,12,24] [--probe <abs path>] [--quick] [--route local|ssh]
 *     [--client <module>] [--rate <lines/s>] [--flood-rate <lines/s>] [--many-pane] [--no-trace]
 *
 * Per pane count it builds a scratch tmux server and a scratch daemon (behind a
 * scratch loopback sshd with --route ssh), runs the scenarios with the protocol
 * client, then builds a fresh fixture for the Rust probe when given, writes
 * <output>/report.json and tears everything down. See the README section
 * "Many-pane benchmark (#974)" for what each metric's clock covers.
 */
import { execFile, execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { cpus, loadavg, platform, release, totalmem } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

import {
  createScratchFleet,
  type ScratchFleet,
} from "../../../../../scripts/lib/product-fixtures/scratch-fleet.ts";
import {
  repoRoot,
  startDaemon,
  waitForReadinessLadder,
  type RunningDaemon,
} from "../../../../../scripts/lib/product-fixtures/daemon.ts";
import { processIsAlive } from "../../../../../scripts/lib/product-fixtures/harness-process.ts";
import type {
  ClientCounters,
  EchoSample,
  FleetPane,
  ManyPaneClient,
  ManyPaneClientOptions,
  PaneRole,
  ProbeCommand,
  ProbeLine,
  ProbeStart,
  SessionAddress,
  WireCounters,
} from "./contract.ts";
import { ownedSsh } from "../owned-ssh.mjs";
import { parseOptions } from "./options.mjs";
import { probeManyPaneError, probeRouteError, probeStart } from "./route.mjs";
import {
  budgetVerdict,
  BUDGETS,
  comparablesOf,
  cpuPercent,
  deliveryMix,
  parseCputime,
  reseedReasons,
  summarize,
} from "./stats.mjs";
import { CHATTY_DEFAULTS, paneCommand } from "./workloads.mjs";

// This runner must never reach the developer's tmux server or daemon.
for (const key of Object.keys(process.env))
  if (key === "TMUX" || key.startsWith("TMUX_") || key === "NODE_OPTIONS" || key === "NODE_PATH")
    delete process.env[key];

const execFileAsync = promisify(execFile);
const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));
const now = () => performance.now();
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

// ---------------------------------------------------------------- arguments

const options = parseOptions(process.argv.slice(2), {
  client: join(import.meta.dirname, "protocol-client.ts"),
  rate: CHATTY_DEFAULTS.rate,
});

const plan = options.quick
  ? {
      opens: 2,
      settleMs: 2_000,
      sampleMs: 5_000,
      echoSamples: 10,
      homeBackCycles: 2,
      reconnects: 2,
      layoutChanges: 4,
    }
  : {
      opens: 5,
      settleMs: 5_000,
      sampleMs: 20_000,
      echoSamples: 40,
      homeBackCycles: 5,
      reconnects: 5,
      layoutChanges: 10,
    };
const fixed = {
  echoIntervalMs: 250,
  echoTimeoutMs: 3_000,
  openTimeoutMs: 15_000,
  closeTimeoutMs: 10_000,
  layoutIntervalMs: 300,
  layoutTailMs: 3_000,
  /** The flood scenario's quiet pane: slow enough that every line stays on its screen. */
  floodQuietRate: 5,
  /**
   * #990: how long the flood scenario waits for the daemon to reseed the
   * respawned quiet pane, then how long that pane must go without a seed,
   * before its window opens.
   */
  floodSettleMaxMs: 8_000,
  floodSettleQuietMs: 1_000,
  /** The flood pane's width alternates between these, inside its row of the tiled front window. */
  floodWidths: [100, 140] as const,
  chattySwitchMs: 2_000,
  cpuTickMs: 1_000,
  window: { cols: 240, rows: 70 },
  altWindow: { cols: 200, rows: 60 },
  backLayouts: ["even-horizontal", "even-vertical", "main-vertical", "main-horizontal", "tiled"],
};

// ---------------------------------------------------------------- output dir

mkdirSync(options.output, { mode: 0o700 }); // Throws if it exists: never overwrite evidence.
chmodSync(options.output, 0o700);

// ---------------------------------------------------------------- helpers

const sha256 = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");
const git = (...args: string[]) =>
  execFileSync("git", args, { cwd: repoRoot, encoding: "utf8", timeout: 5_000 }).trim();

async function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms} ms`)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function waitGone(pid: number, ms: number): Promise<boolean> {
  const deadline = now() + ms;
  while (now() < deadline) {
    if (!processIsAlive(pid)) return true;
    await sleep(50);
  }
  return !processIsAlive(pid);
}

function diffWire(after: WireCounters, before: WireCounters): WireCounters {
  const out: Record<string, number> = {};
  for (const key of Object.keys(after) as (keyof WireCounters)[])
    out[key] = after[key] - (before[key] ?? 0);
  return out as unknown as WireCounters;
}

const bytesIn = (wire: WireCounters) => wire.httpBytesIn + wire.wsBytesIn;
const bytesOut = (wire: WireCounters) => wire.httpBytesOut + wire.wsBytesOut;

interface Metric {
  readonly boundary: string;
  readonly unit: string;
  readonly samples: readonly (number | null)[];
  readonly summary: ReturnType<typeof summarize>;
}

function metric(boundary: string, unit: string, samples: readonly (number | null)[]): Metric {
  const values = samples.filter((value): value is number => typeof value === "number");
  return { boundary, unit, samples, summary: summarize(values) };
}

// ---------------------------------------------------------------- CPU sampling

interface PsRow {
  readonly ppid: number;
  readonly cpu: number;
  readonly comm: string;
}

async function psSnapshot(): Promise<Map<number, PsRow>> {
  const { stdout } = await execFileAsync("ps", ["-A", "-o", "pid=,ppid=,cputime=,comm="], {
    maxBuffer: 16 << 20,
  });
  const rows = new Map<number, PsRow>();
  for (const line of stdout.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/u.exec(line);
    if (!match) continue;
    try {
      rows.set(Number(match[1]), {
        ppid: Number(match[2]),
        cpu: parseCputime(match[3]!),
        comm: match[4]!,
      });
    } catch {
      // A zombie or a process mid-exit can print "-"; it holds no CPU we can read.
    }
  }
  return rows;
}

function descendants(root: number, rows: Map<number, PsRow>): number[] {
  const found: number[] = [];
  const queue = [root];
  while (queue.length) {
    const parent = queue.shift()!;
    for (const [pid, row] of rows)
      if (row.ppid === parent && !found.includes(pid)) {
        found.push(pid);
        queue.push(pid);
      }
  }
  return found;
}

const CPU_BOUNDARY =
  "ps -o cputime (10 ms resolution) delta over the wall-clock window from performance.now(); " +
  "percent of one core; snapshots every second with async ps, so no event-loop block";

interface CpuTargets {
  readonly daemon: number;
  readonly tmuxServer: number;
  readonly probe?: number;
  readonly client?: ManyPaneClient;
  /** True when the protocol client runs in this process, so this process's CPU is the client. */
  readonly clientInProcess: boolean;
  /** SSH route: the transport's processes, reported apart from the daemon and the clients. */
  readonly ssh?: SshRoute;
}

async function sampleCpu(targets: CpuTargets, durationMs: number) {
  const ticks: {
    atMs: number;
    rows: Map<number, PsRow>;
    self: NodeJS.CpuUsage;
    wsBytesIn: number | null;
  }[] = [];
  const take = async () => {
    const rows = await psSnapshot();
    ticks.push({
      atMs: now(),
      rows,
      self: process.cpuUsage(),
      wsBytesIn: targets.client ? targets.client.counters().wire.wsBytesIn : null,
    });
  };
  const start = now();
  await take();
  for (let tick = 1; tick * fixed.cpuTickMs <= durationMs; tick += 1) {
    await sleep(Math.max(0, start + tick * fixed.cpuTickMs - now()));
    await take();
  }
  const first = ticks[0]!;
  const last = ticks.at(-1)!;
  const daemonChildren = descendants(targets.daemon, first.rows).filter((pid) =>
    last.rows.has(pid),
  );
  const series = (cpuOf: (rows: Map<number, PsRow>) => number | null) => {
    const perSecond: (number | null)[] = [];
    for (let index = 1; index < ticks.length; index += 1) {
      const [a, b] = [cpuOf(ticks[index - 1]!.rows), cpuOf(ticks[index]!.rows)];
      perSecond.push(
        a === null || b === null
          ? null
          : cpuPercent(a, b, ticks[index]!.atMs - ticks[index - 1]!.atMs),
      );
    }
    const [a, b] = [cpuOf(first.rows), cpuOf(last.rows)];
    return {
      total: a === null || b === null ? null : cpuPercent(a, b, last.atMs - first.atMs),
      perSecond,
    };
  };
  const one = (pid: number) => (rows: Map<number, PsRow>) => rows.get(pid)?.cpu ?? null;
  const cpuMetric = (label: string, cpuOf: (rows: Map<number, PsRow>) => number | null) => {
    const { total, perSecond } = series(cpuOf);
    return { ...metric(`${label}; ${CPU_BOUNDARY}`, "% of one core", perSecond), total };
  };
  /** Processes alive in the first and the last snapshot, summed. */
  const group = (label: string, pids: readonly number[]) => ({
    ...cpuMetric(
      `${label} (${pids.length}: ${pids.map((pid) => `${pid} ${first.rows.get(pid)?.comm ?? "?"}`).join(", ")})`,
      (rows) =>
        pids.reduce<number | null>((sum, pid) => {
          const cpu = rows.get(pid)?.cpu;
          return sum === null || cpu === undefined ? null : sum + cpu;
        }, 0),
    ),
    pids,
  });
  const acrossWindow = (pids: readonly number[]) => pids.filter((pid) => last.rows.has(pid));
  const sshMetrics = targets.ssh
    ? {
        sshd: group(
          `owned sshd listener pid ${targets.ssh.serverPid} and its session processes alive across the window`,
          acrossWindow([targets.ssh.serverPid, ...descendants(targets.ssh.serverPid, first.rows)]),
        ),
        sshTunnel: cpuMetric(
          `the harness's ssh -L forward pid ${targets.ssh.tunnelPid} (the protocol client's transport)`,
          one(targets.ssh.tunnelPid),
        ),
      }
    : {};
  const probeDescendants =
    targets.probe === undefined
      ? {}
      : {
          probeDescendants: group(
            `the Rust probe's descendant processes alive across the window (its ssh discovery and tunnel on the SSH route)`,
            acrossWindow(descendants(targets.probe, first.rows)),
          ),
        };
  const selfSeries = () => {
    const seconds = (usage: NodeJS.CpuUsage) => (usage.user + usage.system) / 1e6;
    const perSecond: number[] = [];
    for (let index = 1; index < ticks.length; index += 1)
      perSecond.push(
        cpuPercent(
          seconds(ticks[index - 1]!.self),
          seconds(ticks[index]!.self),
          ticks[index]!.atMs - ticks[index - 1]!.atMs,
        ),
      );
    return {
      ...metric(
        "harness process (protocol client in-process, plus the harness's own sampling) " +
          "process.cpuUsage user+system delta over the window; percent of one core",
        "% of one core",
        perSecond,
      ),
      total: cpuPercent(seconds(first.self), seconds(last.self), last.atMs - first.atMs),
    };
  };
  const wsRates: (number | null)[] = [];
  for (let index = 1; index < ticks.length; index += 1) {
    const [a, b] = [ticks[index - 1]!.wsBytesIn, ticks[index]!.wsBytesIn];
    wsRates.push(
      a === null || b === null
        ? null
        : (b - a) / ((ticks[index]!.atMs - ticks[index - 1]!.atMs) / 1000),
    );
  }
  return {
    windowMs: last.atMs - first.atMs,
    ticks: ticks.length,
    daemon: cpuMetric(`daemon pid ${targets.daemon} alone`, one(targets.daemon)),
    daemonDescendants: {
      ...cpuMetric(
        `daemon's descendant processes alive across the whole window (${daemonChildren.length}: ${daemonChildren
          .map((pid) => `${pid} ${first.rows.get(pid)?.comm ?? "?"}`)
          .join(", ")})`,
        (rows) =>
          daemonChildren.reduce<number | null>((sum, pid) => {
            const cpu = rows.get(pid)?.cpu;
            return sum === null || cpu === undefined ? null : sum + cpu;
          }, 0),
      ),
      pids: daemonChildren,
    },
    tmuxServer: cpuMetric(
      `tmux server pid ${targets.tmuxServer} alone (pane programs excluded)`,
      one(targets.tmuxServer),
    ),
    ...(targets.clientInProcess ? { client: selfSeries() } : {}),
    ...(targets.probe === undefined
      ? {}
      : { probe: cpuMetric(`Rust probe pid ${targets.probe}`, one(targets.probe)) }),
    ...probeDescendants,
    ...sshMetrics,
    ...(targets.client
      ? {
          wsBytesInPerSecond: {
            ...metric(
              "client counters().wire.wsBytesIn delta per second, counted at the client's socket",
              "bytes/s",
              wsRates,
            ),
            total:
              last.wsBytesIn === null || first.wsBytesIn === null
                ? null
                : (last.wsBytesIn - first.wsBytesIn) / ((last.atMs - first.atMs) / 1000),
          },
        }
      : {}),
  };
}

// ---------------------------------------------------------------- daemon evidence

function readFrom(path: string, offset: number): string {
  if (!existsSync(path)) return "";
  const size = statSync(path).size;
  if (size <= offset) return "";
  const fd = openSync(path, "r");
  try {
    const buffer = Buffer.alloc(size - offset);
    readSync(fd, buffer, 0, buffer.length, offset);
    return buffer.toString("utf8");
  } finally {
    closeSync(fd);
  }
}

/** The daemon's own last trace record: how many records it offered, wrote and dropped. */
function traceSummary(path: string) {
  const size = statSync(path).size;
  const last =
    readFrom(path, Math.max(0, size - 8_192))
      .trimEnd()
      .split("\n")
      .at(-1) ?? "";
  try {
    const record = JSON.parse(last) as Record<string, unknown>;
    if (record.type !== "performance.daemon-trace.summary") return { present: false };
    const { offeredRecords, acceptedRecords, droppedRecords, saturatedDrops, shutdownKind } =
      record;
    return {
      present: true,
      offeredRecords,
      acceptedRecords,
      droppedRecords,
      saturatedDrops,
      shutdownKind,
    };
  } catch {
    return { present: false };
  }
}

interface EvidenceMark {
  readonly traceOffset: number;
  readonly outputOffset: number;
}

function daemonEvidence(tracePath: string | null, daemon: RunningDaemon, mark: EvidenceMark) {
  const operations: Record<string, number> = {};
  const terminals: { code: unknown; reason: unknown }[] = [];
  let reseedSpans = 0;
  let unparsed = 0;
  const flows: Record<string, unknown>[] = [];
  if (tracePath) {
    const text = readFrom(tracePath, mark.traceOffset);
    const complete = text.slice(0, text.lastIndexOf("\n") + 1);
    for (const line of complete.split("\n")) {
      if (!line) continue;
      let record: Record<string, unknown>;
      try {
        record = JSON.parse(line) as Record<string, unknown>;
      } catch {
        unparsed += 1;
        continue;
      }
      const operation = typeof record.operation === "string" ? record.operation : null;
      if (record.terminalReseed) reseedSpans += 1;
      if (operation?.startsWith("terminal-mirror-flow-")) flows.push(record);
      if (!operation?.startsWith("pane-stream-")) continue;
      operations[operation] = (operations[operation] ?? 0) + 1;
      if (operation === "pane-stream-terminal") {
        const delivery = record.terminalDelivery as Record<string, unknown> | undefined;
        terminals.push({
          code: delivery?.paneStreamCloseCode ?? null,
          reason: delivery?.paneStreamCloseReason ?? null,
        });
      }
    }
  }
  const output = daemon.output().slice(mark.outputOffset);
  const closedLines = output.split("\n").filter((line) => line.includes("stream closed"));
  return {
    boundary:
      "daemon's own records between the scenario's start and end marks: runtime trace " +
      "(TMUX_IDE_SESSION_RUNTIME_TRACE_LOG) pane-stream-* spans and terminalReseed spans, " +
      'and "stream closed" log lines in the daemon\'s stdout/stderr',
    traceEnabled: tracePath !== null,
    paneStreamOperations: operations,
    paneStreamTerminals: terminals,
    terminalReseedSpans: reseedSpans,
    recoveries: {
      boundary:
        "terminal-mirror-flow-converged and -nonconverged spans (one per daemon recovery), " +
        "per pane and per mirrorReseedReason (#990); unknown = no reason recorded",
      ...reseedReasons(flows),
    },
    unparsedTraceLines: unparsed,
    streamClosedLogLines: closedLines.length,
    streamClosedLogTail: closedLines.slice(-20).map((line) => line.slice(0, 500)),
  };
}

// ---------------------------------------------------------------- the fleet

interface Fixture {
  readonly fleet: ScratchFleet;
  readonly daemon: RunningDaemon;
  readonly session: string;
  readonly address: SessionAddress;
  readonly target: FleetPane;
  readonly gate: string;
  readonly tracePath: string | null;
  readonly tmuxServerPid: number;
  readonly panePids: readonly number[];
  readonly tmux: (...args: string[]) => string;
  readonly tmuxAsync: (...args: string[]) => Promise<void>;
  /** The owned loopback sshd and forward (--route ssh), else null. */
  readonly ssh: SshRoute | null;
  /** How long the chatty gate has been open since this fixture's daemon started. */
  readonly chattyClock: { onSinceMs: number | null; accumulatedMs: number };
}

/** What owned-ssh.mjs `ownedSsh` answers. */
interface SshRoute {
  readonly url: string;
  readonly alias: string;
  /** Directory holding the `ssh` wrapper that reads the fixture's ssh config. */
  readonly path: string;
  readonly serverPid: number;
  readonly tunnelPid: number;
}

const tmuxBin = execFileSync("which", ["tmux"], { encoding: "utf8" }).trim();

function tmuxFor(fleet: ScratchFleet) {
  const env = { ...fleet.environment, TMUX: "" };
  const argv = (args: readonly string[]) => ["-S", fleet.socketPath, ...args];
  return {
    tmux: (...args: string[]) =>
      execFileSync(tmuxBin, argv(args), { encoding: "utf8", timeout: 5_000, env }).replace(
        /\n+$/u,
        "",
      ),
    tmuxAsync: async (...args: string[]) => {
      await execFileAsync(tmuxBin, argv(args), { timeout: 5_000, env });
    },
  };
}

async function api<T>(daemon: RunningDaemon, path: string): Promise<T> {
  const response = await fetch(`${daemon.baseUrl}${path}`, {
    headers: { Authorization: `Bearer ${daemon.record.authToken}` },
    signal: AbortSignal.timeout(5_000),
    redirect: "error",
  });
  if (!response.ok) throw new Error(`${path} answered ${response.status}`);
  return (await response.json()) as T;
}

/** Live handles for cleanup, filled in as soon as each exists. */
interface Live {
  /** Set before createScratchFleet resolves, so an interrupt mid-creation can still dispose it. */
  fleetPending?: Promise<ScratchFleet>;
  fleet?: ScratchFleet;
  daemon?: RunningDaemon;
  daemonPid?: number;
  daemonChildren?: number[];
  tmuxServerPid?: number;
  panePids?: readonly number[];
  clients: Set<ManyPaneClient>;
  probe?: ChildProcess;
  /** The probe's child processes last seen (its ssh on the SSH route); they can outlive it. */
  probeChildren?: number[];
  /** The owned sshd and the forward, in start order, as soon as each is spawned. */
  sshChildren: ChildProcess[];
}

async function buildFixture(count: number, runDir: string, live: Live, setupLog: string[]) {
  live.fleetPending = createScratchFleet({ sessions: 1, windowsPerSession: 1, slug: `mp${count}` });
  const fleet = await live.fleetPending;
  live.fleet = fleet;
  if (!fleet.socketPath.startsWith("/tmp/tmi-e2e-")) throw new Error("refusing a shared socket");
  const { tmux, tmuxAsync } = tmuxFor(fleet);
  const session = fleet.sessionNames[0]!;
  const tmuxServerPid = Number(tmux("display-message", "-p", "#{pid}"));
  live.tmuxServerPid = tmuxServerPid;
  const gate = join(runDir, "chatty.gate");
  const roles = new Map<string, { window: "front" | "back"; role: PaneRole }>();
  let chattyIndex = 0;
  const command = (role: PaneRole) =>
    paneCommand(
      role,
      role === "chatty"
        ? { gate, rate: options.rate, cols: CHATTY_DEFAULTS.cols, label: `c${chattyIndex++}` }
        : undefined,
    );
  const size = ["-x", String(fixed.window.cols), "-y", String(fixed.window.rows)];

  tmux("set-option", "-t", session, "status", "off");
  // tmux's default, left as is: chatty panes fill it, so every later seed carries it.
  setupLog.push(`history-limit ${tmux("show-options", "-g", "-v", "history-limit")}`);
  tmux("rename-window", "-t", `=${session}:=one`, "front");
  tmux("resize-window", "-t", `=${session}:=front`, ...size);
  const target = fleet.initialPanes[0]!.paneId;
  tmux("respawn-pane", "-k", "-t", target, command("target"));
  roles.set(target, { window: "front", role: "target" });
  const split = (window: "front" | "back", role: PaneRole) => {
    const pane = tmux(
      "split-window",
      "-d",
      "-t",
      `=${session}:=${window}`,
      "-c",
      fleet.projectDir,
      "-P",
      "-F",
      "#{pane_id}",
      command(role),
    );
    tmux("select-layout", "-t", `=${session}:=${window}`, "tiled");
    roles.set(pane, { window, role });
  };
  for (const role of ["idle", "chatty", "chatty"] as const) split("front", role);
  if (count > 4) {
    const backRoles: PaneRole[] = Array.from({ length: count - 4 }, (_, index) =>
      index % 2 === 0 ? "chatty" : "idle",
    );
    const first = tmux(
      "new-window",
      "-d",
      "-t",
      `=${session}:`,
      "-n",
      "back",
      "-c",
      fleet.projectDir,
      "-P",
      "-F",
      "#{pane_id}",
      command(backRoles[0]!),
    );
    roles.set(first, { window: "back", role: backRoles[0]! });
    tmux("resize-window", "-t", `=${session}:=back`, ...size);
    for (const role of backRoles.slice(1)) split("back", role);
  }
  tmux("select-window", "-t", `=${session}:=front`);
  tmux("select-pane", "-t", target);
  if (roles.size !== count) throw new Error(`built ${roles.size} panes, wanted ${count}`);
  setupLog.push(`tmux: ${roles.size} panes in session ${session}`);

  const tracePath = options.trace ? join(runDir, "daemon-runtime-trace.jsonl") : null;
  if (tracePath) {
    writeFileSync(tracePath, "", { flag: "wx", mode: 0o600 });
    process.env.TMUX_IDE_SESSION_RUNTIME_TRACE_LOG = tracePath;
  } else delete process.env.TMUX_IDE_SESSION_RUNTIME_TRACE_LOG;
  const daemon = await startDaemon(fleet);
  delete process.env.TMUX_IDE_SESSION_RUNTIME_TRACE_LOG;
  live.daemon = daemon;
  live.daemonPid = daemon.record.pid;
  const workspaceName = await daemon.promote(session);
  await waitForReadinessLadder(daemon);
  setupLog.push(`daemon pid ${daemon.record.pid}, workspace ${workspaceName}`);

  const runtimePanes = tmux("list-panes", "-s", "-t", `=${session}`, "-F", "#{pane_id}")
    .split("\n")
    .filter(Boolean);
  const semantic = new Map<string, string>();
  const deadline = now() + 20_000;
  while (semantic.size < runtimePanes.length) {
    for (const pane of runtimePanes) {
      if (semantic.has(pane)) continue;
      try {
        const id = tmux("show-options", "-p", "-v", "-t", pane, "@tmux_ide_pane_id");
        if (id) semantic.set(pane, id);
      } catch {
        // Not stamped yet.
      }
    }
    if (semantic.size < runtimePanes.length) {
      if (now() > deadline) throw new Error("panes never got @tmux_ide_pane_id");
      await sleep(200);
    }
  }
  const panes: FleetPane[] = runtimePanes.map((runtimePane) => {
    const role = roles.get(runtimePane);
    if (!role) throw new Error(`unknown pane ${runtimePane}`);
    return { pane: semantic.get(runtimePane)!, runtimePane, ...role };
  });
  const panePids = tmux("list-panes", "-s", "-t", `=${session}`, "-F", "#{pane_pid}")
    .split("\n")
    .filter(Boolean)
    .map(Number);
  live.panePids = panePids;

  const servers = await api<{
    servers: { serverId: string; generation: string | null; state: string }[];
  }>(daemon, "/api/v1/tmux-servers");
  const server = servers.servers.find((entry) => entry.state === "online");
  if (!server?.generation || servers.servers.length !== 1)
    throw new Error(`expected one online scratch server, got ${JSON.stringify(servers.servers)}`);
  const sessions = await api<{ sessions: { sessionName: string; liveSessionId: string }[] }>(
    daemon,
    `/api/v1/tmux-servers/${encodeURIComponent(server.serverId)}/${encodeURIComponent(server.generation)}/sessions?version=3`,
  );
  const live3 = sessions.sessions.find((entry) => entry.sessionName === session);
  if (!live3) throw new Error(`session ${session} missing from the sessions resource`);

  live.daemonChildren = descendants(daemon.record.pid, await psSnapshot());
  const ssh = options.route === "ssh" ? await startSshRoute(fleet, daemon, live, setupLog) : null;
  const address: SessionAddress = {
    baseUrl: ssh?.url ?? daemon.baseUrl,
    ...(ssh ? { remoteSocketOrigin: new URL(daemon.baseUrl.replace("http:", "ws:")).origin } : {}),
    ownerToken: daemon.record.authToken,
    daemonInstanceId: daemon.record.instanceId,
    daemonRecordPath: join(fleet.daemonInfoDir, "daemon.json"),
    serverId: server.serverId,
    generation: server.generation,
    liveSessionId: live3.liveSessionId,
    workspaceName,
    panes,
  };
  return {
    fleet,
    daemon,
    session,
    address,
    target: panes.find((pane) => pane.role === "target")!,
    gate,
    tracePath,
    tmuxServerPid,
    panePids,
    tmux,
    tmuxAsync,
    ssh,
    chattyClock: { onSinceMs: null, accumulatedMs: 0 },
  } satisfies Fixture;
}

/**
 * The owned loopback sshd with ephemeral keys and an `ssh -L` forward to the
 * scratch daemon (owned-ssh.mjs, as visible-response.mjs uses it). Then one
 * discovery through the fixture's `ssh` wrapper, the command the probe's
 * remote transport runs first, must name this daemon.
 */
async function startSshRoute(
  fleet: ScratchFleet,
  daemon: RunningDaemon,
  live: Live,
  setupLog: string[],
): Promise<SshRoute> {
  const route = (await ownedSsh({
    root: fleet.root,
    environment: { PATH: process.env.PATH ?? "/usr/bin:/bin", ...fleet.environment },
    node: process.execPath,
    cli: join(repoRoot, "bin", "cli.js"),
    daemonPort: new URL(daemon.baseUrl).port,
    track: (child: ChildProcess) => {
      live.sshChildren.push(child);
      return child;
    },
  })) as SshRoute;
  setupLog.push(
    `ssh route: sshd pid ${route.serverPid}, forward pid ${route.tunnelPid}, ${route.url} → ${daemon.baseUrl}`,
  );
  const { stdout } = await execFileAsync(join(route.path, "ssh"), [route.alias], {
    timeout: 15_000,
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: fleet.environment.HOME ?? "" },
  });
  const discovered = JSON.stringify(JSON.parse(stdout) as unknown);
  if (!discovered.includes(daemon.record.instanceId))
    throw new Error(`ssh discovery did not name the scratch daemon: ${discovered.slice(0, 300)}`);
  setupLog.push(`ssh discovery names daemon instance ${daemon.record.instanceId}`);
  return route;
}

async function setChatty(fixture: Fixture, on: boolean) {
  const clock = fixture.chattyClock;
  if (on) {
    writeFileSync(fixture.gate, "");
    clock.onSinceMs ??= now();
  } else {
    rmSync(fixture.gate, { force: true });
    if (clock.onSinceMs !== null) clock.accumulatedMs += now() - clock.onSinceMs;
    clock.onSinceMs = null;
  }
  await sleep(fixed.chattySwitchMs);
}

/** Seconds the chatty gate has been open in this fixture: its history position. */
function chattySeconds(fixture: Fixture): number {
  const clock = fixture.chattyClock;
  return (clock.accumulatedMs + (clock.onSinceMs === null ? 0 : now() - clock.onSinceMs)) / 1000;
}

const HISTORY_BOUNDARY =
  "history position when the phase's measurement starts: chattySeconds = seconds the chatty " +
  "gate has been open since this fixture's daemon started (each chatty pane prints rate × that " +
  "many lines into the daemon's replica, up to its cap); tmuxHistoryLines = tmux #{history_size} " +
  "over the chatty panes; replicaHistoryRows = the protocol client's decoded replica history " +
  "(rows held + rows unloaded) over the chatty panes it has decoded, absent for the probe";

/** The history position of a fixture now, with the client's replica view when it has one. */
async function historyAt(fixture: Fixture, client?: ManyPaneClient) {
  const chatty = new Set(
    fixture.address.panes.filter((pane) => pane.role === "chatty").map((pane) => pane.runtimePane),
  );
  const chattyPanes = fixture.address.panes.filter((pane) => pane.role === "chatty");
  let tmuxLines: number[] = [];
  let tmuxError: string | undefined;
  try {
    const { stdout } = await execFileAsync(
      tmuxBin,
      [
        "-S",
        fixture.fleet.socketPath,
        "list-panes",
        "-s",
        "-t",
        `=${fixture.session}`,
        "-F",
        "#{pane_id} #{history_size}",
      ],
      { timeout: 5_000, env: { ...fixture.fleet.environment, TMUX: "" } },
    );
    tmuxLines = stdout
      .split("\n")
      .map((line) => line.split(" "))
      .filter(([pane]) => pane !== undefined && chatty.has(pane))
      .map(([, size]) => Number(size));
  } catch (error) {
    tmuxError = message(error);
  }
  const replica = client?.replicaHistoryRows?.();
  const replicaRows = replica
    ? chattyPanes.flatMap((pane) => (replica[pane.pane] === undefined ? [] : [replica[pane.pane]!]))
    : null;
  return {
    boundary: HISTORY_BOUNDARY,
    chattySeconds: chattySeconds(fixture),
    tmuxHistoryLines: summarize(tmuxLines),
    ...(tmuxError ? { tmuxError } : {}),
    ...(replicaRows ? { replicaHistoryRows: summarize(replicaRows) } : {}),
  };
}

/** A history position: the median tmux history of the chatty panes, which the daemon's replica mirrors. */
interface Position {
  readonly tmuxHistoryLines: number;
  readonly chattySeconds: number;
}

const HOLD_LIMIT_MS = 180_000;

/**
 * Hold the chatty gate open until this fixture's chatty panes reach the
 * median tmux history the protocol client's matching phase started at. tmux
 * history, not seconds, is the target: one fixture can lose a tenth of its
 * history to a trim the other escapes, depending on when the daemon raises the
 * history-limit (#861). A fixture already past the target is not wound back;
 * the gap stays in the report. Not reaching it within 180 s is an error.
 */
async function holdChattyUntil(fixture: Fixture, target: Position | null, limitMs = HOLD_LIMIT_MS) {
  const before = (await historyAt(fixture)).tmuxHistoryLines.median;
  if (target === null) return { target, before, heldMs: 0, reached: null, gapLines: null };
  const started = now();
  let lines = before;
  if (lines === null || lines < target.tmuxHistoryLines) {
    if (fixture.chattyClock.onSinceMs === null) await setChatty(fixture, true);
    while ((lines === null || lines < target.tmuxHistoryLines) && now() - started < limitMs) {
      await sleep(250);
      lines = (await historyAt(fixture)).tmuxHistoryLines.median;
    }
  }
  return {
    target,
    before,
    heldMs: Math.round(now() - started),
    reached: lines !== null && lines >= target.tmuxHistoryLines,
    gapLines: lines === null ? null : lines - target.tmuxHistoryLines,
  };
}

/**
 * Wait until every chatty pane's scrollback is at tmux's history-limit, so
 * each open and reseed carries the same amount of history from the first
 * scenario on, instead of a history that grows through the run.
 */
async function prefillHistory(fixture: Fixture) {
  const started = now();
  const chatty = fixture.address.panes.filter((pane) => pane.role === "chatty");
  for (;;) {
    const sizes = chatty.map((pane) =>
      fixture
        .tmux("display-message", "-p", "-t", pane.runtimePane, "#{history_size}/#{history_limit}")
        .split("/")
        .map(Number),
    );
    // tmux trims a full history by a tenth at a time, so full means 90% or more.
    if (sizes.every(([size, limit]) => size! >= limit! * 0.9))
      return { ms: Math.round(now() - started), historyLimit: sizes[0]?.[1] ?? null };
    if (now() - started > 120_000)
      throw new Error(`chatty history not full after 120 s: ${JSON.stringify(sizes)}`);
    await sleep(500);
  }
}

// ---------------------------------------------------------------- protocol client

type ClientFactory = (options: ManyPaneClientOptions) => ManyPaneClient;
let createClient: ClientFactory;

function newClient(fixture: Fixture, live: Live, manyPane = options.manyPane): ManyPaneClient {
  const client = createClient({
    address: fixture.address,
    selectedPane: fixture.target.pane,
    openTimeoutMs: fixed.openTimeoutMs,
    manyPane,
  });
  live.clients.add(client);
  return client;
}

async function closeClient(client: ManyPaneClient, live: Live) {
  try {
    await withTimeout(client.close(), fixed.closeTimeoutMs, "client.close()");
  } finally {
    live.clients.delete(client);
  }
}

/** The WebSocket URLs the default protocol client connected to; null for a client without diagnostics. */
function socketUrlsOf(client: ManyPaneClient): readonly string[] | null {
  const diagnostics = (client as { diagnostics?: () => { socketUrls?: readonly string[] } })
    .diagnostics;
  return diagnostics?.().socketUrls ?? null;
}

const openClient = (client: ManyPaneClient) =>
  withTimeout(client.open(), fixed.openTimeoutMs + 5_000, "client.open()");

const ECHO_BOUNDARY =
  "protocol client: EchoSample.sentAtMs (client sends the marker's input frame) → echoAtMs " +
  "(first decoded grid of the target pane containing the marker); performance.now() in the " +
  "harness process; no paint. Target pane runs `cat`; the tty echoes the keys. After each " +
  "sample the harness sends Enter with tmux send-keys, outside the timed window.";

async function runEcho(fixture: Fixture, client: ManyPaneClient, phase: string, count: number) {
  const samples: (EchoSample & { index: number; marker: string; error?: string })[] = [];
  const start = now();
  for (let index = 0; index < count; index += 1) {
    await sleep(Math.max(0, start + index * fixed.echoIntervalMs - now()));
    const marker = `MP${fixture.address.panes.length}${phase}${String(index).padStart(3, "0")}Q`;
    let sample: EchoSample & { error?: string };
    try {
      sample = await withTimeout(
        client.echo(fixture.target.pane, marker, fixed.echoTimeoutMs),
        fixed.echoTimeoutMs + 5_000,
        "client.echo()",
      );
    } catch (error) {
      sample = { ok: false, sentAtMs: Number.NaN, reason: "closed", error: message(error) };
    }
    samples.push({ index, marker, ...sample });
    try {
      await fixture.tmuxAsync("send-keys", "-t", fixture.target.runtimePane, "Enter");
    } catch (error) {
      samples.at(-1)!.error = `Enter after sample failed: ${message(error)}`;
    }
  }
  return {
    latency: metric(
      ECHO_BOUNDARY,
      "ms",
      samples.map((sample) => (sample.ok ? sample.echoAtMs - sample.sentAtMs : null)),
    ),
    attempted: samples.length,
    ok: samples.filter((sample) => sample.ok).length,
    timeouts: samples.filter((sample) => !sample.ok && sample.reason === "timeout").length,
    failures: samples.filter((sample) => !sample.ok && sample.reason !== "timeout").length,
    raw: samples,
  };
}

const OPEN_BOUNDARY =
  "OpenResult.startedAtMs (client.open() issues its first request) → allSeededAtMs (every " +
  "pane's first full state decoded; with 126 granted, every pane of the selected window); " +
  "performance.now() in the harness process; no paint";

async function scenarioOpen(fixture: Fixture, live: Live) {
  const runs: unknown[] = [];
  const openMs: (number | null)[] = [];
  const requests: (number | null)[] = [];
  const inBytes: (number | null)[] = [];
  const outBytes: (number | null)[] = [];
  const history = await historyAt(fixture);
  for (let index = 0; index < plan.opens; index += 1) {
    const client = newClient(fixture, live);
    const wallStart = now();
    try {
      const result = await openClient(client);
      openMs.push(result.allSeededAtMs - result.startedAtMs);
      requests.push(result.spent.httpRequests);
      inBytes.push(bytesIn(result.spent));
      outBytes.push(bytesOut(result.spent));
      runs.push({
        index,
        ok: true,
        ...result,
        wallMs: now() - wallStart,
        socketUrls: socketUrlsOf(client),
      });
    } catch (error) {
      openMs.push(null);
      requests.push(null);
      inBytes.push(null);
      outBytes.push(null);
      runs.push({ index, ok: false, error: message(error), wallMs: now() - wallStart });
    }
    try {
      await closeClient(client, live);
    } catch (error) {
      (runs.at(-1) as Record<string, unknown>).closeError = message(error);
    }
    await sleep(500);
  }
  return {
    chatty: true,
    history,
    openMs: metric(OPEN_BOUNDARY, "ms", openMs),
    httpRequests: metric(
      "OpenResult.spent.httpRequests, counted by the client",
      "requests",
      requests,
    ),
    bytesIn: metric(
      "OpenResult.spent.httpBytesIn + wsBytesIn, counted at the client's fetch/socket",
      "bytes",
      inBytes,
    ),
    bytesOut: metric("OpenResult.spent.httpBytesOut + wsBytesOut", "bytes", outBytes),
    runs,
  };
}

/** Open a client, settle, sample CPU, then key-to-echo, all with one client. */
/** The steady measurement: history position, CPU, wire bytes and echo, into `out`. */
async function measureSteady(
  fixture: Fixture,
  client: ManyPaneClient,
  out: Record<string, unknown>,
  echoPhase: string,
) {
  out.history = await historyAt(fixture, client);
  const before = client.counters();
  out.cpu = await sampleCpu(
    {
      daemon: fixture.daemon.record.pid,
      tmuxServer: fixture.tmuxServerPid,
      client,
      clientInProcess: true,
      ...(fixture.ssh ? { ssh: fixture.ssh } : {}),
    },
    plan.sampleMs,
  );
  out.cpuWindowWire = diffWire(client.counters().wire, before.wire);
  out.echo = await runEcho(fixture, client, echoPhase, plan.echoSamples);
  out.closesDuring = client.counters().closes.slice(before.closes.length);
  out.socketUrls = socketUrlsOf(client);
}

async function scenarioSteadyAndEcho(fixture: Fixture, live: Live, chatty: boolean) {
  const client = newClient(fixture, live);
  const out: Record<string, unknown> = { chatty };
  try {
    out.open = await openClient(client);
    await sleep(plan.settleMs);
    await measureSteady(fixture, client, out, chatty ? "c" : "q");
    return { client, out };
  } catch (error) {
    out.error = message(error);
    await closeClient(client, live).catch(() => undefined);
    return { client: null, out };
  }
}

/** --late-chatty (#994): the replica history rows the late chatty phase waits for, per chatty pane. */
const LATE_REPLICA_ROWS = 9_000;
const LATE_HOLD_LIMIT_MS = 600_000;

/**
 * --late-chatty (#994): keep the steady client open and chatty output on until
 * the median replica history of its chatty panes reaches LATE_REPLICA_ROWS,
 * near the daemon's 10,000-row cap (#861), then measure as steadyChatty did.
 * Not reaching it within the hold limit is an error.
 */
async function scenarioChattyLate(fixture: Fixture, client: ManyPaneClient) {
  const out: Record<string, unknown> = { chatty: true };
  try {
    if (fixture.chattyClock.onSinceMs === null) await setChatty(fixture, true);
    const started = now();
    const rows = async () => (await historyAt(fixture, client)).replicaHistoryRows?.median ?? null;
    let reached = await rows();
    while (
      (reached === null || reached < LATE_REPLICA_ROWS) &&
      now() - started < LATE_HOLD_LIMIT_MS
    ) {
      await sleep(1_000);
      reached = await rows();
    }
    out.position = {
      targetReplicaHistoryRows: LATE_REPLICA_ROWS,
      heldMs: Math.round(now() - started),
      reached: reached !== null && reached >= LATE_REPLICA_ROWS,
    };
    if (reached === null || reached < LATE_REPLICA_ROWS)
      throw new Error(`replica history reached ${String(reached)} of ${LATE_REPLICA_ROWS} rows`);
    await sleep(plan.settleMs);
    await measureSteady(fixture, client, out, "l");
  } catch (error) {
    out.error = message(error);
  }
  return out;
}

async function scenarioHomeBack(fixture: Fixture, client: ManyPaneClient) {
  const history = await historyAt(fixture, client);
  const cycles: unknown[] = [];
  const cycleMs: (number | null)[] = [];
  const openMs: (number | null)[] = [];
  const requests: (number | null)[] = [];
  const inBytes: (number | null)[] = [];
  for (let index = 0; index < plan.homeBackCycles; index += 1) {
    await sleep(1_000);
    const before = client.counters();
    const t0 = now();
    try {
      await withTimeout(client.close(), fixed.closeTimeoutMs, "client.close()");
      const closedAt = now();
      const result = await openClient(client);
      const t1 = now();
      const spent = diffWire(client.counters().wire, before.wire);
      cycleMs.push(t1 - t0);
      openMs.push(result.allSeededAtMs - result.startedAtMs);
      requests.push(spent.httpRequests);
      inBytes.push(bytesIn(spent));
      cycles.push({ index, ok: true, closeMs: closedAt - t0, open: result, cycleSpent: spent });
    } catch (error) {
      cycleMs.push(null);
      openMs.push(null);
      requests.push(null);
      inBytes.push(null);
      cycles.push({ index, ok: false, error: message(error) });
    }
  }
  return {
    history,
    cycleMs: metric(
      "client.close() called → client.open() resolved (every pane seeded again); " +
        "performance.now() in the harness; same client object, no paint",
      "ms",
      cycleMs,
    ),
    openMs: metric(OPEN_BOUNDARY, "ms", openMs),
    httpRequests: metric(
      "counters().wire.httpRequests delta from before close() to after open()",
      "requests",
      requests,
    ),
    bytesIn: metric(
      "counters().wire httpBytesIn + wsBytesIn delta from before close() to after open()",
      "bytes",
      inBytes,
    ),
    cycles,
  };
}

// ---------------------------------------------------------------- #978: park, promote, reconnect

/** Session → Home → back with 126 (#978): how long Home stays parked before Back. */
const DWELLS = [
  { label: "1s", ms: 1_000 },
  // Longer than the replica owner's 10 s park of a source no visible client wants.
  { label: "15s", ms: 15_000 },
] as const;
const RECOVERY = {
  /** Give up waiting for every visible pane to be current after this long. */
  currentTimeoutMs: 10_000,
  /** After the clock stops, seeds and patches are still counted this long. */
  tailMs: 1_000,
  /** A reconnect waits this long after the drop, so the daemon has seen the socket end. */
  dropMs: 500,
};

const CURRENT_BOUNDARY =
  "every pane of the selected window is current: it committed a delivery after the clock " +
  "started, or (a pane with no output) its decoded screen equals tmux capture-pane taken just " +
  "before the clock started; performance.now() in the harness, checked after every commit";

interface ParkingClient extends ManyPaneClient {
  home(): void;
  back(): void;
  drop(): Promise<void>;
  reconnect: NonNullable<ManyPaneClient["reconnect"]>;
  whenCurrent: NonNullable<ManyPaneClient["whenCurrent"]>;
}

function parking(client: ManyPaneClient): ParkingClient {
  const { home, back, drop, reconnect, whenCurrent } = client;
  if (!home || !back || !drop || !reconnect || !whenCurrent)
    throw new Error("this client has no home/back/drop/reconnect/whenCurrent (#978)");
  return client as ParkingClient;
}

/** The selected window's panes (the client shows the target's window) and the rest. */
function windowPanes(fixture: Fixture) {
  const panes = fixture.address.panes;
  return {
    visible: panes.filter((pane) => pane.window === fixture.target.window),
    other: panes.filter((pane) => pane.window !== fixture.target.window),
  };
}

/**
 * What each visible pane's screen must equal to count as current without a
 * delivery: tmux's own screen, for every pane that prints nothing now. A
 * chatty pane while output runs has none, so it needs a commit.
 */
function quietScreens(fixture: Fixture, panes: readonly FleetPane[], chatty: boolean) {
  const screens = new Map<string, string>();
  for (const pane of panes)
    if (!chatty || pane.role !== "chatty")
      screens.set(
        pane.pane,
        screenLines(fixture.tmux("capture-pane", "-p", "-t", pane.runtimePane)).join("\n"),
      );
  return screens;
}

function currentCheck(
  client: ManyPaneClient,
  panes: readonly FleetPane[],
  screens: ReadonlyMap<string, string>,
  before: ClientCounters,
) {
  return () => {
    const counters = client.counters();
    return panes.every((pane) => {
      const commits = counters.panes[pane.pane]?.commits ?? 0;
      if (commits > (before.panes[pane.pane]?.commits ?? 0)) return true;
      const screen = screens.get(pane.pane);
      const text = screen === undefined ? null : client.paneText(pane.pane);
      return text !== null && screenLines(text).join("\n") === screen;
    });
  };
}

/** Wait until every visible pane is current, then count a tail; one cycle's record. */
async function measureRecovery(
  client: ParkingClient,
  panes: { visible: readonly FleetPane[]; other: readonly FleetPane[] },
  screens: ReadonlyMap<string, string>,
  before: ClientCounters,
  startedAtMs: number,
) {
  const visible = panes.visible.map((pane) => pane.pane);
  let currentAtMs: number | null = null;
  let error: string | undefined;
  try {
    currentAtMs = await client.whenCurrent(
      currentCheck(client, panes.visible, screens, before),
      RECOVERY.currentTimeoutMs,
    );
  } catch (caught) {
    error = message(caught);
  }
  const atCurrent = client.counters();
  await sleep(RECOVERY.tailMs);
  const afterTail = client.counters();
  const spent = diffWire(atCurrent.wire, before.wire);
  const notCurrent = error
    ? panes.visible
        .filter((pane) => !currentCheck(client, [pane], screens, before)())
        .map((pane) => pane.pane)
    : [];
  return {
    ok: currentAtMs !== null && atCurrent.closes.length === before.closes.length,
    ...(error ? { error, notCurrent } : {}),
    currentMs: currentAtMs === null ? null : currentAtMs - startedAtMs,
    spent,
    mix: deliveryMix(before.panes, atCurrent.panes, visible),
    tail: deliveryMix(atCurrent.panes, afterTail.panes, visible),
    otherPanes: deliveryMix(
      before.panes,
      afterTail.panes,
      panes.other.map((pane) => pane.pane),
    ),
    closes: afterTail.closes.slice(before.closes.length),
    faults: afterTail.paneFaults.slice(before.paneFaults.length),
  };
}

type Recovery = Awaited<ReturnType<typeof measureRecovery>>;

/** The metrics of a set of cycles, each a recovery or a failure. */
function recoveryMetrics(clock: string, cycles: readonly (Recovery | null)[]) {
  const of = (pick: (cycle: Recovery) => number | null) =>
    cycles.map((cycle) => (cycle === null || !cycle.ok ? null : pick(cycle)));
  return {
    currentMs: metric(
      `${clock} → ${CURRENT_BOUNDARY}`,
      "ms",
      of((cycle) => cycle.currentMs),
    ),
    bytesIn: metric(
      "counters().wire httpBytesIn + wsBytesIn from the clock's start to its stop",
      "bytes",
      of((cycle) => bytesIn(cycle.spent)),
    ),
    httpRequests: metric(
      "counters().wire.httpRequests from the clock's start to its stop",
      "requests",
      of((cycle) => cycle.spent.httpRequests),
    ),
    wsUpgrades: metric(
      "counters().wire.wsUpgrades from the clock's start to its stop",
      "upgrades",
      of((cycle) => cycle.spent.wsUpgrades),
    ),
    seeds: metric(
      "seeds committed by the selected window's panes from the clock's start to its stop",
      "seeds",
      of((cycle) => cycle.mix.seeds),
    ),
    patches: metric(
      "patches committed by the selected window's panes from the clock's start to its stop",
      "patches",
      of((cycle) => cycle.mix.patches),
    ),
    tailSeeds: metric(
      `seeds committed by the selected window's panes in the ${RECOVERY.tailMs} ms after the clock stopped`,
      "seeds",
      of((cycle) => cycle.tail.seeds),
    ),
  };
}

const medianOf = (value: { summary: { median: number | null } }) => value.summary.median;

/**
 * Session → Home → back with capability 126 (#978), as the app parks its
 * stream: Home tells every seeded pane `hidden` on the same socket; after the
 * dwell, Back promotes the selected window again. The clock starts at the
 * promotion and stops when every visible pane is current.
 */
async function scenarioHomeBackParked(fixture: Fixture, held: ManyPaneClient, chatty: boolean) {
  const client = parking(held);
  const history = await historyAt(fixture, client);
  const panes = windowPanes(fixture);
  const dwells: Record<string, unknown> = {};
  for (const dwell of DWELLS) {
    const cycles: (Recovery | null)[] = [];
    const raw: unknown[] = [];
    for (let index = 0; index < plan.homeBackCycles; index += 1) {
      await sleep(1_000);
      try {
        client.home();
        await sleep(dwell.ms);
        const screens = quietScreens(fixture, panes.visible, chatty);
        const before = client.counters();
        const startedAtMs = now();
        client.back();
        const cycle = await measureRecovery(client, panes, screens, before, startedAtMs);
        cycles.push(cycle);
        raw.push({ index, ...cycle });
      } catch (error) {
        client.back();
        cycles.push(null);
        raw.push({ index, ok: false, error: message(error) });
      }
    }
    const metrics = recoveryMetrics("client.back() promotes the selected window", cycles);
    dwells[dwell.label] = {
      dwellMs: dwell.ms,
      ...metrics,
      budget: budgetVerdict(BUDGETS.homeBack, {
        currentMs: medianOf(metrics.currentMs),
        bytesIn: medianOf(metrics.bytesIn),
        httpRequests: medianOf(metrics.httpRequests),
        wsUpgrades: medianOf(metrics.wsUpgrades),
      }),
      cycles: raw,
    };
  }
  const failed = Object.values(dwells).flatMap((dwell) =>
    (dwell as { cycles: { ok: boolean; error?: string }[] }).cycles.filter((cycle) => !cycle.ok),
  );
  return {
    mode: "park",
    chatty,
    history,
    visiblePanes: panes.visible.map((pane) => pane.pane),
    budgetFor: "24 panes (card #978); recorded at every pane count",
    dwells,
    ...(failed.length
      ? { error: `${failed.length} cycle(s) failed: ${failed[0]!.error ?? "a close or fault"}` }
      : {}),
  };
}

/**
 * Reconnect (#978): the socket ends abruptly, then a new issue (the cached
 * capabilities answer, one attach POST) carries each held pane's resume cursor
 * and a new socket opens. The clock starts at the issue and stops when every
 * visible pane is current. With chatty output off every pane is unchanged, so
 * any seed is a reseed the cursor should have saved.
 */
async function scenarioReconnect(fixture: Fixture, live: Live, chatty: boolean) {
  const out: Record<string, unknown> = { chatty, dropMs: RECOVERY.dropMs };
  const client = parking(newClient(fixture, live, true));
  const panes = windowPanes(fixture);
  const cycles: (Recovery | null)[] = [];
  const raw: unknown[] = [];
  const resumed: (number | null)[] = [];
  const socketUrls: string[] = [];
  try {
    out.open = await openClient(client);
    if (!(out.open as { manyPane: boolean }).manyPane)
      throw new Error("the daemon did not grant 126; a reconnect has no cursor to send");
    await sleep(plan.settleMs);
    out.history = await historyAt(fixture, client);
    for (let index = 0; index < plan.reconnects; index += 1) {
      await sleep(1_000);
      try {
        const screens = quietScreens(fixture, panes.visible, chatty);
        await withTimeout(client.drop(), fixed.closeTimeoutMs, "client.drop()");
        await sleep(RECOVERY.dropMs);
        const before = client.counters();
        const startedAtMs = now();
        const result = await withTimeout(
          client.reconnect({ resume: true }),
          fixed.openTimeoutMs + 5_000,
          "client.reconnect()",
        );
        const cycle = await measureRecovery(client, panes, screens, before, startedAtMs);
        cycles.push(cycle);
        resumed.push(cycle.ok ? result.resumed.length : null);
        raw.push({
          index,
          ...cycle,
          reconnect: {
            cursors: result.cursors,
            resumed: result.resumed,
            resumeMismatches: result.resumeMismatches,
            basedMs: result.allSeededAtMs - result.startedAtMs,
          },
        });
      } catch (error) {
        cycles.push(null);
        resumed.push(null);
        raw.push({ index, ok: false, error: message(error) });
      }
    }
    socketUrls.push(...(socketUrlsOf(client) ?? []));
  } catch (error) {
    out.error = message(error);
  } finally {
    await closeClient(client, live).catch((error: unknown) => {
      out.closeError = message(error);
    });
  }
  const metrics = recoveryMetrics("client.reconnect() issues (after drop() and a pause)", cycles);
  const failed = raw.filter((cycle) => !(cycle as { ok: boolean }).ok);
  return {
    ...out,
    visiblePanes: panes.visible.map((pane) => pane.pane),
    ...metrics,
    resumed: metric(
      "panes whose ready frame said `resumed` for the base the client held",
      "panes",
      resumed,
    ),
    ...(chatty
      ? {}
      : {
          budgetFor: "24 panes (card #978); recorded at every pane count",
          budget: budgetVerdict(BUDGETS.reconnectQuiet, {
            httpRequests: medianOf(metrics.httpRequests),
            seeds: medianOf(metrics.seeds),
          }),
        }),
    cycles: raw,
    socketUrls,
    ...(out.error === undefined && failed.length
      ? { error: `${failed.length} cycle(s) failed: ${(failed[0] as { error?: string }).error}` }
      : {}),
  };
}

function paneDelta(after: ClientCounters, before: ClientCounters) {
  const perPane: Record<string, { reseeds: number; seeds: number; patches: number }> = {};
  for (const [pane, counters] of Object.entries(after.panes)) {
    const prior = before.panes[pane];
    perPane[pane] = {
      reseeds: counters.reseeds - (prior?.reseeds ?? 0),
      seeds: counters.seeds - (prior?.seeds ?? 0),
      patches: counters.patches - (prior?.patches ?? 0),
    };
  }
  return perPane;
}

async function scenarioLayout(fixture: Fixture, live: Live) {
  const client = newClient(fixture, live);
  const out: Record<string, unknown> = {
    chatty: true,
    changes: plan.layoutChanges,
    intervalMs: fixed.layoutIntervalMs,
    tailMs: fixed.layoutTailMs,
  };
  const hasBack = fixture.address.panes.some((pane) => pane.window === "back");
  try {
    out.open = await openClient(client);
    await sleep(1_000);
    out.history = await historyAt(fixture, client);
    const before = client.counters();
    const mark = markEvidence(fixture);
    const steps: unknown[] = [];
    for (let index = 0; index < plan.layoutChanges; index += 1) {
      const size = index % 2 === 0 ? fixed.altWindow : fixed.window;
      const step: Record<string, unknown> = { index, atMs: now(), front: size };
      try {
        await fixture.tmuxAsync(
          "resize-window",
          "-t",
          `=${fixture.session}:=front`,
          "-x",
          String(size.cols),
          "-y",
          String(size.rows),
        );
        if (hasBack) {
          const layout = fixed.backLayouts[index % fixed.backLayouts.length]!;
          step.back = layout;
          await fixture.tmuxAsync("select-layout", "-t", `=${fixture.session}:=back`, layout);
        }
      } catch (error) {
        step.error = message(error);
      }
      steps.push(step);
      await sleep(fixed.layoutIntervalMs);
    }
    await sleep(fixed.layoutTailMs);
    const after = client.counters();
    const perPane = paneDelta(after, before);
    const closes = after.closes.slice(before.closes.length);
    const probe = await client
      .echo(fixture.target.pane, `MP${fixture.address.panes.length}L000Q`, fixed.echoTimeoutMs)
      .catch((error: unknown) => ({ ok: false as const, error: message(error) }));
    await fixture.tmuxAsync("send-keys", "-t", fixture.target.runtimePane, "Enter").catch(() => {});
    Object.assign(out, {
      steps,
      closes: {
        boundary:
          "counters().closes recorded by the client between the first change and the end of the tail",
        count: closes.length,
        list: closes,
      },
      reseedsPerPane: perPane,
      totalReseeds: {
        boundary: "sum over panes of counters().panes[p].reseeds delta, same window",
        count: Object.values(perPane).reduce((sum, pane) => sum + pane.reseeds, 0),
      },
      wire: diffWire(after.wire, before.wire),
      postEcho: probe,
      survived: {
        boundary:
          "no client-recorded close in the window AND one echo after the tail succeeds within 3 s",
        value: closes.length === 0 && probe.ok === true,
      },
      daemon: daemonEvidence(fixture.tracePath, fixture.daemon, mark),
    });
  } catch (error) {
    out.error = message(error);
  } finally {
    await closeClient(client, live).catch((error: unknown) => {
      out.closeError = message(error);
    });
    try {
      fixture.tmux(
        "resize-window",
        "-t",
        `=${fixture.session}:=front`,
        "-x",
        String(fixed.window.cols),
        "-y",
        String(fixed.window.rows),
      );
      if (hasBack) fixture.tmux("select-layout", "-t", `=${fixture.session}:=back`, "tiled");
    } catch (error) {
      out.restoreError = message(error);
    }
  }
  return out;
}

/** Lines of a decoded screen or a capture, without trailing blanks. */
function screenLines(text: string): string[] {
  const lines = text.split("\n").map((line) => line.trimEnd());
  while (lines.length > 0 && lines.at(-1) === "") lines.pop();
  return lines;
}

/**
 * Flood layout case (#850, #976). The client offers 126. One front chatty
 * pane prints at the flood rate, so a layout hold can pass 256 KiB for it.
 * Every layout change resizes only that pane and its row neighbour in the
 * tiled front window; a pane in the other row prints numbered lines slowly
 * and never changes size. Then output stops, and the quiet pane's decoded
 * screen must equal tmux's own and its line numbers must run without a gap.
 */
async function scenarioLayoutFlood(fixture: Fixture, live: Live, floodRate: number) {
  const out: Record<string, unknown> = {
    floodRate,
    quietRate: fixed.floodQuietRate,
    changes: plan.layoutChanges,
    intervalMs: fixed.layoutIntervalMs,
    tailMs: fixed.layoutTailMs,
  };
  const front = fixture
    .tmux("list-panes", "-t", `=${fixture.session}:=front`, "-F", "#{pane_id} #{pane_top}")
    .split("\n")
    .map((line) => {
      const [runtimePane, top] = line.split(" ");
      return { runtimePane: runtimePane!, top: Number(top) };
    });
  const byRuntime = new Map(fixture.address.panes.map((pane) => [pane.runtimePane, pane]));
  const rowOf = (pane: FleetPane) => front.find((row) => row.runtimePane === pane.runtimePane)?.top;
  const flood = fixture.address.panes.find(
    (pane) => pane.window === "front" && pane.role === "chatty",
  );
  if (!flood) throw new Error("no front chatty pane to flood");
  const quiet = front
    .filter((row) => row.top !== rowOf(flood))
    .map((row) => byRuntime.get(row.runtimePane))
    .find((pane): pane is FleetPane => pane !== undefined && pane.role !== "target");
  if (!quiet) throw new Error("no pane outside the flood pane's row to keep quiet");
  // Panes that share the flood pane's row change size with it; every other pane never does.
  const resized = new Set(
    front
      .filter((row) => row.top === rowOf(flood))
      .map((row) => byRuntime.get(row.runtimePane)?.pane)
      .filter((pane): pane is string => pane !== undefined),
  );
  out.panes = { flood: flood.pane, quiet: quiet.pane, resized: [...resized] };
  const respawn = (pane: FleetPane, command: string) =>
    fixture.tmuxAsync("respawn-pane", "-k", "-t", pane.runtimePane, command);
  const chatty = (rate: number, label: string) =>
    paneCommand("chatty", { gate: fixture.gate, rate, cols: CHATTY_DEFAULTS.cols, label });
  const client = newClient(fixture, live, true);
  try {
    const respawnMark = markEvidence(fixture);
    await respawn(flood, chatty(floodRate, "flood"));
    await respawn(quiet, chatty(fixed.floodQuietRate, "q"));
    out.open = await openClient(client);
    await sleep(1_000);
    out.settle = await settleRespawned(fixture, client, quiet, respawnMark);
    const before = client.counters();
    const mark = markEvidence(fixture);
    const steps: unknown[] = [];
    for (let index = 0; index < plan.layoutChanges; index += 1) {
      const width = fixed.floodWidths[index % fixed.floodWidths.length]!;
      const step: Record<string, unknown> = { index, atMs: now(), width };
      try {
        await fixture.tmuxAsync("resize-pane", "-t", flood.runtimePane, "-x", String(width));
      } catch (error) {
        step.error = message(error);
      }
      steps.push(step);
      await sleep(fixed.layoutIntervalMs);
    }
    await sleep(fixed.layoutTailMs);
    await setChatty(fixture, false);
    const after = client.counters();
    const perPane = paneDelta(after, before);
    const closes = after.closes.slice(before.closes.length);
    const faults = after.paneFaults.slice(before.paneFaults.length);
    const faultsByReason: Record<string, number> = {};
    for (const fault of faults)
      faultsByReason[fault.reason] = (faultsByReason[fault.reason] ?? 0) + 1;
    const decoded = client.paneText(quiet.pane);
    const captured = screenLines(fixture.tmux("capture-pane", "-p", "-t", quiet.runtimePane));
    const numbers = (decoded === null ? [] : screenLines(decoded))
      .map((line) => /^q (\d{8}) /u.exec(line)?.[1])
      .filter((value): value is string => value !== undefined)
      .map(Number);
    const gaps = numbers.slice(1).filter((value, index) => value !== numbers[index]! + 1).length;
    const probe = await client
      .echo(fixture.target.pane, `MP${fixture.address.panes.length}F000Q`, fixed.echoTimeoutMs)
      .catch((error: unknown) => ({ ok: false as const, error: message(error) }));
    await fixture.tmuxAsync("send-keys", "-t", fixture.target.runtimePane, "Enter").catch(() => {});
    const otherReseeded = Object.entries(perPane).filter(
      ([pane, delta]) => !resized.has(pane) && delta.reseeds > 0,
    );
    Object.assign(out, {
      steps,
      closes: {
        boundary: "counters().closes between the first change and the end of the tail",
        count: closes.length,
        list: closes,
      },
      seedsPerPane: perPane,
      paneFaults: { count: faults.length, byReason: faultsByReason, list: faults },
      floodPaneReseeds: { count: perPane[flood.pane]?.reseeds ?? 0 },
      otherPanesReseeded: {
        boundary:
          "panes outside the flood pane's row (their size never changed) with a reseed in the window",
        count: otherReseeded.length,
        panes: otherReseeded.map(([pane]) => pane),
      },
      quietPane: {
        boundary:
          "after output stops: the client's decoded screen of the quiet pane against tmux capture-pane, and the run of its line numbers",
        matchesTmux: decoded !== null && screenLines(decoded).join("\n") === captured.join("\n"),
        lines: numbers.length,
        gaps,
      },
      wire: diffWire(after.wire, before.wire),
      postEcho: probe,
      survived: {
        boundary: "no close in the window AND one echo after the tail succeeds within 3 s",
        value: closes.length === 0 && probe.ok === true,
      },
      daemon: daemonEvidence(fixture.tracePath, fixture.daemon, mark),
    });
    const recoveries = (out.daemon as ReturnType<typeof daemonEvidence>).recoveries.byPane;
    out.quietPaneRecoveries = {
      boundary:
        "the daemon's recoveries of the quiet pane in the window, per mirrorReseedReason (#990)",
      byReason: recoveries[quiet.pane] ?? {},
    };
  } catch (error) {
    out.error = message(error);
  } finally {
    await closeClient(client, live).catch((error: unknown) => {
      out.closeError = message(error);
    });
    try {
      await respawn(flood, chatty(options.rate, "c-flood-restored"));
      await respawn(
        quiet,
        paneCommand(
          quiet.role,
          quiet.role === "chatty"
            ? {
                gate: fixture.gate,
                rate: options.rate,
                cols: CHATTY_DEFAULTS.cols,
                label: "c-quiet-restored",
              }
            : undefined,
        ),
      );
      fixture.tmux("select-layout", "-t", `=${fixture.session}:=front`, "tiled");
      await setChatty(fixture, true);
    } catch (error) {
      out.restoreError = message(error);
    }
  }
  return out;
}

/**
 * #990: `respawn-pane -k` resets tmux's screen and writes no output, so the
 * daemon learns of it only at its next history-size check, and then reseeds
 * the pane (history-gap). Under the flood that reseed can land a second or
 * more after the open, inside the window. Wait for it (up to
 * floodSettleMaxMs; a pane whose screen the reset did not change needs none),
 * then for floodSettleQuietMs without a seed of the pane.
 */
async function settleRespawned(
  fixture: Fixture,
  client: ManyPaneClient,
  pane: FleetPane,
  since: EvidenceMark,
) {
  const started = now();
  const reseeded = () => {
    if (!fixture.tracePath) return false;
    const text = readFrom(fixture.tracePath, since.traceOffset);
    const records: Record<string, unknown>[] = [];
    for (const line of text.slice(0, text.lastIndexOf("\n") + 1).split("\n")) {
      if (!line.includes("terminal-mirror-flow-")) continue;
      try {
        records.push(JSON.parse(line) as Record<string, unknown>);
      } catch {
        // A torn line is read again on the next poll.
      }
    }
    return (reseedReasons(records).byPane[pane.pane]?.["history-gap"] ?? 0) > 0;
  };
  let reseedSeen = reseeded();
  while (!reseedSeen && now() - started < fixed.floodSettleMaxMs) {
    await sleep(100);
    reseedSeen = reseeded();
  }
  const seeds = () => client.counters().panes[pane.pane]?.seeds ?? 0;
  let last = seeds();
  let quietSince = now();
  while (now() - quietSince < fixed.floodSettleQuietMs) {
    await sleep(100);
    const current = seeds();
    if (current !== last) {
      last = current;
      quietSince = now();
    }
  }
  return {
    boundary:
      "after the open: wait for the daemon's history-gap reseed of the respawned quiet pane, then for a stretch without its seed",
    reseedSeen,
    ms: Math.round(now() - started),
  };
}

function markEvidence(fixture: Fixture): EvidenceMark {
  return {
    traceOffset:
      fixture.tracePath && existsSync(fixture.tracePath) ? statSync(fixture.tracePath).size : 0,
    outputOffset: fixture.daemon.output().length,
  };
}

// ---------------------------------------------------------------- Rust probe

interface ProbeHandle {
  readonly child: ChildProcess;
  readonly lines: ProbeLine[];
  readonly next: (predicate: (line: ProbeLine) => boolean, ms: number) => Promise<ProbeLine>;
  readonly send: (command: ProbeCommand) => void;
  readonly exited: Promise<{ code: number | null; signal: string | null }>;
}

function spawnProbe(fixture: Fixture, runDir: string, live: Live): ProbeHandle {
  // The probe offers 126 as the app does; a run without --many-pane measures the path without it.
  const child = spawn(options.probe!, options.manyPane ? [] : ["--no-many-pane"], {
    env: {
      ...process.env,
      ...fixture.fleet.environment,
      TMUX: "",
      // SSH route: the fixture's `ssh` wrapper (its own config, keys and host alias) comes first.
      ...(fixture.ssh
        ? { PATH: `${fixture.ssh.path}:${process.env.PATH ?? "/usr/bin:/bin"}` }
        : {}),
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  live.probe = child;
  const stderrPath = join(runDir, "probe.stderr.log");
  writeFileSync(stderrPath, "", { mode: 0o600 });
  child.stderr!.on("data", (chunk: Buffer) => writeFileSync(stderrPath, chunk, { flag: "a" }));
  const lines: ProbeLine[] = [];
  const waiters = new Set<() => void>();
  createInterface({ input: child.stdout! }).on("line", (text) => {
    try {
      lines.push(JSON.parse(text) as ProbeLine);
    } catch {
      lines.push({ type: "closed", reason: `unparsable probe line: ${text.slice(0, 200)}` });
    }
    for (const wake of waiters) wake();
  });
  const exited = new Promise<{ code: number | null; signal: string | null }>((done) =>
    child.once("exit", (code, signal) => {
      done({ code, signal });
      for (const wake of waiters) wake();
    }),
  );
  child.on("error", (error) => lines.push({ type: "closed", reason: `spawn: ${error.message}` }));
  let cursor = 0;
  const next = async (predicate: (line: ProbeLine) => boolean, ms: number) => {
    const deadline = now() + ms;
    for (;;) {
      while (cursor < lines.length) {
        const line = lines[cursor++]!;
        if (predicate(line)) return line;
      }
      if (child.exitCode !== null || child.signalCode !== null)
        throw new Error(`probe exited (${child.exitCode ?? child.signalCode})`);
      const left = deadline - now();
      if (left <= 0) throw new Error(`probe gave no matching line within ${ms} ms`);
      await new Promise<void>((done) => {
        const wake = () => {
          waiters.delete(wake);
          clearTimeout(timer);
          done();
        };
        const timer = setTimeout(wake, left);
        waiters.add(wake);
      });
    }
  };
  return {
    child,
    lines,
    next,
    send: (command) => child.stdin!.write(`${JSON.stringify(command)}\n`),
    exited,
  };
}

const PROBE_ECHO_BOUNDARY =
  "Rust probe's own clock (its echo line's latencyMs): input sent by the app's client crate → " +
  "marker first seen in its decoded grid; no paint";

async function probeEcho(probe: ProbeHandle, count: number) {
  const startIndex = probe.lines.length;
  const samples: { index: number; latencyMs: number | null; timeout: boolean }[] = [];
  let error: string | null = null;
  probe.send({
    type: "echo",
    samples: count,
    intervalMs: fixed.echoIntervalMs,
    timeoutMs: fixed.echoTimeoutMs,
  });
  try {
    while (samples.length < count) {
      const line = await probe.next(
        (entry) => ["echo", "echo-timeout", "closed"].includes(entry.type),
        count * fixed.echoIntervalMs + fixed.echoTimeoutMs + 15_000,
      );
      if (line.type === "echo")
        samples.push({ index: line.index, latencyMs: line.latencyMs, timeout: false });
      else if (line.type === "echo-timeout")
        samples.push({ index: line.index, latencyMs: null, timeout: true });
      else if (line.type === "closed") throw new Error(`probe closed: ${line.reason}`);
    }
  } catch (caught) {
    error = message(caught);
  }
  return {
    latency: metric(
      PROBE_ECHO_BOUNDARY,
      "ms",
      samples.map((sample) => sample.latencyMs),
    ),
    requested: count,
    received: samples.length,
    timeouts: samples.filter((sample) => sample.timeout).length,
    missing: count - samples.length,
    error,
    rawLines: probe.lines.slice(startIndex),
  };
}

/** Where the probe's phases start: the protocol client's matching phase on its own fixture. */
interface ProbePositions {
  readonly chatty: Position | null;
  /** --late-chatty (#994): steadyChattyLate's position; null without the option. */
  readonly chattyLate: Position | null;
  readonly quiet: Position | null;
}

/** Remember the probe's child processes (its ssh on the SSH route): they can outlive it. */
async function noteProbeChildren(probe: ProbeHandle, live: Live) {
  if (probe.child.pid === undefined) return;
  const children = descendants(probe.child.pid, await psSnapshot());
  live.probeChildren = [...new Set([...(live.probeChildren ?? []), ...children])];
}

async function scenarioProbe(
  fixture: Fixture,
  runDir: string,
  live: Live,
  positions: ProbePositions,
) {
  const out: Record<string, unknown> = { binary: options.probe, sha256: sha256(options.probe!) };
  // Chatty output runs from the prefill on, as for the protocol client's first open.
  if (fixture.chattyClock.onSinceMs === null) await setChatty(fixture, true);
  const probe = spawnProbe(fixture, runDir, live);
  try {
    const start: ProbeStart = probeStart({
      daemonRecordPath: fixture.address.daemonRecordPath,
      serverId: fixture.address.serverId,
      generation: fixture.address.generation,
      liveSessionId: fixture.address.liveSessionId,
      workspaceName: fixture.address.workspaceName,
      targetPane: fixture.target.pane,
      markerPrefix: `MP${fixture.address.panes.length}r`,
      sshTarget: fixture.ssh?.alias ?? null,
    });
    out.start = start;
    probe.child.stdin!.write(`${JSON.stringify(start)}\n`);
    const ready = await probe.next((line) => line.type === "ready", 60_000);
    // The route the probe says it took; a run error when it is not the one asked for.
    // Read as unknown: an older probe sends no route at all.
    out.route = (ready as { route?: unknown }).route ?? null;
    out.routeError = probeRouteError(options.route, ready);
    out.manyPaneError = probeManyPaneError(options.manyPane, ready);
    out.ready = {
      ...ready,
      boundary: "Rust probe's own clock: its ready line's openMs (probe start → every pane seeded)",
    };
    const phases = options.lateChatty
      ? (["chatty", "chattyLate", "quiet"] as const)
      : (["chatty", "quiet"] as const);
    for (const name of phases) {
      const chatty = name !== "quiet";
      const phase: Record<string, unknown> = { chatty };
      out[name] = phase;
      if (name === "chatty") {
        await sleep(plan.settleMs);
        phase.position = await holdChattyUntil(fixture, positions.chatty);
      } else if (name === "chattyLate") {
        // A late target the protocol phase never reached is no position: an error.
        phase.position = positions.chattyLate
          ? await holdChattyUntil(fixture, positions.chattyLate, LATE_HOLD_LIMIT_MS)
          : { reached: false };
        await sleep(plan.settleMs);
      } else {
        phase.position = await holdChattyUntil(fixture, positions.quiet);
        await setChatty(fixture, false);
        await sleep(plan.settleMs);
      }
      phase.history = await historyAt(fixture);
      await noteProbeChildren(probe, live);
      try {
        phase.cpu = await sampleCpu(
          {
            daemon: fixture.daemon.record.pid,
            tmuxServer: fixture.tmuxServerPid,
            probe: probe.child.pid!,
            clientInProcess: false,
            ...(fixture.ssh ? { ssh: fixture.ssh } : {}),
          },
          plan.sampleMs,
        );
      } catch (error) {
        phase.cpuError = message(error);
      }
      phase.echo = await probeEcho(probe, plan.echoSamples);
      await fixture
        .tmuxAsync("send-keys", "-t", fixture.target.runtimePane, "Enter")
        .catch(() => {});
    }
  } catch (error) {
    out.error = message(error);
  } finally {
    await noteProbeChildren(probe, live).catch(() => undefined);
    if (probe.child.exitCode === null && probe.child.signalCode === null) {
      try {
        probe.send({ type: "stop" });
        probe.child.stdin!.end();
      } catch {
        // Its stdin may already be gone.
      }
    }
    const exit = await Promise.race([probe.exited, sleep(5_000).then(() => null)]);
    if (exit === null) {
      probe.child.kill("SIGKILL");
      out.exit = { ...(await probe.exited), killed: true };
    } else out.exit = exit;
    out.lines = probe.lines.length;
    out.sawDone = probe.lines.some((line) => line.type === "done");
    live.probe = undefined;
    out.children = await stopPids(live.probeChildren ?? []);
    live.probeChildren = undefined;
    await setChatty(fixture, false);
  }
  return out;
}

// ---------------------------------------------------------------- per pane count

/**
 * Stop processes this run owns: wait `graceMs` for them to exit on their own,
 * then SIGTERM, then SIGKILL. `gone` is true only when every pid is gone.
 */
async function stopPids(pids: readonly number[], graceMs = 2_000) {
  const signalled: Record<number, string> = {};
  const alive = async (ms: number) => {
    const left: number[] = [];
    for (const pid of pids) if (!(await waitGone(pid, ms))) left.push(pid);
    return left;
  };
  let left = graceMs > 0 ? await alive(graceMs) : pids.filter((pid) => processIsAlive(pid));
  for (const signal of ["SIGTERM", "SIGKILL"] as const) {
    if (!left.length) break;
    for (const pid of left)
      try {
        process.kill(pid, signal);
        signalled[pid] = signal;
      } catch (error) {
        signalled[pid] = `${signal} error: ${message(error)}`;
      }
    left = await alive(signal === "SIGTERM" ? 3_000 : 2_000);
  }
  return { pids: [...pids], gone: left.length === 0, signalled, ...(left.length ? { left } : {}) };
}

async function cleanup(live: Live) {
  const record: Record<string, unknown> = {};
  if (!live.fleet && live.fleetPending) {
    live.fleet = await live.fleetPending.catch(() => undefined);
    record.fleetAwaited = live.fleet !== undefined;
  }
  for (const client of live.clients) {
    try {
      await withTimeout(client.close(), fixed.closeTimeoutMs, "client.close()");
    } catch (error) {
      record.clientCloseError = message(error);
    }
  }
  live.clients.clear();
  if (live.probe && live.probe.exitCode === null) {
    if (live.probe.pid !== undefined)
      live.probeChildren = [
        ...new Set([
          ...(live.probeChildren ?? []),
          ...descendants(live.probe.pid, await psSnapshot()),
        ]),
      ];
    live.probe.kill("SIGKILL");
    record.probeKilled = true;
  }
  if (live.probeChildren?.length) {
    record.probeChildren = await stopPids(live.probeChildren);
    live.probeChildren = undefined;
  }
  if (live.sshChildren.length) {
    // The forward first, then the listener; then the per-connection sshd processes.
    const [server, ...rest] = live.sshChildren;
    const sessions = server?.pid ? descendants(server.pid, await psSnapshot()) : [];
    const pidOf = (child: ChildProcess | undefined) =>
      child?.pid === undefined ? [] : [child.pid];
    record.sshTunnel = await stopPids(rest.flatMap(pidOf), 0);
    record.sshd = await stopPids(pidOf(server), 0);
    record.sshSessions = await stopPids(sessions, 0);
    live.sshChildren = [];
  }
  if (live.daemon) {
    try {
      await live.daemon.stop();
      record.daemonStop = "ok";
    } catch (error) {
      record.daemonStop = `error: ${message(error)}`;
    }
  }
  if (live.daemonPid !== undefined) {
    let gone = await waitGone(live.daemonPid, 5_000);
    if (!gone) {
      // ESRCH (already gone) or EPERM must not stop the rest of cleanup:
      // the scratch tmux server below is still printing.
      try {
        process.kill(live.daemonPid, "SIGKILL");
        record.daemonSigkill = true;
      } catch (error) {
        record.daemonSigkill = `error: ${message(error)}`;
      }
      gone = await waitGone(live.daemonPid, 2_000);
    }
    record.daemonPidGone = gone;
  }
  if (live.daemonChildren?.length) {
    const left: number[] = [];
    for (const pid of live.daemonChildren) if (!(await waitGone(pid, 3_000))) left.push(pid);
    record.daemonChildrenGone = left.length === 0;
    if (left.length) record.daemonChildrenLeft = left;
  }
  if (live.fleet) {
    try {
      execFileSync(tmuxBin, ["-S", live.fleet.socketPath, "kill-server"], {
        env: { ...live.fleet.environment, TMUX: "" },
        timeout: 5_000,
        stdio: "ignore",
      });
      record.tmuxKillServer = "ok";
    } catch (error) {
      record.tmuxKillServer = `error: ${message(error)}`;
    }
  }
  if (live.tmuxServerPid !== undefined)
    record.tmuxServerPidGone = await waitGone(live.tmuxServerPid, 5_000);
  if (live.panePids?.length) {
    const left: number[] = [];
    for (const pid of live.panePids) if (!(await waitGone(pid, 3_000))) left.push(pid);
    record.panePidsGone = left.length === 0;
    if (left.length) record.panePidsLeft = left;
  }
  if (live.fleet) {
    await live.fleet.dispose().catch((error: unknown) => {
      record.disposeError = message(error);
    });
    record.fleetRootRemoved = !existsSync(live.fleet.root);
  }
  const stopped = (key: string) => (record[key] as { gone?: boolean } | undefined)?.gone !== false;
  record.confirmed =
    ["probeChildren", "sshTunnel", "sshd", "sshSessions"].every(stopped) &&
    record.daemonPidGone !== false &&
    record.daemonChildrenGone !== false &&
    record.tmuxServerPidGone !== false &&
    record.panePidsGone !== false &&
    record.fleetRootRemoved !== false;
  return record;
}

const liveRuns = new Set<Live>();

/**
 * One fixture's life: build it (tmux, daemon, the SSH route when asked), fill
 * the chatty history, run `body`, then clean up and record the evidence.
 */
async function withFixture(
  count: number,
  dir: string,
  record: Record<string, unknown>,
  errors: string[],
  label: string,
  body: (fixture: Fixture, live: Live) => Promise<void>,
) {
  mkdirSync(dir, { mode: 0o700 });
  const live: Live = { clients: new Set(), sshChildren: [] };
  liveRuns.add(live);
  const setupLog: string[] = [];
  record.setupLog = setupLog;
  let fixture: Fixture | null = null;
  try {
    fixture = await buildFixture(count, dir, live, setupLog);
    record.binCliSha256 = sha256(join(repoRoot, "bin", "cli.js"));
    record.fleetPanes = fixture.address.panes;
    record.address = { ...fixture.address, ownerToken: "<redacted>", panes: undefined };
    record.tmuxServerPid = fixture.tmuxServerPid;
    record.daemonPid = fixture.daemon.record.pid;
    if (fixture.ssh) record.ssh = { ...fixture.ssh, daemonBaseUrl: fixture.daemon.baseUrl };
    await setChatty(fixture, true);
    record.historyPrefill = await prefillHistory(fixture);
    await body(fixture, live);
  } catch (error) {
    errors.push(`${label}setup: ${message(error)}`);
    if (live.daemon)
      writeFileSync(join(dir, "daemon-output-tail.log"), live.daemon.output().slice(-65_536), {
        mode: 0o600,
      });
  } finally {
    if (fixture?.tracePath && existsSync(fixture.tracePath))
      record.traceBytesBeforeStop = statSync(fixture.tracePath).size;
    record.cleanup = await cleanup(live);
    liveRuns.delete(live);
    if (fixture?.tracePath && existsSync(fixture.tracePath)) {
      record.traceBytes = statSync(fixture.tracePath).size;
      record.traceSummary = traceSummary(fixture.tracePath);
    }
  }
}

/** Every socket URL a protocol client used on the SSH route must point at the forward. */
function checkSocketRoute(protocol: Record<string, unknown>, ssh: SshRoute, errors: string[]) {
  const forward = new URL(ssh.url).host;
  const urls: string[] = [];
  const open = protocol.open as { runs?: { socketUrls?: string[] | null }[] } | undefined;
  for (const run of open?.runs ?? []) urls.push(...(run.socketUrls ?? []));
  for (const name of [
    "steadyChatty",
    "steadyChattyLate",
    "steadyQuiet",
    "reconnectQuiet",
    "reconnectChatty",
  ])
    urls.push(...((protocol[name] as { socketUrls?: string[] | null })?.socketUrls ?? []));
  const stray = urls.filter((url) => new URL(url).host !== forward);
  if (stray.length) errors.push(`ssh route: sockets bypassed the forward: ${stray.join(", ")}`);
  return { forward, checked: urls.length, stray };
}

async function runCount(count: number) {
  const runDir = join(options.output, `panes-${count}`);
  const errors: string[] = [];
  const protocol: Record<string, unknown> = {};
  const result: Record<string, unknown> = { panes: count, route: options.route, protocol, errors };

  await withFixture(count, runDir, result, errors, "", async (fixture, live) => {
    const step = async (name: string, run: () => Promise<unknown>) => {
      const mark = markEvidence(fixture);
      const startedAt = new Date().toISOString();
      try {
        const value = (await run()) as Record<string, unknown>;
        // Let the daemon log and trace the close a scenario ended with.
        await sleep(500);
        // A scenario that caught its own failure still fails the run.
        if (typeof value?.error === "string") errors.push(`${name}: ${value.error}`);
        protocol[name] = {
          startedAt,
          ...value,
          daemon: value?.daemon ?? daemonEvidence(fixture.tracePath, fixture.daemon, mark),
        };
      } catch (error) {
        errors.push(`${name}: ${message(error)}`);
        await sleep(500);
        protocol[name] = {
          startedAt,
          error: message(error),
          daemon: daemonEvidence(fixture.tracePath, fixture.daemon, mark),
        };
      }
    };

    await step("open", () => scenarioOpen(fixture, live));
    let held: ManyPaneClient | null = null;
    await step("steadyChatty", async () => {
      const { client, out } = await scenarioSteadyAndEcho(fixture, live, true);
      held = client;
      return out;
    });
    if (options.lateChatty)
      await step("steadyChattyLate", async () => {
        if (!held) throw new Error("skipped: the steady client did not open");
        return scenarioChattyLate(fixture, held);
      });
    await step("homeBack", async () => {
      if (!held) throw new Error("skipped: the steady client did not open");
      const client: ManyPaneClient = held;
      try {
        // --many-pane (#978): the app parks its stream on Home; without it, today's close and reopen.
        return options.manyPane
          ? await scenarioHomeBackParked(fixture, client, true)
          : await scenarioHomeBack(fixture, client);
      } finally {
        await closeClient(client, live);
      }
    });
    await step("layout", () => scenarioLayout(fixture, live));
    if (options.floodRate !== null) {
      const floodRate = options.floodRate;
      await step("layoutFlood", () => scenarioLayoutFlood(fixture, live, floodRate));
    }
    await setChatty(fixture, false);
    await step("steadyQuiet", async () => {
      const { client, out } = await scenarioSteadyAndEcho(fixture, live, false);
      if (client) await closeClient(client, live);
      return out;
    });
    if (options.manyPane) {
      // #978: after the #974 phases, so they keep their order.
      await step("reconnectQuiet", () => scenarioReconnect(fixture, live, false));
      await setChatty(fixture, true);
      await step("reconnectChatty", () => scenarioReconnect(fixture, live, true));
    }
    if (fixture.ssh) result.socketRoute = checkSocketRoute(protocol, fixture.ssh, errors);
  });

  if (options.probe) {
    // A fresh fixture, so the probe inherits none of the protocol client's history.
    const positionOf = (name: string): Position | null => {
      const history = (
        protocol[name] as
          | { history?: { chattySeconds: number; tmuxHistoryLines: { median: number | null } } }
          | undefined
      )?.history;
      const lines = history?.tmuxHistoryLines.median;
      return history && typeof lines === "number"
        ? { tmuxHistoryLines: lines, chattySeconds: history.chattySeconds }
        : null;
    };
    const positions = {
      chatty: positionOf("steadyChatty"),
      chattyLate: options.lateChatty ? positionOf("steadyChattyLate") : null,
      quiet: positionOf("steadyQuiet"),
    };
    const fixtureRecord: Record<string, unknown> = { positions };
    const probeRecord: Record<string, unknown> = { fixture: fixtureRecord };
    result.probe = probeRecord;
    await withFixture(
      count,
      join(runDir, "probe-fixture"),
      fixtureRecord,
      errors,
      "probe fixture ",
      async (fixture, live) => {
        const mark = markEvidence(fixture);
        try {
          const probe = await scenarioProbe(
            fixture,
            join(runDir, "probe-fixture"),
            live,
            positions,
          );
          Object.assign(probeRecord, probe, {
            daemon: daemonEvidence(fixture.tracePath, fixture.daemon, mark),
          });
          // Like the client scenarios: a failure the probe scenario caught still fails the run.
          if (typeof probe.error === "string") errors.push(`probe: ${probe.error}`);
          else if (typeof probe.routeError === "string") errors.push(`probe: ${probe.routeError}`);
          else if (typeof probe.manyPaneError === "string")
            errors.push(`probe: ${probe.manyPaneError}`);
          for (const phase of ["chatty", "chattyLate", "quiet"]) {
            const record = probe[phase] as
              | { echo?: { error?: string | null }; position?: { reached: boolean | null } }
              | undefined;
            if (record?.echo?.error) errors.push(`probe ${phase} echo: ${record.echo.error}`);
            if (record?.position?.reached === false)
              errors.push(`probe ${phase}: the protocol phase's history position was not reached`);
          }
          const children = probe.children as { gone?: boolean } | undefined;
          if (children?.gone === false) errors.push("probe: its child processes outlived it");
        } catch (error) {
          errors.push(`probe: ${message(error)}`);
          probeRecord.error = message(error);
        }
      },
    );
  }
  const confirmed = (record: unknown) =>
    (record as { cleanup?: { confirmed?: boolean } } | undefined)?.cleanup?.confirmed === true;
  result.cleanupConfirmed =
    confirmed(result) &&
    (!options.probe || confirmed((result.probe as { fixture?: unknown } | undefined)?.fixture));
  return result;
}

// ---------------------------------------------------------------- main

const report: Record<string, unknown> = {
  schema: "tmux-ide.many-pane-benchmark/1",
  card: 974,
  startedAt: new Date().toISOString(),
  argv: process.argv.slice(2),
  quick: options.quick,
  route: options.route,
  machine: {
    platform: platform(),
    release: release(),
    cpuModel: cpus()[0]?.model ?? null,
    cpuCount: cpus().length,
    totalMemBytes: totalmem(),
    loadAverageBefore: loadavg(),
    node: process.version,
    tmux: execFileSync(tmuxBin, ["-V"], { encoding: "utf8" }).trim(),
    tmuxPath: tmuxBin,
    gitHead: git("rev-parse", "HEAD"),
    gitDirtyBefore: git("status", "--porcelain"),
  },
  workload: {
    paneCounts: options.panes,
    chatty: {
      linesPerSecondPerPane: options.rate,
      columnsPerLine: CHATTY_DEFAULTS.cols,
      gate: "chatty panes print only while <panes-N>/chatty.gate exists; checked every 100 ms",
      program: "workloads.mjs chatty (node)",
    },
    target: "cat (tty echo shows typed keys)",
    idle: "sh -i",
    fronts:
      "window front: target, idle, chatty, chatty; window back: N-4 panes alternating chatty, idle",
    windowSize: fixed.window,
    layout: "tiled; status off; front window active, target pane selected",
    plan,
    fixed,
    trace: options.trace,
    manyPane: options.manyPane,
    client: options.client,
    probe: options.probe,
    route:
      options.route === "ssh"
        ? "ssh: the protocol client and the probe reach the scratch daemon through a scratch " +
          "loopback sshd (owned-ssh.mjs: ephemeral keys, Compression no) and an ssh -L forward; " +
          "SSH transport on one machine, not network latency"
        : "local: the clients reach the scratch daemon on its loopback port",
    historyPosition:
      "the protocol client and the Rust probe each run on a fresh fixture with the same prefill; " +
      "the probe holds chatty output until each of its phases starts at the median tmux " +
      "history of the chatty panes that the protocol phase it is compared with started at " +
      "(probe.chatty ↔ steadyChatty, probe.quiet ↔ steadyQuiet; with --late-chatty also " +
      "probe.chattyLate ↔ steadyChattyLate, which starts once the protocol client's replica " +
      `history reaches ${LATE_REPLICA_ROWS} rows per chatty pane); every phase records its ` +
      "history position",
    lateChatty: options.lateChatty,
  },
  runs: [] as unknown[],
};
const reportPath = join(options.output, "report.json");
const writeReport = () =>
  writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });

let interrupted = false;
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const)
  process.on(signal, () => {
    if (interrupted) process.exit(130);
    interrupted = true;
    report.interrupted = signal;
    void (async () => {
      for (const live of liveRuns) await cleanup(live).catch(() => undefined);
      writeReport();
      process.exit(130);
    })();
  });

let failed = false;
try {
  const module = (await import(pathToFileURL(options.client).href)) as {
    createManyPaneClient?: ClientFactory;
  };
  if (typeof module.createManyPaneClient !== "function")
    throw new Error(`${options.client} does not export createManyPaneClient`);
  createClient = module.createManyPaneClient;
  report.clientSha256 = sha256(options.client);
  for (const count of options.panes) {
    const run = await runCount(count);
    (report.runs as unknown[]).push(run);
    if ((run.errors as string[]).length || run.cleanupConfirmed !== true) failed = true;
    writeReport();
  }
} catch (error) {
  failed = true;
  report.fatal = message(error);
} finally {
  const machine = report.machine as Record<string, unknown>;
  machine.loadAverageAfter = loadavg();
  machine.gitDirtyAfter = git("status", "--porcelain");
  report.comparable = comparablesOf(report.runs as Record<string, unknown>[]);
  report.finishedAt = new Date().toISOString();
  report.completed = !failed;
  writeReport();
}
console.log(`report: ${reportPath}`);
console.log(`completed: ${!failed}`);
for (const run of report.runs as Record<string, unknown>[])
  console.log(
    `N=${run.panes} errors=${(run.errors as string[]).length} cleanupConfirmed=${String(run.cleanupConfirmed)} cleanup=${JSON.stringify(run.cleanup)}`,
  );
process.exit(failed ? 1 : 0);
