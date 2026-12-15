/**
 * Compare two many-pane benchmark reports (card #974).
 *
 *   node compare.mjs <runA/report.json> <runB/report.json>
 *
 * Prints every comparable metric of both runs with PASS or FAIL against the
 * tolerance for its kind (stats.mjs TOLERANCES). The metric list is rebuilt
 * from each report's runs with the current rules. A metric present in one run
 * only, or missing a value in either run, fails. Exit 1 on any FAIL; exit 2
 * when a report is unreadable, did not complete or has no metrics, or when the
 * two runs differ in --quick or in route. Each report's git head, quick flag
 * and route are printed first, also for a refused pair.
 */
/* global process, console */
import { readFileSync } from "node:fs";
import { comparablesOf, compareReports, routeOf } from "./stats.mjs";

const [pathA, pathB] = process.argv.slice(2);
if (!pathA || !pathB) {
  process.stderr.write("usage: node compare.mjs <runA/report.json> <runB/report.json>\n");
  process.exit(2);
}

/**
 * Read a report and rebuild its comparable metrics from its runs, so every
 * report is compared under the current rules (stats.mjs comparablesOf).
 * @param {string} path
 */
const load = (path) => {
  const report = JSON.parse(readFileSync(path, "utf8"));
  if (Array.isArray(report?.runs)) report.comparable = comparablesOf(report.runs);
  return report;
};

/**
 * @param {unknown} error
 * @returns {never}
 */
const refuse = (error) => {
  process.stderr.write(`compare: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(2);
};

let reportA;
let reportB;
try {
  reportA = load(pathA);
  reportB = load(pathB);
} catch (error) {
  refuse(error);
}
/** @param {string} path @param {any} report */
const describe = (path, report) =>
  `${path} (${report?.machine?.gitHead ?? "?"}, quick=${report?.quick}, route=${routeOf(report)})`;
console.log(`A: ${describe(pathA, reportA)}`);
console.log(`B: ${describe(pathB, reportB)}`);
if (reportA?.quick !== reportB?.quick) console.log("warning: one run is --quick and one is not");

let result;
try {
  result = compareReports(reportA, reportB);
} catch (error) {
  refuse(error);
}

/** @param {unknown} value */
const show = (value) =>
  typeof value === "number" ? String(Math.round(value * 100) / 100) : String(value ?? "-");

const rows = result.rows.map((row) => [
  row.pass ? "PASS" : "FAIL",
  row.id,
  row.kind,
  show(row.a),
  show(row.b),
  row.allowed === null ? "" : `±${show(row.allowed)}`,
  row.reason ?? "",
]);
const header = ["", "metric", "kind", "A", "B", "allowed", "note"];
const widths = header.map((title, column) =>
  Math.max(title.length, ...rows.map((row) => row[column].length)),
);
const line = (row) =>
  row
    .map((cell, column) => cell.padEnd(widths[column]))
    .join("  ")
    .trimEnd();
console.log(line(header));
for (const row of rows) console.log(line(row));
console.log(`${rows.length - result.failures} PASS, ${result.failures} FAIL`);
process.exit(result.failures ? 1 : 0);
