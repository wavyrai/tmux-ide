import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import {
  isRequiredJob,
  livePartProblems,
  livePartTable,
  liveTestFiles,
  requiredJobProblems,
} from "./live-parts.mjs";

const root = resolve(import.meta.dirname, "../..");
const ran = (part, files, finished = true) => ({
  lane: "live",
  part,
  finished,
  files: Object.fromEntries(
    files.map((file) => [file, { tests: 2, skipped: 1, failed: 0, seconds: 3 }]),
  ),
});

test("accepts parts that together ran every file once", () => {
  assert.deepEqual(
    livePartProblems({ live: ["a", "b"] }, [ran("1/2", ["b"]), ran("2/2", ["a"])]),
    [],
  );
});

test("reports a file that ran nowhere, twice, or that isn't a live test", () => {
  assert.deepEqual(
    livePartProblems({ live: ["a", "b", "c"] }, [ran("1/2", ["a", "b"]), ran("2/2", ["b", "x"])]),
    [
      "b ran in 2 parts of live.",
      "c ran in no part of live.",
      "x ran in live, but isn't one of it.",
    ],
  );
});

test("reports a part that didn't end, and a lane without any record", () => {
  assert.deepEqual(
    livePartProblems({ live: ["a"], "live-stock": ["a"] }, [ran("1/1", ["a"], false)]),
    ["live 1/1 did not finish.", "a ran in no part of live-stock."],
  );
});

test("reports a file that failed", () => {
  const part = ran("1/1", ["a", "b"]);
  part.files.b.failed = 1;
  assert.deepEqual(livePartProblems({ live: ["a", "b"] }, [part]), ["b failed in live 1/1."]);
});

const job = (name, conclusion, run_attempt = 1) => ({
  name,
  conclusion,
  run_attempt,
  status: conclusion ? "completed" : "in_progress",
});

test("goes by the last run of each required job", () => {
  const checks = job("Checks without the live tests", "success");
  const again = [job("Live tests (1 of 2)", "failure"), job("Live tests (1 of 2)", "success", 2)];
  const other = job("Docs build", "failure");
  const two = job("Live tests (2 of 2)", "success");
  assert.deepEqual(requiredJobProblems([checks, ...again, two, other], 3), []);
  assert.deepEqual(requiredJobProblems([...again.toReversed(), checks, two], 3), []);
  assert.deepEqual(
    requiredJobProblems([checks, ...again, job("Live tests (2 of 2)", "failure")], 3),
    ["Live tests (2 of 2): failure."],
  );
});

test("reports a required job that was cancelled, still runs, or isn't there", () => {
  assert.deepEqual(
    requiredJobProblems([job("Live tests (a)", "cancelled"), job("Live tests (b)", null)], 3),
    [
      "Live tests (a): cancelled.",
      "Live tests (b): in_progress.",
      "GitHub lists 2 jobs instead of 3.",
    ],
  );
});

test("adds up the tests of each lane", () => {
  const table = livePartTable([ran("2/2", ["a"]), ran("1/2", ["b", "c"])]);
  assert.match(table, /\| live 1\/2 \| 2 \| 4 \| 2 \| 6 \|\n\| live 2\/2 \| 1 \| 2 \| 1 \| 3 \|/u);
  assert.match(table, /\| live, all parts \| 3 \| 6 \| 3 \| 9 \|/u);
});

test("finds a new live test in the repository by its name", (t) => {
  const repository = mkdtempSync(join(tmpdir(), "tmux-ide-live-parts-"));
  t.after(() => rmSync(repository, { recursive: true, force: true }));
  const files = ["src/terminal/new-live.test.ts", "src/top-live.test.ts", "src/unit.test.ts"];
  for (const file of files) {
    mkdirSync(dirname(join(repository, "packages/daemon", file)), { recursive: true });
    writeFileSync(join(repository, "packages/daemon", file), "");
  }
  execFileSync("git", ["init", "--quiet", repository]);
  assert.deepEqual(liveTestFiles(repository), {
    live: ["src/terminal/new-live.test.ts", "src/top-live.test.ts"],
    "live-stock": ["src/terminal/new-live.test.ts"],
  });
});

test("the list of slow files names files that are there", () => {
  const list = join(root, "packages/daemon/test-support/live-test-seconds.json");
  const { live } = liveTestFiles(root);
  assert.deepEqual(
    Object.keys(JSON.parse(readFileSync(list, "utf8"))).filter((file) => !live.includes(file)),
    [],
  );
});

test("the required check waits for every other job and can't be skipped", () => {
  const workflow = readFileSync(join(root, ".github/workflows/ci.yml"), "utf8");
  const [, required] = /\n {2}cli:\n([\s\S]*?)(?=\n {2}\w+:\n)/u.exec(workflow);
  assert.match(required, /name: CLI checks \(Node 24\)\n/u);
  // Skipped counts as passed on GitHub, and a failed job skips those that need it.
  assert.match(required, /\n {4}if: always\(\)\n {4}needs: \[checks, live\]\n/u);
  assert.match(required, /length == 2 and all\(\.\[\]; \.result == "success"\)/u);
  assert.match(required, /node scripts\/check-live-parts\.mjs/u);
  const parts = workflow.match(/^ {10}- \{ name: .*, lane: live.*\}$/gmu).length;
  assert.match(required, new RegExp(`check-required-jobs\\.mjs ${parts + 1} `, "u"));
  const names = [...workflow.matchAll(/^ {4}name: (.*)$/gmu)].map(([, name]) => name);
  assert.deepEqual(names.filter(isRequiredJob), [
    "Checks without the live tests",
    "Live tests (${{ matrix.name }})",
  ]);
  assert.equal(workflow.match(/name: CLI checks/gu).length, 1);
});
