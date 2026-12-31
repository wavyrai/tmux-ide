import { TmuxError } from "@tmux-ide/tmux-bridge";
import { describe, it, expect } from "vitest";
import { projectStopHandler } from "./project-stop.ts";
import type { SessionEnd } from "../../../lib/daemon-sessions.ts";
import type { RegisteredProject } from "../../../schemas/registry.ts";

const fakeProject = (): RegisteredProject =>
  ({
    name: "demo",
    dir: "/tmp/demo",
    detected: { frameworks: [], packageManager: null },
    registeredAt: "2026-01-01T00:00:00Z",
  }) as RegisteredProject;

const error = new TmuxError("says why", "TMUX_TIMEOUT");
const stop = (result: SessionEnd["result"], prevented = false) => {
  const asked: string[] = [];
  const stopped = projectStopHandler(
    { name: "demo" },
    {
      getProject: fakeProject,
      stopStart: async () => prevented,
      endSession: async (name) => {
        asked.push(name);
        return { result, error } as SessionEnd;
      },
    },
  );
  return { asked, stopped };
};

describe("projectStopHandler", () => {
  it.each([
    ["ended", false, true],
    ["not-running", false, false],
    ["not-running", true, true],
  ] as const)("%s, with its start stopped: %s", async (result, prevented, expected) => {
    const { asked, stopped } = stop(result, prevented);
    expect(await stopped).toEqual({ sessionName: "demo", stopped: expected });
    expect(asked).toEqual(["demo"]);
  });

  it("says that nothing was stopped when tmux couldn't be asked", async () => {
    await expect(stop("not-asked").stopped).rejects.toMatchObject({
      code: "workspace_unavailable",
      message: expect.stringMatching(/^Nothing was stopped: .*says why/u),
    });
    await expect(stop("not-asked", true).stopped).rejects.toMatchObject({
      message: expect.stringMatching(/^The start of the project was stopped: nobody knows/u),
    });
  });

  it("says that nobody knows, and doesn't repeat it", async () => {
    const { asked, stopped } = stop("unknown", true);
    await expect(stopped).rejects.toMatchObject({
      code: "outcome_unknown",
      message: expect.stringContaining('Nobody knows whether session "demo" was stopped: says why'),
    });
    expect(asked).toEqual(["demo"]);
  });

  it("raises project_not_found for unknown projects", async () => {
    await expect(
      projectStopHandler({ name: "ghost" }, { getProject: () => null, hasSession: () => false }),
    ).rejects.toMatchObject({ code: "project_not_found" });
  });

  it("raises stop_failed when the session can't be ended", async () => {
    const endSession = () => Promise.reject(new Error("there is no tmux"));
    await expect(
      projectStopHandler({ name: "demo" }, { getProject: fakeProject, endSession }),
    ).rejects.toMatchObject({ code: "stop_failed" });
  });
});
