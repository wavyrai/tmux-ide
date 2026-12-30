import { askTmux, changeTmux, readTmux, type TmuxServer } from "@tmux-ide/tmux-bridge";
import { withBundledTmuxResources } from "./bundled-tmux.ts";
import { plainTmuxTarget } from "./runtime-namespace.ts";
import { onSurroundingTmux } from "./tmux-client-execution.ts";

let daemonExecutable = "";

/** For daemon-tmux-server.ts, which loads far more than a command needs. */
export function setDaemonTmuxExecutable(path: string): void {
  daemonExecutable = path;
}

/** The daemon's own server, or null in every other process. Throws before it is known. */
function daemonTmuxServer(): TmuxServer | null {
  const target = plainTmuxTarget();
  if (!target) return null;
  return {
    executable: daemonExecutable,
    environment: withBundledTmuxResources(daemonExecutable, target.environment),
    select: target.args as TmuxServer["select"],
  };
}

/** For code that runs in a command and in the daemon: the daemon's own server, else the one around. */
export function onTmuxHere<T>(run: (server: TmuxServer) => T): T {
  const own = daemonTmuxServer();
  return own ? run(own) : onSurroundingTmux(run);
}

/** `-u`: without it tmux prints a tab as "_" when the locale isn't UTF-8. */
export const readTmuxHere = (args: readonly string[], limitMs?: number): string =>
  onTmuxHere((server) => readTmux(server, ["-u", ...args], { limitMs }));

export const changeTmuxHere = (args: readonly string[]): string =>
  onTmuxHere((server) => changeTmux(server, args));

/**
 * A list, empty only when tmux surely has none (#1244). Throws when nobody can
 * tell: the sessions can still be there, so don't show or treat them as gone.
 */
export function listTmuxHere(args: readonly string[]): string {
  return onTmuxHere((server) => {
    const now = askTmux(server, ["-u", ...args]);
    if (now.answer === "unknown") throw now.error;
    return now.answer === "output" ? now.output : "";
  });
}
