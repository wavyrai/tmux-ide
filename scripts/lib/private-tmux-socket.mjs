import { realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";

/** Where a path leads: the part that exists with its links followed, the rest as it is. */
function leadsTo(path) {
  try {
    return realpathSync(path);
  } catch {
    const parent = dirname(path);
    return parent === path ? path : join(leadsTo(parent), basename(path));
  }
}

/**
 * The socket of a script's own scratch tmux, or an error if it is in
 * /tmp/tmux-<user id>/. That folder is the user's: their own server is there.
 *
 * Give the path to tmux with -S, and to a daemon in TMUX_IDE_TMUX_SOCKET_PATH.
 * A socket name (-L) always ends up in the user's folder: the daemon drops
 * TMUX_TMPDIR before it calls tmux.
 */
export function privateTmuxSocket(path) {
  if (typeof path !== "string" || !isAbsolute(path))
    throw new Error("A scratch tmux needs the absolute path of its own socket.");
  for (const place of [resolve(path), leadsTo(resolve(path))])
    if (/^(?:\/private)?\/tmp\/tmux-[0-9]+(?:\/|$)/u.test(place))
      throw new Error(`Refusing ${path}: it is in the folder of the user's own tmux.`);
  return path;
}
