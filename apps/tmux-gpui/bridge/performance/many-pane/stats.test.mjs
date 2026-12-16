import assert from "node:assert/strict";
import { test } from "node:test";
import {
  budgetVerdict,
  BUDGETS,
  cpuPercent,
  deliveryMix,
  median,
  parseCputime,
  percentile,
  range,
  reseedReasons,
  summarize,
  withinTolerance,
} from "./stats.mjs";

test("nearest-rank percentile answers a measured value", () => {
  const values = [15, 20, 35, 40, 50];
  assert.equal(percentile(values, 0), 15);
  assert.equal(percentile(values, 5), 15);
  assert.equal(percentile(values, 30), 20);
  assert.equal(percentile(values, 40), 20);
  assert.equal(percentile(values, 50), 35);
  assert.equal(percentile(values, 95), 50);
  assert.equal(percentile(values, 100), 50);
  assert.equal(percentile([3, 1, 2], 50), 2);
  assert.equal(percentile([], 50), null);
  assert.throws(() => percentile(values, 101), RangeError);
});

test("p95 of 40 samples is the 38th smallest", () => {
  const values = Array.from({ length: 40 }, (_, index) => 40 - index);
  assert.equal(percentile(values, 95), 38);
});

test("median averages the two middles for even n; p50 does not", () => {
  assert.equal(median([4, 1, 3, 2]), 2.5);
  assert.equal(percentile([4, 1, 3, 2], 50), 2);
  assert.equal(median([5, 1, 3]), 3);
  assert.equal(median([]), null);
});

test("range and summarize leave the input untouched", () => {
  const values = [3, 9, 1];
  assert.deepEqual(range(values), { min: 1, max: 9 });
  assert.deepEqual(values, [3, 9, 1]);
  assert.deepEqual(summarize(values), { n: 3, min: 1, median: 3, p50: 3, p95: 9, max: 9 });
  assert.deepEqual(summarize([]), {
    n: 0,
    min: null,
    median: null,
    p50: null,
    p95: null,
    max: null,
  });
});

test("ps cputime parses the macOS and procps formats", () => {
  assert.equal(parseCputime("0:00.42"), 0.42);
  assert.equal(parseCputime(" 12:03.50\n"), 723.5);
  assert.equal(parseCputime("1:02:03.25"), 3723.25);
  assert.equal(parseCputime("2-01:00:00"), 2 * 86_400 + 3600);
  assert.equal(parseCputime("00:00:07"), 7);
  assert.throws(() => parseCputime("-"), /unparsable/);
});

test("CPU percent is CPU seconds over wall seconds, one core = 100", () => {
  assert.equal(cpuPercent(1, 1.5, 1000), 50);
  assert.equal(cpuPercent(0, 4, 20_000), 20);
  assert.throws(() => cpuPercent(2, 1, 1000), RangeError);
  assert.throws(() => cpuPercent(0, 1, 0), RangeError);
});

test("latency: the larger of 20% (of the larger value) and 2 ms", () => {
  assert.equal(withinTolerance("latency", 5, 7).pass, true);
  assert.equal(withinTolerance("latency", 5, 7.5).pass, false);
  assert.equal(withinTolerance("latency", 100, 120).pass, true);
  assert.equal(withinTolerance("latency", 100, 125).pass, true);
  assert.equal(withinTolerance("latency", 100, 126).pass, false);
});

test("cpu: the larger of 25% and 2 points", () => {
  assert.equal(withinTolerance("cpu", 4, 6).pass, true);
  assert.equal(withinTolerance("cpu", 4, 6.5).pass, false);
  assert.equal(withinTolerance("cpu", 40, 50).pass, true);
  assert.equal(withinTolerance("cpu", 40, 53).pass, true);
  assert.equal(withinTolerance("cpu", 40, 54).pass, false);
});

test("bytes and requests: 10%", () => {
  assert.equal(withinTolerance("bytes", 1000, 1100).pass, true);
  assert.equal(withinTolerance("bytes", 1000, 1111).pass, true);
  assert.equal(withinTolerance("bytes", 1000, 1112).pass, false);
  assert.equal(withinTolerance("requests", 10, 11).pass, true);
  assert.equal(withinTolerance("requests", 10, 12).pass, false);
});

test("counts: ±1 under 10, 10% from 10 up", () => {
  assert.equal(withinTolerance("count", 0, 1).pass, true);
  assert.equal(withinTolerance("count", 0, 2).pass, false);
  assert.equal(withinTolerance("count", 8, 9).pass, true);
  assert.equal(withinTolerance("count", 20, 22).pass, true);
  assert.equal(withinTolerance("count", 20, 23).pass, false);
});

test("flags must match; missing values fail", () => {
  assert.equal(withinTolerance("flag", true, true).pass, true);
  assert.equal(withinTolerance("flag", true, false).pass, false);
  assert.equal(withinTolerance("latency", null, 3).pass, false);
  assert.equal(withinTolerance("latency", null, null).pass, false);
  assert.equal(withinTolerance("flag", null, null).pass, false);
  assert.equal(withinTolerance("count", undefined, undefined).pass, false);
  assert.throws(() => withinTolerance("nope", 1, 1), /unknown/);
});

test("the allowance does not depend on which run is first", () => {
  for (const [kind, a, b] of [
    ["latency", 100, 124],
    ["latency", 100, 126],
    ["cpu", 40, 53],
    ["count", 20, 22],
    ["count", 9, 11],
  ])
    assert.equal(
      withinTolerance(kind, a, b).pass,
      withinTolerance(kind, b, a).pass,
      `${kind} ${a} ${b}`,
    );
});

test("deliveryMix counts each listed pane's seeds and patches between two readings", () => {
  const before = { a: { seeds: 1, patches: 4 }, b: { seeds: 1, patches: 0 } };
  const after = {
    a: { seeds: 1, patches: 9 },
    b: { seeds: 2, patches: 0 },
    c: { seeds: 1, patches: 2 },
    off: { seeds: 5, patches: 5 },
  };
  assert.deepEqual(deliveryMix(before, after, ["a", "b", "c", "gone"]), {
    seeds: 2,
    patches: 7,
    panesSeeded: 2,
    perPane: {
      a: { seeds: 0, patches: 5 },
      b: { seeds: 1, patches: 0 },
      c: { seeds: 1, patches: 2 },
      gone: { seeds: 0, patches: 0 },
    },
  });
});

test("budgets: at or under the limit passes; over it, or a missing value, fails", () => {
  assert.equal(
    budgetVerdict(BUDGETS.homeBack, {
      currentMs: 50,
      bytesIn: 300_000,
      httpRequests: 0,
      wsUpgrades: 0,
    }).pass,
    true,
  );
  const over = budgetVerdict(BUDGETS.homeBack, {
    currentMs: 51,
    bytesIn: 300_001,
    httpRequests: 1,
    wsUpgrades: null,
  });
  assert.equal(over.pass, false);
  assert.deepEqual(
    over.rows.map((row) => row.pass),
    [false, false, false, false],
  );
  assert.equal(budgetVerdict(BUDGETS.reconnectQuiet, { httpRequests: 3, seeds: 0 }).pass, true);
  assert.equal(budgetVerdict(BUDGETS.reconnectQuiet, { httpRequests: 2, seeds: 1 }).pass, false);
});

test("upgrades must be equal; seeds under 10 must be equal, 10% from 10", () => {
  assert.equal(withinTolerance("upgrades", 0, 0).pass, true);
  assert.equal(withinTolerance("upgrades", 0, 1).pass, false);
  assert.equal(withinTolerance("seeds", 0, 0).pass, true);
  assert.equal(withinTolerance("seeds", 0, 1).pass, false);
  assert.equal(withinTolerance("seeds", 4, 4).pass, true);
  assert.equal(withinTolerance("seeds", 20, 22).pass, true);
  assert.equal(withinTolerance("seeds", 20, 23).pass, false);
});

test("reseed reasons count each recovery once, per pane and per reason (#990)", () => {
  const span = (operation, pane, reason) => ({
    operation,
    terminalDelivery: {
      semanticPaneId: pane,
      ...(reason === undefined ? {} : { mirrorReseedReason: reason }),
    },
  });
  const result = reseedReasons([
    span("terminal-mirror-flow-pause", "quiet", "history-gap"),
    span("terminal-mirror-flow-converged", "quiet", "history-gap"),
    span("terminal-mirror-flow-converged", "flood", "geometry"),
    span("terminal-mirror-flow-converged", "flood", "geometry"),
    span("terminal-mirror-flow-nonconverged", "flood", "backpressure"),
    span("terminal-mirror-flow-converged", "old", undefined),
    span("pane-stream-first-seed", "quiet", "open"),
    { operation: "terminal-mirror-flow-converged" },
  ]);
  assert.deepEqual(result, {
    total: 6,
    byReason: { "history-gap": 1, geometry: 2, backpressure: 1, unknown: 2 },
    byPane: {
      quiet: { "history-gap": 1 },
      flood: { geometry: 2, backpressure: 1 },
      old: { unknown: 1 },
      unknown: { unknown: 1 },
    },
  });
});
