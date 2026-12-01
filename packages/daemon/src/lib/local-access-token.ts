import { randomBytes } from "node:crypto";
import { closeSync, constants, fchmodSync, mkdirSync, openSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { runtimeOwnedPath } from "./runtime-namespace.ts";
import { stateHome } from "./state-home.ts";

/**
 * Access tokens for the standalone servers (`tmux-ide command-center`,
 * `tmux-ide server`). A token is never printed: it is written to a file only
 * this user can read, and the command prints the file's path.
 */

export function generateAccessToken(): string {
  return randomBytes(32).toString("base64url");
}

/** `<state home>/<name>`, validated as a path this runtime owns. */
export function accessTokenPath(name: string): string {
  return runtimeOwnedPath(join(stateHome(), name));
}

/**
 * Write `token` to `path` with mode 0600, in a directory created 0700. An
 * existing symlink at `path` is refused rather than followed.
 */
export function writeAccessTokenFile(path: string, token: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const fd = openSync(
    path,
    constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW,
    0o600,
  );
  try {
    fchmodSync(fd, 0o600);
    writeSync(fd, `${token}\n`);
  } finally {
    closeSync(fd);
  }
}
