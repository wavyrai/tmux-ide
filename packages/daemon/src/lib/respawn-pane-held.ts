/**
 * `respawn-pane` that doesn't end an older tmux server (#1136).
 *
 * tmux before 3.8 keeps each control client's read position in the pane's old
 * output buffer when the pane is respawned. A client that is behind at that
 * moment makes the server exit or crash, with every session on it. The bundled
 * tmux has the fix, but a running server keeps the tmux it started with.
 *
 * So the control clients drop the pane's output first. That is a tmux call of
 * its own: the server empties the old buffer between two calls. The respawn
 * turns the output on again in the same tmux command sequence, so nothing the
 * new program prints is missed. What the old program still had queued is
 * dropped, as the fixed tmux does.
 *
 * A client whose session doesn't show the pane can have a read position too:
 * from before the pane or its window moved, or before the client went to
 * another session. tmux doesn't tell, so each of those is paused, and stays so:
 * a paused client has no read position. Turned on again, it would get one, and
 * tmux would keep all the pane ever prints for a client that never reads it.
 * The daemon continues a pane as soon as somebody opens it.
 */
import { tmuxUnanswered } from "./tmux-unanswered.ts";

type TmuxRun = (args: readonly string[]) => string | Promise<string>;

/**
 * tmux doesn't tell whether a client had the pane off or paused already, but
 * each pair leaves the other state alone. A client with pause-after (the
 * daemon's own) may have paused the pane, so it gets off and on; another one
 * may have turned the pane off, so it gets pause and continue.
 */
const RELEASE = { off: "on", pause: "continue" } as const;
type Hold = keyof typeof RELEASE;
const CLIENTS =
  "#{client_control_mode} #{session_id} #{?#{m:*pause-after=*,#{client_flags}},off,pause} #{client_name}";
const CONTROL_CLIENT = /^1 (\$\d+) (off|pause) (\S+)$/u;

const outputArgs = (client: string, paneId: string, state: string) => [
  "refresh-client",
  "-t",
  client,
  "-A",
  `${paneId}:${state}`,
];

interface ControlClient {
  readonly name: string;
  readonly hold: Hold;
  /** Whether its session has the pane. */
  readonly shows: boolean;
}

/** Runs `respawn` (a `respawn-pane` argv for `paneId`) and gives its output; throws when tmux refuses it. */
export async function respawnPaneHeld(
  run: TmuxRun,
  paneId: string,
  respawn: readonly string[],
): Promise<string> {
  /** Each held client, with what turns its output on; null for one that stays paused. */
  const held = new Map<string, "on" | "continue" | null>();
  const releases = () =>
    [...held].flatMap(([name, state]) => (state ? [outputArgs(name, paneId, state)] : []));
  try {
    // Looks again after holding: a client may have come to the pane meanwhile.
    for (let look = 0; look < 3; look += 1) {
      let added = false;
      for (const { name, hold, shows } of await controlClients(run, paneId)) {
        if (held.has(name)) {
          if (shows && held.get(name) === null) held.set(name, "continue");
          continue;
        }
        const state = shows ? hold : "pause";
        held.set(name, shows ? RELEASE[state] : null);
        try {
          await run(outputArgs(name, paneId, state));
          added = true;
        } catch (error) {
          // It can still be held later: it is released below.
          if (tmuxUnanswered(error)) throw error;
          // The client has gone, or this tmux can't hold a pane's output.
          held.delete(name);
        }
      }
      if (!added) break;
    }
    return await run([...respawn, ...releases().flatMap((args) => [";", ...args])]);
  } catch (error) {
    // tmux stops a sequence at its first error: release whoever is still held.
    // All at once: a tmux that doesn't answer takes the whole time limit for each.
    await Promise.allSettled(releases().map(async (args) => run(args)));
    throw error;
  }
}

async function controlClients(run: TmuxRun, paneId: string): Promise<ControlClient[]> {
  try {
    // A window linked into several sessions is listed once for each.
    const panes = await run(["list-panes", "-a", "-F", "#{pane_id} #{session_id}"]);
    const sessions = new Set(
      panes.split("\n").flatMap((line) => {
        const [pane, session] = line.trim().split(" ");
        return pane === paneId && session ? [session] : [];
      }),
    );
    return (await run(["list-clients", "-F", CLIENTS])).split("\n").flatMap((line) => {
      const [, session, hold, name] = CONTROL_CLIENT.exec(line.trim()) ?? [];
      return name ? [{ name, hold: hold as Hold, shows: sessions.has(session!) }] : [];
    });
  } catch (error) {
    if (tmuxUnanswered(error)) throw error;
    // Without a list nobody is held.
    return [];
  }
}
