import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";

/**
 * The full check of the bundled tmux reads and hashes about 2,900 files, on
 * the daemon's only thread. This remembers that it passed, for as long as the
 * files' details stay the same (#1123).
 */
interface Fingerprint {
  readonly manifest: string;
  readonly tmux: string;
  /** Every file's name, inode, mode, size, modified and changed time. */
  readonly files: string;
}

const passed = new Map<string, Fingerprint>();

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
  if (before && known && same(before, known)) return realpathSync(join(root, "tmux"));
  passed.delete(root);
  let executable = validate(root);
  let after = fingerprint(root);
  // The check may make tmux executable, which changes its details.
  if (after && before && !same(before, after)) {
    before = after;
    executable = validate(root);
    after = fingerprint(root);
  }
  if (before && after && same(before, after)) passed.set(root, after);
  return executable;
}

function same(a: Fingerprint, b: Fingerprint): boolean {
  return a.manifest === b.manifest && a.tmux === b.tmux && a.files === b.files;
}

/** Null when it cannot be read: the full check then says what is wrong. */
function fingerprint(root: string): Fingerprint | null {
  try {
    const files = createHash("sha256");
    const visit = (directory: string, prefix: string) => {
      for (const name of readdirSync(directory).sort()) {
        const path = join(directory, name);
        const st = lstatSync(path, { bigint: true });
        if (st.isDirectory()) {
          visit(path, `${prefix}${name}/`);
          continue;
        }
        files.update(
          `${prefix}${name}\0${st.ino}:${st.mode}:${st.size}:${st.mtimeNs}:${st.ctimeNs}\0`,
        );
      }
    };
    visit(root, "");
    return {
      manifest: sha256(join(root, "manifest.json")),
      tmux: sha256(join(root, "tmux")),
      files: files.digest("hex"),
    };
  } catch {
    return null;
  }
}

function sha256(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}
