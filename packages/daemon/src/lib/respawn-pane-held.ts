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
 * Only clients whose session shows the pane are held. Turning the output on
 * gives a client a read position, and tmux keeps everything after it: for a
 * client that never reads the pane, that is all the pane will ever print.
 */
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

/** Runs `respawn` (a `respawn-pane` argv for `paneId`); throws when tmux refuses it. */
export async function respawnPaneHeld(
  run: TmuxRun,
  paneId: string,
  respawn: readonly string[],
): Promise<void> {
  const held = new Map<string, Hold>();
  // Looks again after holding: a client may have come to the pane meanwhile.
  for (let look = 0; look < 3; look += 1) {
    const found = [...(await clientsShowing(run, paneId))].filter(([client]) => !held.has(client));
    if (found.length === 0) break;
    for (const [client, hold] of found) {
      try {
        await run(outputArgs(client, paneId, hold));
        held.set(client, hold);
      } catch {
        // The client has gone, or this tmux can't hold a pane's output.
      }
    }
  }
  const releases = [...held].map(([client, hold]) => outputArgs(client, paneId, RELEASE[hold]));
  try {
    await run([...respawn, ...releases.flatMap((args) => [";", ...args])]);
  } catch (error) {
    // tmux stops a sequence at its first error: release whoever is still held.
    for (const args of releases) {
      try {
        await run(args);
      } catch {
        // The client has gone.
      }
    }
    throw error;
  }
}

/** The control clients whose session has the pane, each with the way to hold it. */
async function clientsShowing(run: TmuxRun, paneId: string): Promise<Map<string, Hold>> {
  const clients = new Map<string, Hold>();
  try {
    // A window linked into several sessions is listed once for each.
    const panes = await run(["list-panes", "-a", "-F", "#{pane_id} #{session_id}"]);
    const sessions = new Set(
      panes.split("\n").flatMap((line) => {
        const [pane, session] = line.trim().split(" ");
        return pane === paneId && session ? [session] : [];
      }),
    );
    for (const line of (await run(["list-clients", "-F", CLIENTS])).split("\n")) {
      const [, session, hold, client] = CONTROL_CLIENT.exec(line.trim()) ?? [];
      if (client && sessions.has(session!)) clients.set(client, hold as Hold);
    }
  } catch {
    // Without a list nobody is held.
  }
  return clients;
}
