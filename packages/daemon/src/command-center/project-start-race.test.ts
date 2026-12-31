import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  WorkspaceRegistry,
  _setDefaultWorkspaceRegistryForTests,
} from "../lib/workspace-registry.ts";
import type { RegisteredProject } from "../schemas/registry.ts";
import { projectLaunchHandler } from "./actions/handlers/project-launch.ts";
import { projectOpenTerminalHandler } from "./actions/handlers/project-open-terminal.ts";
import { projectRestartHandler } from "./actions/handlers/project-restart.ts";
import { projectStopHandler } from "./actions/handlers/project-stop.ts";
import { projectIsStarting } from "../lib/project-start.ts";
import type { SessionInfo } from "./discovery.ts";
import { createApp } from "./server.ts";

const presence = vi.hoisted(() => vi.fn());
const folderOf = vi.hoisted(() => vi.fn());
vi.mock("../lib/daemon-sessions.ts", async (original) => ({
  ...(await original<object>()),
  daemonSessionPresence: presence,
  daemonSessionCwd: folderOf,
  endDaemonSession: async () => ({ result: "not-running" }),
}));
// A start that goes on until it is stopped.
vi.mock("../lib/cli-command.ts", async (original) => ({
  ...(await original<object>()),
  resolveCliCommand: () => ["/bin/sh", "-c", "exec sleep 30"],
}));

let dir: string;
beforeEach(async () => {
  presence.mockReset().mockResolvedValue({ running: false });
  folderOf.mockReset();
  dir = mkdtempSync(join(tmpdir(), "tmux-ide-start-race-"));
  writeFileSync(join(dir, "ide.yml"), "name: alpha\nrows:\n  - panes:\n      - title: Shell\n");
  vi.stubEnv("TMUX_IDE_REGISTRY_DIR", dir);
  const registry = new WorkspaceRegistry({ dir, listSessions: () => [] });
  await registry.load();
  registry.add({ name: "alpha", projectDir: dir });
  _setDefaultWorkspaceRegistryForTests(registry);
});
afterEach(() => {
  _setDefaultWorkspaceRegistryForTests(null);
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

it.each(["launch", "restart"])("a Stop ends a %s that still waits for tmux", async (command) => {
  const answers: ((sessions: SessionInfo[]) => void)[] = [];
  const app = createApp({ readSessions: () => new Promise((resolve) => answers.push(resolve)) });
  const post = (what: string) => app.request(`/api/project/alpha/${what}`, { method: "POST" });
  const started = post(command);
  await vi.waitFor(() => expect(answers).toHaveLength(1));
  const stopped = post("stop");
  await new Promise((resolve) => setTimeout(resolve, 50));
  for (const answer of answers) answer([{ name: "alpha", dir, panes: [] }]);
  expect(await (await stopped).json()).toMatchObject({ ok: true, status: "stopped" });
  expect(await (await started).json()).toMatchObject({
    detail: expect.stringContaining("the project was stopped"),
  });
});

it("a Stop ends a launch that waits for tmux to say whether the session runs", async () => {
  let answer = (_: { running: boolean }): void => undefined;
  presence.mockReturnValue(new Promise((resolve) => (answer = resolve)));
  const app = createApp({ readSessions: async () => [{ name: "alpha", dir, panes: [] }] });
  const post = (what: string) => app.request(`/api/project/alpha/${what}`, { method: "POST" });
  const started = post("launch");
  await vi.waitFor(() => expect(presence).toHaveBeenCalled());
  const stopped = post("stop");
  await new Promise((resolve) => setTimeout(resolve, 50));
  answer({ running: false });
  expect(await (await stopped).json()).toMatchObject({ ok: true, status: "stopped" });
  expect(await (await started).json()).toMatchObject({
    detail: expect.stringContaining("the project was stopped"),
  });
});

it.each(["project.launch", "project.openTerminal"])(
  "a Stop ends a %s that waits for tmux",
  async (action) => {
    let answer = (_: { running: boolean }): void => undefined;
    presence.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    const getProject = () => ({ name: "alpha", dir }) as RegisteredProject;
    const started = (
      action === "project.launch"
        ? projectLaunchHandler({ name: "alpha" }, { getProject })
        : projectOpenTerminalHandler(
            { name: "alpha" },
            { getProject, activateProject: async () => undefined },
          )
    ).catch((error: unknown) => error);
    await vi.waitFor(() => expect(presence).toHaveBeenCalled());
    const stopped = projectStopHandler({ name: "alpha" }, { getProject });
    await new Promise((resolve) => setTimeout(resolve, 50));
    answer({ running: false });
    expect(await stopped).toMatchObject({ stopped: true });
    expect(await started).toMatchObject({
      message: expect.stringContaining("the project was stopped"),
    });
  },
);

const start = {
  "project.launch": () => projectLaunchHandler({ name: "alpha" }, { getProject: () => null }),
  "project.openTerminal": () =>
    projectOpenTerminalHandler(
      { name: "alpha" },
      { getProject: () => null, activateProject: async () => undefined },
    ),
  "project.restart": () => projectRestartHandler({ name: "alpha" }, { getProject: () => null }),
};
it.each(["project.launch", "project.openTerminal", "project.restart"] as const)(
  "a Stop ends a %s that still looks for the folder of its session",
  async (action) => {
    // It runs while its folder is asked for, and has ended after that.
    presence.mockResolvedValueOnce({ running: true });
    let answer = (_: string): void => undefined;
    folderOf.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    const started = start[action]().catch((error: unknown) => error);
    await vi.waitFor(() => expect(folderOf).toHaveBeenCalled());
    const getProject = () => ({ name: "alpha", dir }) as RegisteredProject;
    const stopped = projectStopHandler({ name: "alpha" }, { getProject });
    await new Promise((resolve) => setTimeout(resolve, 50));
    answer(dir);
    expect(await stopped).toMatchObject({ stopped: true });
    expect(await started).toMatchObject({
      message: expect.stringContaining("the project was stopped"),
    });
  },
);

it("a Stop ends a project.openTerminal whose project is still being activated", async () => {
  let answer = (): void => undefined;
  const activateProject = vi.fn(() => new Promise<void>((resolve) => (answer = resolve)));
  const getProject = () => ({ name: "alpha", dir }) as RegisteredProject;
  const started = projectOpenTerminalHandler(
    { name: "alpha" },
    { getProject, activateProject },
  ).catch((error: unknown) => error);
  await vi.waitFor(() => expect(activateProject).toHaveBeenCalled());
  const stopped = projectStopHandler({ name: "alpha" }, { getProject });
  await new Promise((resolve) => setTimeout(resolve, 50));
  answer();
  expect(await stopped).toMatchObject({ stopped: true });
  expect(await started).toMatchObject({
    message: expect.stringContaining("the project was stopped"),
  });
});

describe.each(["launch", "restart"])("a %s while the project already starts", (command) => {
  const starting = { error: expect.stringContaining('"alpha" is already starting') };
  const alpha = () => [{ name: "alpha", dir, panes: [] }];
  /** A start that has begun, and what each later look at the sessions waits for. */
  const begun = async () => {
    const answers: ((sessions: SessionInfo[]) => void)[] = [];
    const app = createApp({ readSessions: () => new Promise((resolve) => answers.push(resolve)) });
    const post = async (what: string) => {
      const answer = await app.request(`/api/project/alpha/${what}`, { method: "POST" });
      return [answer.status, await answer.json()];
    };
    const first = post("restart");
    await vi.waitFor(() => expect(answers).toHaveLength(1));
    const start = async () => {
      answers[0]!(alpha());
      await vi.waitFor(() => expect(projectIsStarting("alpha")).toBe(true));
    };
    const end = async () => {
      const stopped = post("stop");
      await vi.waitFor(() => expect(projectIsStarting("alpha")).toBe(false));
      await first;
      for (const answer of answers) answer([]);
      await stopped;
    };
    return { answers, post, start, end };
  };

  it("is refused without asking tmux", async () => {
    const { answers, post, start, end } = await begun();
    await start();
    expect(await post(command)).toMatchObject([409, starting]);
    expect(answers).toHaveLength(1);
    await end();
  });

  // A restart ends the session first, so then the look finds none.
  it("is refused when that began during its look, not called unknown", async () => {
    const { answers, post, start, end } = await begun();
    const second = post(command);
    await vi.waitFor(() => expect(answers).toHaveLength(2));
    await start();
    answers[1]!([]);
    expect(await second).toMatchObject([409, starting]);
    await end();
  });
});
