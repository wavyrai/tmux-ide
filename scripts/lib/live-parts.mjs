/**
 * What the live test jobs in CI ran, against the live test files that there are.
 * Each job writes a record (packages/daemon/test-support/live-record.ts).
 */
import { matchesGlob } from "node:path";
import { LIVE_TESTS } from "../../packages/daemon/test-support/live-tests.ts";
import { testFiles } from "./test-gates.mjs";

const DAEMON = "packages/daemon/";

/** The files of each lane, relative to packages/daemon. */
export function liveTestFiles(root) {
  const files = testFiles(root)
    .filter((file) => file.startsWith(DAEMON))
    .map((file) => file.slice(DAEMON.length));
  return Object.fromEntries(
    Object.entries(LIVE_TESTS).map(([lane, globs]) => [
      lane,
      files.filter((file) => globs.some((glob) => matchesGlob(file, glob))),
    ]),
  );
}

/** What is wrong: a file that no job ran or that two ran, or a job that didn't end. */
export function livePartProblems(files, records) {
  const problems = records
    .filter(({ finished }) => !finished)
    .map(({ lane, part }) => `${lane} ${part} did not finish.`);
  for (const [lane, expected] of Object.entries(files)) {
    const ran = records
      .filter((record) => record.lane === lane)
      .flatMap((record) => Object.keys(record.files));
    for (const file of expected) {
      const times = ran.filter((other) => other === file).length;
      if (times === 0) problems.push(`${file} ran in no part of ${lane}.`);
      if (times > 1) problems.push(`${file} ran in ${times} parts of ${lane}.`);
    }
    for (const file of new Set(ran))
      if (!expected.includes(file)) problems.push(`${file} ran in ${lane}, but isn't one of it.`);
  }
  return problems;
}

/** One line for each part and one for each lane, as a Markdown table. */
export function livePartTable(records) {
  const row = (name, files) => {
    const sum = (key) => files.reduce((total, file) => total + file[key], 0);
    return `| ${name} | ${files.length} | ${sum("tests")} | ${sum("skipped")} | ${sum("seconds")} |`;
  };
  const sorted = records.toSorted((a, b) =>
    `${a.lane} ${a.part}` < `${b.lane} ${b.part}` ? -1 : 1,
  );
  const lanes = [...new Set(sorted.map(({ lane }) => lane))];
  return [
    "| Live tests | Files | Tests | Skipped | Seconds |",
    "| --- | --- | --- | --- | --- |",
    ...sorted.map(({ lane, part, files }) => row(`${lane} ${part}`, Object.values(files))),
    ...lanes.map((lane) =>
      row(
        `${lane}, all parts`,
        sorted
          .filter((record) => record.lane === lane)
          .flatMap(({ files }) => Object.values(files)),
      ),
    ),
  ].join("\n");
}
