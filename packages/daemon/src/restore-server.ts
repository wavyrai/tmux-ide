/**
 * Starting the server a restore rebuilds into (#1138). A line in the user's
 * tmux config can end every session as soon as it exists, so a restore that
 * kept nothing is done again on a server without that config.
 *
 * Only the two calls of `startForRestore` can start a server.
 */
import { randomUUID } from "node:crypto";
import { configureTmuxClientResolver } from "@tmux-ide/tmux-bridge";
import { withBundledTmuxResources } from "./lib/bundled-tmux.ts";
import { isListableSession } from "./tui/team/sessions.ts";
import { endConfigSessions, startedHere, STARTED_BY } from "./restore-marks.ts";
import {
  changeForRestore,
  readForRestore,
  readFrom,
  restoreStopped,
  serverStarted,
  startForRestore,
  unlessStopped,
} from "./restore-tmux-read.ts";
import type { RestoreOutcome } from "./restore.ts";
import type { FleetSnapshot } from "./tui/chrome/snapshot.ts";

/** A hidden session that keeps the new server running while it is rebuilt. */
export const HOLD_SESSION = "_tmux-ide-upgrade";

/** Without a shell: two words run as they are, whatever default-command says. */
const HOLD = ["new-session", "-d", "-P", "-F", "#{pid}", "-s", HOLD_SESSION, "sleep", "600"];

/**
 * Runs `work` with every call of tmux going to this server, through this tmux.
 * `serverEnded`: the caller ended the server that was there and saw its process go.
 */
export async function onServer<T>(
  executable: string,
  socket: string,
  work: () => Promise<T>,
  { serverEnded = false }: { serverEnded?: boolean } = {},
): Promise<T> {
  const release = configureTmuxClientResolver((environment) => ({
    executable,
    environment: withBundledTmuxResources(executable, environment),
    globalArgs: ["-S", socket],
  }));
  const environment = withBundledTmuxResources(executable, process.env);
  const releaseReads = readFrom({ executable, environment, select: ["-S", socket] }, serverEnded);
  try {
    return await work();
  } finally {
    releaseReads();
    release();
  }
}

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function sessionNames(): string[] {
  return readForRestore(["list-sessions", "-F", "#{session_name}"]).split("\n");
}

/** Whether the server has a session of the user's. Throws when nobody can tell. */
export const hasSessions = () => sessionNames().some((name) => name && isListableSession(name));

/** Reads options and hooks; both are needed for {@link configFaults}. */
export const FAULTS_ARGV = ["show-options", "-g", ";", "show-hooks", "-g"];

/** A hook that runs while sessions are rebuilt, and ends one. */
const KILLING_HOOK =
  /^(session-created|window-linked|after-new-session|after-new-window|after-split-window)(?:\[\d+\])? .*\b(kill-server|kill-session)\b/u;

/** PURE: settings that end restored sessions, from {@link FAULTS_ARGV}'s output. */
export function configFaults(output: string): string[] {
  return output.split("\n").flatMap((line) => {
    // keep-last spares a session on its own, and the last one of a group.
    const unattached = /^destroy-unattached (on|keep-group)$/u.exec(line);
    if (unattached) return [`destroy-unattached is ${unattached[1]}`];
    const [, name, command] = KILLING_HOOK.exec(line) ?? [];
    return command ? [`the hook ${name} runs ${command}`] : [];
  });
}

/** Loads the user's config without a session and names what is wrong with it. */
function faultsOfNewServer(): string[] {
  let output: string;
  try {
    const pid = ["display-message", "-p", "#{pid}"];
    output = startForRestore(["start-server", ";", ...FAULTS_ARGV, ";", ...pid]);
  } catch (error) {
    unlessStopped(error);
    // Before 3.2, tmux can't say the pid without a session, but the rest is there.
    output = String(((error as Error).cause as { stdout?: unknown } | undefined)?.stdout ?? "");
  }
  serverStarted(Number(output.trimEnd().split("\n").at(-1)));
  const command = /^default-command (?!''$|""$)(.+)$/mu.exec(output)?.[1];
  const faults = configFaults(output);
  return faults.length || !command ? faults : [`its default-command is ${command}`];
}

/** Ends a server that has only tmux-ide's own hidden sessions, so a new one can start. */
async function endEmptyServer(): Promise<void> {
  for (let tries = 0; tries < 20; tries += 1) {
    const names = sessionNames().filter(Boolean);
    if (names.some((name) => !name.startsWith("_tmux-ide"))) return;
    try {
      // Refused when none runs; that is what this waits for.
      changeForRestore(["kill-server"]);
    } catch (error) {
      unlessStopped(error);
      return;
    }
    await pause(100);
  }
}

/** Once there are sessions; also the one that a killed restore left. */
export function endHoldSession(): void {
  try {
    changeForRestore(["kill-session", "-t", `=${HOLD_SESSION}`]);
  } catch (error) {
    unlessStopped(error);
    // Never started, or already gone.
  }
}

/**
 * Starts the server with the hidden session. The user's config is loaded before
 * that, and the sessions it starts under a saved name end here (#1138).
 */
function startServer(snapshot: FleetSnapshot, userConfig: boolean): void {
  const nonce = randomUUID();
  try {
    // Explicitly, so a binary that can't start one throws here instead of
    // failing each session one by one.
    const pid = startForRestore([...(userConfig ? [] : ["-f", "/dev/null"]), ...HOLD], {
      [STARTED_BY]: nonce,
    });
    serverStarted(Number(pid));
  } catch (error) {
    unlessStopped(error);
    // A restore that was killed left its hidden session.
    if (!sessionNames().includes(HOLD_SESSION)) throw error;
    serverStarted(Number(readForRestore(["display-message", "-p", "#{pid}"])));
  }
  if (startedHere(nonce)) endConfigSessions(snapshot);
}

/** Starts a server, runs `restore` on it, and waits for sessions that end at once. */
export async function restoreOnServer(
  snapshot: FleetSnapshot,
  restore: () => Promise<RestoreOutcome>,
  { userConfig }: { userConfig: boolean },
): Promise<RestoreOutcome> {
  if (!userConfig) await endEmptyServer();
  const done = async () => {
    endHoldSession();
    await pause(1_000);
  };
  let outcome: RestoreOutcome;
  try {
    startServer(snapshot, userConfig);
    outcome = await restore();
  } catch (error) {
    // Else the hidden session ends by itself, after its 10 minutes.
    if (!restoreStopped(error)) await done();
    throw error;
  }
  await done();
  return outcome;
}

/** What to tell when the sessions came back without the user's config. */
function configNote(faults: readonly string[]): string {
  const why = faults.length ? `: ${faults.join("; ")}` : "";
  return `Your tmux config is not loaded, because with it the new server kept none of your sessions${why}. Correct it before you load it again with \`tmux source-file\`.`;
}

export interface WithoutConfig {
  outcome: RestoreOutcome;
  note: string | null;
}

/**
 * Restores on a server without the user's config, after one with it kept
 * nothing. The note says so, and why; it is null when this kept nothing either.
 */
export async function restoreWithoutConfig(
  snapshot: FleetSnapshot,
  restore: () => Promise<RestoreOutcome>,
): Promise<WithoutConfig> {
  const faults = faultsOfNewServer();
  const outcome = await restoreOnServer(snapshot, restore, { userConfig: false });
  return { outcome, note: hasSessions() ? configNote(faults) : null };
}
