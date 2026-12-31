import { execFileSync } from "node:child_process";
import { boundedTmuxRead } from "./bounded-tmux-read.ts";
import {
  captureUnixSocketIdentity,
  revalidateUnixSocketIdentity,
  type UnixSocketIdentity,
} from "./unix-socket-authority.ts";
import type { WorkspacePaneTmuxAuthority } from "./workspace-pane-creation.ts";

// One authority object belongs to one daemon generation. A runner created
// later in that generation must inherit its first server, not repin a new one.
const states = new WeakMap<WorkspacePaneTmuxAuthority, { identity: UnixSocketIdentity | null }>();

/**
 * Which socket a command goes to. Until a server answered there, whatever has
 * the name or the path; from then on that server's socket alone, and a command
 * fails once another one has its place. Nothing has to run when this is made:
 * tmux can start after the daemon, and a crashed one leaves its file (#1091).
 */
export function createTmuxSocketFence(
  authority: WorkspacePaneTmuxAuthority,
  executable: string,
  environment: NodeJS.ProcessEnv,
) {
  const { socketSelector: selector } = authority;
  const nameArgs = selector.kind === "name" ? ["-L", selector.name] : [];
  const query = [...nameArgs, "-N", "display-message", "-p", "#{socket_path}"];
  let state = states.get(authority);
  if (!state) {
    state = { identity: null };
    states.set(authority, state);
  }
  const shared = state;
  const pinned = () => ["-S", revalidateUnixSocketIdentity(shared.identity!)];
  const accept = (path: string) => {
    if (!shared.identity) shared.identity = captureUnixSocketIdentity(path.trimEnd());
    return pinned();
  };
  const unpinnedPath = (path: string): string[] => {
    try {
      return ["-S", captureUnixSocketIdentity(path).path];
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return ["-S", path];
      throw error;
    }
  };
  const options = {
    encoding: "utf8" as const,
    env: environment,
    timeout: 1_000,
    killSignal: "SIGKILL" as const,
    maxBuffer: 8_192,
  };
  const fence = {
    observe(identity: UnixSocketIdentity): void {
      revalidateUnixSocketIdentity(identity);
      if (!shared.identity) shared.identity = identity;
      revalidateUnixSocketIdentity(shared.identity);
    },
    resolve(): string[] {
      if (shared.identity) return pinned();
      if (selector.kind === "path") return unpinnedPath(selector.path);
      let path: string;
      try {
        path = execFileSync(executable, query, { ...options, stdio: ["ignore", "pipe", "pipe"] });
      } catch {
        return nameArgs;
      }
      return accept(path);
    },
    async resolveAsync(signal?: AbortSignal): Promise<string[]> {
      if (shared.identity) return pinned();
      if (selector.kind === "path") return unpinnedPath(selector.path);
      let path: string;
      try {
        path = await boundedTmuxRead(executable, query, {
          env: environment,
          signal,
          timeoutMs: 1000,
          maxBuffer: 8192,
        });
      } catch {
        if (signal?.aborted) signal.throwIfAborted();
        return nameArgs;
      }
      return accept(path);
    },
    /** After a command that a server answered: it can have started that server. */
    answered(): void {
      if (shared.identity) return;
      if (selector.kind === "path") accept(selector.path);
      else fence.resolve();
    },
    async answeredAsync(signal?: AbortSignal): Promise<void> {
      if (shared.identity) return;
      if (selector.kind === "path") accept(selector.path);
      else await fence.resolveAsync(signal);
    },
  };
  return fence;
}

/** True only before this exact authority has observed any live socket. */
export function isTmuxSocketUnbound(authority: WorkspacePaneTmuxAuthority): boolean {
  return !states.get(authority)?.identity;
}
