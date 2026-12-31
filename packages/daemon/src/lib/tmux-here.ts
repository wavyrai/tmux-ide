import {
  askTmux,
  askTmuxAsync,
  changeTmux,
  openTmuxAside,
  readTmux,
  type TmuxAnswer,
  TmuxError,
  type TmuxServer,
} from "@tmux-ide/tmux-bridge";
import type { SessionName } from "@tmux-ide/tmux-bridge/session-target";
import { withBundledTmuxResources } from "./bundled-tmux.ts";
import { plainTmuxTarget } from "./runtime-namespace.ts";
import { onSurroundingTmux, surroundingTmuxServer } from "./tmux-client-execution.ts";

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

export const readTmuxHere = (args: readonly string[], limitMs?: number): string =>
  onTmuxHere((server) => readTmux(server, args, { limitMs }));

/**
 * {@link askTmux} without holding up the process: for what the daemon does itself.
 * A server that lost its socket file still runs, so that is no "no server" (#1259).
 */
export const askTmuxHereAsync = async (
  args: readonly string[],
  limitMs?: number,
): Promise<TmuxAnswer> =>
  askTmuxAsync(daemonTmuxServer() ?? surroundingTmuxServer(), args, undefined, {
    limitMs,
    deletedSocket: "certain",
  });

export const changeTmuxHere = (args: readonly string[]): string =>
  onTmuxHere((server) => changeTmux(server, args));

/**
 * Float a popup on the person's tmux client. It runs `command`, and it is an
 * extra: when it can't open, nothing else fails.
 */
export function openPopupHere(width: number, height: number, command: string): void {
  const size = ["-w", String(width), "-h", String(height)];
  try {
    onTmuxHere((server) => openTmuxAside(server, ["display-popup", "-E", ...size, command]));
  } catch {
    // There is no tmux to open it with.
  }
}

/**
 * A list, empty only when tmux surely has none (#1244). Throws when nobody can
 * tell: the sessions can still be there, so don't show or treat them as gone.
 *
 * With `anyTmux` it also works with a tmux from before `-N`, and is empty when
 * none is installed. For a command that prints a list: scripts run those anywhere.
 */
export function listTmuxHere(
  args: readonly string[],
  { anyTmux = false }: { readonly anyTmux?: boolean } = {},
): string {
  const read = (server: TmuxServer, beforeNoStart = false): string => {
    const now = askTmux(server, args, undefined, { beforeNoStart });
    if (now.answer === "unknown") throw now.error;
    return now.answer === "output" ? now.output : "";
  };
  try {
    return onTmuxHere((server) => read(server));
  } catch (error) {
    if (!anyTmux || !(error instanceof TmuxError)) throw error;
    // One that a person chose and that isn't there is a mistake to tell.
    if (error.code === "TMUX_NOT_FOUND" && !process.env.TMUX_IDE_TMUX_BIN) return "";
    if (error.code !== "TMUX_TOO_OLD") throw error;
    try {
      return read(surroundingTmuxServer(), true);
    } catch {
      // It can't talk to this server; that it is too old says why.
      throw error;
    }
  }
}

/** Whether a session has exactly this name. Throws when nobody can tell. */
export const sessionRunsHere = (session: SessionName): boolean =>
  listTmuxHere(["list-sessions", "-F", "#{session_name}"]).split("\n").includes(session);
