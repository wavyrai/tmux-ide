/* global process */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { comparablesOf, compareReports, REPORT_SCHEMA } from "./stats.mjs";

const report = (comparable, extra = {}) => ({
  schema: REPORT_SCHEMA,
  completed: true,
  comparable,
  ...extra,
});
const metric = (id, kind, value) => ({ id, kind, value });

test("equal runs pass every metric", () => {
  const runs = [metric("N4/echo.median", "latency", 3), metric("N4/survived", "flag", true)];
  const result = compareReports(report(runs), report(runs));
  assert.equal(result.failures, 0);
  assert.equal(result.rows.length, 2);
});

test("a metric in one run only fails", () => {
  const result = compareReports(
    report([metric("N4/echo.median", "latency", 3), metric("N4/extra", "count", 1)]),
    report([metric("N4/echo.median", "latency", 3)]),
  );
  assert.equal(result.failures, 1);
  const row = result.rows.find((entry) => entry.id === "N4/extra");
  assert.equal(row.pass, false);
  assert.equal(row.reason, "only in run A");
  const reverse = compareReports(
    report([metric("N4/echo.median", "latency", 3)]),
    report([metric("N4/echo.median", "latency", 3), metric("N4/extra", "count", 1)]),
  );
  assert.equal(reverse.rows.find((entry) => entry.id === "N4/extra").reason, "only in run B");
});

test("null against null fails, for every kind", () => {
  for (const kind of ["latency", "latency-tail", "cpu", "bytes", "count", "flag"]) {
    const runs = [metric("N4/x", kind, null)];
    const result = compareReports(report(runs), report(runs));
    assert.equal(result.failures, 1, kind);
    assert.equal(result.rows[0].reason, "missing value", kind);
  }
});

test("different kinds for one id fail", () => {
  const result = compareReports(
    report([metric("N4/x", "latency", 3)]),
    report([metric("N4/x", "latency-tail", 3)]),
  );
  assert.equal(result.failures, 1);
  assert.equal(result.rows[0].reason, "kinds differ");
});

test("an incomplete, fatal, empty or foreign report is refused", () => {
  const good = report([metric("N4/x", "latency", 3)]);
  assert.throws(
    () => compareReports(report([], { completed: false, fatal: "boom" }), good),
    /run A did not complete \(boom\)/,
  );
  assert.throws(() => compareReports(good, report([])), /run B has no comparable metrics/);
  assert.throws(
    () => compareReports(good, { ...good, schema: "other" }),
    /run B is not a many-pane benchmark report/,
  );
  assert.throws(() => compareReports(good, { ...good, completed: undefined }), /did not complete/);
});

test("compare.mjs exits 0 on agreement, 1 on a FAIL, 2 on a refused report", () => {
  const dir = mkdtempSync(join(tmpdir(), "many-pane-compare-"));
  try {
    const write = (name, value) => {
      const path = join(dir, name);
      writeFileSync(path, JSON.stringify(value));
      return path;
    };
    const a = write("a.json", report([metric("N4/x", "latency", 3)]));
    const b = write("b.json", report([metric("N4/x", "latency", 30)]));
    const fatal = write("fatal.json", report([], { completed: false, fatal: "boom" }));
    const run = (...paths) =>
      spawnSync(process.execPath, [join(import.meta.dirname, "compare.mjs"), ...paths], {
        encoding: "utf8",
      });
    assert.equal(run(a, a).status, 0);
    const failed = run(a, b);
    assert.equal(failed.status, 1);
    assert.match(failed.stdout, /0 PASS, 1 FAIL/);
    const refused = run(fatal, fatal);
    assert.equal(refused.status, 2);
    assert.match(refused.stderr, /did not complete/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("comparablesOf turns a missing path or NaN into null, which fails", () => {
  const run = {
    panes: 4,
    protocol: { open: { openMs: { summary: { median: Number.NaN } } } },
  };
  const metrics = comparablesOf([run]);
  const open = metrics.find((entry) => entry.id === "N4/open/openMs.median");
  assert.equal(open.value, null);
  assert.equal(metrics.find((entry) => entry.id === "N4/steadyChatty/echo.failures").value, null);
  assert.equal(
    metrics.some((entry) => entry.id.startsWith("N4/probe/")),
    false,
  );
  const result = compareReports(report(metrics), report(metrics));
  assert.equal(result.failures, metrics.length);
});

test("flood metrics appear only for a run that has the flood phase", () => {
  const plain = { panes: 4, protocol: {} };
  assert.equal(
    comparablesOf([plain]).some((entry) => entry.id.includes("layoutFlood")),
    false,
  );
  const flooded = {
    panes: 4,
    protocol: {
      layoutFlood: {
        closes: { count: 0 },
        survived: { value: true },
        otherPanesReseeded: { count: 0 },
        floodPaneReseeds: { count: 2 },
        quietPane: { gaps: 0, matchesTmux: true },
      },
    },
  };
  const ids = comparablesOf([flooded])
    .filter((entry) => entry.id.includes("layoutFlood"))
    .map((entry) => [entry.id, entry.value]);
  assert.deepEqual(ids, [
    ["N4/layoutFlood/closes", 0],
    ["N4/layoutFlood/survived", true],
    ["N4/layoutFlood/otherPanesReseeded", 0],
    ["N4/layoutFlood/floodPaneReseeds", 2],
    ["N4/layoutFlood/quietPaneGaps", 0],
    ["N4/layoutFlood/quietPaneMatchesTmux", true],
  ]);
});
