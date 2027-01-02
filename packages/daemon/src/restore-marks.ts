/**
 * Which sessions on a server a restore made, and whether it finished them
 * (#1138). A name and a count of panes can't tell: a line in the user's tmux
 * config can start a session under a saved name, and a restore that was killed
 * leaves sessions half built.
 *
 * So a restore marks each session it makes, in the same tmux command that makes
 * it, and marks it again when it is complete. It ends a session only when that
 * session is its own unfinished work, or came from the config of the server it
 * started itself, and nobody has used it since. It never ends one in which it
 * typed a command: that would run a second time.
 *
 * Every call goes to the server that the restore works on.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { tmuxTextArgument } from "@tmux-ide/tmux-bridge";
import { sessionTarget } from "./lib/chrome-front-door.ts";
import { IdeError } from "./lib/errors.ts";
import { workInStat } from "./lib/process-work.ts";
import { changeForRestore, readForRestore, unlessStopped } from "./restore-tmux-read.ts";
import { processTicket, ticketRuns } from "./tmux-upgrade/lock.ts";
import type { FleetSnapshot } from "./tui/chrome/snapshot.ts";

/**
 * On a session, after `<snapshot>:`, first the ticket of the process that builds
 * it. Once that types commands, `started-` and the ticket. At the end `done`, or
 * with a problem `partial`; `kept` when commands were typed in it as well. One that
 * joins the finished windows of its group starts with `joined-`, how those ended,
 * and the ticket: commands were typed in there, whatever becomes of the others.
 */
export const SESSION_MARK = "@tmux_ide_restore";
/** In the environment of the client that starts the server; tmux copies it to the server. */
export const STARTED_BY = "TMUX_IDE_RESTORE_START";

/** One word for this snapshot: the same file gives the same one. */
export const snapshotToken = (snapshot: FleetSnapshot) =>
  createHash("sha256").update(JSON.stringify(snapshot)).digest("hex").slice(0, 16);

const STARTED = "started-";
const JOINED = /^joined-(done|kept)-/u;

let own = "";
const ownTicket = () => (own ||= processTicket(process.pid));

/**
 * `create` (a `new-session`), which marks the session in the same command: a
 * kill in between would leave one that nobody can tell from another's. A name
 * that `=name:` can't address, as tmux 3.8 allows, gets no mark until the end.
 */
export function createMarked(
  create: string[],
  name: string,
  token: string,
  first: "" | JoinedMark = "",
): string[] {
  if (/[:.]|^[$@%=]/u.test(name)) return create;
  const mark = `${token}:${first && `${first}-`}${ownTicket()}`;
  return [...create, ";", "set-option", "-t", `=${name}:`, SESSION_MARK, mark];
}

/** What a session keeps once nothing more is done to it. */
export type FinalMark = "partial" | "kept" | "done";
/** Of a session that joined windows which are finished, until it is itself. */
export type JoinedMark = "joined-done" | "joined-kept";

/** Marks a session before the first command in it, and once nothing more is done to it. */
export function markSession(
  name: string,
  token: string,
  state: "started" | JoinedMark | FinalMark,
): void {
  try {
    const now =
      state === "started" || state === "joined-done" || state === "joined-kept"
        ? `${state}-${ownTicket()}`
        : state;
    const mark = [SESSION_MARK, `${token}:${now}`];
    changeForRestore(["set-option", "-t", sessionTarget(readForRestore, name), ...mark]);
  } catch (error) {
    unlessStopped(error);
    // It ended already; a comparison with the snapshot shows that.
  }
}

/** What a session under a saved name is. */
export type SavedSession =
  /** This snapshot's, complete. */
  | "restored"
  /** This snapshot's, left half built. No command was typed in it. */
  | "unfinished"
  /** This snapshot's, with all its windows; restore stopped while it typed the commands. */
  | "started"
  /** This snapshot's, in a group whose windows are finished; its own last steps are left. */
  | "joined"
  /** This snapshot's, finished with a problem. */
  | "partial"
  /** The same, and commands were typed in it. */
  | "kept"
  /** The one the snapshot was taken of: its server never ended. */
  | "original"
  /** Made by something else after the snapshot: the config, a plugin, a person. */
  | "other";

interface Live {
  id: string;
  name: string;
  mark: string;
  state: SavedSession;
}

/** Nobody attached to it, now or before. */
const NEVER_ATTACHED = "#{&&:#{==:#{session_attached},0},#{?session_last_attached,0,1}}";

/** For a change whose failure means that its session or server ended meanwhile. */
function changeIfThere(args: string[]): void {
  try {
    changeForRestore(args);
  } catch (error) {
    unlessStopped(error);
  }
}

const lines = (args: string[]): string[] => readForRestore(args).split("\n").filter(Boolean);

function stateOf(mark: string): SavedSession {
  if (mark === "done") return "restored";
  if (mark === "partial" || mark === "kept") return mark;
  if (JOINED.test(mark)) return "joined";
  return mark.startsWith(STARTED) ? "started" : "unfinished";
}

/** How the windows ended that a session joined. */
export const joinedWindows = ({ mark }: { mark: string }): "done" | "kept" =>
  mark.includes(":joined-kept-") ? "kept" : "done";

/** The live sessions that have a name of the snapshot. */
export function savedSessions(snapshot: FleetSnapshot): Map<string, Live> {
  const token = snapshotToken(snapshot);
  const saved = new Set(snapshot.sessions.map(({ name }) => name));
  const taken = Date.parse(snapshot.savedAt);
  const listing = lines([
    "list-sessions",
    "-F",
    `#{session_id}\t#{start_time}\t#{session_created}\t#{${SESSION_MARK}}\t#{session_name}`,
  ]);
  return new Map(
    listing.flatMap((line) => {
      const [id = "", started = "", created = "", mark = "", name = ""] = line.split("\t");
      if (!saved.has(name)) return [];
      const state: SavedSession = mark.startsWith(`${token}:`)
        ? stateOf(mark.slice(token.length + 1))
        : // On the server the snapshot was taken of. tmux gives whole seconds: when the
          // server started in that very one, it counts as another, which is reported.
          (Number(started) + 1) * 1000 <= taken && Number(created) * 1000 <= taken
          ? "original"
          : "other";
      return [[name, { id, name, mark, state }] as const];
    }),
  );
}

/** After a start with `nonce` in its environment: whether that start made this server. */
export function startedHere(nonce: string): boolean {
  if (lines(["show-environment", "-g", STARTED_BY])[0] !== `${STARTED_BY}=${nonce}`) return false;
  changeIfThere(["set-environment", "-gu", STARTED_BY]);
  return true;
}

const SHELL = /^(zsh|bash|sh|fish|dash|ksh|tcsh|csh|nu)$/u;

/**
 * PURE: whether process `pid` is a shell that waits at its prompt, from
 * `ps -o pid=,ppid=,stat=,command=` lines: a shell with only options, no script
 * and no `-c`, asleep, without a child. What can't be read counts as busy.
 */
export function waitsAtPrompt(table: readonly string[], pid: string, defaultShell = ""): boolean {
  const rows = table.map((line) => /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.+)$/u.exec(line));
  if (rows.some((row) => row?.[2] === pid)) return false;
  const [, , , state = "", command = ""] = rows.find((row) => row?.[1] === pid) ?? [];
  const [program = "", ...options] = command.trim().split(/\s+/u);
  const name = basename(program).replace(/^-/u, "");
  return (
    /^[SI]/u.test(state) &&
    (SHELL.test(name) || (name !== "" && name === defaultShell)) &&
    options.every((word) => /^--[a-z][a-z-]*$/u.test(word) || /^-[abd-z]+$/u.test(word))
  );
}

/**
 * What these processes did so far. A shell at its prompt does nothing, so this
 * stays the same. macOS counts their CPU time in hundredths of a second; for
 * Linux see {@link workInStat}.
 */
export function workDone(pids: readonly string[]): string {
  if (process.platform !== "linux")
    return execFileSync("/bin/ps", ["-o", "pid=,time=", "-p", pids.join(",")], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 5_000,
    });
  return pids
    .map((pid) => `${pid} ${workInStat(readFileSync(`/proc/${pid}/stat`, "utf8"))}`)
    .join("\n");
}

/**
 * The {@link workDone} of a session in which every pane is as a restore makes it:
 * opened without a command, and with nothing running in its shell. Else null. A
 * restore types commands only after the last window of a session is there.
 */
function workWhenIdle(id: string): string | null {
  const panes = lines([
    ...["list-panes", "-s", "-t", `${id}:`],
    ...["-F", "#{pane_pid}\t#{pane_start_command}"],
  ]);
  // Read after the panes, so a program in a new pane can't be missed for a shell.
  const table = processTable();
  const shell = basename(lines(["show-options", "-gv", "default-shell"])[0] ?? "");
  return workOfIdle(panes, table, shell);
}

/** {@link workWhenIdle} of `panes`, each `<pid>\t<start command>`; work that can't be read is null. */
export function workOfIdle(
  panes: readonly string[],
  table: readonly string[],
  shell: string,
  work: (pids: readonly string[]) => string = workDone,
): string | null {
  const idle =
    panes.length > 0 &&
    panes.every((pane) => {
      const [pid = "", ...start] = pane.split("\t");
      return start.join("") === "" && waitsAtPrompt(table, pid, shell);
    });
  if (!idle) return null;
  try {
    return work(panes.map((pane) => pane.split("\t")[0]!));
  } catch {
    return null;
  }
}

function processTable(): string[] {
  try {
    return execFileSync("/bin/ps", ["-axww", "-o", "pid=,ppid=,stat=,command="], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      maxBuffer: 64 * 1024 * 1024,
      timeout: 5_000,
    }).split("\n");
  } catch {
    return [];
  }
}

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Looks in a row that must find nothing, and the same work done. */
const IDLE_LOOKS = 10;

/**
 * Whether `look` gives the same work {@link IDLE_LOOKS} times in a row. Idle looks
 * alone don't tell: between two rounds of a loop the shell has no child and sleeps,
 * and on a busy machine each look can fall there. A new shell runs the programs of
 * its rc files first, so this waits for it.
 */
export async function staysIdle(
  look: () => string | null,
  wait: () => Promise<void> = () => pause(100),
): Promise<boolean> {
  let idle = 0;
  let before: string | null = null;
  for (let looks = 0; looks < 30 + IDLE_LOOKS; looks += 1) {
    const work = look();
    idle = work === null ? 0 : work === before ? idle + 1 : 1;
    before = work;
    if (idle === IDLE_LOOKS) return true;
    await wait();
  }
  return false;
}

/** Ends a session if it still has this mark and nobody attached to it; tmux checks both. */
function endUntouched({ id, mark }: Live): void {
  const same = `#{&&:#{==:#{${SESSION_MARK}},${mark}},${NEVER_ATTACHED}}`;
  changeIfThere(["if-shell", "-F", "-t", `${id}:`, same, `kill-session -t '${id}'`]);
}

export const wasAttached = (id: string) =>
  lines(["display-message", "-p", "-t", `${id}:`, NEVER_ATTACHED])[0] !== "1";

/**
 * Ends the sessions that the user's tmux config started under a saved name, so
 * that the saved ones can come back. Only right after {@link startedHere}: later,
 * nobody can tell what was done in them. A session made by a command, also one
 * that a plugin runs, has the variables of `update-environment` in its own
 * environment; one made by a line of the config has none.
 */
export function endConfigSessions(snapshot: FleetSnapshot): void {
  const fromClient = lines(["show-options", "-gv", "update-environment"]).filter((name) =>
    /^\w+$/u.test(name),
  );
  if (!fromClient.length) return;
  for (const session of savedSessions(snapshot).values()) {
    if (session.state !== "other") continue;
    const variables = lines(["show-environment", "-t", `${session.id}:`]).map((line) =>
      line.replace(/^-/u, "").replace(/=.*$/su, ""),
    );
    if (!variables.some((name) => fromClient.includes(name))) endUntouched(session);
  }
}

/**
 * Ends what a killed or stopped restore of this snapshot left half built, so that
 * it can be built again. Gives the names; with `dryRun` it only finds them. With
 * `finish` also the sessions that are complete but for a problem.
 *
 * The sessions of a group show the same windows, whichever of them got those
 * first. So when one of them is complete, only the others go and the windows stay,
 * with the commands that were typed there; else the group goes as one. One that
 * joined finished windows never goes: it may be the last that has them.
 */
export async function endUnfinished(
  snapshot: FleetSnapshot,
  { finish, dryRun }: { finish: boolean; dryRun: boolean },
): Promise<string[]> {
  const live = savedSessions(snapshot);
  const token = snapshotToken(snapshot);
  const units = new Map<string, Live[]>();
  for (const { name, group } of snapshot.sessions) {
    const session = live.get(name);
    if (!session) continue;
    const key = group === undefined ? `session ${name}` : `group ${group}`;
    units.set(key, [...(units.get(key) ?? []), session]);
  }
  const again = ({ state }: Live) => state === "unfinished" || (finish && state === "partial");
  const runs = ({ mark, state }: Live) => {
    if (state !== "unfinished" && state !== "started" && state !== "joined") return null;
    const ticket = mark
      .slice(token.length + 1)
      .replace(STARTED, "")
      .replace(JOINED, "");
    return ticket !== ownTicket() && ticketRuns(ticket) ? Number.parseInt(ticket, 10) : null;
  };
  if (!dryRun)
    for (const session of live.values()) {
      const pid = runs(session);
      if (pid === null) continue;
      throw new IdeError(
        `Process ${pid} is still rebuilding ${session.name}. Run this again when it has finished.`,
        { code: "RESTORE_RUNNING", exitCode: 1 },
      );
    }
  const ended: string[] = [];
  for (const unit of units.values()) {
    if (!unit.some(again)) continue;
    // Its own work only: sessions of this restore that nobody opened.
    if (unit.some((one) => one.state === "other" || one.state === "original" || runs(one) !== null))
      continue;
    const goes = unit.filter(again);
    const alone = goes.length < unit.length;
    if (goes.some(({ id }) => wasAttached(id))) continue;
    // Windows that go with them: only when nothing runs in there.
    let idle = true;
    if (!alone) for (const { id } of goes) idle &&= await staysIdle(() => workWhenIdle(id));
    if (!idle) continue;
    if (!dryRun) for (const session of goes) endUntouched(session);
    ended.push(...goes.map(({ name }) => name));
  }
  return ended;
}

export const quoted = (text: string) =>
  /^[\w@%+:,./-]+$/u.test(text) ? text : `'${text.replaceAll("'", "'\\''")}'`;

/** The line that rebuilds the sessions by hand, from this snapshot and on this server. */
export const retryCommand = (
  snapshotPath: string | undefined,
  socketPath: string,
  resumeAgents: boolean,
) =>
  [
    "tmux-ide restore",
    ...(snapshotPath ? [`--from ${quoted(snapshotPath)}`] : []),
    `--socket-path ${quoted(socketPath)}`,
    ...(resumeAgents ? ["--resume-agents"] : []),
  ].join(" ");

export interface RepairTarget {
  /** The tmux that talks to the server. */
  client: string;
  socketPath: string;
  /** {@link retryCommand}'s line. */
  retry: string;
}

const target = (name: string) => `'=${tmuxTextArgument(name).replaceAll("'", "'\\''")}'`;
/** Text in quotes, for a shell and for tmux alike. */
const literal = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;

/** A session with a saved name that is not the saved one. */
export interface OtherSession {
  name: string;
  id: string;
  /** `#{start_time}` of its server: with the id it names this very session. */
  startTime: string;
  /** A name that is free, to keep it under. */
  freeName: string;
}

/** Describes the live session `name`; null when it just ended. */
export function otherSession(name: string, snapshot: FleetSnapshot): OtherSession | null {
  const listing = lines(["list-sessions", "-F", "#{session_id}\t#{start_time}\t#{session_name}"]);
  const live = listing.map((line) => line.split("\t"));
  const [id = "", startTime = ""] = live.find((session) => session[2] === name) ?? [];
  if (!id) return null;
  const used = new Set([
    ...live.map((session) => session[2]),
    ...snapshot.sessions.map((s) => s.name),
  ]);
  let n = 2;
  while (used.has(`${name}-${n}`)) n += 1;
  return { name, id, startTime, freeName: `${name}-${n}` };
}

/**
 * PURE: how to get the saved sessions back when others have their names. The
 * line renames those, so nothing that runs in them ends. It renames only the
 * very sessions it was printed for: run again, it leaves the saved ones alone.
 */
export function othersAdvice(
  others: readonly OtherSession[],
  { client, socketPath, retry }: RepairTarget,
): string {
  const renames = others.map(({ name, id, startTime, freeName }) => {
    const same = [`#{==:#{session_id},${id}}`, `#{==:#{start_time},${startTime}}`].join(",");
    const named = `#{==:#{session_name},${name.replace(/[#,}]/gu, "#$&")}}`;
    const find = `#{S:#{?#{&&:#{&&:${same}},${named}},1,}}`;
    const rename = `rename-session -t ${literal(id)} -- ${literal(freeName)}`;
    const nothing = "display-message -p 'Nothing to rename.'";
    return `${quoted(client)} -S ${quoted(socketPath)} if-shell -F ${[find, rename, nothing].map(literal).join(" ")}`;
  });
  const kept = others.map(({ name, freeName }) => `${name} as ${freeName}`).join(", ");
  const saved = others.map(({ name }) => name).join(", ");
  return `To bring the saved ${saved} back and keep ${kept}, run: ${[...renames, retry].join("; ")}`;
}

/**
 * PURE: how to rebuild sessions that stayed incomplete. In those of `halfTyped`
 * some commands ran already, and an agent can be at work.
 */
export function incompleteAdvice(
  incomplete: readonly string[],
  { client, socketPath }: RepairTarget,
  halfTyped: readonly string[] = [],
): string {
  const ends = incomplete.map(
    (name) => `${quoted(client)} -S ${quoted(socketPath)} kill-session -t ${target(name)}`,
  );
  const again = halfTyped.length
    ? ` That ends what the commands started in ${halfTyped.join(", ")}, and a restore that types commands runs all of them again.`
    : "";
  return `What came back is running. To rebuild ${incomplete.join(", ")} from the snapshot, end ${incomplete.length === 1 ? "it" : "them"} first (${ends.join(" && ")}).${again}`;
}

/** PURE: one line for a session that is not the saved one. */
export const otherProblem = (name: string) =>
  `session ${name} on this server is not the saved one: something else started it, so the saved one is not back`;
