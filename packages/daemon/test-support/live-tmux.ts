import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { delimiter, dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * The one place that chooses the tmux of a live test run.
 *
 *   TMUX_IDE_LIVE_TMUX unset or "bundled"  this checkout's own build, the tmux we ship
 *   TMUX_IDE_LIVE_TMUX=stock               an upstream tmux (TMUX_IDE_TEST_STOCK_TMUX, PATH,
 *                                          then the usual install places)
 *   TMUX_IDE_LIVE_TMUX=/path/to/tmux       exactly that binary
 *
 * A missing choice is an error. The run never falls back to another tmux: a
 * result from the wrong one looks the same as a result from the right one. For
 * the same reason a build of ours must be made from this checkout's sources
 * (native/tmux/provenance.json), wherever it is.
 */
export interface LiveTmux {
  readonly executable: string;
  readonly version: string;
  /** tmux-ide's own build (its manifest is next to the binary), or an upstream one. */
  readonly bundled: boolean;
  readonly sha256: string;
}

export const LIVE_TMUX_CHOICE = "TMUX_IDE_LIVE_TMUX";
/** Variables that named a tmux before the choice existed; the first one set still decides. */
const NAMED_BINARIES = [
  "TMUX_IDE_BOUNDARY_TEST_BINARY",
  "TMUX_IDE_NATIVE_JOURNAL_TEST_BINARY",
  "TMUX_IDE_NATIVE_GRID_TMUX",
] as const;
const USUAL_STOCK_PLACES = ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"];

export const checkoutBundle = (): string =>
  fileURLToPath(
    new URL(`../dist/native/tmux/${process.platform}-${process.arch}/tmux`, import.meta.url),
  );

interface TmuxSources {
  readonly extension?: unknown;
  readonly commit?: string;
  readonly patches?: readonly { readonly patch: string; readonly patchSha256: string }[];
  readonly files?: Readonly<Record<string, string>>;
}

const readSources = (path: string | URL): TmuxSources =>
  JSON.parse(readFileSync(path, "utf8")) as TmuxSources;

/** The manifest next to a build of ours; null for an upstream tmux. */
function bundleManifest(executable: string): TmuxSources | null {
  try {
    const manifest = readSources(join(dirname(executable), "manifest.json"));
    const { extension } = manifest;
    return typeof extension === "string" && extension.startsWith("tmux-ide-native-grid-")
      ? manifest
      : null;
  } catch {
    return null;
  }
}

function describeTmux(path: string): LiveTmux {
  const executable = realpathSync(path);
  return {
    executable,
    version: execFileSync(executable, ["-V"], { encoding: "utf8", timeout: 5000 }).trim(),
    bundled: bundleManifest(executable) !== null,
    sha256: createHash("sha256").update(readFileSync(executable)).digest("hex"),
  };
}

class OtherBuildError extends Error {}

/** Refuses a build of ours that is not from this checkout's sources. */
function fromThisCheckout(tmux: LiveTmux): LiveTmux {
  const built = bundleManifest(tmux.executable);
  if (!built) return tmux;
  const wanted = readSources(new URL("../../../native/tmux/provenance.json", import.meta.url));
  const [has, needs] = [built.patches ?? [], wanted.patches ?? []];
  const differs: string[] = [];
  if (built.commit !== wanted.commit)
    differs.push(`commit ${built.commit?.slice(0, 12)}, not ${wanted.commit?.slice(0, 12)}`);
  for (const { patch, patchSha256 } of needs) {
    const same = has.find((entry) => entry.patch === patch);
    if (!same) differs.push(`without ${patch}`);
    else if (same.patchSha256 !== patchSha256) differs.push(`another ${patch}`);
  }
  for (const { patch } of has)
    if (!needs.some((entry) => entry.patch === patch)) differs.push(`with ${patch}`);
  if (differs.length === 0 && has.some(({ patch }, index) => patch !== needs[index]?.patch))
    differs.push("patches in another order");
  if (built.files?.tmux !== tmux.sha256) differs.push("not the binary of its manifest");
  if (differs.length === 0) return tmux;
  throw new OtherBuildError(
    `${liveTmuxLine(tmux)} is not built from this checkout's native/tmux/provenance.json: ` +
      `${differs.join(", ")}. Build it again with scripts/build-bundled-tmux.mjs, or choose ` +
      `another with ${LIVE_TMUX_CHOICE}.`,
  );
}

function findStockTmux(environment: NodeJS.ProcessEnv, usualPlaces: readonly string[]): LiveTmux {
  const candidates = [
    ...(environment.TMUX_IDE_TEST_STOCK_TMUX ?? "").split(delimiter),
    ...[...(environment.PATH ?? "").split(delimiter), ...usualPlaces]
      .filter((entry) => entry !== environment.TMUX_IDE_TEST_TMUX_GUARD)
      .map((entry) => join(entry, "tmux")),
  ];
  for (const candidate of candidates) {
    if (!isAbsolute(candidate) || !existsSync(candidate)) continue;
    try {
      const found = describeTmux(candidate);
      if (!found.bundled) return found;
    } catch {
      /* Not a tmux that runs here. */
    }
  }
  throw new Error(
    `${LIVE_TMUX_CHOICE}=stock, but no upstream tmux is installed. ` +
      "Install one, or name it in TMUX_IDE_TEST_STOCK_TMUX.",
  );
}

export function chooseLiveTmux(
  environment: NodeJS.ProcessEnv = process.env,
  places: { readonly bundle?: string; readonly stock?: readonly string[] } = {},
): LiveTmux {
  const choice =
    environment[LIVE_TMUX_CHOICE] ||
    NAMED_BINARIES.map((name) => environment[name]).find(Boolean) ||
    "bundled";
  if (choice === "stock") return findStockTmux(environment, places.stock ?? USUAL_STOCK_PLACES);
  if (choice === "bundled") {
    const bundle = places.bundle ?? checkoutBundle();
    if (!existsSync(bundle))
      throw new Error(
        `The live tests run on the tmux we ship, and this checkout has none at ${bundle}. ` +
          "Build it with scripts/build-bundled-tmux.mjs, or choose another with " +
          `${LIVE_TMUX_CHOICE}=/path/to/tmux or ${LIVE_TMUX_CHOICE}=stock.`,
      );
    const found = describeTmux(bundle);
    if (!found.bundled) throw new Error(`${bundle} has no tmux-ide manifest next to it.`);
    return fromThisCheckout(found);
  }
  if (!isAbsolute(choice))
    throw new Error(
      `${LIVE_TMUX_CHOICE} must be "bundled", "stock" or an absolute path, not ${JSON.stringify(choice)}.`,
    );
  return fromThisCheckout(describeTmux(choice));
}

/** Our build: the one the run was told to use, else this checkout's. */
function ourTmux(
  environment: NodeJS.ProcessEnv,
  places: { readonly bundle?: string } = {},
): LiveTmux {
  const named = environment[LIVE_TMUX_CHOICE] ?? "";
  return isAbsolute(named) && bundleManifest(realpathSync(named))
    ? fromThisCheckout(describeTmux(named))
    : chooseLiveTmux({ [LIVE_TMUX_CHOICE]: "bundled" }, places);
}

/**
 * Both tmux of a move from one to the other: an upstream one and ours. Without
 * them the result is null, for a skip. In CI that is an error, and the upstream
 * one must be named: a skipped test looks the same as one that passed. A build
 * of ours from other sources is an error everywhere.
 */
export function chooseUpgradeTmux(
  environment: NodeJS.ProcessEnv = process.env,
  places: { readonly bundle?: string; readonly stock?: readonly string[] } = {},
): { readonly bundled: string; readonly stock: string } | null {
  try {
    const bundled = ourTmux(environment, places);
    const wanted = environment.TMUX_IDE_TEST_STOCK_TMUX;
    const stock = findStockTmux(environment, places.stock ?? USUAL_STOCK_PLACES);
    if (environment.CI && (!wanted || realpathSync(wanted) !== stock.executable))
      throw new Error("In CI, TMUX_IDE_TEST_STOCK_TMUX must name the upstream tmux to move from.");
    return { bundled: bundled.executable, stock: stock.executable };
  } catch (error) {
    if (environment.CI || error instanceof OtherBuildError) throw error;
    return null;
  }
}

export const OLD_TMUX_CHOICE = "TMUX_IDE_TEST_OLD_TMUX";

/**
 * A real tmux from before 3.6 and ours: a server from 3.6 on drops such a client
 * (#1246). The old one is the one named in TMUX_IDE_TEST_OLD_TMUX, else the
 * upstream one of `stock`. Without both, `skipped` says why. In CI that is an
 * error, and the old one must be named: the tmux of a newer CI image is no longer
 * old, and nobody would notice that the test stopped running.
 */
export function chooseOldTmux(
  environment: NodeJS.ProcessEnv = process.env,
  places: { readonly bundle?: string; readonly stock?: readonly string[] } = {},
): { readonly ours: LiveTmux; readonly old: LiveTmux } | { readonly skipped: string } {
  try {
    const wanted = environment[OLD_TMUX_CHOICE];
    if (environment.CI && !wanted)
      throw new Error(`In CI, ${OLD_TMUX_CHOICE} must name a tmux older than 3.6.`);
    const ours = ourTmux(environment, places);
    const old = wanted
      ? describeTmux(wanted)
      : findStockTmux(environment, places.stock ?? USUAL_STOCK_PLACES);
    if (versionAtLeast(old.version, 3, 6) !== false)
      throw new Error(
        `${old.executable} is ${old.version}, not older than 3.6. Name an older one in ${OLD_TMUX_CHOICE}.`,
      );
    if (!versionAtLeast(ours.version, 3, 6))
      throw new Error(`Ours is ${ours.version}, older than 3.6.`);
    return { ours, old };
  } catch (error) {
    if (environment.CI || error instanceof OtherBuildError) throw error;
    return { skipped: error instanceof Error ? error.message : String(error) };
  }
}

/** Before the guard is installed: the guard wraps the first tmux on PATH. */
export function putLiveTmuxFirst(tmux: LiveTmux, environment: NodeJS.ProcessEnv): void {
  environment.PATH = [dirname(tmux.executable), environment.PATH ?? ""].join(delimiter);
  // tmux takes its copy-mode and prompt keys from these, and `npx` sets EDITOR=vi.
  delete environment.EDITOR;
  delete environment.VISUAL;
}

/** After the guard is installed: tests that name a binary get the guarded one. */
export function nameLiveTmux(
  tmux: LiveTmux,
  guarded: string,
  environment: NodeJS.ProcessEnv,
): void {
  environment.TMUX_IDE_BOUNDARY_TEST_BINARY ??= guarded;
  environment.TMUX_IDE_ORACLE_EXPECT_NATIVE ??= tmux.bundled ? "1" : "0";
  if (!tmux.bundled) return;
  environment.TMUX_IDE_NATIVE_JOURNAL_TEST_BINARY ??= guarded;
  environment.TMUX_IDE_NATIVE_GRID_TMUX ??= guarded;
  environment.TMUX_IDE_REQUIRE_NATIVE_CAPABILITIES ??= "1";
}

export const liveTmuxLine = (tmux: LiveTmux): string =>
  `[live tmux] ${tmux.version}, ${tmux.bundled ? "tmux-ide's build" : "upstream"}, ` +
  `sha256 ${tmux.sha256.slice(0, 12)}, ${tmux.executable}`;

/** Whether what `tmux -V` printed is this release or a later one; null when it names none. */
function versionAtLeast(printed: string, major: number, minor: number): boolean | null {
  const found = /(\d+)\.(\d+)/u.exec(printed);
  if (!found) return null;
  const [foundMajor, foundMinor] = [Number(found[1]), Number(found[2])];
  return foundMajor > major || (foundMajor === major && foundMinor >= minor);
}

/** Whether the run's tmux (the first on PATH) is this release or a later one. */
export const tmuxAtLeast = (major: number, minor: number): boolean =>
  versionAtLeast(execFileSync("tmux", ["-V"], { encoding: "utf8" }), major, minor) ?? false;
