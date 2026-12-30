import { createNamedSocketFence } from "./tmux-named-socket-fence.ts";
import {
  captureUnixSocketIdentity,
  revalidateUnixSocketIdentity,
} from "./unix-socket-authority.ts";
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
  if (authority.socketSelector.kind === "path") {
    const socket = captureUnixSocketIdentity(authority.socketSelector.path);
    return () => revalidateUnixSocketIdentity(socket);
  }
  const fence = createNamedSocketFence(authority, authority.executablePath, {
    TERM: "xterm-256color",
  });
  return () => {
    const [option, socket] = fence.resolve();
    return option === "-S" ? socket! : "";
  };
}
