import { askTmuxAsync, type TmuxAnswer } from "@tmux-ide/tmux-bridge";
import { tmuxClientEnvironment } from "./tmux-client-execution.ts";
import type { NativeTmuxServerIdentity } from "./tmux-server-generation-runner.ts";
import {
  captureTmuxServerProofAsync,
  captureUnboundTmuxSelectorProof,
  type TmuxServerProof,
} from "./tmux-server-proof.ts";
import type { WorkspacePaneTmuxAuthority } from "./workspace-pane-creation.ts";

/** Two reads share this. Many commands at once can delay the daemon on a small machine. */
const PROOF_LIMIT_MS = 2_000;
const ASK_LIMIT_MS = 1_000;

/** The daemon's own server now: it can end, and another one can take its place. */
export interface CurrentTmuxServer {
  /** Unknown until the daemon took its first server in. */
  readonly identity: NativeTmuxServerIdentity | undefined;
  readonly runAsync: (args: readonly string[], signal?: AbortSignal) => Promise<string>;
}

/**
 * What a command compares with the tmux that it was started for, before it
 * joins this daemon. Null when the daemon can't say: the command is refused then.
 */
export function createDaemonTmuxServerProof(options: {
  readonly authority: WorkspacePaneTmuxAuthority;
  readonly server: () => CurrentTmuxServer;
  /** Whether the process of the known server is gone for certain. */
  readonly ended: (error: unknown) => Promise<boolean>;
  readonly ask?: () => Promise<TmuxAnswer>;
}): () => Promise<TmuxServerProof | null> {
  const { authority } = options;
  const { executablePath: executable, socketSelector: socket } = authority;
  const ask =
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
        { limitMs: ASK_LIMIT_MS },
      ));
  return async () => {
    // One server for both reads, also when the daemon gets another one meanwhile.
    const server = options.server();
    const deadline = AbortSignal.timeout(PROOF_LIMIT_MS);
    const live = await captureTmuxServerProofAsync((args) => server.runAsync(args, deadline));
    if (live) return live;
    // Nobody else knows of a server that the daemon took in later: its authority
    // stays as it was before the first one, so only the identity counts here.
    if (!server.identity) return captureUnboundTmuxSelectorProof(authority);
    // Its server ended. Until the next one starts, that is as before the first
    // one, but only when both are certain: a frozen server is still there (#1268).
    if (!(await options.ended(null)) || (await ask()).answer !== "no-server") return null;
    // A copy, because the daemon's own object remembers the server that ended.
    return captureUnboundTmuxSelectorProof({ ...authority });
  };
}
