import { spawn, type ChildProcess } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { createFixtureReaper, fixturePids } from "./__fixtures__/fixture-reaper.js";

const FIXTURE = fileURLToPath(new URL("./__fixtures__/fake-acp-agent.mjs", import.meta.url));

const started: ChildProcess[] = [];
afterEach(() => {
  for (const child of started.splice(0)) child.kill("SIGKILL");
});

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitFor(check: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe("fixture reaper", () => {
  it("kills a registered fixture and its grandchild, then empties the registry", async () => {
    const reaper = createFixtureReaper();
    const agent = spawn(process.execPath, [FIXTURE], {
      env: { ...process.env, ...reaper.env, FAKE_ACP_GRANDCHILD_PID_FILE: "/dev/null" },
      stdio: ["pipe", "ignore", "ignore"],
    });
    started.push(agent);
    await waitFor(() => reaper.alive().length === 2, "the agent and grandchild to register");
    const [first, second] = reaper.alive();
    await reaper.reap();
    expect(fixturePids([first!, second!])).toEqual([]);
    expect(readFileSync(reaper.env.FAKE_ACP_REGISTRY, "utf8")).toBe("");
    reaper.dispose();
  });

  it("never kills a registered pid that no longer runs a fixture", async () => {
    const reaper = createFixtureReaper();
    // Stands in for an unrelated process that was given a dead fixture's pid.
    const other = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      stdio: "ignore",
      detached: true,
    });
    started.push(other);
    const pid = other.pid!;
    await waitFor(() => isAlive(pid), "the other process");
    appendFileSync(reaper.env.FAKE_ACP_REGISTRY, `${pid}\n`);
    expect(fixturePids([pid])).toEqual([]);
    expect(reaper.alive()).toEqual([]);
    await reaper.reap();
    expect(isAlive(pid)).toBe(true);
    reaper.dispose();
  });
});
