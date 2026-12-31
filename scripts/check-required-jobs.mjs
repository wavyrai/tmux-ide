#!/usr/bin/env node
/** `node scripts/check-required-jobs.mjs <count> < jobs.json`: the last result of each job of a CI run. */
import { text } from "node:stream/consumers";
import { requiredJobProblems } from "./lib/live-parts.mjs";

const { jobs } = JSON.parse(await text(process.stdin));
const problems = requiredJobProblems(jobs, Number(process.argv[2]));
for (const problem of problems) console.error(`check-required-jobs: ${problem}`);
if (problems.length > 0) process.exitCode = 1;
else console.log("check-required-jobs: the last run of every job succeeded.");
