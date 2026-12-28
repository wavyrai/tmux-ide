import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { liveSessionIdForNativeIdentity } from "../terminal/protocol/live-session-identity.ts";
import {
  randomSendText,
  receivedText,
  recordedInput,
  recordInput,
  SEND_TEXTS,
} from "./__tests__/send-texts.ts";
import { createServerGenerationFencedTmuxRunner } from "./tmux-server-generation-runner.ts";
import { createTmuxSessionMutationFence } from "./tmux-session-mutation-fence.ts";
import { WorkspaceMultiplexerAuthority } from "./workspace-multiplexer-verbs.ts";
import { WorkspaceRegistry } from "./workspace-registry.ts";

const stock = spawnSync("which", ["tmux"], { encoding: "utf8" }).stdout.trim();
const generation = "11111111-1111-4111-8111-111111111111";
const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

/**
 * A real tmux, and the daemon's own runner for it with both of its checks. The
 * bundled tmux's own path has its test in authored-native-completion-live.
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

it.skipIf(!stock).each([true, false])(
  "a text with several lines arrives byte for byte (Enter: %s)",
  async (submit) => {
    const { dir, tmux, run, inSession } = rig(stock);
    const registry = new WorkspaceRegistry({
      dir: join(dir, "registry"),
      listSessions: () => ["work"],
    });
    registry.add({ name: "work", sessionName: "work", projectDir: dir });
    const multiplexer = new WorkspaceMultiplexerAuthority({
      daemonInstanceId: generation,
      registry,
      io: { runTmux: run, canonicalProjectDir: (path) => path },
    });
    const file = join(dir, "input");
    const pane = tmux(
      ...["new-window", "-d", "-P", "-F", "#{pane_id}", "-t", "=work:"],
      recordInput(file),
    );
    tmux("set-option", "-p", "-t", pane, "@tmux_ide_pane_id", "pane.a");
    await vi.waitFor(() => expect(existsSync(file)).toBe(true), 5_000);
    const texts = [
      // Too long in quotes for one tmux command, in released versions as well.
      ...Object.entries(SEND_TEXTS).filter(([name]) => name !== "only quotes"),
      ...Array.from({ length: 40 }, (_, seed) => [`random ${seed}`, randomSendText(seed + 1)]),
    ] as [string, string][];
    for (const [name, text] of texts) {
      const from = readFileSync(file).length;
      await inSession(() =>
        multiplexer.mutate({
          operationId: randomUUID(),
          expectedDaemonInstanceId: generation,
          intent: {
            ...{ verb: "workspace.pane.send", workspaceName: "work", origin: "sdk" },
            ...{ semanticPaneId: "pane.a", text, submit },
          },
        }),
      );
      const expected = receivedText(text, submit);
      expect(await recordedInput(file, from, expected), name).toBe(expected);
    }
  },
  60_000,
);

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
