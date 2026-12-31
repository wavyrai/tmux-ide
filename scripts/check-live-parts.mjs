#!/usr/bin/env node
/** `node scripts/check-live-parts.mjs <folder>`: the records of all live test jobs of one CI run. */
import { appendFileSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { livePartProblems, livePartTable, liveTestFiles } from "./lib/live-parts.mjs";

const folder = process.argv[2];
if (!folder) throw new Error("Name the folder with the records.");
const records = readdirSync(folder)
  .filter((name) => name.endsWith(".json"))
  .map((name) => JSON.parse(readFileSync(join(folder, name), "utf8")));
const table = livePartTable(records);
console.log(table);
if (process.env.GITHUB_STEP_SUMMARY)
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### Live tests\n\n${table}\n`);
const problems = livePartProblems(liveTestFiles(resolve(import.meta.dirname, "..")), records);
for (const problem of problems) console.error(`check-live-parts: ${problem}`);
if (problems.length > 0) process.exitCode = 1;
else console.log("check-live-parts: every live test file ran in exactly one part.");
