/**
 * Statistics and tolerances for the many-pane benchmark (card #974).
 *
 * Percentiles use the nearest-rank method: sort ascending, rank =
 * ceil(p / 100 * n), answer the value at that rank (1-based). p = 0 answers the
 * smallest value. No interpolation, so every percentile is a value that was
 * measured. The median is the conventional one: the middle value, or the mean
 * of the two middle values when n is even, so it can differ from p50.
 */

/** @param {readonly number[]} values */
function sorted(values) {
  return [...values].sort((a, b) => a - b);
}

/**
 * Nearest-rank percentile; null for an empty list.
 * @param {readonly number[]} values
 * @param {number} p 0..100
 */
export function percentile(values, p) {
  if (!Number.isFinite(p) || p < 0 || p > 100) throw new RangeError(`percentile ${p}`);
  if (values.length === 0) return null;
  const ordered = sorted(values);
  const rank = Math.max(1, Math.ceil((p / 100) * ordered.length));
  return ordered[rank - 1];
}

/** @param {readonly number[]} values */
export function median(values) {
  if (values.length === 0) return null;
  const ordered = sorted(values);
  const middle = Math.floor(ordered.length / 2);
  return ordered.length % 2 === 1 ? ordered[middle] : (ordered[middle - 1] + ordered[middle]) / 2;
}

/** @param {readonly number[]} values */
export function range(values) {
  if (values.length === 0) return null;
  const ordered = sorted(values);
  return { min: ordered[0], max: ordered.at(-1) };
}

/** @param {readonly number[]} values */
export function summarize(values) {
  const spread = range(values);
  return {
    n: values.length,
    min: spread?.min ?? null,
    median: median(values),
    p50: percentile(values, 50),
    p95: percentile(values, 95),
    max: spread?.max ?? null,
  };
}

/**
 * Parse `ps -o cputime=` output to seconds. macOS prints `M:SS.hh`, longer
 * runs `H:MM:SS.hh`; Linux procps prints `[DD-]HH:MM:SS`.
 * @param {string} text
 */
export function parseCputime(text) {
  const value = text.trim();
  const match = /^(?:(\d+)-)?(\d+(?::\d+){0,2})(?:\.(\d+))?$/u.exec(value);
  if (!match) throw new Error(`unparsable cputime "${text}"`);
  const days = Number(match[1] ?? 0);
  const parts = match[2].split(":").map(Number);
  let seconds = 0;
  for (const part of parts) seconds = seconds * 60 + part;
  const fraction = match[3] ? Number(`0.${match[3]}`) : 0;
  return days * 86_400 + seconds + fraction;
}

/**
 * CPU percent of one core: CPU seconds spent over wall seconds elapsed.
 * @param {number} cpuSecondsBefore
 * @param {number} cpuSecondsAfter
 * @param {number} wallMs
 */
export function cpuPercent(cpuSecondsBefore, cpuSecondsAfter, wallMs) {
  if (!(wallMs > 0)) throw new RangeError("wall time must be positive");
  const spent = cpuSecondsAfter - cpuSecondsBefore;
  if (spent < 0) throw new RangeError("cputime went backwards");
  return (spent / (wallMs / 1000)) * 100;
}

/**
 * Two-run tolerances, by metric kind. A pair passes when |a - b| is within the
 * larger of the relative allowance (of the larger of the two values, so the
 * order of the runs does not matter) and the absolute floor. Kinds with
 * `exact` must be equal. A missing value never passes.
 */
export const TOLERANCES = Object.freeze({
  latency: { relative: 0.2, absolute: 2, unit: "ms" },
  "latency-tail": { relative: 0.4, absolute: 5, unit: "ms" },
  cpu: { relative: 0.25, absolute: 2, unit: "percent of one core" },
  bytes: { relative: 0.1, absolute: 0, unit: "bytes" },
  requests: { relative: 0.1, absolute: 0, unit: "requests" },
  throughput: { relative: 0.15, absolute: 1024, unit: "bytes/s" },
  count: { relative: 0.1, absolute: 1, unit: "count", smallBelow: 10 },
  // #978: one more WebSocket upgrade, or one more seed under 10, is the change being measured.
  upgrades: { relative: 0, absolute: 0, unit: "upgrades" },
  seeds: { relative: 0.1, absolute: 0, unit: "seeds", smallBelow: 10 },
  flag: { exact: true, unit: "boolean" },
});

/**
 * @param {keyof typeof TOLERANCES} kind
 * @param {number | boolean | null} a first run
 * @param {number | boolean | null} b second run
 */
export function withinTolerance(kind, a, b) {
  const rule = TOLERANCES[kind];
  if (!rule) throw new Error(`unknown metric kind ${kind}`);
  if (a === null || b === null || a === undefined || b === undefined)
    return { pass: false, allowed: 0, delta: null, reason: "missing value" };
  if (rule.exact) return { pass: a === b, allowed: 0, delta: a === b ? 0 : 1 };
  if (typeof a !== "number" || typeof b !== "number" || !Number.isFinite(a) || !Number.isFinite(b))
    return { pass: false, allowed: 0, delta: null, reason: "not a finite number" };
  const delta = Math.abs(a - b);
  const base = Math.max(Math.abs(a), Math.abs(b));
  let allowed;
  if (rule.smallBelow !== undefined && base < rule.smallBelow) allowed = rule.absolute;
  else if (rule.smallBelow !== undefined) allowed = base * rule.relative;
  else allowed = Math.max(base * rule.relative, rule.absolute);
  return { pass: delta <= allowed + 1e-9, allowed, delta };
}

/**
 * Seeds and patches each of `panes` committed between two `counters().panes`
 * readings (#978). A pane absent from a reading counts as zero there.
 *
 * @param {Readonly<Record<string, { seeds: number, patches: number }>>} before
 * @param {Readonly<Record<string, { seeds: number, patches: number }>>} after
 * @param {readonly string[]} panes
 */
export function deliveryMix(before, after, panes) {
  /** @type {Record<string, { seeds: number, patches: number }>} */
  const perPane = {};
  let seeds = 0;
  let patches = 0;
  let panesSeeded = 0;
  for (const pane of panes) {
    const paneSeeds = (after[pane]?.seeds ?? 0) - (before[pane]?.seeds ?? 0);
    const panePatches = (after[pane]?.patches ?? 0) - (before[pane]?.patches ?? 0);
    perPane[pane] = { seeds: paneSeeds, patches: panePatches };
    seeds += paneSeeds;
    patches += panePatches;
    if (paneSeeds > 0) panesSeeded += 1;
  }
  return { seeds, patches, panesSeeded, perPane };
}

/**
 * Card #978's budgets, set for 24 panes. Home → back is measured from the
 * promotion; a reconnect from the issue, with chatty output off, so every
 * pane is unchanged and needs no seed. 0.3 MB is 300,000 bytes.
 */
export const BUDGETS = Object.freeze({
  homeBack: Object.freeze({ currentMs: 50, bytesIn: 300_000, httpRequests: 0, wsUpgrades: 0 }),
  reconnectQuiet: Object.freeze({ httpRequests: 3, seeds: 0 }),
});

/**
 * Each budgeted value against its limit; a missing value fails.
 *
 * @param {Readonly<Record<string, number>>} budget
 * @param {Readonly<Record<string, number | null | undefined>>} values
 */
export function budgetVerdict(budget, values) {
  const rows = Object.entries(budget).map(([name, limit]) => {
    const value = values[name];
    const pass = typeof value === "number" && Number.isFinite(value) && value <= limit;
    return { name, limit, value: value ?? null, pass };
  });
  return { pass: rows.every((row) => row.pass), rows };
}

export const REPORT_SCHEMA = "tmux-ide.many-pane-benchmark/1";

/**
 * The route a report ran on; reports from before #984 have none and ran local.
 * @param {any} report
 * @returns {string}
 */
export const routeOf = (report) => report?.route ?? "local";

/**
 * Compare two many-pane reports metric by metric. Refuses a report that is not
 * a finished benchmark run (wrong schema, `completed` not true, or no
 * comparable metrics): such a pair proves nothing, so it must not exit 0.
 * Also refuses a report without a boolean `quick`, a pair where one run is
 * --quick and one is not, or a pair where the two took
 * different routes (#984; a report without `route` was a local run).
 * A metric in one run only fails, and so does a missing value on either side.
 *
 * @param {any} reportA
 * @param {any} reportB
 * @returns {{ rows: { pass: boolean, id: string, kind: string, a: unknown, b: unknown, allowed: number | null, reason: string | null }[], failures: number }}
 */
export function compareReports(reportA, reportB) {
  for (const [name, report] of [
    ["A", reportA],
    ["B", reportB],
  ]) {
    if (report?.schema !== REPORT_SCHEMA || !Array.isArray(report.comparable))
      throw new Error(`run ${name} is not a many-pane benchmark report`);
    if (report.completed !== true)
      throw new Error(
        `run ${name} did not complete${report.fatal ? ` (${report.fatal})` : ""}; nothing to compare`,
      );
    if (report.comparable.length === 0) throw new Error(`run ${name} has no comparable metrics`);
    // Every harness report says; one that does not cannot be matched to the other run's plan.
    if (typeof report.quick !== "boolean")
      throw new Error(`run ${name} does not say whether it was --quick; nothing to compare`);
  }
  if (reportA.quick !== reportB.quick)
    throw new Error("one run is --quick and one is not; nothing to compare");
  const routeA = routeOf(reportA);
  const routeB = routeOf(reportB);
  if (routeA !== routeB)
    throw new Error(`routes differ (A ${routeA}, B ${routeB}); nothing to compare`);
  /** @param {any} report */
  const byId = (report) => new Map(report.comparable.map((entry) => [entry.id, entry]));
  const metricsA = byId(reportA);
  const metricsB = byId(reportB);
  const rows = [];
  for (const id of new Set([...metricsA.keys(), ...metricsB.keys()])) {
    const a = metricsA.get(id);
    const b = metricsB.get(id);
    const kind = a?.kind ?? b?.kind;
    let verdict;
    if (!a || !b) verdict = { pass: false, allowed: null, reason: `only in run ${a ? "A" : "B"}` };
    else if (a.kind !== b.kind) verdict = { pass: false, allowed: null, reason: "kinds differ" };
    else verdict = withinTolerance(kind, a.value, b.value);
    rows.push({
      pass: verdict.pass,
      id,
      kind,
      a: a?.value,
      b: b?.value,
      allowed: verdict.delta === null || TOLERANCES[kind]?.exact ? null : verdict.allowed,
      reason: verdict.reason ?? null,
    });
  }
  return { rows, failures: rows.filter((row) => !row.pass).length };
}

/**
 * The metrics two runs are compared on, read from a report's `runs`. The
 * harness stores this list as `report.comparable`; compare.mjs rebuilds it
 * from `runs`, so an older report is compared under the current rules. A
 * missing path or a NaN becomes null, which never passes.
 *
 * @param {any[]} runs
 */
export function comparablesOf(runs) {
  /** @type {{ id: string, kind: string, value: number | boolean | null }[]} */
  const out = [];
  /** @param {string} id @param {string} kind @param {unknown} value */
  const add = (id, kind, value) =>
    out.push({
      id,
      kind,
      value: Number.isFinite(value) || typeof value === "boolean" ? value : null,
    });
  /** @param {any} root @param {string} path @returns {any} */
  const get = (root, path) => path.split(".").reduce((node, key) => node?.[key], root);
  for (const run of runs) {
    const n = `N${run.panes}`;
    const p = run.protocol;
    // The SSH route (#984) adds the transport's CPU; a local run has none.
    const ssh = run.route === "ssh";
    add(`${n}/open/openMs.median`, "latency", get(p, "open.openMs.summary.median"));
    add(`${n}/open/openMs.p95`, "latency-tail", get(p, "open.openMs.summary.p95"));
    add(`${n}/open/httpRequests.median`, "requests", get(p, "open.httpRequests.summary.median"));
    add(`${n}/open/bytesIn.median`, "bytes", get(p, "open.bytesIn.summary.median"));
    // --late-chatty (#994): the chatty phase again at a deep history; only a run made with it.
    const late = p?.steadyChattyLate ? ["steadyChattyLate"] : [];
    for (const phase of ["steadyChatty", "steadyQuiet", ...late]) {
      for (const who of ["daemon", "daemonDescendants", "tmuxServer", "client"])
        add(`${n}/${phase}/cpu.${who}`, "cpu", get(p, `${phase}.cpu.${who}.total`));
      if (ssh)
        for (const who of ["sshd", "sshTunnel"])
          add(`${n}/${phase}/cpu.${who}`, "cpu", get(p, `${phase}.cpu.${who}.total`));
      add(
        `${n}/${phase}/wsBytesInPerSecond`,
        "throughput",
        get(p, `${phase}.cpu.wsBytesInPerSecond.total`),
      );
      add(`${n}/${phase}/echo.median`, "latency", get(p, `${phase}.echo.latency.summary.median`));
      add(`${n}/${phase}/echo.p95`, "latency-tail", get(p, `${phase}.echo.latency.summary.p95`));
      add(`${n}/${phase}/echo.timeouts`, "count", get(p, `${phase}.echo.timeouts`));
      add(`${n}/${phase}/echo.failures`, "count", get(p, `${phase}.echo.failures`));
    }
    /** #978: the metrics of a park → promote dwell or a reconnect, under `id`. */
    const recovery = (/** @type {string} */ id, /** @type {string} */ path) => {
      add(`${id}/currentMs.median`, "latency", get(p, `${path}.currentMs.summary.median`));
      add(`${id}/currentMs.p95`, "latency-tail", get(p, `${path}.currentMs.summary.p95`));
      add(`${id}/httpRequests.median`, "requests", get(p, `${path}.httpRequests.summary.median`));
      add(`${id}/wsUpgrades.median`, "upgrades", get(p, `${path}.wsUpgrades.summary.median`));
      add(`${id}/bytesIn.median`, "bytes", get(p, `${path}.bytesIn.summary.median`));
      add(`${id}/seeds.median`, "seeds", get(p, `${path}.seeds.summary.median`));
      add(`${id}/patches.median`, "count", get(p, `${path}.patches.summary.median`));
    };
    if (p?.homeBack?.dwells) {
      // --many-pane (#978): Home parks the stream and Back promotes it on the same socket.
      for (const dwell of Object.keys(p.homeBack.dwells))
        recovery(`${n}/homeBack/dwell${dwell}`, `homeBack.dwells.${dwell}`);
    } else {
      add(`${n}/homeBack/cycleMs.median`, "latency", get(p, "homeBack.cycleMs.summary.median"));
      add(
        `${n}/homeBack/httpRequests.median`,
        "requests",
        get(p, "homeBack.httpRequests.summary.median"),
      );
      add(`${n}/homeBack/bytesIn.median`, "bytes", get(p, "homeBack.bytesIn.summary.median"));
    }
    add(`${n}/layout/closes`, "count", get(p, "layout.closes.count"));
    add(`${n}/layout/totalReseeds`, "count", get(p, "layout.totalReseeds.count"));
    add(`${n}/layout/survived`, "flag", get(p, "layout.survived.value"));
    add(
      `${n}/layout/daemonTerminalSpans`,
      "count",
      get(p, "layout.daemon.paneStreamTerminals")?.length,
    );
    add(`${n}/layout/daemonReseedSpans`, "count", get(p, "layout.daemon.terminalReseedSpans"));
    // Only a run made with --flood-rate has this phase; a run without it adds nothing.
    if (p?.layoutFlood) {
      add(`${n}/layoutFlood/closes`, "count", get(p, "layoutFlood.closes.count"));
      add(`${n}/layoutFlood/survived`, "flag", get(p, "layoutFlood.survived.value"));
      add(
        `${n}/layoutFlood/otherPanesReseeded`,
        "count",
        get(p, "layoutFlood.otherPanesReseeded.count"),
      );
      add(
        `${n}/layoutFlood/floodPaneReseeds`,
        "count",
        get(p, "layoutFlood.floodPaneReseeds.count"),
      );
      add(`${n}/layoutFlood/quietPaneGaps`, "count", get(p, "layoutFlood.quietPane.gaps"));
      add(
        `${n}/layoutFlood/quietPaneMatchesTmux`,
        "flag",
        get(p, "layoutFlood.quietPane.matchesTmux"),
      );
    }
    // Only a --many-pane run has the reconnect phases (#978).
    for (const phase of ["reconnectQuiet", "reconnectChatty"])
      if (p?.[phase]) {
        recovery(`${n}/${phase}`, phase);
        add(`${n}/${phase}/resumed.median`, "count", get(p, `${phase}.resumed.summary.median`));
      }
    if (run.probe) {
      // One sample per run: a single open is a tail draw, not a median.
      add(`${n}/probe/openMs`, "latency-tail", get(run.probe, "ready.openMs"));
      const probeLate = run.probe.chattyLate ? ["chattyLate"] : [];
      for (const phase of ["chatty", "quiet", ...probeLate]) {
        add(`${n}/probe/${phase}/cpu.probe`, "cpu", get(run.probe, `${phase}.cpu.probe.total`));
        add(`${n}/probe/${phase}/cpu.daemon`, "cpu", get(run.probe, `${phase}.cpu.daemon.total`));
        if (ssh)
          for (const who of ["sshd", "probeDescendants"])
            add(
              `${n}/probe/${phase}/cpu.${who}`,
              "cpu",
              get(run.probe, `${phase}.cpu.${who}.total`),
            );
        add(
          `${n}/probe/${phase}/echo.median`,
          "latency",
          get(run.probe, `${phase}.echo.latency.summary.median`),
        );
        add(
          `${n}/probe/${phase}/echo.p95`,
          "latency-tail",
          get(run.probe, `${phase}.echo.latency.summary.p95`),
        );
        add(`${n}/probe/${phase}/echo.timeouts`, "count", get(run.probe, `${phase}.echo.timeouts`));
        add(`${n}/probe/${phase}/echo.missing`, "count", get(run.probe, `${phase}.echo.missing`));
      }
    }
  }
  return out;
}

/**
 * The daemon's recoveries in a runtime-trace excerpt, per pane and per reason
 * (#990). A recovery ends in exactly one terminal-mirror-flow-converged or
 * -nonconverged span, which carries the pane and the reason the daemon
 * captured it again (mirrorReseedReason). A span without a reason counts
 * under "unknown": a daemon from before #990 records none.
 *
 * @param {Iterable<Record<string, unknown>>} records parsed trace lines
 */
export function reseedReasons(records) {
  /** @type {Record<string, Record<string, number>>} */
  const byPane = {};
  /** @type {Record<string, number>} */
  const byReason = {};
  let total = 0;
  for (const record of records) {
    if (
      record.operation !== "terminal-mirror-flow-converged" &&
      record.operation !== "terminal-mirror-flow-nonconverged"
    )
      continue;
    const delivery = /** @type {Record<string, unknown>} */ (record.terminalDelivery ?? {});
    const pane = typeof delivery.semanticPaneId === "string" ? delivery.semanticPaneId : "unknown";
    const reason =
      typeof delivery.mirrorReseedReason === "string" ? delivery.mirrorReseedReason : "unknown";
    const paneReasons = (byPane[pane] ??= {});
    paneReasons[reason] = (paneReasons[reason] ?? 0) + 1;
    byReason[reason] = (byReason[reason] ?? 0) + 1;
    total += 1;
  }
  return { total, byReason, byPane };
}
