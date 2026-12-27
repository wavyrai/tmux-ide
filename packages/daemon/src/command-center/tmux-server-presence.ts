import { serverProcessAlive } from "../lib/session-creation-server.ts";
import { serverNotRunning } from "./discovery.ts";

export interface TmuxServerPresenceOptions {
  /** The process of the server that the reads belong to, when it is known already. */
  readonly pid?: string;
  readonly alive?: (pid: string) => boolean;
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
 * socket file was deleted keeps its panes. Before that, tmux's words decide.
 */
export function createTmuxServerPresence(options: TmuxServerPresenceOptions = {}) {
  const alive = options.alive ?? serverProcessAlive;
  let pid = options.pid ?? null;
  return {
    /** `run` for `FLEET_FACTS_TMUX_ARGS`, whose rows name the server's process. */
    observe(run: FleetRead): FleetRead {
      return async (args, signal) => {
        const raw = await run(args, signal);
        const seen = raw?.split("\n", 1)[0]?.split("\t")[2];
        if (seen && /^[1-9][0-9]*$/u.test(seen)) pid = seen;
        return raw;
      };
    },
    absent: (error: unknown): boolean => (pid === null ? serverNotRunning(error) : !alive(pid)),
  };
}
