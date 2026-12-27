/**
 * `respawn-pane` that doesn't end an older tmux server (#1136).
 *
 * tmux before 3.8 keeps each control client's read position in the pane's old
 * output buffer when the pane is respawned. A client that is behind at that
 * moment makes the server exit or crash, with every session on it. The bundled
 * tmux has the fix, but a running server keeps the tmux it started with.
 *
 * So each control client drops the pane's output first (`refresh-client -A
 * %1:off`). That is a tmux call of its own: the server empties the old buffer
 * between two calls. The respawn turns the output on again in the same tmux
 * command sequence, so nothing the new program prints is missed. What the old
 * program still had queued is dropped, as the fixed tmux does.
 */
type TmuxRun = (args: readonly string[]) => string | Promise<string>;

const CONTROL_CLIENT = /^1 (\S+)$/u;

const outputArgs = (client: string, paneId: string, state: "on" | "off") => [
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
  const held: string[] = [];
  for (const client of await controlClients(run)) {
    try {
      await run(outputArgs(client, paneId, "off"));
      held.push(client);
    } catch {
      // The client has gone, or this tmux can't hold a pane's output.
    }
  }
  try {
    await run([
      ...respawn,
      ...held.flatMap((client) => [";", ...outputArgs(client, paneId, "on")]),
    ]);
  } catch (error) {
    // tmux stops a sequence at its first error: turn on whatever is still off.
    for (const client of held) {
      try {
        await run(outputArgs(client, paneId, "on"));
      } catch {
        // The client has gone.
      }
    }
    throw error;
  }
}

async function controlClients(run: TmuxRun): Promise<string[]> {
  try {
    const list = await run(["list-clients", "-F", "#{client_control_mode} #{client_name}"]);
    return list.split("\n").flatMap((line) => CONTROL_CLIENT.exec(line.trim())?.[1] ?? []);
  } catch {
    return [];
  }
}
