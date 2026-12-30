import { createHash } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  chooseLiveTmux,
  chooseOldTmux,
  chooseUpgradeTmux,
  liveTmuxLine,
  nameLiveTmux,
  putLiveTmuxFirst,
} from "../../../test-support/live-tmux.ts";

const PROVENANCE = JSON.parse(
  readFileSync(join(import.meta.dirname, "../../../../../native/tmux/provenance.json"), "utf8"),
) as { commit: string; patches: { patch: string; patchSha256: string }[] };

let root = "";
let bundle = "";
let stock = "";

function fakeTmux(name: string, version: string, bundled: boolean): string {
  const directory = join(root, name);
  mkdirSync(directory);
  const executable = join(directory, "tmux");
  writeFileSync(executable, `#!/bin/sh\necho 'tmux ${version}'\n`);
  chmodSync(executable, 0o755);
  if (bundled) writeManifest(executable);
  return executable;
}
function writeManifest(executable: string, changed: object = {}): void {
  const tmux = createHash("sha256").update(readFileSync(executable)).digest("hex");
  writeFileSync(
    join(executable, "../manifest.json"),
    JSON.stringify({ ...PROVENANCE, files: { tmux }, ...changed }),
  );
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "live-tmux-choice-")));
  bundle = fakeTmux("bundle", "3.7c", true);
  stock = fakeTmux("stock", "3.8a", false);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("the tmux of a live test run", () => {
  it("is the one we ship, whatever is on PATH", () => {
    const tmux = chooseLiveTmux({ PATH: join(root, "stock") }, { bundle });
    expect(tmux).toMatchObject({ executable: bundle, version: "tmux 3.7c", bundled: true });
    expect(liveTmuxLine(tmux)).toContain("tmux 3.7c, tmux-ide's build");
  });

  it("is never another one when ours is missing", () => {
    expect(() =>
      chooseLiveTmux({ PATH: join(root, "stock") }, { bundle: join(root, "none", "tmux") }),
    ).toThrow(/this checkout has none/u);
  });

  it("is an upstream one on request, and not ours that is first on PATH", () => {
    const env = {
      TMUX_IDE_LIVE_TMUX: "stock",
      PATH: `${join(root, "bundle")}:${join(root, "stock")}`,
    };
    expect(chooseLiveTmux(env, { stock: [] })).toMatchObject({
      executable: stock,
      bundled: false,
    });
    expect(() => chooseLiveTmux({ ...env, PATH: join(root, "bundle") }, { stock: [] })).toThrow(
      /no upstream tmux is installed/u,
    );
  });

  it("is the binary a path or an older variable names", () => {
    for (const name of ["TMUX_IDE_LIVE_TMUX", "TMUX_IDE_BOUNDARY_TEST_BINARY"])
      expect(chooseLiveTmux({ [name]: stock }, { bundle }).executable).toBe(stock);
    expect(() => chooseLiveTmux({ TMUX_IDE_LIVE_TMUX: "3.8a" }, { bundle })).toThrow(/absolute/u);
  });

  it("is never a build of ours from other sources than this checkout's", () => {
    const { commit, patches } = PROVENANCE;
    const last = patches.at(-1)!;
    const other = [
      [{ commit: "0".repeat(40) }, `commit 000000000000, not ${commit.slice(0, 12)}`],
      [{ patches: patches.slice(0, -1) }, `without ${last.patch}`],
      [
        { patches: [...patches.slice(0, -1), { ...last, patchSha256: "0" }] },
        `another ${last.patch}`,
      ],
      [{ patches: [...patches, { patch: "x.patch", patchSha256: "0" }] }, "with x.patch"],
      [{ patches: patches.toReversed() }, "patches in another order"],
      [{ patches: undefined }, `without ${last.patch}`],
      [{ files: { tmux: "0" } }, "not the binary of its manifest"],
    ] as const;
    for (const [changed, why] of other) {
      writeManifest(bundle, changed);
      const env = { PATH: join(root, "stock"), TMUX_IDE_LIVE_TMUX: bundle };
      const places = { bundle, stock: [] };
      for (const run of [
        () => chooseLiveTmux({}, places),
        () => chooseLiveTmux(env, places),
        () => chooseUpgradeTmux(env, places),
        () => chooseUpgradeTmux({ ...env, TMUX_IDE_LIVE_TMUX: "stock" }, places),
      ]) {
        expect(run).toThrow(why);
        expect(run).toThrow(bundle);
      }
    }
    expect(chooseLiveTmux({ TMUX_IDE_LIVE_TMUX: stock }, { bundle }).executable).toBe(stock);
  });

  it("is a pair for the upgrade: an upstream one and ours, wherever ours is", () => {
    const env = { PATH: join(root, "stock"), TMUX_IDE_LIVE_TMUX: bundle };
    const none = { bundle: join(root, "none", "tmux"), stock: [] };
    expect(chooseUpgradeTmux(env, none)).toEqual({ bundled: bundle, stock });
    expect(chooseUpgradeTmux({ ...env, TMUX_IDE_LIVE_TMUX: "stock" }, { ...none, bundle })).toEqual(
      { bundled: bundle, stock },
    );
    expect(chooseUpgradeTmux({ ...env, TMUX_IDE_LIVE_TMUX: "" }, none)).toBeNull();
    expect(chooseUpgradeTmux({ ...env, PATH: "" }, none)).toBeNull();
  });

  it("fails in CI when one of that pair is missing, or the upstream one is not named", () => {
    const env = {
      CI: "true",
      PATH: join(root, "stock"),
      TMUX_IDE_LIVE_TMUX: bundle,
      TMUX_IDE_TEST_STOCK_TMUX: stock,
    };
    const none = { bundle: join(root, "none", "tmux"), stock: [] };
    expect(chooseUpgradeTmux(env, none)).toEqual({ bundled: bundle, stock });
    expect(() => chooseUpgradeTmux({ ...env, TMUX_IDE_LIVE_TMUX: "" }, none)).toThrow(/has none/u);
    expect(() => chooseUpgradeTmux({ ...env, TMUX_IDE_TEST_STOCK_TMUX: "" }, none)).toThrow(
      /must name the upstream tmux/u,
    );
    expect(() =>
      chooseUpgradeTmux({ ...env, TMUX_IDE_TEST_STOCK_TMUX: join(root, "gone") }, none),
    ).toThrow();
  });

  it("goes with a real tmux from before 3.6, or says why not", () => {
    const old = fakeTmux("old", "3.4", false);
    const places = { bundle, stock: [] };
    const both = { ours: { executable: bundle }, old: { executable: old, version: "tmux 3.4" } };
    expect(chooseOldTmux({ PATH: join(root, "old") }, places)).toMatchObject(both);
    const named = { PATH: join(root, "stock"), TMUX_IDE_TEST_OLD_TMUX: old };
    expect(chooseOldTmux(named, places)).toMatchObject(both);
    expect(chooseOldTmux({ ...named, CI: "true" }, places)).toMatchObject(both);
    expect(chooseOldTmux({ PATH: join(root, "stock") }, places)).toEqual({
      skipped: expect.stringContaining("is tmux 3.8a, not older than 3.6"),
    });
    expect(chooseOldTmux({ PATH: "" }, places)).toEqual({
      skipped: expect.stringContaining("no upstream tmux is installed"),
    });
  });

  it("fails in CI when no tmux from before 3.6 is named", () => {
    const env = { CI: "true", PATH: join(root, "stock") };
    const places = { bundle, stock: [] };
    const first36 = fakeTmux("first36", "3.6", false);
    expect(() => chooseOldTmux(env, places)).toThrow(/must name a tmux older than 3\.6/u);
    expect(() => chooseOldTmux({ ...env, TMUX_IDE_TEST_OLD_TMUX: first36 }, places)).toThrow(
      /is tmux 3\.6, not older than 3\.6/u,
    );
    expect(() =>
      chooseOldTmux({ ...env, TMUX_IDE_TEST_OLD_TMUX: join(root, "gone") }, places),
    ).toThrow();
  });

  it("comes first on PATH, without the person's editor deciding its keys", () => {
    const env: NodeJS.ProcessEnv = { PATH: "/usr/bin", EDITOR: "vi", VISUAL: "vi" };
    putLiveTmuxFirst(chooseLiveTmux({}, { bundle }), env);
    expect(env).toEqual({ PATH: `${join(root, "bundle")}:/usr/bin` });
  });

  it("claims our own grid and journal only for our build", () => {
    const ours: NodeJS.ProcessEnv = {};
    nameLiveTmux(chooseLiveTmux({}, { bundle }), "/guard/tmux", ours);
    expect(ours).toMatchObject({
      TMUX_IDE_NATIVE_JOURNAL_TEST_BINARY: "/guard/tmux",
      TMUX_IDE_ORACLE_EXPECT_NATIVE: "1",
    });
    const upstream: NodeJS.ProcessEnv = {};
    nameLiveTmux(chooseLiveTmux({ TMUX_IDE_LIVE_TMUX: stock }), "/guard/tmux", upstream);
    expect(upstream).toEqual({
      TMUX_IDE_BOUNDARY_TEST_BINARY: "/guard/tmux",
      TMUX_IDE_ORACLE_EXPECT_NATIVE: "0",
    });
  });
});
