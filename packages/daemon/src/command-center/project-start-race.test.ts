import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  WorkspaceRegistry,
  _setDefaultWorkspaceRegistryForTests,
} from "../lib/workspace-registry.ts";
import { projectIsStarting } from "../lib/project-start.ts";
import type { SessionInfo } from "./discovery.ts";
import { createApp } from "./server.ts";

vi.mock("@tmux-ide/tmux-bridge", async (original) => ({
  ...(await original<object>()),
  getSessionState: () => ({ running: false }),
}));
// A start that goes on until it is stopped.
vi.mock("../lib/cli-command.ts", async (original) => ({
  ...(await original<object>()),
  resolveCliCommand: () => ["/bin/sh", "-c", "exec sleep 30"],
}));

let dir: string;
beforeEach(async () => {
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
