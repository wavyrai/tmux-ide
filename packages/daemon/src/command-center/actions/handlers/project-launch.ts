/**
 * Handler: `project.launch`.
 *
 * Idempotent programmatic launch. Resolves the project from the registry,
 * checks whether a session is already running, and returns
 * `{ started: false }` without invoking the launcher when so. Otherwise
 * leaves the start to the `tmux-ide` command beside the daemon.
 */

import { beforeProjectStart, runProjectCommand } from "../../../lib/project-start.ts";
import { ActionError } from "../errors.ts";
import { type ActionInput, type ActionResult } from "../contract.ts";
import { resolveProject, sessionRuns, type ProjectResolverDeps } from "./_resolve-project.ts";
import { getDefaultWorkspaceRegistry } from "../../../lib/workspace-registry.ts";
import { resolveProjectConfigContext } from "../../../lib/config-context.ts";
import { isProjectVolatile } from "../../../lib/project-registry.ts";

export interface ProjectLaunchDeps extends ProjectResolverDeps {
  launch?: (dir: string) => Promise<void>;
}

/**
 * Ensure the workspace registry knows about this project. The project
 * registry (`registerProject`) only updates the project-list — but
 * `discoverSessions` / `/api/project/:name` consult the WORKSPACE registry
 * before returning anything. Without this sync, every dashboard fetch
 * 404s for projects that weren't passed as the daemon's primary sessionName.
 */
async function ensureWorkspaceRegistered(
  name: string,
  sessionName: string,
  dir: string,
): Promise<void> {
  const reg = getDefaultWorkspaceRegistry();
  if (reg.has(name)) return;
  try {
    const facts = await resolveProjectConfigContext(dir);
    reg.add({
      name,
      sessionName,
      projectDir: dir,
      ideConfigPath: facts.ideConfigPath,
      configKind: facts.configKind,
      configPath: facts.configPath,
      hasWorkspaceConfig: facts.hasWorkspaceConfig,
      persistence: isProjectVolatile(name) ? "volatile" : "durable",
    });
  } catch {
    // ALREADY_EXISTS or persistence error — non-fatal; the next discover
    // pass will pick it up if persistence eventually succeeds.
  }
}

export async function projectLaunchHandler(
  input: ActionInput<"project.launch">,
  deps: ProjectLaunchDeps = {},
): Promise<ActionResult<"project.launch">> {
  const project = await beforeProjectStart(resolveProject(input.name, deps));

  // This also finds what a start that was cut off left behind, so there is never a second one.
  if (await beforeProjectStart(sessionRuns(project.sessionName, deps))) {
    // Session already running — but the workspace registry may still be
    // stale (e.g. tmux session created via curl, or daemon restarted).
    // Sync before returning so /api/project/:name resolves.
    await ensureWorkspaceRegistered(project.name, project.sessionName, project.dir);
    return { sessionName: project.sessionName, started: false };
  }

  const launch = deps.launch ?? ((dir) => runProjectCommand(dir, "launch"));
  try {
    await launch(project.dir);
  } catch (err) {
    throw new ActionError({
      code: "launch_failed",
      message: `Failed to launch session "${project.sessionName}": ${(err as Error).message ?? String(err)}`,
      details: { sessionName: project.sessionName, dir: project.dir },
      cause: err,
    });
  }

  // Freshly launched — workspace registry definitely needs the entry.
  await ensureWorkspaceRegistered(project.name, project.sessionName, project.dir);
  return { sessionName: project.sessionName, started: true };
}
