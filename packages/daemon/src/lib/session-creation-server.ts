import type { NativeTmuxServerIdentity } from "./tmux-server-generation-runner.ts";
import { tmuxServerProcesses } from "./tmux-server-process.ts";
import {
  createPinnedWorkspaceTmuxRunner,
  type WorkspacePaneTmuxAuthority,
} from "./workspace-pane-creation.ts";

type Run = (args: readonly string[]) => string;

/** A server whose last session closed answers no more, but its process ends a little later. */
const ENDING_WAIT_MS = 1_000;
const ENDING_POLL_MS = 20;

export function serverProcessAlive(pid: string): boolean {
  try {
    process.kill(Number(pid), 0);
    return true;
  } catch (error) {
    // Only "no such process" proves the server is gone.
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

/**
 * Where a new session goes (#1089): the daemon's own tmux server while that
 * lives, else the one that its socket has or that the new session starts.
 *
 * Everything else the daemon does belongs to one server, and stays refused
 * once that is gone. tmux leaves its socket file behind, so a runner pinned to
 * the old server would start a new one and then refuse to go on with it.
 */
export function createSessionCreationServer(
  authority: WorkspacePaneTmuxAuthority,
  options: {
    readonly alive?: (pid: string) => boolean;
    readonly isOther?: (server: NativeTmuxServerIdentity) => Promise<boolean | null>;
    readonly delay?: (milliseconds: number) => Promise<void>;
    readonly fresh?: () => Run;
  } = {},
) {
  const alive = options.alive ?? serverProcessAlive;
  const isOther = options.isOther ?? tmuxServerProcesses.isOther;
  const delay =
    options.delay ??
    ((milliseconds) => new Promise<void>((resolve) => setTimeout(resolve, milliseconds)));
  // A copy: what a runner is pinned to is kept per authority object.
  const fresh = options.fresh ?? (() => createPinnedWorkspaceTmuxRunner({ ...authority }));
  let own: { readonly identity: NativeTmuxServerIdentity; readonly run: Run } | null = null;
  const creationServer = {
    /** The daemon's own server, each time it has another one. */
    use(server: { readonly identity: NativeTmuxServerIdentity; readonly run: Run }): void {
      own = server;
    },
    /**
     * Whether the process of the daemon's own server is gone. Slow, frozen or
     * without its socket file, a server still has its process and its panes.
     */
    ownGone(): boolean {
      return own !== null && !alive(own.identity.pid);
    },
    /** For one creation; every command of it reaches the same server. */
    async runner(): Promise<Run> {
      const server = own;
      if (!server) return fresh();
      if (alive(server.identity.pid)) {
        try {
          server.run(["display-message", "-p", ""]);
          return server.run;
        } catch (error) {
          for (let waited = 0; alive(server.identity.pid); waited += ENDING_POLL_MS) {
            // Its socket file was made again, and the daemon followed it (#1125).
            if (own !== server) return creationServer.runner();
            // It ended, and another process has its number (#1124).
            if (waited === 0 && (await isOther(server.identity)) === true) break;
            // Slow, frozen or refusing, but not gone.
            if (waited >= ENDING_WAIT_MS) throw error;
            await delay(ENDING_POLL_MS);
          }
        }
      }
      // A server at a given path is started by whoever chose that path.
      return authority.socketSelector.kind === "name" ? fresh() : server.run;
    },
  };
  return creationServer;
}
