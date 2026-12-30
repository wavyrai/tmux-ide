import { askTmuxAsync } from "@tmux-ide/tmux-bridge";
import { exactTarget } from "@tmux-ide/tmux-bridge/session-target";
import { isConfirmedMissingTmuxTarget } from "./daemon-session-monitor.ts";
import { DaemonStartupError } from "./errors.ts";
import { tmuxClientEnvironment } from "./tmux-client-execution.ts";
import type { NativeTmuxServerIdentity } from "./tmux-server-generation-runner.ts";
import { captureTmuxServerProof, type TmuxServerProof } from "./tmux-server-proof.ts";
import { requireSupportedTmuxVersion } from "./tmux-version.ts";
import type { WorkspacePaneTmuxAuthority } from "./workspace-pane-creation.ts";

/** How long the start waits for tmux in all, when that doesn't answer (#1257). */
export const TMUX_AT_START_LIMIT_MS = 1_000;

export interface TmuxAtStart {
  readonly proof: TmuxServerProof;
  readonly identity: NativeTmuxServerIdentity;
}

/**
 * The server that the daemon starts with, or null: none is there, or it doesn't
 * answer. The daemon needs neither to listen. Its check of the server list
 * takes the server in later, so this doesn't say which of the two it is, and
 * nobody may read "no server" from it.
 */
export async function readTmuxAtStart(
  run: (args: readonly string[]) => string,
  runAsync: (args: readonly string[], signal: AbortSignal) => Promise<string>,
): Promise<TmuxAtStart | null> {
  let version: string;
  let parts: string[];
  let proof: TmuxServerProof | null;
  try {
    await runAsync(["display-message", "-p", ""], AbortSignal.timeout(TMUX_AT_START_LIMIT_MS));
    proof = captureTmuxServerProof(run);
    if (!proof) return null;
    version = run(["display-message", "-p", "#{version}"]);
    parts = run(["display-message", "-p", "#{pid}\t#{start_time}"]).split("\t");
  } catch {
    return null;
  }
  requireSupportedTmuxVersion(version);
  return { proof, identity: { pid: parts[0]!, startTime: parts[1]! } };
}

/** Ends the start of a daemon for one session only when tmux is certain that it isn't there. */
export async function assertSessionAtStart(
  sessionName: string,
  authority: WorkspacePaneTmuxAuthority,
  run: ((args: readonly string[]) => string) | null,
): Promise<void> {
  const missing = (cause?: unknown) =>
    new DaemonStartupError(
      `tmux session "${sessionName}" does not exist`,
      "tmux_session_missing",
      cause instanceof Error ? { cause } : undefined,
    );
  if (run) {
    try {
      run(["has-session", "-t", exactTarget((args) => run(args), sessionName)]);
    } catch (error) {
      if (isConfirmedMissingTmuxTarget(error)) throw missing(error);
    }
    return;
  }
  const { executablePath: executable, socketSelector: socket } = authority;
  const { answer } = await askTmuxAsync(
    {
      executable,
      environment: tmuxClientEnvironment(process.env, executable),
      select: socket.kind === "path" ? ["-S", socket.path] : ["-L", socket.name],
    },
    ["display-message", "-p", ""],
    undefined,
    { limitMs: TMUX_AT_START_LIMIT_MS },
  );
  if (answer === "no-server") throw missing();
}
