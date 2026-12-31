/**
 * Handler: `project.stop`.
 *
 * Ends the project's start or its session. Idempotent: returns
 * `{ stopped: false }` when neither was running rather than throwing, so the
 * dashboard can call this freely. When tmux doesn't answer it throws, because
 * then nobody knows whether the session runs.
 */

import { ActionError } from "../errors.ts";
import { type ActionInput, type ActionResult } from "../contract.ts";
import { endDaemonSession, type SessionEnd, stopUnknown } from "../../../lib/daemon-sessions.ts";
import { stopProjectStart } from "../../../lib/project-start.ts";
import { resolveProject, tmuxGaveNoAnswer, type ProjectResolverDeps } from "./_resolve-project.ts";

export interface ProjectStopDeps extends ProjectResolverDeps {
  /** Stops the project while it starts; true when no session came of it. */
  stopStart?: (session: string) => Promise<boolean>;
  endSession?: (session: string) => Promise<SessionEnd>;
}

export async function projectStopHandler(
  input: ActionInput<"project.stop">,
  deps: ProjectStopDeps = {},
): Promise<ActionResult<"project.stop">> {
  const { sessionName } = await resolveProject(input.name, deps);

  // First a start that still runs its `before` hook, or its session comes later.
  const prevented = await (deps.stopStart ?? stopProjectStart)(sessionName);

  let end: SessionEnd;
  try {
    end = await (deps.endSession ?? endDaemonSession)(sessionName);
  } catch (err) {
    throw new ActionError({
      code: "stop_failed",
      message: `Failed to stop session "${sessionName}": ${(err as Error).message ?? String(err)}`,
      details: { sessionName },
      cause: err,
    });
  }
  switch (end.result) {
    case "ended":
      return { sessionName, stopped: true };
    case "not-running":
      return { sessionName, stopped: prevented };
    case "not-asked": {
      const done = prevented ? "The start of the project was stopped" : "Nothing was stopped";
      throw tmuxGaveNoAnswer(sessionName, end.error, done);
    }
    case "unknown":
      throw new ActionError({
        code: "outcome_unknown",
        message: stopUnknown(sessionName, end.error),
        details: { sessionName },
        cause: end.error,
      });
  }
}
