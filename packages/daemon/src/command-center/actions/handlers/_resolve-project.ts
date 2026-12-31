/**
 * Shared helper: resolve a registered project by name and project the
 * fields the action handlers actually consume.
 *
 * Lives in handlers/ so the registry stays the only public surface; tests
 * import from here directly.
 */

import { getProject as getRegisteredProject } from "../../../lib/project-registry.ts";
import { TmuxError } from "@tmux-ide/tmux-bridge";
import { daemonSessionCwd, daemonSessionPresence } from "../../../lib/daemon-sessions.ts";
import type { RegisteredProject } from "../../../schemas/registry.ts";
import { ActionError } from "../errors.ts";

export interface ResolvedProject {
  name: string;
  dir: string;
  sessionName: string;
  /**
   * `true` when the project was resolved from a live tmux session
   * (rather than the registry). Useful for handlers that want to
   * auto-register on first action — out of scope for this slice but
   * makes the intent explicit at the boundary.
   */
  fromLiveSession: boolean;
}

export interface ProjectResolverDeps {
  /** Override for tests — must satisfy the same contract as `getProject`. */
  getProject?: (name: string) => RegisteredProject | null;
  /** Override the live-session existence probe. */
  hasSession?: (session: string) => boolean | Promise<boolean>;
  /** Override the live-session cwd lookup. */
  getSessionCwd?: (session: string) => string | null | Promise<string | null>;
}

/** tmux gave no answer, so nothing was done. That never means that the session isn't there. */
export const tmuxGaveNoAnswer = (session: string, error: TmuxError, done: string): ActionError =>
  new ActionError({
    code: "workspace_unavailable",
    message: `${done}: nobody knows whether session "${session}" runs. ${error.message}`,
    details: { sessionName: session },
    cause: error,
  });

/** Whether the session runs. Throws when nobody knows. */
export async function sessionRuns(
  session: string,
  { hasSession }: Pick<ProjectResolverDeps, "hasSession">,
): Promise<boolean> {
  if (hasSession) return hasSession(session);
  const { running, error } = await daemonSessionPresence(session);
  if (running === null) throw tmuxGaveNoAnswer(session, error, "Nothing was done");
  return running;
}

/**
 * Resolve a project by name. The registry is the canonical source of
 * truth, but as a fallback we also accept a live tmux session by the
 * same name — the dashboard merges registered projects + live sessions
 * in its sidebar, so action handlers must accept either. Throws an
 * {@link ActionError} with code `project_not_found` when neither path
 * succeeds.
 *
 * Note: the registry does not currently persist a session name distinct
 * from the project name, so the session name returned here mirrors the
 * project name. If they diverge in the future, this is the only call site
 * that needs to change.
 */
export async function resolveProject(
  name: string,
  deps: ProjectResolverDeps = {},
): Promise<ResolvedProject> {
  const lookup = deps.getProject ?? getRegisteredProject;
  const project = lookup(name);
  if (project) {
    return {
      name: project.name,
      dir: project.dir,
      sessionName: project.name,
      fromLiveSession: false,
    };
  }

  // Registry miss — fall back to a live tmux session of the same name.
  if (await sessionRuns(name, deps)) {
    let cwd: string | null;
    try {
      cwd = await (deps.getSessionCwd ?? daemonSessionCwd)(name);
    } catch (error) {
      if (!(error instanceof TmuxError)) throw error;
      throw tmuxGaveNoAnswer(name, error, "Nothing was done");
    }
    if (cwd) {
      return { name, dir: cwd, sessionName: name, fromLiveSession: true };
    }
  }

  throw new ActionError({
    code: "project_not_found",
    message: `Project "${name}" not found in registry or as a live tmux session`,
    details: { name },
  });
}
