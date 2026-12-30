import { resolve } from "node:path";
import { outputError } from "./lib/output.ts";
import { killSession, stopSessionMonitor } from "@tmux-ide/tmux-bridge";
import { sessionRunsOrStop } from "./lib/tmux-session-start.ts";
import { resolveProjectConfigContext } from "./lib/config-context.ts";

export async function stop(
  targetDir: string | undefined,
  { json }: { json?: boolean } = {},
): Promise<void> {
  const dir = resolve(targetDir ?? ".");
  const { sessionName: session } = await resolveProjectConfigContext(dir);

  const running = sessionRunsOrStop(session);
  // Stop the session monitor before killing the session
  if (running) stopSessionMonitor(session);

  if (running && killSession(session).stopped) {
    if (json) {
      console.log(JSON.stringify({ stopped: session }));
    } else {
      console.log(`Stopped session "${session}"`);
    }
    return;
  }

  // It ran a moment ago, and tmux can have stopped answering since.
  if (running) sessionRunsOrStop(session);
  outputError(`No active session "${session}" found`, "NOT_RUNNING");
}
