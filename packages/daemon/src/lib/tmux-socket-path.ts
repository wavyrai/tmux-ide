import { createTmuxSocketFence } from "./tmux-socket-fence.ts";
import type { WorkspacePaneTmuxAuthority } from "./workspace-pane-creation.ts";

/**
 * Where the daemon's server listens, from what the daemon knows: tmux isn't
 * asked, because a frozen one would hold up every client (#1238). Each call
 * checks the file, and throws once another server has its place.
 *
 * With a named socket that no server was seen on yet, tmux is asked, for 1 s
 * at most. The answer is "" when none answers.
 */
export function createTmuxSocketPath(authority: WorkspacePaneTmuxAuthority): () => string {
  const fence = createTmuxSocketFence(authority, authority.executablePath, {
    TERM: "xterm-256color",
  });
  return () => {
    const [option, socket] = fence.resolve();
    return option === "-S" ? socket! : "";
  };
}
