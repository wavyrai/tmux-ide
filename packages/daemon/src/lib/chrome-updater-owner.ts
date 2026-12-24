/**
 * Which process runs the chrome updater on a tmux server, and which version.
 *
 * The updater is a tmux session of its own, so it survives an update of
 * tmux-ide and goes on as the old version. One from 2.9.32 or earlier draws
 * pane borders in every session the app opens and saves none it overwrites
 * (#548), so a new version replaces it: when the daemon starts, and on `adopt`.
 */
import {
  ADOPTED_OPTION,
  SHOWS_CHROME_FORMAT,
  UPDATER_SESSION,
  updaterSpawnArgv,
} from "./chrome-front-door.ts";

/** Server option holding the running updater's pid (a lightweight single-owner guard). */
export const UPDATER_PID_OPTION = "@tmux_ide_updater_pid";
/**
 * Server option holding `<pid> <version>` of the updater. With the pid in it, a
 * record left by a killed updater never vouches for a later, older one. Up to
 * 2.9.32 there is no such record.
 */
export const UPDATER_VERSION_OPTION = "@tmux_ide_updater_version";

type RunTmux = (args: string[]) => string | Buffer;

/** Record this process as the updater: its version first, see {@link stopOtherUpdater}. */
export function recordUpdater(run: RunTmux, pid: number, version: string): void {
  run(["set-option", "-s", UPDATER_VERSION_OPTION, `${pid} ${version}`]);
  run(["set-option", "-s", UPDATER_PID_OPTION, String(pid)]);
}

export function forgetUpdater(run: RunTmux): void {
  for (const option of [UPDATER_PID_OPTION, UPDATER_VERSION_OPTION])
    run(["set-option", "-suq", option]);
}

/**
 * Stop the updater of this tmux server if it runs another version than
 * `version`. It has to be the process that recorded itself, still running in a
 * pane of the updater session: neither the name nor the pid alone will do.
 */
export function stopOtherUpdater(run: RunTmux, version: string): boolean {
  if (version === "unknown") return false;
  const panes = run([
    "list-panes",
    "-a",
    "-F",
    `#{pane_id} #{pane_pid} #{${UPDATER_PID_OPTION}} #{session_name}`,
  ])
    .toString()
    .split("\n")
    .map((line) => line.split(" "));
  const updater = panes.find(
    ([, pid, recorded, ...session]) =>
      pid && pid === recorded && session.join(" ") === UPDATER_SESSION,
  );
  if (!updater) return false;
  const [paneId, pid] = updater as [string, string];
  const running = run(["show-options", "-sqv", UPDATER_VERSION_OPTION]).toString().trim();
  if (running === `${pid} ${version}`) return false;
  run(["kill-pane", "-t", paneId]);
  // The next updater refuses to start beside a recorded one that still exits.
  forgetUpdater(run);
  return true;
}

/**
 * For a daemon that starts: replace an updater of another version. Ours starts
 * only where a session has the chrome of `adopt`. Never throws.
 */
export function replaceOtherUpdater(run: RunTmux, version: string): void {
  try {
    if (!stopOtherUpdater(run, version)) return;
    const adopted = run([
      "list-sessions",
      "-F",
      `#{&&:#{${ADOPTED_OPTION}},${SHOWS_CHROME_FORMAT}}`,
    ]);
    if (adopted.toString().split("\n").includes("1")) run(updaterSpawnArgv());
  } catch {
    // No server, or it went away: nothing to replace.
  }
}
