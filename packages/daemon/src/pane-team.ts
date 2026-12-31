import { isAbsolute } from "node:path";
import { changeTmux, readTmux, type TmuxServer } from "@tmux-ide/tmux-bridge";
import { onTmuxHere } from "./lib/tmux-here.ts";
import { manualPaneTeamStamp, PANE_TEAM_OPTION } from "./terminal/attachments/manual-pane-team.ts";

const CALLS = { read: readTmux, change: changeTmux };

/** Explicit membership only. Never launches, stops, or messages an agent. */
export function assignPaneTeam(
  options: {
    paneId: string;
    name: string | null;
    socketPath?: string;
    socketName?: string;
  },
  /** `select` names a server; without it, it is the one around the command. */
  run: (kind: "read" | "change", args: string[], select?: TmuxServer["select"]) => string = (
    kind,
    args,
    select,
  ) => onTmuxHere((server) => CALLS[kind]({ ...server, ...(select && { select }) }, args)),
) {
  if (!/^%\d+$/u.test(options.paneId)) throw new Error("Use an exact pane ID such as %3");
  if (options.socketPath && options.socketName) throw new Error("Choose one tmux socket selector");
  if (options.socketPath && !isAbsolute(options.socketPath))
    throw new Error("Socket path must be absolute");
  if (options.socketName && !/^[a-zA-Z0-9_.-]+$/u.test(options.socketName))
    throw new Error("Invalid socket name");
  const select: TmuxServer["select"] | undefined = options.socketPath
    ? ["-S", options.socketPath]
    : options.socketName
      ? ["-L", options.socketName]
      : undefined;
  const pid = Number(
    run("read", ["display-message", "-p", "-t", options.paneId, "#{pane_pid}"], select).trim(),
  );
  if (!Number.isSafeInteger(pid) || pid < 1) throw new Error("Pane is no longer available");
  const stamp = options.name === null ? null : manualPaneTeamStamp(options.name, pid);
  run(
    "change",
    stamp === null
      ? ["set-option", "-p", "-u", "-t", options.paneId, PANE_TEAM_OPTION]
      : ["set-option", "-p", "-t", options.paneId, PANE_TEAM_OPTION, stamp],
    select,
  );
  return { paneId: options.paneId, team: options.name, source: stamp === null ? null : "manual" };
}
