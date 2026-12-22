import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { templatesDir } from "../templates-dir.ts";

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "tmux-ide-templates-dir-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("templatesDir", () => {
  it("is next to bin/ in the package, also when a parent folder has a templates/", () => {
    const pkg = join(root, "a", "b", "node_modules", "tmux-ide");
    mkdirSync(join(pkg, "templates"), { recursive: true });
    mkdirSync(join(root, "a", "templates"));
    expect(templatesDir(join(pkg, "bin"), {})).toBe(join(pkg, "templates"));
  });

  it("is at the repo root from the source tree", () => {
    mkdirSync(join(root, "templates"));
    expect(templatesDir(join(root, "packages", "daemon", "src", "lib"), {})).toBe(
      join(root, "templates"),
    );
  });

  it("names the package's folder when there is none", () => {
    expect(templatesDir(join(root, "bin"), {})).toBe(join(root, "templates"));
  });

  it("is an absolute TMUX_IDE_TEMPLATES_DIR when set, and ignores a relative one", () => {
    mkdirSync(join(root, "templates"));
    const here = join(root, "bin");
    expect(templatesDir(here, { TMUX_IDE_TEMPLATES_DIR: "/custom" })).toBe("/custom");
    expect(templatesDir(here, { TMUX_IDE_TEMPLATES_DIR: "custom" })).toBe(join(root, "templates"));
  });
});
