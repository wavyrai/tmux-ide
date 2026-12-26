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
import { execFileSync } from "node:child_process";
import {
  ADOPTED_OPTION,
  APP_SESSION_OPTION,
  KEEP_WATCHED_FORMAT,
  SHOWS_CHROME_FORMAT,
  UPDATER_SESSION,
  updaterSpawnArgv,
} from "./chrome-front-door.ts";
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
/** Ending the last session of the server ends the server. */
const NOT_LAST_SESSION = "#{!=:#{S:x},x}";
const NO_UPDATER_SESSION = `#{==:#{S:#{==:#{session_name},${UPDATER_SESSION}}},#{S:0}}`;

/** One tmux command as text, for a body of {@link when}. */
export const command = (argv: readonly string[]): string => argv.map(shellEscape).join(" ");
export const commands = (...list: string[]): string => list.join(" ; ");
/** One tmux command that runs `body` if `condition` holds, for `target`. */
export const when = (condition: string, body: string, target?: string): string[] => [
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

const mark = (target: string, option: string): string =>
  command(["set-option", "-t", target, option, "1"]);

/**
 * Watch a session because the app has it. In a session that is adopted as well,
 * a label tells `unadopt` so; one that is not gets no label.
 */
export const watchForAppArgv = (target: string): string[] =>
  when(
    "1",
    commands(
      mark(target, ADOPTED_OPTION),
      command(when(SHOWS_CHROME_FORMAT, mark(target, APP_SESSION_OPTION), target)),
    ),
    target,
  );

/** The first step of `adopt`: a watched session it never drew in is the app's. */
export const watchForAdoptArgv = (target: string): string[] =>
  when(
    `#{&&:#{${ADOPTED_OPTION}},#{!=:${SHOWS_CHROME_FORMAT},1}}`,
    mark(target, APP_SESSION_OPTION),
    target,
  );

/** The first step of `unadopt`: watch no longer, unless the app has the session. */
export const unwatchForUnadoptArgv = (target: string): string[] =>
  when(
    `#{!=:${KEEP_WATCHED_FORMAT},1}`,
    command(["set-option", "-u", "-t", target, ADOPTED_OPTION]),
    target,
  );

/** For a session the app just opened: see {@link UPDATER_IDLE_OPTION}. */
export const resumeUpdaterArgv = (spawn: readonly string[] = updaterSpawnArgv()): string[] =>
  when(`#{&&:#{${UPDATER_IDLE_OPTION}},${NO_UPDATER_SESSION}}`, command(spawn));

/** Stop the updater unless a session is still watched. */
export const stopUnneededUpdaterArgv = (): string[] =>
  when(
    `#{&&:#{==:${ANY_WATCHED},},${NOT_LAST_SESSION}}`,
    commands(
      set(UPDATER_IDLE_OPTION, "1"),
      FORGET,
      command(["kill-session", "-t", `=${UPDATER_SESSION}`]),
    ),
  );

/**
 * What the updater runs in its own pane when no session is watched any more.
 * Not as the last session of the server: that would take the server along,
 * which the daemon and `tmux-ide restore` read as a crash.
 */
export const retireUpdaterArgv = (paneId: string): string[] =>
  when(
    `#{&&:#{==:#{session_name},${UPDATER_SESSION}},#{&&:#{==:${ANY_WATCHED},},${NOT_LAST_SESSION}}}`,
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

/** Whether process `pid` is `ancestor` or runs under it. */
function runsUnder(pid: string, ancestor: string): boolean {
  if (pid === ancestor) return true;
  const parents = new Map(
    execFileSync("ps", ["-axo", "pid=,ppid="], { encoding: "utf8" })
      .split("\n")
      .map((line) => line.trim().split(/\s+/u) as [string, string]),
  );
  const seen = new Set<string>();
  for (let at = parents.get(pid); at && !seen.has(at); at = parents.get(at)) {
    if (at === ancestor) return true;
    seen.add(at);
  }
  return false;
}

/**
 * The panes of the updater session. `recorded` is set where the recorded pid
 * runs in the pane: neither the name nor the pid alone will do. Releases up to
 * 2.9.32 start it without `exec`, and some shells (tcsh, ksh) then stay its parent.
 */
function updaterPanes(run: RunTmux) {
  return run([
    "list-panes",
    "-a",
    "-F",
    `#{==:#{session_name},${UPDATER_SESSION}} #{pane_id} #{pane_pid} [#{${UPDATER_PID_OPTION}}] #{pane_start_command}`,
  ])
    .toString()
    .split("\n")
    .flatMap((line) => {
      const [, paneId, panePid, pid, start] = /^1 (%\d+) (\d+) \[(\d*)\] ?(.*)$/u.exec(line) ?? [];
      if (!paneId || !panePid) return [];
      const recorded = pid && runsUnder(pid, panePid) ? pid : null;
      return [{ paneId, panePid, recorded, start: start ?? "" }];
    });
}

/**
 * Wait until the process in the updater session has recorded itself. One that
 * still starts cannot be told by its version, and would draw as soon as it is
 * up. Ours, known by its command, needs no wait, and a session of that name
 * without an updater gets no more than `limitMs`.
 */
export function awaitUpdaterRecord(
  run: RunTmux,
  spawn: readonly string[] = updaterSpawnArgv(),
  limitMs = 3_000,
): void {
  const deadline = Date.now() + limitMs;
  const pause = new Int32Array(new SharedArrayBuffer(4));
  while (updaterPanes(run).some((pane) => !pane.recorded && !pane.start.includes(spawn.at(-1)!))) {
    if (Date.now() >= deadline) return;
    Atomics.wait(pause, 0, 0, 50);
  }
}

/**
 * Replace the updater of this tmux server if it runs another version than
 * `version`. Ours takes over its pane, so the session never goes: it can be the
 * last one, and without it the server ends, which the daemon and `tmux-ide
 * restore` read as a crash. With no session watched, ours retires by itself.
 */
export function replaceOtherUpdater(
  run: RunTmux,
  version: string,
  spawn: readonly string[] = updaterSpawnArgv(),
): void {
  if (version === "unknown") return;
  const updater = updaterPanes(run).find((pane) => pane.recorded);
  if (!updater) return;
  const { paneId, recorded } = updater;
  const running = run(["show-options", "-sqv", UPDATER_VERSION_OPTION]).toString().trim();
  if (running === `${recorded} ${version}`) return;
  run(
    when(
      // Another client may have replaced it by now, in this same pane.
      `#{==:#{${UPDATER_PID_OPTION}},${recorded}}`,
      commands(
        command(["respawn-pane", "-k", "-t", paneId, spawn.at(-1)!]),
        FORGET,
        // Until ours has recorded itself.
        set(UPDATER_IDLE_OPTION, "1"),
      ),
      paneId,
    ),
  );
}
