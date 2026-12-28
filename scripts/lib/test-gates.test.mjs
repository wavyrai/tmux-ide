import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { testsInNoGate, testsOnlyForMac } from "./test-gates.mjs";

const UNIT = { include: ["src/**/*.test.ts"], exclude: ["src/**/*-live.test.ts"] };
const LIVE = { include: ["src/**/*-live.test.ts"], exclude: [] };

/** A repository in which `check` runs the tests of these packages. */
async function inNoGate(t, files, { gated = ["daemon", "plain", "bun"], unit = UNIT } = {}) {
  const root = mkdtempSync(join(tmpdir(), "tmux-ide-test-gates-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const put = (path, text) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), typeof text === "string" ? text : JSON.stringify(text));
  };
  const filters = gated.map((name) => `--filter @tmux-ide/${name}`).join(" ");
  put("package.json", { scripts: { check: "pnpm run all", all: `pnpm -r ${filters} run test` } });
  const manifest = (test) => ({ type: "module", scripts: { test } });
  put(
    "packages/daemon/package.json",
    manifest("vitest run && vitest run --config vitest.live.config.ts"),
  );
  put("packages/daemon/vitest.config.ts", `export default { test: ${JSON.stringify(unit)} };`);
  put("packages/daemon/vitest.live.config.ts", `export default { test: ${JSON.stringify(LIVE)} };`);
  put(
    "packages/plain/package.json",
    manifest("vitest run --exclude src/cold.test.ts && vitest run src/cold.test.ts --maxWorkers=1"),
  );
  put("packages/bun/package.json", manifest("bun test src"));
  for (const file of files) put(file, 'import "vitest";');
  execFileSync("git", ["init", "--quiet", root]);
  return (await testsInNoGate(root)).toSorted();
}

test("accepts what the packages' own test scripts collect", async (t) => {
  const files = [
    "packages/daemon/src/a.test.ts",
    "packages/daemon/src/deep/a-live.test.ts",
    "packages/plain/src/a.test.ts",
    "packages/plain/src/a.spec.mts",
    "packages/plain/src/cold.test.ts",
    "packages/bun/src/a.test.ts",
  ];
  assert.deepEqual(await inNoGate(t, files), []);
});

test("reports a name that the package's `include` leaves out", async (t) => {
  const files = ["spec.ts", "test.mts", "test.mjs", "test.js", "test.tsx"].map(
    (end) => `packages/daemon/src/zz.${end}`,
  );
  assert.deepEqual(await inNoGate(t, files), files.toSorted());
});

test("reports the tests that a narrower `include` drops", async (t) => {
  const files = ["packages/daemon/src/lib/a.test.ts", "packages/daemon/src/tui/a.test.ts"];
  const unit = { ...UNIT, include: ["src/lib/**/*.test.ts"] };
  assert.deepEqual(await inNoGate(t, files, { unit }), ["packages/daemon/src/tui/a.test.ts"]);
});

test("reports a package that no gate runs, and a file outside the folder it tests", async (t) => {
  const files = ["packages/plain/src/a.test.ts", "packages/bun/scripts/a.test.ts"];
  assert.deepEqual(await inNoGate(t, files, { gated: ["daemon", "bun"] }), files.toSorted());
});

test("reports a test that makes its folder where only macOS has one", (t) => {
  const root = mkdtempSync(join(tmpdir(), "tmux-ide-test-gates-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const folder = "/private/tmp";
  writeFileSync(join(root, "a.test.ts"), `const root = mkdtempSync("${folder}/a-");`);
  writeFileSync(join(root, "b.test.ts"), `const root = mkdtempSync("/tmp/b-"); is("${folder}/b");`);
  execFileSync("git", ["init", "--quiet", root]);
  assert.deepEqual(testsOnlyForMac(root), ["a.test.ts"]);
});
