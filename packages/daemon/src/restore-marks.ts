/**
 * Which sessions on a server a restore made, and whether it finished them
 * (#1138). A name and a count of panes can't tell: a line in the user's tmux
 * config can start a session under a saved name, and a restore that was killed
 * leaves sessions half built.
 *
 * So a restore marks each session it makes, in the same tmux command that makes
 * it, and marks it again when it is complete. It ends a session only when that
 * session is its own unfinished work, or came from the config of the server it
 * started itself, and nobody has used it since.
 *
 * Every call goes through `runTmux`: the caller chooses the server.
 */
import { createHash } from "node:crypto";
import { basename } from "node:path";
import { runTmux } from "@tmux-ide/tmux-bridge";
import { sessionTarget } from "./lib/chrome-front-door.ts";
import { IdeError } from "./lib/errors.ts";
import { processTicket, ticketRuns } from "./tmux-upgrade/lock.ts";
import { isBareShell, type FleetSnapshot } from "./tui/chrome/snapshot.ts";

/** On a session: `<snapshot>:done`, `:partial`, or the ticket of the process that builds it. */
export const SESSION_MARK = "@tmux_ide_restore";
/** In the environment of the client that starts the server; tmux copies it to the server. */
export const STARTED_BY = "TMUX_IDE_RESTORE_START";

/** One word for this snapshot: the same file gives the same one. */
export const snapshotToken = (snapshot: FleetSnapshot) =>
  createHash("sha256").update(JSON.stringify(snapshot)).digest("hex").slice(0, 16);

let own = "";
const ownTicket = () => (own ||= processTicket(process.pid));

/**
 * `create` (a `new-session`), which marks the session in the same command: a
 * kill in between would leave one that nobody can tell from another's. A name
 * that `=name:` can't address, as tmux 3.8 allows, gets no mark until the end.
 */
export function createMarked(create: string[], name: string, token: string): string[] {
  if (/[:.]|^[$@%=]/u.test(name)) return create;
  return [...create, ";", "set-option", "-t", `=${name}:`, SESSION_MARK, `${token}:${ownTicket()}`];
}

/** Marks a session once nothing more is done to it. */
export function markSession(name: string, token: string, state: "partial" | "done"): void {
  try {
    runTmux(["set-option", "-t", sessionTarget(runTmux, name), SESSION_MARK, `${token}:${state}`]);
  } catch {
    // It ended already; a comparison with the snapshot shows that.
  }
}

/** What a session under a saved name is. */
export type SavedSession =
  /** This snapshot's, complete. */
  | "restored"
  /** This snapshot's, left half built. */
  | "unfinished"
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

const lines = (args: string[]): string[] => {
  try {
    return runTmux(args).toString().split("\n").filter(Boolean);
  } catch {
    // No server, or the session just ended.
    return [];
  }
};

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
      const state: SavedSession =
        mark === `${token}:done`
          ? "restored"
          : mark.startsWith(`${token}:`)
            ? "unfinished"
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
  lines(["set-environment", "-gu", STARTED_BY]);
  return true;
}

/** Every pane runs a shell, or the program it was started with. */
function runsNothing(id: string): boolean {
  const shell = basename(lines(["show-options", "-gv", "default-shell"])[0] ?? "");
  const panes = lines([
    ...["list-panes", "-s", "-t", `${id}:`],
    ...["-F", "#{pane_current_command}\t#{pane_start_command}"],
  ]);
  return (
    panes.length > 0 &&
    panes.every((pane) => {
      const [command = "", start = ""] = pane.split("\t");
      return Boolean(start) || isBareShell(command) || command === shell;
    })
  );
}

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** A new shell runs the programs of its rc files first, so this waits for it. */
async function comesToNothing(id: string): Promise<boolean> {
  for (let tries = 0; tries < 30; tries += 1) {
    if (runsNothing(id)) return true;
    await pause(100);
  }
  return false;
}

/** Ends a session if it still has this mark and nobody attached to it; tmux checks both. */
function endUntouched({ id, mark }: Live): void {
  const same = `#{&&:#{==:#{${SESSION_MARK}},${mark}},${NEVER_ATTACHED}}`;
  lines(["if-shell", "-F", "-t", `${id}:`, same, `kill-session -t '${id}'`]);
}

const wasAttached = (id: string) =>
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
 * Ends what a killed restore of this snapshot left half built, so that it can be
 * built again. A group counts as one: its sessions show the same windows.
 */
export async function endUnfinished(snapshot: FleetSnapshot): Promise<void> {
  const live = savedSessions(snapshot);
  const token = snapshotToken(snapshot);
  const units = new Map<string, Live[]>();
  for (const { name, group } of snapshot.sessions) {
    const session = live.get(name);
    if (!session) continue;
    const key = group === undefined ? `session ${name}` : `group ${group}`;
    units.set(key, [...(units.get(key) ?? []), session]);
  }
  const unfinished = [...units.values()].filter((unit) =>
    unit.some(({ state }) => state === "unfinished"),
  );
  for (const { mark, name } of unfinished.flat()) {
    const ticket = mark.slice(token.length + 1);
    if (ticket !== ownTicket() && ticketRuns(ticket))
      throw new IdeError(
        `Process ${Number.parseInt(ticket, 10)} is still rebuilding ${name}. Run this again when it has finished.`,
        { code: "RESTORE_RUNNING", exitCode: 1 },
      );
  }
  for (const unit of unfinished) {
    // Its own work only: sessions of this restore that nobody opened and that run nothing.
    if (unit.some(({ state, id }) => state === "other" || state === "original" || wasAttached(id)))
      continue;
    let idle = true;
    for (const { id } of unit) idle &&= await comesToNothing(id);
    if (idle) for (const session of unit) endUntouched(session);
  }
}

const quoted = (text: string) =>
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

const target = (name: string) => `'=${name.replaceAll("'", "'\\''")}'`;

/**
 * PURE: how to get the saved sessions back when others have their names. The
 * line renames those, so nothing that runs in them ends.
 */
export function othersAdvice(
  others: readonly string[],
  taken: Iterable<string>,
  { client, socketPath, retry }: RepairTarget,
): string {
  const used = new Set([...taken, ...others]);
  const moves = others.map((name) => {
    let to = "";
    for (let n = 2; !to || used.has(to); n += 1) to = `${name}-${n}`;
    used.add(to);
    return { name, to };
  });
  const renames = moves.map(
    ({ name, to }) =>
      `${quoted(client)} -S ${quoted(socketPath)} rename-session -t ${target(name)} ${quoted(to)}`,
  );
  const kept = moves.map(({ name, to }) => `${name} as ${to}`).join(", ");
  return `To bring the saved ${others.join(", ")} back and keep ${kept}, run: ${[...renames, retry].join(" && ")}`;
}

/** PURE: how to rebuild sessions that stayed incomplete. */
export function incompleteAdvice(
  incomplete: readonly string[],
  { client, socketPath }: RepairTarget,
): string {
  const ends = incomplete.map(
    (name) => `${quoted(client)} -S ${quoted(socketPath)} kill-session -t ${target(name)}`,
  );
  return `What came back is running. To rebuild ${incomplete.join(", ")} from the snapshot, end ${incomplete.length === 1 ? "it" : "them"} first (${ends.join(" && ")}).`;
}

/** PURE: one line for a session that is not the saved one. */
export const otherProblem = (name: string) =>
  `session ${name} on this server is not the saved one: something else started it, so the saved one is not back`;
