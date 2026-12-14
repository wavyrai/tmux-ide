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
 * larger of the relative allowance (of the first run's value) and the absolute
 * floor. Kinds with `exact` must be equal.
 */
export const TOLERANCES = Object.freeze({
  latency: { relative: 0.2, absolute: 2, unit: "ms" },
  "latency-tail": { relative: 0.4, absolute: 5, unit: "ms" },
  cpu: { relative: 0.25, absolute: 2, unit: "percent of one core" },
  bytes: { relative: 0.1, absolute: 0, unit: "bytes" },
  requests: { relative: 0.1, absolute: 0, unit: "requests" },
  throughput: { relative: 0.15, absolute: 1024, unit: "bytes/s" },
  count: { relative: 0.1, absolute: 1, unit: "count", smallBelow: 10 },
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
    return { pass: a === b, allowed: 0, delta: null, reason: "missing value" };
  if (rule.exact) return { pass: a === b, allowed: 0, delta: a === b ? 0 : 1 };
  if (typeof a !== "number" || typeof b !== "number" || !Number.isFinite(a) || !Number.isFinite(b))
    return { pass: false, allowed: 0, delta: null, reason: "not a finite number" };
  const delta = Math.abs(a - b);
  let allowed;
  if (rule.smallBelow !== undefined && Math.max(a, b) < rule.smallBelow) allowed = rule.absolute;
  else if (rule.smallBelow !== undefined) allowed = Math.abs(a) * rule.relative;
  else allowed = Math.max(Math.abs(a) * rule.relative, rule.absolute);
  return { pass: delta <= allowed + 1e-9, allowed, delta };
}
