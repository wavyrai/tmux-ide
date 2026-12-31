import { resolve } from "node:path";
import { outputError } from "./lib/output.ts";
import { resolveProjectConfigContext } from "./lib/config-context.ts";
import { attachSession, sessionRuns } from "./lib/tmux-session-start.ts";

export async function attach(
  targetDir: string | undefined,
  { json: _json }: { json?: boolean } = {},
): Promise<void> {
  const dir = resolve(targetDir ?? ".");
  const { sessionName: session } = await resolveProjectConfigContext(dir);
  if (!sessionRuns(session)) {
    outputError(
      `Session "${session}" is not running. Start it with: tmux-ide start`,
      "NOT_RUNNING",
    );
    return;
  }

  attachSession(session);
}
