import { serverProcessAlive } from "../lib/session-creation-server.ts";
import { tmuxServerProcesses, type TmuxServerProcessIdentity } from "../lib/tmux-server-process.ts";
import { serverNotRunning } from "./discovery.ts";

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
    /** Asked only about a read that failed. */
    async absent(error: unknown): Promise<boolean> {
      const server = options.server?.() ?? null;
      const pid = server?.pid ?? seenPid;
      if (pid === null) return serverNotRunning(error);
      return !alive(pid) || (server !== null && (await isOther(server)) === true);
    },
  };
}
