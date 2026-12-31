import { TmuxError } from "@tmux-ide/tmux-bridge";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { runProjectCommand } from "../lib/project-start.ts";
import type { SessionEnd } from "../lib/daemon-sessions.ts";
import { projectLaunchHandler } from "./actions/handlers/project-launch.ts";
import { projectOpenTerminalHandler } from "./actions/handlers/project-open-terminal.ts";
import { resolveProject } from "./actions/handlers/_resolve-project.ts";
import type { RegisteredProject } from "../schemas/registry.ts";
import { createApp } from "./server.ts";

/** tmux doesn't say whether the session runs: nothing starts, and nothing is called stopped. */
const lib = vi.hoisted(() => ({ presence: vi.fn(), end: vi.fn(), cwd: vi.fn() }));
vi.mock("../lib/daemon-sessions.ts", async (original) => ({
  ...(await original<object>()),
  daemonSessionPresence: lib.presence,
  daemonSessionCwd: lib.cwd,
  endDaemonSession: lib.end,
}));
vi.mock("../lib/project-start.ts", async (original) => ({
  ...(await original<object>()),
  runProjectCommand: vi.fn(),
}));

const error = new TmuxError("says why", "TMUX_TIMEOUT");
const dir = process.cwd();
beforeEach(() => {
  vi.mocked(runProjectCommand).mockReset();
  lib.presence.mockReset().mockResolvedValue({ running: null, error });
  lib.cwd.mockReset().mockRejectedValue(error);
});

const post = async (what: string) => {
  const app = createApp({ readSessions: async () => [{ name: "alpha", dir, panes: [] }] });
  const answer = await app.request(`/api/project/alpha/${what}`, { method: "POST" });
  return [answer.status, await answer.json()];
};

describe("the routes", () => {
  it("start nothing", async () => {
    const body = { error: "tmux gave no answer", code: "tmux-unavailable", detail: "says why" };
    expect(await post("launch")).toEqual([503, body]);
    expect(runProjectCommand).not.toHaveBeenCalled();
  });

  it.each([
    ["ended", 200, { status: "stopped" }],
    ["not-running", 200, { status: "not_running" }],
    ["not-asked", 503, { code: "tmux-unavailable", detail: "says why" }],
    [
      "unknown",
      409,
      { code: "outcome-unknown", error: expect.stringContaining("Nobody knows whether") },
    ],
  ] as const)("answer a stop that is %s", async (result, status, body) => {
    lib.end.mockReset().mockResolvedValue({ result, error } as SessionEnd);
    expect(await post("stop")).toMatchObject([status, body]);
    expect(lib.end.mock.calls).toEqual([["alpha"]]);
  });
});

describe("the actions", () => {
  const getProject = () => ({ name: "alpha", dir }) as RegisteredProject;
  const unavailable = {
    code: "workspace_unavailable",
    message: expect.stringContaining("nobody knows"),
  };

  it("start nothing", async () => {
    const activateProject = async () => undefined;
    await expect(projectLaunchHandler({ name: "alpha" }, { getProject })).rejects.toMatchObject(
      unavailable,
    );
    await expect(
      projectOpenTerminalHandler({ name: "alpha" }, { getProject, activateProject }),
    ).rejects.toMatchObject(unavailable);
    expect(runProjectCommand).not.toHaveBeenCalled();
  });

  it("don't call a project unknown", async () => {
    const lookup = () => resolveProject("alpha", { getProject: () => null });
    await expect(lookup()).rejects.toMatchObject(unavailable);
    lib.presence.mockResolvedValue({ running: true });
    await expect(lookup()).rejects.toMatchObject(unavailable);
    lib.cwd.mockResolvedValue("/work");
    expect(await lookup()).toMatchObject({ dir: "/work", fromLiveSession: true });
    lib.presence.mockResolvedValue({ running: false });
    await expect(lookup()).rejects.toMatchObject({ code: "project_not_found" });
  });
});
