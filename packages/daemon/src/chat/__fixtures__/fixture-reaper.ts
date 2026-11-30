import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Every fake agent and grandchild a test file starts writes its pid to this
 * registry (FAKE_ACP_REGISTRY). `reap` SIGKILLs each one and its process
 * group whatever state the test left it in; `alive` lists any still running.
 * The fixture also exits on its own once its parent is gone, so a worker that
 * dies mid-test leaves nothing behind.
 */
export interface FixtureReaper {
  readonly env: { readonly FAKE_ACP_REGISTRY: string };
  readonly reap: () => Promise<void>;
  readonly alive: () => number[];
  readonly dispose: () => void;
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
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
  const alive = () => pids().filter(isAlive);
  return {
    env: { FAKE_ACP_REGISTRY: registry },
    alive,
    reap: async () => {
      for (const pid of alive()) {
        for (const target of [-pid, pid]) {
          try {
            process.kill(target, "SIGKILL");
          } catch {
            // Not a group leader, or already gone.
          }
        }
      }
      const deadline = Date.now() + 2000;
      while (alive().length > 0 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    },
    dispose: () => rmSync(dir, { recursive: true, force: true }),
  };
}
