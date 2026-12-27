import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  chooseLiveTmux,
  liveTmuxLine,
  nameLiveTmux,
  putLiveTmuxFirst,
} from "../../../test-support/live-tmux.ts";

let root = "";
let bundle = "";
let stock = "";

function fakeTmux(name: string, version: string, bundled: boolean): string {
  const directory = join(root, name);
  mkdirSync(directory);
  const executable = join(directory, "tmux");
  writeFileSync(executable, `#!/bin/sh\necho 'tmux ${version}'\n`);
  chmodSync(executable, 0o755);
  if (bundled)
    writeFileSync(
      join(directory, "manifest.json"),
      JSON.stringify({ extension: "tmux-ide-native-grid-v2" }),
    );
  return executable;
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
