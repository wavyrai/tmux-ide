/**
 * Handler: `project.openTerminal`.
 *
 * Resolves the project's cwd from the registry, ensures the tmux session is
 * running (launching it if necessary), and asserts the resolved cwd is a
 * real directory. Returns the dashboard's stable terminal tab id together
 * with the resolved cwd so the dashboard does not need to stitch together
 * the registry / session / cwd paths itself.
 *
 * This is the action that swallows the seam where the dashboard previously
 * juggled `/api/projects` + `/api/project/:name` to figure out where to
 * open a terminal.
 */

import { beforeProjectStart, runProjectCommand } from "../../../lib/project-start.ts";
import { activateProject as activateProjectDefault } from "../../../lib/active-projects.ts";
import { assertValidCwd, TerminalCwdError } from "../../../lib/terminal-cwd.ts";
import type { Stats } from "node:fs";
import { ActionError, actionErrorFromCwdError } from "../errors.ts";
import { type ActionInput, type ActionResult } from "../contract.ts";
import { resolveProject, sessionRuns, type ProjectResolverDeps } from "./_resolve-project.ts";

const TERMINAL_TAB_ID_PREFIX = "terminal";
const TERMINAL_TAB_ID_SUFFIX = "default";

/**
 * Build the dashboard-facing terminal tab id for a session's default
 * terminal. Mirrors the layout state convention `terminal:<session>:default`.
 * Centralised here so both this handler and tests share the source of truth.
 */
export function defaultTerminalTabId(sessionName: string): string {
  return `${TERMINAL_TAB_ID_PREFIX}:${sessionName}:${TERMINAL_TAB_ID_SUFFIX}`;
}

export interface ProjectOpenTerminalDeps extends ProjectResolverDeps {
  launch?: (dir: string) => Promise<void>;
  statCwd?: (cwd: string) => Stats;
  activateProject?: (name: string) => Promise<void>;
}

export async function projectOpenTerminalHandler(
  input: ActionInput<"project.openTerminal">,
  deps: ProjectOpenTerminalDeps = {},
): Promise<ActionResult<"project.openTerminal">> {
  const project = await beforeProjectStart(resolveProject(input.name, deps));
  const activateProject = deps.activateProject ?? activateProjectDefault;
  await beforeProjectStart(activateProject(project.name));

  // Always validate cwd up-front. A missing/broken project dir is the most
  // common cause of the bugs this slice exists to eliminate.
  try {
    assertValidCwd(project.dir, deps.statCwd);
  } catch (err) {
    if (err instanceof TerminalCwdError) {
      throw actionErrorFromCwdError(err);
    }
    throw err;
  }

  const launch = deps.launch ?? ((dir) => runProjectCommand(dir, "launch"));

  let launched = false;
  if (!(await beforeProjectStart(sessionRuns(project.sessionName, deps)))) {
    try {
      await launch(project.dir);
      launched = true;
    } catch (err) {
      throw new ActionError({
        code: "launch_failed",
        message: `Failed to launch session "${project.sessionName}": ${(err as Error).message ?? String(err)}`,
        details: { sessionName: project.sessionName, dir: project.dir },
        cause: err,
      });
    }
  }

  return {
    sessionName: project.sessionName,
    cwd: project.dir,
    terminalTabId: defaultTerminalTabId(project.sessionName),
    launched,
  };
}
