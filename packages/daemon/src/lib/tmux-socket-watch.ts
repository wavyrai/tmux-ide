import { statSync, watch, type FSWatcher } from "node:fs";
import { basename, dirname } from "node:path";

/**
 * What tells one socket file from the next one at the same path, or null
 * without one. One stat. tmux leaves its socket file behind when it ends, and
 * the next server makes another file, so another mark means another server.
 */
export function socketFileMark(path: string): string | null {
  try {
    const file = statSync(path, { bigint: true });
    return file.isSocket() ? [file.dev, file.ino, file.birthtimeNs, file.mtimeNs].join(":") : null;
  } catch {
    return null;
  }
}

/** With its birth time: Linux gives a new directory the number of a deleted one. */
function directoryId(path: string): string | null {
  try {
    const { dev, ino, birthtimeNs } = statSync(path, { bigint: true });
    return [dev, ino, birthtimeNs].join(":");
  } catch {
    return null;
  }
}

/** After a change: a new server needs a moment before it answers. */
const LOOK_AFTER_MS = [50, 600, 1_200];

/**
 * Looks at the servers when a socket file of theirs changes, without waiting
 * for the next sweep (#1126). The kernel reports the change, so it costs
 * nothing while nothing happens.
 *
 * Only tmux's own directories are watched. On macOS a watch also gets every
 * change below its directory, and a socket at a chosen path can be in one as
 * large as the home folder. Those sockets, and a directory that can't be
 * watched, have the sweep.
 */
export function createTmuxSocketWatch(options: {
  readonly paths: () => readonly string[];
  readonly look: () => void;
}) {
  const watchers = new Map<string, { readonly watcher: FSWatcher; readonly id: string }>();
  const own = `tmux-${String(process.getuid?.() ?? 0)}`;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let closed = false;
  const lookLater = (step: number): void => {
    const delay = LOOK_AFTER_MS[step];
    if (delay === undefined || closed) return;
    timer = setTimeout(() => {
      timer = null;
      lookLater(step + 1);
      options.look();
    }, delay);
    timer.unref?.();
  };
  const drop = (directory: string): void => {
    const watched = watchers.get(directory);
    watchers.delete(directory);
    watched?.watcher.close();
  };
  return {
    /** Watch the directories of the sockets that there are now. */
    update(): void {
      if (closed) return;
      const wanted = new Set(
        options
          .paths()
          .map((path) => dirname(path))
          .filter((directory) => basename(directory) === own),
      );
      // Linux doesn't say that a directory was deleted while a server still
      // listens in it, so each sweep compares it with the one that is watched.
      for (const [directory, { id }] of watchers)
        if (!wanted.has(directory) || directoryId(directory) !== id) drop(directory);
      for (const directory of wanted) {
        if (watchers.has(directory)) continue;
        const id = directoryId(directory);
        if (id === null) continue; // None before the first server; the next sweep tries again.
        try {
          const watcher = watch(directory, { persistent: false }, (_event, file) => {
            const name = file?.toString();
            const ours = options
              .paths()
              .some((path) => dirname(path) === directory && basename(path) === name);
            if (name !== undefined && !ours) {
              if (name === own && directoryId(directory) !== id) drop(directory);
              return;
            }
            if (timer) clearTimeout(timer);
            lookLater(0);
          });
          watcher.on("error", () => drop(directory));
          watchers.set(directory, { watcher, id });
        } catch {
          // It has the sweep.
        }
      }
    },
    close(): void {
      closed = true;
      if (timer) clearTimeout(timer);
      timer = null;
      for (const directory of [...watchers.keys()]) drop(directory);
    },
  };
}
