import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";

/**
 * An ACP agent as a daemon child in its own process group, so Force stop and
 * Close reach whatever the agent started (shells, language servers) too.
 */

export interface AgentLaunch {
  readonly command: string;
  readonly args: readonly string[];
  readonly env: NodeJS.ProcessEnv;
}

export type AgentExit =
  | {
      readonly kind: "exited";
      readonly code: number | null;
      readonly signal: NodeJS.Signals | null;
    }
  | { readonly kind: "spawn_failed"; readonly message: string };

/** How the process sends a signal; tests pass a recorder. Defaults to `process.kill`. */
export type SignalSender = (target: number, signal: NodeJS.Signals) => void;

const STDERR_LINES = 50;
/** Each kept stderr line, and the unfinished one, is cut to this length. */
const STDERR_LINE_CHARS = 2000;

export class AgentProcess {
  readonly child: ChildProcessWithoutNullStreams;
  readonly exited: Promise<AgentExit>;
  private readonly stderrLines: string[] = [];
  private stderrPartial = "";
  private exit: AgentExit | null = null;
  /** Set once the group has had its last signal: the pid may then be reused. */
  private groupReleased = false;

  constructor(
    launch: AgentLaunch,
    cwd: string,
    private readonly sendSignal: SignalSender = (target, signal) => process.kill(target, signal),
  ) {
    this.child = spawn(launch.command, [...launch.args], {
      cwd,
      env: launch.env,
      stdio: ["pipe", "pipe", "pipe"],
      detached: true,
    });
    this.child.stderr.setEncoding("utf8");
    this.child.stderr.on("data", (chunk: string) => this.collectStderr(chunk));
    this.child.stdin.on("error", () => {});
    this.exited = new Promise((resolve) => {
      this.child.once("error", (error) => {
        if (this.child.pid === undefined) {
          this.exit = { kind: "spawn_failed", message: error.message };
          resolve(this.exit);
        }
      });
      this.child.once("exit", (code, signal) => {
        this.exit = { kind: "exited", code, signal };
        this.releaseGroup();
        resolve(this.exit);
      });
    });
  }

  get pid(): number | null {
    return this.child.pid ?? null;
  }

  get hasExited(): boolean {
    return this.exit !== null;
  }

  stderrTail(): readonly string[] {
    const partial = this.stderrPartial.trim();
    return partial.length > 0
      ? [...this.stderrLines, partial].slice(-STDERR_LINES)
      : [...this.stderrLines];
  }

  closeStdin(): void {
    if (!this.child.stdin.destroyed) this.child.stdin.end();
  }

  /**
   * Signals the whole group while the daemon still owns it. Once the leader's
   * exit is observed this does nothing: its pid, and so the group id, may
   * belong to an unrelated process by then.
   */
  signalGroup(signal: NodeJS.Signals): void {
    if (this.groupReleased) return;
    this.sendToGroup(signal);
  }

  /**
   * Runs in the leader's exit handler, in the same tick as Node reaps it: one
   * SIGKILL to the group reaches whatever the agent left behind (a group that
   * still has members keeps its id, so it cannot be reused before then). The
   * group is never signalled again.
   */
  private releaseGroup(): void {
    if (this.groupReleased) return;
    this.sendToGroup("SIGKILL");
    this.groupReleased = true;
  }

  private sendToGroup(signal: NodeJS.Signals): void {
    const pid = this.child.pid;
    if (pid === undefined) return;
    try {
      this.sendSignal(-pid, signal);
    } catch {
      // The group is already gone.
    }
  }

  private collectStderr(chunk: string): void {
    const parts = (this.stderrPartial + chunk).split("\n");
    this.stderrPartial = (parts.pop() ?? "").slice(0, STDERR_LINE_CHARS);
    for (const line of parts) {
      if (line.trim().length === 0) continue;
      this.stderrLines.push(line.slice(0, STDERR_LINE_CHARS));
      if (this.stderrLines.length > STDERR_LINES) this.stderrLines.shift();
    }
  }
}

export function waitWithTimeout<T>(promise: Promise<T>, ms: number): Promise<T | "timeout"> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve("timeout"), ms);
    void promise.then((value) => {
      clearTimeout(timer);
      resolve(value);
    });
  });
}
