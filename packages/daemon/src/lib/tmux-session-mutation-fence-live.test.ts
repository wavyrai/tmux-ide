import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { randomSendText, SEND_TEXTS } from "./__tests__/send-texts.ts";
import { createTmuxSessionMutationFence } from "./tmux-session-mutation-fence.ts";
import { createServerGenerationFencedTmuxRunner } from "./tmux-server-generation-runner.ts";
import { liveSessionIdForNativeIdentity } from "./live-session-identity.ts";

it.skipIf(spawnSync("tmux", ["-V"], { stdio: "ignore" }).status !== 0)(
  "uses exact selected session context and rejects replacement before mutation",
  async () => {
    const root = mkdtempSync("/tmp/tmux-session-fence-");
    const socket = join(root, "s");
    const executable = realpathSync(execFileSync("which", ["tmux"], { encoding: "utf8" }).trim());
    const native = (args: readonly string[]) =>
      execFileSync(executable, ["-S", socket, "-f", "/dev/null", ...args], {
        encoding: "utf8",
        timeout: 5000,
        env: { ...process.env, HOME: root, TMUX: "", TMUX_PANE: "" },
        cwd: root,
      }).trim();
    try {
      native(["new-session", "-d", "-s", "owned", "sleep 300"]);
      native(["new-session", "-d", "-s", "owned-other", "sleep 300"]);
      const [pid, id, created] = native([
        "list-sessions",
        "-F",
        "#{pid}\t#{session_id}\t#{session_created}\t#{session_name}",
      ])
        .split("\n")
        .find((row) => row.endsWith("\towned"))!
        .split("\t");
      const liveSessionId = liveSessionIdForNativeIdentity(pid!, id!, created!);
      const fence = createTmuxSessionMutationFence();
      const run = fence.wrap(
        createServerGenerationFencedTmuxRunner({
          executablePath: executable,
          socketSelector: { kind: "path", path: socket },
        }),
      );
      const execute = (mutate: () => Promise<string>) =>
        fence.execute({
          liveSessionId,
          sessionName: "owned",
          run: async (args) => native(args),
          mutate,
        });
      await execute(async () => run(["set-option", "-t", "=owned:", "@fence-proof", "selected"]));
      expect(native(["show-options", "-qv", "-t", "=owned:", "@fence-proof"])).toBe("selected");
      expect(native(["show-options", "-qv", "-t", "=owned-other:", "@fence-proof"])).toBe("");
      // Both fences put the command in quotes; every value must come through whole.
      const values = Object.values(SEND_TEXTS).filter((value) => value.length < 1_000);
      for (const value of [
        ...values,
        ...Array.from({ length: 20 }, (_, i) => randomSendText(i + 1)),
      ]) {
        await execute(async () => run(["set-buffer", "-b", "text", "--", value]));
        const saved = execFileSync(executable, ["-S", socket, "save-buffer", "-b", "text", "-"]);
        expect(saved.toString("utf8")).toBe(value);
      }
      // A list that is longer than an ordinary answer may be, in both fences as well (#1238).
      native(["set-option", "-g", "@long", "x".repeat(10_000)]);
      const long = ["display-message", "-p", "#{@long}".repeat(8)];
      await expect(execute(async () => run(long))).rejects.toThrow();
      expect(await execute(async () => run(long, { inventory: true }))).toHaveLength(80_000);
      const runAsync = fence.wrapAsync(async (args) => native(args));
      await execute(() => runAsync(["set-option", "-t", "=owned:", "@fence-proof", "async"]));
      expect(native(["show-options", "-qv", "-t", "=owned:", "@fence-proof"])).toBe("async");
      // Without a selected session the command goes as it is.
      expect(await runAsync(["display-message", "-p", "-t", "=owned-other:", "#S"])).toBe(
        "owned-other",
      );
      await expect(
        execute(async () => {
          native(["rename-session", "-t", "=owned", "moved"]);
          native(["new-session", "-d", "-s", "owned", "sleep 300"]);
          return await runAsync(["set-option", "-t", "=owned:", "@fence-proof", "wrong"]);
        }),
      ).rejects.toThrow("Selected live tmux session changed before mutation");
      expect(native(["show-options", "-qv", "-t", "=owned:", "@fence-proof"])).toBe("");
      native(["kill-session", "-t", "=owned"]);
      native(["rename-session", "-t", "=moved", "owned"]);
      await expect(
        execute(async () => {
          native(["kill-session", "-t", "=owned"]);
          native(["new-session", "-d", "-s", "owned", "sleep 300"]);
          return run(["set-option", "-t", "=owned:", "@fence-proof", "wrong"]);
        }),
      ).rejects.toThrow("Selected live tmux session changed before mutation");
      expect(native(["show-options", "-qv", "-t", "=owned:", "@fence-proof"])).toBe("");
    } finally {
      spawnSync(executable, ["-S", socket, "kill-server"], { stdio: "ignore" });
      expect(
        spawnSync(executable, ["-S", socket, "list-sessions"], { stdio: "ignore" }).status,
      ).not.toBe(0);
      rmSync(root, { recursive: true, force: true });
    }
  },
);
