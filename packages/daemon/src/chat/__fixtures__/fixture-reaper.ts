import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Every fake agent and grandchild a test file starts writes its pid to this
 * registry (FAKE_ACP_REGISTRY). `reap` SIGKILLs each registered pid that is
 * still a fixture process, whatever state the test left it in, and then
 * empties the registry. A registered pid is killed only after `ps` shows the
 * fixture's own command line on it, and never as a group: once a fixture has
 * exited, its pid may belong to an unrelated process. The fixture also exits
 * on its own once the test runner is gone, so a worker that dies mid-test
 * leaves nothing behind.
 */
export interface FixtureReaper {
  readonly env: { readonly FAKE_ACP_REGISTRY: string };
  readonly reap: () => Promise<void>;
  /** The registered pids that are still running a fixture. */
  readonly alive: () => number[];
  readonly dispose: () => void;
}

/** In the agent's argv (its script path) and the grandchild's (a comment in its -e code). */
const FIXTURE_COMMAND = /fake-acp-(agent\.mjs|grandchild)/;

/** Of `pids`, the ones whose current command line is a fixture's. */
export function fixturePids(pids: readonly number[]): number[] {
  if (pids.length === 0) return [];
  let out: string;
  try {
    out = execFileSync("ps", ["-o", "pid=,command=", "-p", pids.join(",")], {
      encoding: "utf8",
    });
  } catch {
    // ps exits 1 when none of the pids exists.
    return [];
  }
  return out.split("\n").flatMap((line) => {
    const match = /^\s*(\d+)\s+(.*)$/.exec(line);
    if (match === null || !FIXTURE_COMMAND.test(match[2]!)) return [];
    return [Number(match[1])];
  });
}

export function createFixtureReaper(): FixtureReaper {
  const dir = mkdtempSync(join(tmpdir(), "chat-891-reaper-"));
  const registry = join(dir, "pids");
  writeFileSync(registry, "");
  const pids = (): number[] => {
    let text: string;
    try {
      text = readFileSync(registry, "utf8");
    } catch {
      return [];
    }
    return [
      ...new Set(
        text
          .split("\n")
          .map((line) => Number(line))
          .filter((pid) => Number.isInteger(pid) && pid > 1),
      ),
    ];
  };
  const alive = () => fixturePids(pids());
  return {
    env: { FAKE_ACP_REGISTRY: registry },
    alive,
    reap: async () => {
      const targets = alive();
      for (const pid of targets) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // Already gone.
        }
      }
      const deadline = Date.now() + 2000;
      while (fixturePids(targets).length > 0 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      writeFileSync(registry, "");
    },
    dispose: () => rmSync(dir, { recursive: true, force: true }),
  };
}
