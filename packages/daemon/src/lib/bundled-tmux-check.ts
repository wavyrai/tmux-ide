import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  type Stats,
} from "node:fs";
import { dirname, join } from "node:path";
import { writeFileAtomic } from "../plugins/safe-files.ts";

/**
 * The full check of the bundled tmux reads and hashes about 2,900 files, on
 * the daemon's only thread. This remembers that it passed, for as long as the
 * files' details stay the same (#1123). A daemon also saves that in its private
 * folder, for its next start.
 *
 * Not noticed: damage that changes a terminfo file's contents and none of its
 * details, such as a disk error. `tmux-ide doctor` always checks in full.
 */
interface Fingerprint {
  readonly manifest: string;
  /** The contents of every file that is not terminfo: tmux and its libraries. */
  readonly code: string;
  /**
   * Every file's name, inode, mode, size, modified and changed time. Not the
   * device: its number may differ after a restart of the machine, which would
   * cost a full check each time.
   */
  readonly files: string;
  readonly newestChangeMs: number;
}

const passed = new Map<string, Fingerprint>();

const RECORD_FORMAT = 1;
const RECORD_NAME = "bundled-tmux-check.json";
const MAX_RECORD_BYTES = 4_096;
/**
 * Some file systems keep times in whole seconds: a change right after the
 * check could then look like the file that was checked. So a bundle this new
 * is not saved yet; a later start checks it in full once more.
 */
const SETTLED_MS = 2_000;
const TERMINFO = "share/terminfo/";
let record: { readonly path: string; readonly product: string } | null = null;
let recorded: string | null = null;

/**
 * Only the daemon calls this, with its private folder: a CLI command or a test
 * must not write to the user's state. `product` is the tmux-ide version.
 */
export function saveBundledTmuxChecks(directory: string, product: string): void {
  record = { path: join(directory, RECORD_NAME), product };
  recorded = null;
}

/** For tests: what a new process knows. */
export function _forgetBundledTmuxChecksForTests(): void {
  passed.clear();
  record = null;
  recorded = null;
}

/**
 * Runs `validate` unless it passed before and nothing changed since. A bundle
 * that fails is never remembered.
 */
export function checkBundledTmuxOnce(
  directory: string,
  validate: (directory: string) => string,
): string {
  const root = realpathSync(directory);
  let before = fingerprint(root);
  const known = passed.get(root);
  if (before && ((known && same(before, known)) || readRecord() === recordText(root, before))) {
    passed.set(root, before);
    return realpathSync(join(root, "tmux"));
  }
  let executable = validate(root);
  let after = fingerprint(root);
  // The check may make tmux executable, which changes its details.
  if (after && before && !same(before, after)) {
    before = after;
    executable = validate(root);
    after = fingerprint(root);
  }
  if (before && after && same(before, after)) {
    passed.set(root, after);
    if (Date.now() - after.newestChangeMs >= SETTLED_MS) writeRecord(recordText(root, after));
  }
  return executable;
}

function recordText(root: string, fingerprint: Fingerprint): string {
  return `${JSON.stringify({
    format: RECORD_FORMAT,
    product: record?.product,
    platform: `${process.platform}-${process.arch}`,
    root,
    manifest: fingerprint.manifest,
    code: fingerprint.code,
    files: fingerprint.files,
  })}\n`;
}

/** Null unless it is a plain file that only this user can have written. */
function readRecord(): string | null {
  if (!record) return null;
  try {
    if (!onlyOurs(lstatSync(dirname(record.path)), 0o022)) return null;
    const fd = openSync(
      record.path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const st = fstatSync(fd);
      if (!st.isFile() || st.size > MAX_RECORD_BYTES || !onlyOurs(st, 0o077)) return null;
      return readFileSync(fd, "utf8");
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
}

function onlyOurs(st: Stats, forbidden: number): boolean {
  return st.uid === process.getuid?.() && (st.mode & forbidden) === 0;
}

function writeRecord(text: string): void {
  if (!record || recorded === text) return;
  try {
    writeFileAtomic(record.path, text);
    recorded = text;
  } catch {
    // Not saved: the next start checks in full again.
  }
}

function same(a: Fingerprint, b: Fingerprint): boolean {
  return a.manifest === b.manifest && a.code === b.code && a.files === b.files;
}

/** Null when it cannot be read: the full check then says what is wrong. */
function fingerprint(root: string): Fingerprint | null {
  try {
    const files = createHash("sha256");
    const code = createHash("sha256");
    let newestChangeMs = 0;
    const visit = (directory: string, prefix: string) => {
      for (const name of readdirSync(directory).sort()) {
        const path = join(directory, name);
        const st = lstatSync(path, { bigint: true });
        if (st.isDirectory()) {
          visit(path, `${prefix}${name}/`);
          continue;
        }
        newestChangeMs = Math.max(newestChangeMs, Number(st.ctimeNs / 1_000_000n));
        if (!`${prefix}${name}`.startsWith(TERMINFO))
          code.update(`${prefix}${name}\0${sha256(path)}\0`);
        files.update(
          `${prefix}${name}\0${st.ino}:${st.mode}:${st.size}:${st.mtimeNs}:${st.ctimeNs}\0`,
        );
      }
    };
    visit(root, "");
    return {
      manifest: sha256(join(root, "manifest.json")),
      code: code.digest("hex"),
      files: files.digest("hex"),
      newestChangeMs,
    };
  } catch {
    return null;
  }
}

function sha256(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}
