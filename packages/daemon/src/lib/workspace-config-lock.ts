import { createHash } from "node:crypto";
import { mkdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { IdeError } from "./errors.ts";
import { acquirePrivateOperationLock } from "./private-operation-lock.ts";
import { resolveRuntimeNamespace, runtimeOwnedPath } from "./runtime-namespace.ts";

const WAIT_MS = 5_000;

/** The real folder that holds the project's workspace file, whichever links lead to it. */
function configFolder(dir: string): string {
  try {
    return realpathSync.native(join(dir, ".tmux-ide"));
  } catch {
    return join(realpathSync.native(dir), ".tmux-ide");
  }
}

/**
 * Read, change and write a project's workspace file while no other process does.
 * Without it, two that read the same file each write it without the other's
 * change. The lock is in the state folder, not in the project; that of a process
 * that was killed is taken over.
 */
export async function withWorkspaceConfigLock<T>(dir: string, change: () => T): Promise<T> {
  const locks = runtimeOwnedPath(join(resolveRuntimeNamespace().registryDir, "config-locks"));
  mkdirSync(locks, { recursive: true, mode: 0o700 });
  const name = createHash("sha256").update(configFolder(dir)).digest("hex");
  const release = await acquirePrivateOperationLock(join(locks, name), WAIT_MS).catch((cause) => {
    const why = (cause as Error).message;
    throw new IdeError(
      why.startsWith("timed out")
        ? "Another command is still changing this project's config. Nothing was changed; try again."
        : `The project's config could not be locked (${why}). Nothing was changed.`,
      { code: "CONFIG_BUSY", cause },
    );
  });
  try {
    return change();
  } finally {
    release();
  }
}
