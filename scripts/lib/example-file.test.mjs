import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

/**
 * Example messages for the Rust tests that a script makes from the TypeScript
 * code (#1197). Only Rust reads them, so this is what notices that a message
 * changed in TypeScript and the examples did not.
 */
const root = resolve(import.meta.dirname, "../..");
const CLIENT = "apps/tmux-gpui/upstream/crates/herdr-client/src";
const MADE = {
  [`${CLIENT}/tmux_control/tests/generate-vectors.mjs`]: [
    `${CLIENT}/tmux_control/tests/vectors.json`,
    `${CLIENT}/tmux_control/tests/intent-vectors.json`,
    `${CLIENT}/tmux_control/tests/extra-intent-vectors.json`,
  ],
  "apps/tmux-gpui/bridge/direct-terminal-vectors.mjs": [
    `${CLIENT}/tmux_delivery/tests/vectors.json`,
  ],
  "apps/tmux-gpui/bridge/direct-binary-terminal-vectors.mjs": [
    `${CLIENT}/tmux_delivery/tests/binary-vectors.json`,
  ],
  [`${CLIENT}/tmux_delivery/tests/generate-partial-history-vectors.ts`]: [
    `${CLIENT}/tmux_delivery/tests/partial-history-vectors.json`,
  ],
  [`${CLIENT}/tmux_delivery/tests/generate-scroll-vectors.ts`]: [
    `${CLIENT}/tmux_delivery/tests/scroll-vectors.json`,
  ],
  [`${CLIENT}/tmux_graphics/tests/generate-fixtures.ts`]: [
    `${CLIENT}/tmux_graphics/tests/vectors.json`,
  ],
  [`${CLIENT}/tmux_pointer/generate-fixtures.ts`]: [`${CLIENT}/tmux_pointer/vectors.json`],
  [`${CLIENT}/tmux_topology/tests/generate-fixtures.ts`]: [
    `${CLIENT}/tmux_topology/tests/fixtures.json`,
  ],
  [`${CLIENT}/tmux_stream/compression_vectors/generate.mjs`]: [
    `${CLIENT}/tmux_stream/compression_vectors/vectors.json`,
  ],
};

const run = (script, ...args) =>
  spawnSync(process.execPath, ["--import", "tsx", script, ...args], {
    cwd: root,
    encoding: "utf8",
  });

for (const [script, files] of Object.entries(MADE)) {
  test(`${script} still makes the examples in the repository`, () => {
    const { status, stdout, stderr } = run(script, "--check");
    assert.equal(
      status,
      0,
      `The Rust tests read old examples. Make them again: node --import tsx ${script}\n${stderr}`,
    );
    const checked = stdout.match(/(?<=^checked ).+$/gmu) ?? [];
    assert.deepEqual(
      checked.map((path) => relative(root, path)),
      files,
    );
  });
}

test("every script that makes examples for the Rust tests is checked here", () => {
  const scripts = ["apps/tmux-gpui/bridge", CLIENT].flatMap((folder) =>
    readdirSync(join(root, folder), { recursive: true })
      .map((name) => `${folder}/${name.split(sep).join("/")}`)
      .filter((path) => /\/(?:generate[^/]*|[^/]*-vectors)\.(?:mjs|ts)$/u.test(path)),
  );
  assert.deepEqual(scripts.sort(), Object.keys(MADE).sort());
});

test("a check fails on another file and writes nothing", () => {
  const folder = mkdtempSync(join(tmpdir(), "tmux-ide-example-file-"));
  try {
    const [example, script] = [join(folder, "example.json"), join(folder, "make.mjs")];
    const helper = pathToFileURL(join(import.meta.dirname, "example-file.mjs")).href;
    writeFileSync(
      script,
      `import { writeExample } from ${JSON.stringify(helper)};
const contents = process.argv.includes("--loose") ? (text) => text.toLowerCase() : undefined;
writeExample(new URL("example.json", import.meta.url), "New", contents);`,
    );
    writeFileSync(example, "new");
    assert.equal(run(script, "--check").status, 1);
    assert.equal(run(script, "--check", "--loose").status, 0);
    assert.equal(readFileSync(example, "utf8"), "new");
    assert.equal(run(script).status, 0);
    assert.equal(readFileSync(example, "utf8"), "New");
    assert.equal(run(script, "--check").status, 0);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});
