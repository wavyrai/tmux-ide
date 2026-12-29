import { serverProcessAlive } from "./session-creation-server.ts";
import { tmuxServerProcesses, type TmuxServerProcessIdentity } from "./tmux-server-process.ts";

/**
 * Whether a failed tmux client says its server is not running. tmux prints
 * "no server running" for a refused connection and names ENOENT for a missing
 * socket; a socket path that is gone before the client starts fails in `lstat`.
 */
export function serverNotRunning(error: unknown): boolean {
  type Failure = {
    stderr?: unknown;
    message?: unknown;
    code?: unknown;
    syscall?: unknown;
    cause?: unknown;
  };
  // The tmux runners wrap the child-process failure as the `cause` of a TmuxError.
  for (const failure of [error as Failure | null, (error as Failure | null)?.cause as Failure]) {
    if (!failure) continue;
    if (failure.code === "ENOENT" && failure.syscall === "lstat") return true;
    if (
      /^(?:no server running on |error connecting to .* \(No such file or directory\)$)/mu.test(
        // An asynchronous client has what tmux printed only in the message.
        String(failure.stderr ?? failure.message ?? ""),
      )
    )
      return true;
  }
  return false;
}

export interface TmuxServerPresenceOptions {
  /** The server that the reads go to now, once it is known. It can change. */
  readonly server?: () => TmuxServerProcessIdentity | null | undefined;
  readonly alive?: (pid: string) => boolean;
  readonly isOther?: (server: TmuxServerProcessIdentity) => Promise<boolean | null>;
}

type FleetRead = (
  args: readonly string[],
  signal?: AbortSignal,
) => string | null | Promise<string | null>;

/**
 * Tells "no tmux server" from "the read failed" (#1085). Only the first means
 * that there are no sessions; after the second they may all still run.
 *
 * Once the server is known, it is gone when its process is: a frozen server
 * can refuse connections with the words of a missing one, and a server whose
 * socket file was deleted keeps its panes. A number that another process got
 * meanwhile does not keep it (#1124). Before that, tmux's words decide.
 */
export function createTmuxServerPresence(options: TmuxServerPresenceOptions = {}) {
  const alive = options.alive ?? serverProcessAlive;
  const isOther = options.isOther ?? tmuxServerProcesses.isOther;
  let seenPid: string | null = null;
  let ended: string | null = null;
  return {
    /** `run` for `FLEET_FACTS_TMUX_ARGS`, whose rows name the server's process. */
    observe(run: FleetRead): FleetRead {
      return async (args, signal) => {
        const raw = await run(args, signal);
        const seen = raw?.split("\n", 1)[0]?.split("\t")[2];
        if (seen && /^[1-9][0-9]*$/u.test(seen)) seenPid = seen;
        return raw;
      };
    },
    /**
     * Whether the server is known and has its process, for a caller that can't
     * wait. That another process has its number shows from the next call on.
     */
    running(): boolean {
      const server = options.server?.() ?? null;
      if (server === null) return false;
      const key = `${server.pid}:${server.startTime}`;
      if (key === ended || !alive(server.pid)) return false;
      void isOther(server).then((other) => {
        if (other === true) ended = key;
      });
      return true;
    },
    /** Asked only about a read that failed. */
    async absent(error: unknown): Promise<boolean> {
      const server = options.server?.() ?? null;
      const pid = server?.pid ?? seenPid;
      if (pid === null) return serverNotRunning(error);
      return !alive(pid) || (server !== null && (await isOther(server)) === true);
    },
  };
}
