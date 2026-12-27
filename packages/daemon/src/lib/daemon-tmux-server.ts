import { configureTmuxClientResolver } from "@tmux-ide/tmux-bridge";
import { bindPlainTmux, plainTmuxTarget } from "./runtime-namespace.ts";
import { withBundledTmuxResources } from "./bundled-tmux.ts";
import type { WorkspacePaneTmuxAuthority } from "./workspace-pane-creation.ts";

/**
 * In the daemon a plain `tmux` must never pick a server by itself. From here on
 * such a call fails, until {@link useDaemonTmuxServer} says which one it is.
 */
export function requireDaemonTmuxServer(): void {
  bindPlainTmux("unknown");
  configureTmuxClientResolver(() => {
    plainTmuxTarget();
    throw new Error("unreachable");
  });
}

/** Send every tmux call of this process that names no server to the daemon's own one. */
export function useDaemonTmuxServer(authority: WorkspacePaneTmuxAuthority): void {
  bindPlainTmux(authority.socketSelector);
  configureTmuxClientResolver((source) => {
    const target = plainTmuxTarget(source)!;
    return {
      executable: authority.executablePath,
      environment: withBundledTmuxResources(authority.executablePath, target.environment),
      globalArgs: target.args,
    };
  });
}
