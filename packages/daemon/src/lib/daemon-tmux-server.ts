import { configureTmuxClientResolver, type TmuxServer } from "@tmux-ide/tmux-bridge";
import { bindPlainTmux, plainTmuxTarget } from "./runtime-namespace.ts";
import { withBundledTmuxResources } from "./bundled-tmux.ts";
import { tmuxSelectorSocketPath } from "./tmux-server-registration.ts";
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

let daemonExecutable = "";

/** Send every tmux call of this process that names no server to the daemon's own one. */
export function useDaemonTmuxServer(authority: WorkspacePaneTmuxAuthority): void {
  bindPlainTmux(authority.socketSelector);
  daemonExecutable = authority.executablePath;
  configureTmuxClientResolver((source) => {
    const target = plainTmuxTarget(source)!;
    return {
      executable: authority.executablePath,
      environment: withBundledTmuxResources(authority.executablePath, target.environment),
      globalArgs: target.args,
    };
  });
}

/** The daemon's own server, or null in every other process. Throws before it is known. */
export function daemonTmuxServer(): TmuxServer | null {
  const target = plainTmuxTarget();
  if (!target) return null;
  return {
    executable: daemonExecutable,
    environment: withBundledTmuxResources(daemonExecutable, target.environment),
    select: target.args as TmuxServer["select"],
  };
}

/** For a program the daemon starts: a plain `tmux` in it reaches the daemon's own server. */
export function daemonTmuxSessionEnvironment(): NodeJS.ProcessEnv {
  const target = plainTmuxTarget();
  if (!target) return process.env;
  const [flag, server] = target.args as readonly [string, string];
  const socket = tmuxSelectorSocketPath(
    flag === "-S" ? { kind: "path", path: server } : { kind: "name", name: server },
  );
  return { ...target.environment, TMUX: `${socket},0,0` };
}
