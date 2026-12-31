/**
 * Handler: `project.restart`.
 *
 * Runs `tmux-ide restart` beside the daemon. Always reports `restarted: true` on success — the call
 * is meaningful whether or not a session was previously running.
 */

import { beforeProjectStart, runProjectCommand } from "../../../lib/project-start.ts";
import { ActionError } from "../errors.ts";
import { type ActionInput, type ActionResult } from "../contract.ts";
import { resolveProject, type ProjectResolverDeps } from "./_resolve-project.ts";

export interface ProjectRestartDeps extends ProjectResolverDeps {
  restart?: (dir: string) => Promise<void>;
}

export async function projectRestartHandler(
  input: ActionInput<"project.restart">,
  deps: ProjectRestartDeps = {},
): Promise<ActionResult<"project.restart">> {
  const project = await beforeProjectStart(resolveProject(input.name, deps));
  const restart = deps.restart ?? ((dir) => runProjectCommand(dir, "restart"));

  try {
    await restart(project.dir);
  } catch (err) {
    throw new ActionError({
      code: "launch_failed",
      message: `Failed to restart session "${project.sessionName}": ${(err as Error).message ?? String(err)}`,
      details: { sessionName: project.sessionName, dir: project.dir },
      cause: err,
    });
  }

  return { sessionName: project.sessionName, restarted: true };
}
