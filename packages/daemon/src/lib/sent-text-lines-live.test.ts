import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { liveSessionIdForNativeIdentity } from "../terminal/protocol/live-session-identity.ts";
import { SEND_TEXTS } from "./__tests__/send-texts.ts";
import { createServerGenerationFencedTmuxRunner } from "./tmux-server-generation-runner.ts";
import { createTmuxSessionMutationFence } from "./tmux-session-mutation-fence.ts";

const stock = spawnSync("which", ["tmux"], { encoding: "utf8" }).stdout.trim();
const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

/**
 * A real tmux, and the daemon's own runner for it with both of its checks. The
 * sends have their tests in pane-io-live and authored-native-completion-live.
 */
function rig(binary: string) {
  const dir = realpathSync(mkdtempSync("/tmp/sent-lines-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const socket = join(dir, "s");
  const executablePath = realpathSync(binary);
  const tmux = (...args: string[]) =>
    execFileSync(executablePath, ["-S", socket, "-f", "/dev/null", ...args], {
      encoding: "utf8",
      timeout: 5_000,
      env: { ...process.env, HOME: dir, TMUX: "" },
    }).trim();
  tmux("new-session", "-d", "-s", "work", "cat");
  cleanups.push(() => tmux("kill-server"));
  const identity = tmux("display-message", "-p", "#{pid} #{start_time} #{session_id}").split(" ");
  const [pid, startTime, id] = identity as [string, string, string];
  const created = tmux("display-message", "-p", "#{session_created}");
  const authority = { executablePath, socketSelector: { kind: "path" as const, path: socket } };
  const fence = createTmuxSessionMutationFence();
  const run = fence.wrap(createServerGenerationFencedTmuxRunner(authority, { pid, startTime }));
  const inSession = <T>(mutate: () => T) =>
    fence.execute({
      liveSessionId: liveSessionIdForNativeIdentity(pid, id, created),
      sessionName: "work",
      run: async (args) => tmux(...args),
      mutate: async () => mutate(),
    });
  return { dir, tmux, run, inSession };
}

it.skipIf(!stock)(
  "a new pane gets its folder, environment and command with line breaks",
  async () => {
    const { dir, run, inSession } = rig(stock);
    const cwd = join(dir, "a\n  # b");
    mkdirSync(cwd);
    const value = SEND_TEXTS["comment in the middle"]! + SEND_TEXTS.spaces!;
    const command = `printf '%s\n    # %s' "$PWD" "$LINES_VALUE" > '${dir}/out'\n  exec cat`;
    await inSession(() =>
      run(["new-window", "-d", "-t", "=work:", "-c", cwd, "-e", `LINES_VALUE=${value}`, command]),
    );
    const expected = `${cwd}\n    # ${value}`;
    await vi.waitFor(() => expect(readFileSync(join(dir, "out"), "utf8")).toBe(expected), 5_000);
  },
);
