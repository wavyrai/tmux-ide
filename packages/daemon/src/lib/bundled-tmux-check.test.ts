// #1123: the bundled tmux is checked in full once, and again when it changed.
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const full = vi.hoisted(() => ({ checks: 0, reads: 0 }));
// Every full check reads each terminfo file once, whoever asks for it.
vi.mock("node:fs", async (load) => {
  const real = await load<typeof import("node:fs")>();
  const readFileSync = ((path: unknown, ...rest: unknown[]) => {
    if (String(path).endsWith("/x/xterm-256color")) full.reads += 1;
    return (real.readFileSync as (...args: unknown[]) => unknown)(path, ...rest);
  }) as typeof real.readFileSync;
  return { ...real, readFileSync };
});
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
const { _forgetBundledTmuxChecksForTests, checkBundledTmuxOnce, saveBundledTmuxChecks } =
  await import("./bundled-tmux-check.ts");
const { bundledTmuxFilesRow } = await import("../doctor.ts");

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
      terminfo: {
        directory: "share/terminfo",
        entries: Object.keys(files).filter((name) => name.startsWith("share/")).length,
      },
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
  full.reads = 0;
  files = {};
  // The bundle was installed a while ago.
  vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 60_000 });
  root = mkdtempSync(join(tmpdir(), "tmux-bundle-once-"));
  bundle = join(root, "packages/daemon/dist/native/tmux", `${process.platform}-${process.arch}`);
  put("tmux", "#!/bin/sh\nexit 0\n");
  put("lib/libevent.dylib", "library");
  chmodSync(join(bundle, "tmux"), 0o755);
  for (const name of ["xterm-256color", "screen-256color", "tmux-256color"])
    put(`share/terminfo/${name[0]}/${name}`, "compiled-entry");
  // A whole second, so that a test can put exactly this time back.
  utimesSync(entry("xterm-256color"), 1_700_000_000, 1_700_000_000);
  saveManifest();
});
afterEach(() => {
  vi.useRealTimers();
  _forgetBundledTmuxChecksForTests();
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
      const before = statSync(entry("xterm-256color"), { bigint: true });
      writeFileSync(entry("xterm-256color"), "COMPILED-ENTRY");
      utimesSync(entry("xterm-256color"), 1_700_000_000, 1_700_000_000);
      const after = statSync(entry("xterm-256color"), { bigint: true });
      expect([after.ino, after.size, after.mtimeNs]).toEqual([
        before.ino,
        before.size,
        before.mtimeNs,
      ]);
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
  {
    // Leaves every detail of the files in it as it was, and their order.
    name: "a renamed folder",
    ok: false,
    change: () => renameSync(join(bundle, "share/terminfo/x"), join(bundle, "share/terminfo/y")),
  },
  {
    name: "a changed library",
    ok: false,
    change: () => writeFileSync(join(bundle, "lib/libevent.dylib"), "LIBRARY"),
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
    expect(full.reads).toBe(1);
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

  it("does not remember a bundle that changes while it is checked", () => {
    let checks = 0;
    const check = () =>
      checkBundledTmuxOnce(bundle, (directory) => {
        checks += 1;
        writeFileSync(entry("xterm-256color"), `change ${checks}`);
        return join(directory, "tmux");
      });
    check();
    const once = checks;
    check();
    expect(checks).toBe(2 * once);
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

describe("checking the bundled tmux once per install", () => {
  let state: string;
  const recordPath = () => join(state, "bundled-tmux-check.json");
  /** A new daemon process: it knows only what was saved. */
  const start = (product = "1.0.0") => {
    _forgetBundledTmuxChecksForTests();
    saveBundledTmuxChecks(state, product);
    full.checks = 0;
    full.reads = 0;
    return resolveTmux();
  };

  beforeEach(() => {
    state = join(root, "state");
    mkdirSync(state, { mode: 0o700 });
  });

  it("the first start checks in full, the next ones do not", () => {
    const executable = start();
    expect(full.checks).toBe(1);
    expect(statSync(recordPath()).mode & 0o777).toBe(0o600);
    expect(readdirSync(state)).toEqual(["bundled-tmux-check.json"]);
    for (let n = 0; n < 3; n++) {
      expect(start()).toBe(executable);
      expect(bundledTmuxResourceEnvironment(executable!).TERMINFO_DIRS).toBeDefined();
      expect(full.checks).toBe(0);
      expect(full.reads).toBe(0);
    }
  });

  it.each(CHANGES)("$name leads to a full check at the next start", ({ ok, change }) => {
    start();
    change();
    if (ok) {
      start();
      expect(full.checks).toBe(1);
      start();
      expect(full.checks).toBe(0);
    } else {
      expect(() => start()).toThrow();
      expect(() => start()).toThrow();
      expect(full.checks).toBe(1);
    }
  });

  it.each(["manifest", "code"])("compares the hash of the %s at every start", (field) => {
    start();
    const saved = JSON.parse(readFileSync(recordPath(), "utf8"));
    // As if only its contents had changed since.
    writeFileSync(recordPath(), `${JSON.stringify({ ...saved, [field]: "0".repeat(64) })}\n`);
    start();
    expect(full.checks).toBe(1);
  });

  it("the hashes follow the contents of the manifest, tmux and the libraries", () => {
    const saved = () => {
      start();
      return JSON.parse(readFileSync(recordPath(), "utf8")) as { manifest: string; code: string };
    };
    const first = saved();
    put("lib/libevent.dylib", "LIBRARY");
    saveManifest();
    const library = saved();
    expect(library.code).not.toBe(first.code);
    expect(library.manifest).not.toBe(first.manifest);
    put("tmux", "#!/bin/sh\nexit 1\n");
    saveManifest();
    expect(saved().code).not.toBe(library.code);
  });

  it("saves nothing yet for a bundle that changed less than 2 s ago", () => {
    vi.setSystemTime(statSync(join(bundle, "manifest.json")).ctimeMs + 1_500);
    start();
    expect(existsSync(recordPath())).toBe(false);
    vi.setSystemTime(Date.now() + 1_000);
    start();
    expect(full.checks).toBe(1);
    start();
    expect(full.checks).toBe(0);
  });

  it("saves nothing when the check fails", () => {
    writeFileSync(entry("xterm-256color"), "damaged");
    expect(() => start()).toThrow("checksum mismatch");
    expect(existsSync(recordPath())).toBe(false);
  });

  it.each<[string, () => void]>([
    ["missing", () => rmSync(recordPath())],
    ["not JSON", () => writeFileSync(recordPath(), "{")],
    ["cut short", () => writeFileSync(recordPath(), readFileSync(recordPath()).subarray(0, 90))],
    ["too large", () => writeFileSync(recordPath(), "x".repeat(1_000_000))],
    ["readable by others", () => chmodSync(recordPath(), 0o644)],
    ["in a folder others can write to", () => chmodSync(state, 0o777)],
    [
      "a link to a good one",
      () => {
        renameSync(recordPath(), join(root, "elsewhere"));
        symlinkSync(join(root, "elsewhere"), recordPath());
      },
    ],
    [
      "a folder",
      () => {
        rmSync(recordPath());
        mkdirSync(recordPath());
      },
    ],
  ])("a saved check that is %s leads to a full check", (_name, spoil) => {
    start();
    spoil();
    start();
    expect(full.checks).toBe(1);
  });

  it("a saved check of another user leads to a full check", () => {
    start();
    const uid = vi.spyOn(process, "getuid").mockReturnValue(process.getuid!() + 1);
    try {
      start();
      expect(full.checks).toBe(1);
    } finally {
      uid.mockRestore();
    }
  });

  it("another version of tmux-ide checks in full", () => {
    start("1.0.0");
    start("1.0.1");
    expect(full.checks).toBe(1);
  });

  it("a copy of the install elsewhere is checked in full", () => {
    start();
    const saved = readFileSync(recordPath(), "utf8");
    cpSync(join(root, "packages"), join(root, "copy/packages"), { recursive: true });
    _forgetBundledTmuxChecksForTests();
    saveBundledTmuxChecks(state, "1.0.0");
    full.checks = 0;
    resolveBundledTmux([join(root, "copy/bin/cli.js")], () => "26.0");
    expect(full.checks).toBe(1);
    expect(JSON.parse(readFileSync(recordPath(), "utf8")).root).not.toBe(JSON.parse(saved).root);
  });

  it("starts when the check cannot be saved", () => {
    chmodSync(state, 0o500);
    try {
      expect(start()).not.toBeNull();
      expect(start()).not.toBeNull();
      expect(full.checks).toBe(1);
    } finally {
      chmodSync(state, 0o700);
    }
  });

  it("a process that is not the daemon saves nothing", () => {
    resolveTmux();
    expect(readdirSync(state)).toEqual([]);
  });

  it("doctor reads every file, also after a saved check", () => {
    start();
    full.checks = 0;
    const row = () => bundledTmuxFilesRow([join(root, "bin/cli.js")]);
    expect(row()).toMatchObject({ pass: true });
    writeFileSync(entry("xterm-256color"), "damaged");
    expect(row()).toMatchObject({ pass: false, detail: expect.stringContaining("reinstall") });
    // Not through the check that remembers.
    expect(full.checks).toBe(0);
  });
});
