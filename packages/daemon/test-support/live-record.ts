import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, relative } from "node:path";
import type { Reporter, TestModule, Vitest } from "vitest/node";
import type { LiveLane } from "./live-tests.ts";

/** The slowest file takes four minutes in CI. */
export const FILE_LIMIT_MS = 10 * 60_000;

/** What one job ran. scripts/check-live-parts.mjs puts these together. */
export interface LiveRecord {
  readonly lane: LiveLane;
  readonly part: string;
  /** False while it runs, so also after a job that was ended. */
  finished: boolean;
  readonly files: Record<
    string,
    { tests: number; skipped: number; failed: number; seconds: number }
  >;
}

const processes = () =>
  execFileSync("ps", ["-A", "-o", "pid=,ppid=,etime=,args="], {
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  })
    .split("\n")
    .filter(Boolean);

/** All processes under this one. Left alone they would hold the job's output open. */
function endChildren(lines: readonly string[]): void {
  const parents = lines.map((line) => line.trim().split(/\s+/u, 2).map(Number));
  const under = new Set([process.pid]);
  for (let size = 0; size !== under.size; ) {
    size = under.size;
    for (const [pid, parent] of parents) if (under.has(parent!)) under.add(pid!);
  }
  under.delete(process.pid);
  for (const pid of under)
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // It ended.
    }
}

/**
 * Writes down each live test file that ran, for CI. A file that hangs ends the
 * run after a limit, and the log then names it with everything that runs.
 */
export class LiveRecordReporter implements Reporter {
  readonly #record: LiveRecord;
  readonly #path: string;
  readonly #limitMs: number;
  #root = "";
  #limit: ReturnType<typeof setTimeout> | undefined;

  constructor(lane: LiveLane, path: string, limitMs = FILE_LIMIT_MS) {
    this.#record = { lane, part: "1/1", finished: false, files: {} };
    this.#path = path;
    this.#limitMs = limitMs;
  }
  onInit({ config }: Vitest): void {
    this.#root = config.root;
    if (config.shard)
      Object.assign(this.#record, { part: `${config.shard.index}/${config.shard.count}` });
    this.#save();
  }
  onTestModuleQueued(module: TestModule): void {
    this.#watch(this.#name(module));
  }
  onTestModuleEnd(module: TestModule): void {
    const states = [...module.children.allTests()].map((test) => test.result().state);
    const count = (state: string) => states.filter((other) => other === state).length;
    this.#record.files[this.#name(module)] = {
      tests: states.length,
      skipped: count("skipped"),
      // A file that can't be loaded fails without any test.
      failed: Math.max(count("failed"), module.state() === "failed" ? 1 : 0),
      seconds: Math.round(module.diagnostic().duration / 1000),
    };
    this.#save();
    this.#watch(`the end of ${this.#name(module)}`);
  }
  onTestRunEnd(): void {
    clearTimeout(this.#limit);
    this.#record.finished = true;
    this.#save();
  }
  #name = (module: TestModule) => relative(this.#root, module.moduleId);
  #save(): void {
    mkdirSync(dirname(this.#path), { recursive: true });
    writeFileSync(this.#path, `${JSON.stringify(this.#record, null, 2)}\n`);
  }
  #watch(what: string): void {
    clearTimeout(this.#limit);
    this.#limit = setTimeout(() => {
      const lines = processes();
      endChildren(lines);
      // Only once it is written: a long text to a pipe isn't, right after the call.
      process.stderr.write(
        `\nLive tests: ${what} took more than ${this.#limitMs / 60_000} minutes, so this run ends.\n` +
          `These processes ran (pid, parent, time, command):\n${lines.join("\n")}\n`,
        () => process.exit(1),
      );
    }, this.#limitMs);
  }
}

/** The reporters of a live config: Vitest's own, and the record when CI asks for one. */
export function liveReporters(lane: LiveLane): { reporters?: (string | Reporter)[] } {
  const path = process.env.TMUX_IDE_LIVE_RECORD;
  if (!path) return {};
  const actions = process.env.GITHUB_ACTIONS ? ["github-actions"] : [];
  return { reporters: ["default", ...actions, new LiveRecordReporter(lane, path)] };
}
