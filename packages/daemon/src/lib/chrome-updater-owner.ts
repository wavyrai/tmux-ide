/**
 * Which process runs the chrome updater on a tmux server, and for how long.
 *
 * The updater has two jobs. It sends notifications, writes the event log and
 * captures session ids for every session with {@link ADOPTED_OPTION}: those the
 * app opened or created and those `adopt` took. And it draws, in the last kind
 * only. It runs while either job has a session.
 *
 * It is a tmux session of its own, so it survives an update of tmux-ide and
 * goes on as the old version. One from 2.9.32 or earlier draws pane borders in
 * every session the app opens and saves none it overwrites (#548), so a new
 * version replaces it: when the daemon starts, and on `adopt`.
 *
 * The daemon and several CLIs can do this at the same time. Each step that
 * depends on the state of the server is therefore one tmux command that checks
 * and acts: tmux runs it without letting another client in between.
 */
import { ADOPTED_OPTION, UPDATER_SESSION, updaterSpawnArgv } from "./chrome-front-door.ts";
import { shellEscape } from "./shell.ts";

/** Server option holding the running updater's pid (a lightweight single-owner guard). */
export const UPDATER_PID_OPTION = "@tmux_ide_updater_pid";
/**
 * Server option holding `<pid> <version>` of the updater. With the pid in it, a
 * record left by a killed updater never vouches for a later, older one. Up to
 * 2.9.32 there is no such record.
 */
export const UPDATER_VERSION_OPTION = "@tmux_ide_updater_version";
/**
 * Server option set where the updater stopped because no watched session was
 * left. The next session the app opens starts it again, as it would have been
 * served had the updater kept running idle.
 */
export const UPDATER_IDLE_OPTION = "@tmux_ide_updater_idle";

type RunTmux = (args: string[]) => string | Buffer;

/** `1` per watched session of the server, so empty when there is none. */
const ANY_WATCHED = `#{S:#{${ADOPTED_OPTION}}}`;
const NO_UPDATER_SESSION = `#{==:#{S:#{==:#{session_name},${UPDATER_SESSION}}},#{S:0}}`;

const command = (argv: readonly string[]): string => argv.map(shellEscape).join(" ");
const commands = (...list: string[]): string => list.join(" ; ");
/** One tmux command that runs `body` if `condition` holds, for `target`. */
const when = (condition: string, body: string, target?: string): string[] => [
  "if-shell",
  "-F",
  ...(target ? ["-t", target] : []),
  condition,
  body,
];
const set = (option: string, value: string) => command(["set-option", "-s", option, value]);
const unset = (option: string) => command(["set-option", "-suq", option]);
const FORGET = commands(unset(UPDATER_PID_OPTION), unset(UPDATER_VERSION_OPTION));

/** Start the updater unless its session is there. */
export const startUpdaterArgv = (spawn: readonly string[] = updaterSpawnArgv()): string[] =>
  when(NO_UPDATER_SESSION, command(spawn));

/** For a session the app just opened: see {@link UPDATER_IDLE_OPTION}. */
export const resumeUpdaterArgv = (spawn: readonly string[] = updaterSpawnArgv()): string[] =>
  when(`#{&&:#{${UPDATER_IDLE_OPTION}},${NO_UPDATER_SESSION}}`, command(spawn));

/** Stop the updater unless a session is still watched. */
export const stopUnneededUpdaterArgv = (): string[] =>
  when(
    `#{==:${ANY_WATCHED},}`,
    commands(FORGET, command(["kill-session", "-t", `=${UPDATER_SESSION}`])),
  );

/**
 * What the updater runs in its own pane when no session is watched any more.
 * Not as the last session of the server: that would take the server along,
 * which the daemon and `tmux-ide restore` read as a crash.
 */
export const retireUpdaterArgv = (paneId: string): string[] =>
  when(
    `#{&&:#{==:#{session_name},${UPDATER_SESSION}},#{&&:#{==:${ANY_WATCHED},},#{!=:#{S:x},x}}}`,
    commands(set(UPDATER_IDLE_OPTION, "1"), FORGET, command(["kill-pane", "-t", paneId])),
    paneId,
  );

/** The recorded pid, as text; empty without one. Throws without a server. */
export const readUpdaterRecord = (run: RunTmux): string =>
  run(["show-options", "-sqv", UPDATER_PID_OPTION]).toString().trim();

/**
 * Record this process as the updater, if the record still is `seen`. Of two
 * that start at once, one gets true.
 */
export function claimUpdaterRecord(
  run: RunTmux,
  pid: number,
  version: string,
  seen: string,
): boolean {
  run(
    when(
      `#{==:#{${UPDATER_PID_OPTION}},${seen}}`,
      commands(
        set(UPDATER_VERSION_OPTION, `${pid} ${version}`),
        set(UPDATER_PID_OPTION, String(pid)),
        unset(UPDATER_IDLE_OPTION),
      ),
    ),
  );
  return readUpdaterRecord(run) === String(pid);
}

/** Remove the record of `pid`, and no other. */
export const forgetUpdaterArgv = (pid: number): string[] =>
  when(`#{==:#{${UPDATER_PID_OPTION}},${pid}}`, FORGET);

/**
 * Replace the updater of this tmux server if it runs another version than
 * `version`: with ours while a session is watched, with nothing otherwise. It
 * has to be the process that recorded itself, still running in a pane of the
 * updater session: neither the name nor the pid alone will do.
 */
export function replaceOtherUpdater(
  run: RunTmux,
  version: string,
  spawn: readonly string[] = updaterSpawnArgv(),
): void {
  if (version === "unknown") return;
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
  if (!updater) return;
  const [paneId, pid] = updater as [string, string];
  const running = run(["show-options", "-sqv", UPDATER_VERSION_OPTION]).toString().trim();
  if (running === `${pid} ${version}`) return;
  run(
    when(
      `#{&&:#{==:#{pane_pid},${pid}},#{==:#{${UPDATER_PID_OPTION}},${pid}}}`,
      commands(
        command(["kill-pane", "-t", paneId]),
        FORGET,
        command(["if-shell", "-F", ANY_WATCHED, command(spawn), set(UPDATER_IDLE_OPTION, "1")]),
      ),
      paneId,
    ),
  );
}
