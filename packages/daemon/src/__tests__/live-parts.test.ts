/** How CI divides the live tests over its machines, and what it does with one that hangs. */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { dividedOver } from "../../test-support/live-parts.ts";
import type { LiveRecord } from "../../test-support/live-record.ts";

vi.setConfig({ testTimeout: 60_000 });
const support = (name: string) =>
  fileURLToPath(new URL(`../../test-support/${name}.ts`, import.meta.url));

/** Runs Vitest on a small project of its own, with the reporter and the division of the live tests. */
function run(files: Readonly<Record<string, string>>, limitMs: number, ...args: string[]) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "live-parts-")));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const put = (path: string, text: string) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  for (const [path, text] of Object.entries(files)) put(path, text);
  put(
    "vitest.config.mjs",
    `import { LivePartsSequencer } from ${JSON.stringify(support("live-parts"))};
import { LiveRecordReporter } from ${JSON.stringify(support("live-record"))};
export default { root: ${JSON.stringify(root)}, test: {
  globals: true, maxWorkers: 1, include: ["src/*.test.mjs"],
  sequence: { sequencer: LivePartsSequencer },
  reporters: ["default", new LiveRecordReporter("live", ${JSON.stringify(join(root, "record.json"))}, ${limitMs})],
} };`,
  );
  const { status, stdout, stderr } = spawnSync(
    process.execPath,
    [
      fileURLToPath(new URL("../../node_modules/vitest/vitest.mjs", import.meta.url)),
      "run",
      "--root",
      root,
      ...args,
    ],
    { cwd: root, encoding: "utf8", timeout: 50_000, killSignal: "SIGKILL" },
  );
  const record = JSON.parse(readFileSync(join(root, "record.json"), "utf8")) as LiveRecord;
  return { status, output: stdout + stderr, record };
}

describe("the parts of the live tests", () => {
  it("give each file one part, and each part about as much time", () => {
    const seconds = { slow: 100, middle: 60, other: 50 };
    const files = ["a", "b", "c", "d", ...Object.keys(seconds)];
    const parts = dividedOver(2, files, seconds);
    expect(parts.flat().toSorted()).toEqual(files.toSorted());
    expect(parts.map((part) => part.includes("slow"))).toEqual([true, false]);
    expect(parts[1]).toEqual(expect.arrayContaining(["middle", "other"]));
    expect(dividedOver(2, files.toReversed(), seconds)).toEqual(parts);
  });

  it("run every file once between them, and write down each test", () => {
    const names = ["a", "b", "c", "d", "e"];
    const files = Object.fromEntries(
      names.map((name) => [
        `src/${name}.test.mjs`,
        'it("runs", () => {}); it.skip("not", () => {});',
      ]),
    );
    const runs = ["1/2", "2/2"].map((part) => run(files, 30_000, `--shard=${part}`));
    expect(runs.map(({ status, record }) => [status, record.part, record.finished])).toEqual([
      [0, "1/2", true],
      [0, "2/2", true],
    ]);
    const ran = runs.flatMap(({ record }) => Object.entries(record.files));
    expect(ran.map(([file]) => file).toSorted()).toEqual(Object.keys(files));
    for (const [, counts] of ran) expect(counts).toMatchObject({ tests: 2, skipped: 1, failed: 0 });
  });

  it("write down a file that failed, also when it can't be loaded", () => {
    const { status, record } = run(
      {
        "src/loads-not.test.mjs": 'import "./missing.mjs"; it("runs", () => {});',
        "src/fails.test.mjs": 'it("fails", () => expect(1).toBe(2)); it("runs", () => {});',
      },
      30_000,
    );
    expect(status).toBe(1);
    expect(record).toMatchObject({
      finished: true,
      files: {
        "src/loads-not.test.mjs": { tests: 0, failed: 1 },
        "src/fails.test.mjs": { tests: 2, failed: 1 },
      },
    });
  });

  it.each([
    ["stands still", "for (;;);"],
    ["waits for ever", "await new Promise(() => {});"],
  ])("end the run when a file %s, and name it with what runs", async (_, hang) => {
    const { status, output, record } = run(
      {
        "src/hangs.test.mjs": `import { spawn } from "node:child_process";
it("hangs", async () => {
  const child = spawn("sleep", ["4321"], { stdio: "inherit" });
  console.log("child " + child.pid);
  await new Promise((resolve) => setTimeout(resolve, 200));
  ${hang}
}, 1_000_000);`,
      },
      3_000,
    );
    expect(status).toBe(1);
    expect(output).toMatch(/Live tests: src\/hangs\.test\.mjs took more than/u);
    const [, pid] = /^\s*(\d+) .*sleep 4321$/mu.exec(output)!;
    // It got its signal. On a busy machine the system clears it away a moment later.
    await vi.waitFor(() => expect(() => process.kill(Number(pid), 0)).toThrow(), 2_000);
    expect(record.finished).toBe(false);
  });
});
