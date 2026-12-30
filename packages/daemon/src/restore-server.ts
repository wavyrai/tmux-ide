/**
 * Starting the server a restore rebuilds into (#1138). A line in the user's
 * tmux config can end every session as soon as it exists, so a restore that
 * kept nothing is done again on a server without that config.
 *
 * Every call goes through `runTmux`: the caller chooses the server.
 */
import { randomUUID } from "node:crypto";
import { configureTmuxClientResolver, runTmux } from "@tmux-ide/tmux-bridge";
import { withBundledTmuxResources } from "./lib/bundled-tmux.ts";
import { isListableSession } from "./tui/team/sessions.ts";
import { endConfigSessions, startedHere, STARTED_BY } from "./restore-marks.ts";
import { readForRestore, readFrom, serverStarted, TMUX_ANSWER_MS } from "./restore-tmux-read.ts";
import type { RestoreOutcome } from "./restore.ts";
import type { FleetSnapshot } from "./tui/chrome/snapshot.ts";

/** A hidden session that keeps the new server running while it is rebuilt. */
export const HOLD_SESSION = "_tmux-ide-upgrade";

/** Without a shell: two words run as they are, whatever default-command says. */
const HOLD = ["new-session", "-d", "-s", HOLD_SESSION, "sleep", "600"];

/**
 * Runs `work` with every `runTmux` going to this server, through this tmux.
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

/**
 * Runs commands that can start a server, and remembers its process. tmux says
 * the pid first: the commands after it, or the user's config, can end it.
 */
function startWith(options: string[], commands: string[], environment = process.env): string {
  const pid = ["start-server", ";", "display-message", "-p", "#{pid}", ";"];
  const remember = (output: string) => {
    const [first = "", ...rest] = output.split("\n");
    serverStarted(Number(first));
    return rest.join("\n");
  };
  try {
    return remember(runTmux([...options, ...pid, ...commands], { env: environment }).toString());
  } catch (error) {
    const { stdout } = ((error as Error).cause ?? {}) as { stdout?: unknown };
    remember(String(stdout ?? ""));
    throw error;
  }
}

/** Loads the user's config without a session and names what is wrong with it. */
function faultsOfNewServer(): string[] {
  try {
    const output = startWith([], FAULTS_ARGV);
    const command = /^default-command (?!''$|""$)(.+)$/mu.exec(output)?.[1];
    const faults = configFaults(output);
    return faults.length || !command ? faults : [`its default-command is ${command}`];
  } catch {
    return [];
  }
}

/** Ends a server that has only tmux-ide's own hidden sessions, so a new one can start. */
async function endEmptyServer(): Promise<void> {
  for (let tries = 0; tries < 20; tries += 1) {
    const names = sessionNames().filter(Boolean);
    if (names.some((name) => !name.startsWith("_tmux-ide"))) return;
    try {
      // Refused when none runs; that is what this waits for.
      runTmux(["kill-server"]);
    } catch {
      return;
    }
    await pause(100);
  }
}

/** Once there are sessions; also the one that a killed restore left. */
export function endHoldSession(): void {
  try {
    runTmux(["kill-session", "-t", `=${HOLD_SESSION}`], { timeout: TMUX_ANSWER_MS });
  } catch {
    // Never started, already gone, or tmux doesn't answer.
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
    startWith(userConfig ? [] : ["-f", "/dev/null"], HOLD, {
      ...process.env,
      [STARTED_BY]: nonce,
    });
  } catch (error) {
    // A restore that was killed left its hidden session.
    if (!sessionNames().includes(HOLD_SESSION)) throw error;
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
  try {
    startServer(snapshot, userConfig);
    return await restore();
  } finally {
    endHoldSession();
    await pause(1_000);
  }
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
