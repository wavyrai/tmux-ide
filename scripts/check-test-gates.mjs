#!/usr/bin/env node
import { resolve } from "node:path";
import { testGateProblems } from "./lib/test-gates.mjs";

const problems = await testGateProblems(resolve(import.meta.dirname, ".."));
for (const problem of problems) console.error(`check-test-gates: ${problem}`);
if (problems.length > 0) process.exitCode = 1;
else console.log("check-test-gates: every test file runs in a gate, or is listed with a reason.");
