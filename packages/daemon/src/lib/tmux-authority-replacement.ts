import { execFile } from "node:child_process";
import { lstatSync } from "node:fs";
import { dirname } from "node:path";
import { promisify } from "node:util";
import {
  captureUnixSocketIdentity,
  revalidateUnixSocketIdentity,
} from "./unix-socket-authority.ts";
import type { WorkspacePaneTmuxAuthority } from "./workspace-pane-creation.ts";
import { createTmuxSocketFence } from "./tmux-socket-fence.ts";
import { tmuxServerProcessReplaced } from "./tmux-server-registration.ts";

const execFileAsync = promisify(execFile);
// tmux replaces a tab in display-message output under a minimal C locale.
const SERVER_FORMAT = "#{socket_path}|#{pid}|#{start_time}";

function serverBaseline(raw: string) {
  const match = /^(.+)\|([1-9][0-9]*)\|([1-9][0-9]*)$/su.exec(raw.trim());
  if (!match) return null;
  const pid = Number(match[2]);
  if (!Number.isSafeInteger(pid)) return null;
  const identity = captureUnixSocketIdentity(match[1]!);
  return {
    identity,
    initial: lstatSync(identity.path),
    parent: lstatSync(dirname(identity.path)),
    pid,
    startTime: match[3]!,
  };
}

/** A replacement is evidence for retiring a generation, never permission for
 * an existing mutation runner to cross its socket identity fence. */
export function createTmuxAuthorityReplacementProbe(
  authority: WorkspacePaneTmuxAuthority,
  /** Null when tmux didn't answer at the start: the first server is seen later. */
  runPinned: ((args: readonly string[]) => string) | null,
): () => Promise<boolean> {
  const fence = createTmuxSocketFence(authority, authority.executablePath, {
    TERM: "xterm-256color",
  });
  const selector =
    authority.socketSelector.kind === "path"
      ? ["-S", authority.socketSelector.path]
      : ["-L", authority.socketSelector.name];
  const readServer = async (args: string[]) =>
    (
      await execFileAsync(
        authority.executablePath,
        // `-u`: this environment has no locale, and the path can have an accent.
        [...args, "-N", "-u", "display-message", "-p", SERVER_FORMAT],
        {
          encoding: "utf8",
          timeout: 1_000,
          killSignal: "SIGKILL",
          maxBuffer: 8_192,
          env: { TERM: "xterm-256color" },
        },
      )
    ).stdout.trimEnd();
  let baseline: ReturnType<typeof serverBaseline> = null;
  try {
    const raw = runPinned?.(["-N", "display-message", "-p", SERVER_FORMAT]) ?? "";
    const candidate = serverBaseline(raw);
    if (candidate && runPinned?.(["-N", "display-message", "-p", SERVER_FORMAT]) === raw) {
      revalidateUnixSocketIdentity(candidate.identity);
      fence.observe(candidate.identity);
      baseline = candidate;
    }
  } catch {
    // The named server may not exist yet. Establish the first baseline only
    // when that exact selector has a live server; -N never creates one.
  }
  return async () => {
    if (!baseline) {
      try {
        const raw = await readServer(selector);
        const candidate = serverBaseline(raw);
        if (candidate && (await readServer(["-S", candidate.identity.path])) === raw) {
          revalidateUnixSocketIdentity(candidate.identity);
          fence.observe(candidate.identity);
          baseline = candidate;
        }
      } catch {
        /* Absence is not replacement evidence. */
      }
      return false;
    }
    const { identity, initial, parent, pid: originalPid, startTime } = baseline;
    let originalAlive = true;
    try {
      revalidateUnixSocketIdentity(identity);
      return false;
    } catch {
      try {
        process.kill(originalPid, 0);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") return false;
        originalAlive = false;
      }
    }
    try {
      const next = captureUnixSocketIdentity(identity.path);
      const nextStat = lstatSync(next.path);
      const nextParent = lstatSync(dirname(next.path));
      if (
        nextStat.uid !== initial.uid ||
        nextParent.dev !== parent.dev ||
        nextParent.ino !== parent.ino
      )
        return false;
      const { stdout } = await execFileAsync(
        authority.executablePath,
        ["-S", next.path, "display-message", "-p", "#{pid}"],
        {
          encoding: "utf8",
          timeout: 1_000,
          killSignal: "SIGKILL",
          maxBuffer: 1024,
          env: { TERM: "xterm-256color" },
        },
      );
      revalidateUnixSocketIdentity(next);
      const nextPid = Number(stdout.trim());
      if (!Number.isSafeInteger(nextPid) || nextPid < 1) return false;
      // SIGUSR1 recreates the listening socket while tmux and all its panes
      // survive. Accept that same server, but never substitute a different
      // server while the original is still alive.
      if (nextPid === originalPid) return originalAlive;
      // Another process can have the number of a server that ended (#1126).
      return (
        !originalAlive || (await tmuxServerProcessReplaced({ pid: String(originalPid), startTime }))
      );
    } catch {
      return false;
    }
  };
}
