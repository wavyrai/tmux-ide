/**
 * Compare two many-pane benchmark reports (card #974).
 *
 *   node compare.mjs <runA/report.json> <runB/report.json>
 *
 * Prints every comparable metric of both runs with PASS or FAIL against the
 * tolerance for its kind (stats.mjs TOLERANCES). A metric present in one run
 * only, or missing a value in one run, fails. Exit 1 on any FAIL.
 */
/* global process, console */
import { readFileSync } from "node:fs";
import { TOLERANCES, withinTolerance } from "./stats.mjs";

const [pathA, pathB] = process.argv.slice(2);
if (!pathA || !pathB) {
  process.stderr.write("usage: node compare.mjs <runA/report.json> <runB/report.json>\n");
  process.exit(2);
}

/** @param {string} path */
function load(path) {
  const report = JSON.parse(readFileSync(path, "utf8"));
  if (report.schema !== "tmux-ide.many-pane-benchmark/1" || !Array.isArray(report.comparable))
    throw new Error(`${path} is not a many-pane benchmark report`);
  return report;
}

const reportA = load(pathA);
const reportB = load(pathB);
/** @param {{ comparable: { id: string, kind: string, value: unknown }[] }} report */
const byId = (report) => new Map(report.comparable.map((entry) => [entry.id, entry]));
const metricsA = byId(reportA);
const metricsB = byId(reportB);
const ids = [...new Set([...metricsA.keys(), ...metricsB.keys()])];

/** @param {unknown} value */
const show = (value) =>
  typeof value === "number" ? String(Math.round(value * 100) / 100) : String(value ?? "-");

const rows = [];
let failures = 0;
for (const id of ids) {
  const a = metricsA.get(id);
  const b = metricsB.get(id);
  const kind = a?.kind ?? b?.kind;
  let verdict;
  let allowed = "";
  if (!a || !b) verdict = { pass: false, reason: `only in run ${a ? "A" : "B"}` };
  else if (a.kind !== b.kind) verdict = { pass: false, reason: "kinds differ" };
  else {
    verdict = withinTolerance(kind, a.value, b.value);
    if (verdict.delta !== null && !TOLERANCES[kind].exact) allowed = `±${show(verdict.allowed)}`;
  }
  if (!verdict.pass) failures += 1;
  rows.push([
    verdict.pass ? "PASS" : "FAIL",
    id,
    kind,
    show(a?.value),
    show(b?.value),
    allowed,
    verdict.reason ?? "",
  ]);
}

const header = ["", "metric", "kind", "A", "B", "allowed", "note"];
const widths = header.map((title, column) =>
  Math.max(title.length, ...rows.map((row) => row[column].length)),
);
const line = (row) =>
  row
    .map((cell, column) => cell.padEnd(widths[column]))
    .join("  ")
    .trimEnd();
console.log(`A: ${pathA} (${reportA.machine?.gitHead ?? "?"}, quick=${reportA.quick})`);
console.log(`B: ${pathB} (${reportB.machine?.gitHead ?? "?"}, quick=${reportB.quick})`);
if (reportA.quick !== reportB.quick) console.log("warning: one run is --quick and one is not");
console.log(line(header));
for (const row of rows) console.log(line(row));
console.log(`${rows.length - failures} PASS, ${failures} FAIL`);
process.exit(failures ? 1 : 0);
