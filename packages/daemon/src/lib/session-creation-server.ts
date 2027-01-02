import { askTmuxAsync, TmuxError, type TmuxAnswer } from "@tmux-ide/tmux-bridge";
import { tmuxClientEnvironment } from "./tmux-client-execution.ts";
import type { NativeTmuxServerIdentity } from "./tmux-server-generation-runner.ts";
import { tmuxServerProcesses } from "./tmux-server-process.ts";
import { sessionTmuxRun, TmuxNotAnsweringError, type SessionTmuxRun } from "./tmux-unanswered.ts";
import {
  createPinnedWorkspaceTmuxAsyncRunner,
  type WorkspacePaneTmuxAuthority,
} from "./workspace-pane-creation.ts";

type Run = SessionTmuxRun;
type AsyncRunner = (args: readonly string[], signal?: AbortSignal) => Promise<string>;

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
    readonly ask?: () => Promise<TmuxAnswer>;
    readonly fresh?: (options: { readonly mayStartServer: boolean }) => AsyncRunner;
    /** Aborted when the daemon stops. */
    readonly signal?: AbortSignal;
  } = {},
) {
  const alive = options.alive ?? serverProcessAlive;
  const isOther = options.isOther ?? tmuxServerProcesses.isOther;
  const delay =
    options.delay ??
    ((milliseconds) => new Promise<void>((resolve) => setTimeout(resolve, milliseconds)));
  // A copy: what a runner is pinned to is kept per authority object.
  const fresh =
    options.fresh ?? ((given) => createPinnedWorkspaceTmuxAsyncRunner({ ...authority }, given));
  const { executablePath: executable, socketSelector: socket } = authority;
  const askSocket =
    options.ask ??
    (() =>
      askTmuxAsync(
        {
          executable,
          environment: tmuxClientEnvironment(process.env, executable),
          select: socket.kind === "path" ? ["-S", socket.path] : ["-L", socket.name],
        },
        ["display-message", "-p", ""],
        undefined,
        { deletedSocket: "certain" },
      ));
  /** Who has the socket can take seconds to find out. A daemon that stops does not wait for it. */
  const ask = (): Promise<TmuxAnswer> => {
    const { signal } = options;
    if (!signal) return askSocket();
    return new Promise((resolve, reject) => {
      const error = new TmuxError("The daemon stops", "TMUX_UNAVAILABLE");
      const stop = () => resolve({ answer: "unknown", error });
      if (signal.aborted) return stop();
      signal.addEventListener("abort", stop, { once: true });
      void askSocket()
        .then(resolve, reject)
        .finally(() => signal.removeEventListener("abort", stop));
    });
  };
  /** What the socket has now. Only a certain "no server" lets the new session start one (#1241). */
  const onSocket = async (): Promise<Run> => {
    const now = await ask();
    if (now.answer === "unknown") throw new TmuxNotAnsweringError(now.error);
    return sessionTmuxRun(fresh({ mayStartServer: now.answer === "no-server" }), options.signal);
  };
  /** Why the daemon's own server didn't answer. Without its file, how to get that back. */
  const whyNot = async (error: unknown): Promise<unknown> => {
    if (!/no such file or directory/iu.test(String((error as Error).message))) return error;
    const now = await ask();
    return now.answer === "unknown" ? now.error : error;
  };
  let own: { readonly identity: NativeTmuxServerIdentity; readonly run: Run } | null = null;
  const creationServer = {
    /** The daemon's own server, each time it has another one. */
    use(server: {
      readonly identity: NativeTmuxServerIdentity;
      readonly runAsync: AsyncRunner;
    }): void {
      own = {
        identity: server.identity,
        run: sessionTmuxRun((args, signal) => server.runAsync(args, signal), options.signal),
      };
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
      if (!server) return onSocket();
      if (alive(server.identity.pid)) {
        try {
          await server.run(["display-message", "-p", ""]);
          return server.run;
        } catch (error) {
          for (let waited = 0; alive(server.identity.pid); waited += ENDING_POLL_MS) {
            // Its socket file was made again, and the daemon followed it (#1125).
            if (own !== server) return creationServer.runner();
            // It ended, and another process has its number (#1124).
            if (waited === 0 && (await isOther(server.identity)) === true) break;
            // Slow, frozen or refusing, but not gone. Or the daemon stops, and waits for nothing.
            if (waited >= ENDING_WAIT_MS || options.signal?.aborted)
              throw new TmuxNotAnsweringError(await whyNot(error));
            await delay(ENDING_POLL_MS);
          }
        }
      }
      // A server at a given path is started by whoever chose that path.
      return socket.kind === "name" ? onSocket() : server.run;
    },
  };
  return creationServer;
}
