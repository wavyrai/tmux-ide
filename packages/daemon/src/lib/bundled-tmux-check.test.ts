// #1123: the bundled tmux is checked in full once, and again when it changed.
import { createHash } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const full = vi.hoisted(() => ({ checks: 0 }));
vi.mock("./bundled-tmux-check.ts", async (load) => {
  const real = await load<typeof import("./bundled-tmux-check.ts")>();
  return {
    ...real,
    checkBundledTmuxOnce: (directory: string, validate: (directory: string) => string) =>
      real.checkBundledTmuxOnce(directory, (root) => {
        full.checks += 1;
        return validate(root);
      }),
  };
});
const { bundledTmuxResourceEnvironment, resolveBundledTmux } = await import("./bundled-tmux.ts");

let root: string;
let bundle: string;
let files: Record<string, string>;
const entry = (name: string) => join(bundle, "share/terminfo", name[0]!, name);

function saveManifest(extra: Record<string, unknown> = {}) {
  writeFileSync(
    join(bundle, "manifest.json"),
    JSON.stringify({
      schemaVersion: 1,
      minimumMacOS: "10.0",
      platform: process.platform,
      arch: process.arch,
      extension: "tmux-ide-native-grid-v2",
      files,
      terminfo: { directory: "share/terminfo", entries: Object.keys(files).length - 1 },
      ...extra,
    }),
  );
}

function put(name: string, bytes: string) {
  mkdirSync(join(bundle, name, ".."), { recursive: true });
  writeFileSync(join(bundle, name), bytes);
  files[name] = createHash("sha256").update(bytes).digest("hex");
}

beforeEach(() => {
  full.checks = 0;
  files = {};
  root = mkdtempSync(join(tmpdir(), "tmux-bundle-once-"));
  bundle = join(root, "packages/daemon/dist/native/tmux", `${process.platform}-${process.arch}`);
  put("tmux", "#!/bin/sh\nexit 0\n");
  chmodSync(join(bundle, "tmux"), 0o755);
  for (const name of ["xterm-256color", "screen-256color", "tmux-256color"])
    put(`share/terminfo/${name[0]}/${name}`, "compiled-entry");
  saveManifest();
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const resolveTmux = () => resolveBundledTmux([join(root, "bin/cli.js")], () => "26.0");

/** What can happen to an installed bundle; `ok`: it is still a good one. */
const CHANGES: { name: string; ok: boolean; change: () => void }[] = [
  { name: "a changed file", ok: false, change: () => writeFileSync(entry("xterm-256color"), "x") },
  {
    name: "a file with other contents, but the same size and modified time",
    ok: false,
    change: () => {
      const { atime, mtime } = statSync(entry("xterm-256color"));
      writeFileSync(entry("xterm-256color"), "COMPILED-ENTRY");
      utimesSync(entry("xterm-256color"), atime, mtime);
    },
  },
  { name: "a missing file", ok: false, change: () => rmSync(entry("screen-256color")) },
  { name: "an added file", ok: false, change: () => writeFileSync(entry("xterm-extra"), "x") },
  {
    name: "a replaced file",
    ok: false,
    change: () => {
      writeFileSync(join(root, "other"), "COMPILED-ENTRY");
      renameSync(join(root, "other"), entry("tmux-256color"));
    },
  },
  { name: "a changed tmux", ok: false, change: () => writeFileSync(join(bundle, "tmux"), "x") },
  {
    name: "an update to a new version",
    ok: true,
    change: () => {
      put("tmux", "#!/bin/sh\nexit 1\n");
      put("share/terminfo/x/xterm-256color", "newer-entry");
      saveManifest({ version: "new" });
    },
  },
];

describe("checking the bundled tmux once per process", () => {
  it("both callers share one check", () => {
    const executable = resolveTmux()!;
    expect(resolveTmux()).toBe(executable);
    expect(bundledTmuxResourceEnvironment(executable).TERMINFO_DIRS).toContain("share/terminfo");
    expect(full.checks).toBe(1);
  });

  it.each(CHANGES)("$name leads to a full check", ({ ok, change }) => {
    resolveTmux();
    change();
    if (ok) resolveTmux();
    else expect(resolveTmux).toThrow();
    expect(full.checks).toBe(2);
  });

  it("does not remember a bundle that failed", () => {
    writeFileSync(entry("xterm-256color"), "damaged");
    expect(resolveTmux).toThrow("checksum mismatch");
    expect(resolveTmux).toThrow("checksum mismatch");
    expect(full.checks).toBe(2);
    writeFileSync(entry("xterm-256color"), "compiled-entry");
    resolveTmux();
    resolveTmux();
    expect(full.checks).toBe(3);
  });

  it("forgets a bundle that passed once it fails", () => {
    resolveTmux();
    const other = entry("xterm-256color");
    renameSync(other, join(root, "kept"));
    expect(resolveTmux).toThrow();
    writeFileSync(other, "damaged");
    expect(resolveTmux).toThrow("checksum mismatch");
  });

  it("remembers a bundle whose tmux it had to make executable", () => {
    chmodSync(join(bundle, "tmux"), 0o644);
    resolveTmux();
    const checks = full.checks;
    expect(statSync(join(bundle, "tmux")).mode & 0o111).toBe(0o111);
    resolveTmux();
    expect(full.checks).toBe(checks);
  });
});
