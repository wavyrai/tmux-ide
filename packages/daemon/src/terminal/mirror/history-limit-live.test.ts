// #861, owner decision of 30 Nov 2026: the daemon raises tmux's global
// history-limit to 10,000 lines when it attaches, and never lowers it.
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { historyLimitRaise, MINIMUM_HISTORY_LIMIT } from "./control-channel.ts";
import { MirrorService } from "./mirror-service.ts";
import { DAEMON_HISTORY_ROW_CAP } from "../session-runtime/terminal-interpreter-backend.ts";

const hasTmux = spawnSync("tmux", ["-V"], { stdio: "ignore" }).status === 0;

describe.skipIf(!hasTmux)("the server's history-limit after the daemon attaches", () => {
  it.each([
    { name: "tmux's default", before: null, after: "10000" },
    { name: "a lower limit", before: "3000", after: "10000" },
    { name: "a larger limit", before: "50000", after: "50000" },
  ])(
    "$name becomes $after, and new panes get it",
    async ({ before, after }) => {
      const root = mkdtempSync("/tmp/tmi-history-limit-");
      const socketPath = join(root, "tmux.sock");
      const tmux = (...args: string[]) =>
        execFileSync("tmux", ["-S", socketPath, "-f", "/dev/null", ...args], {
          encoding: "utf8",
          env: { ...process.env, TMUX: "" },
          timeout: 2_000,
        }).trimEnd();
      // MirrorService's own channel, as the daemon builds it: no injected
      // createIo, and the kitty setup shares the reply queue.
      const mirror = new MirrorService({
        socketPath,
        configFile: "/dev/null",
        kittyGraphics: true,
      });
      try {
        tmux("new-session", "-d", "-s", "limits", "sleep 600");
        if (before) tmux("set-option", "-g", "history-limit", before);
        const layout = await mirror.subscribeLayout("limits", () => undefined);
        // The kitty setup goes out just before the limit is read, so once it
        // has landed, give the read and any set-option time to land too.
        await vi.waitFor(
          () =>
            expect(tmux("show-environment", "-g", "TMUX_IDE_GRAPHICS")).toBe(
              "TMUX_IDE_GRAPHICS=kitty",
            ),
          { timeout: 5_000 },
        );
        await new Promise((resolve) => setTimeout(resolve, 500));
        await vi.waitFor(() => expect(tmux("show-options", "-gv", "history-limit")).toBe(after), {
          timeout: 5_000,
        });
        tmux("new-window", "-d", "-t", "limits", "sleep 600");
        expect(tmux("display-message", "-p", "-t", "limits:1", "#{history_limit}")).toBe(after);
        await layout.close();
      } finally {
        await mirror.dispose();
        spawnSync("tmux", ["-S", socketPath, "kill-server"], { stdio: "ignore" });
        rmSync(root, { recursive: true, force: true });
      }
    },
    20_000,
  );
});

describe("historyLimitRaise", () => {
  it("raises only a numeric limit below the minimum", () => {
    expect(historyLimitRaise("2000", 10_000)).toBe("set-option -g history-limit 10000");
    expect(historyLimitRaise(" 9999\n", 10_000)).toBe("set-option -g history-limit 10000");
    for (const current of ["10000", "50000", undefined, "", "abc", "-1", "2e3"])
      expect(historyLimitRaise(current, 10_000)).toBeNull();
    expect(() => historyLimitRaise("2000", 0)).toThrow(RangeError);
  });

  it("uses the daemon's per-pane row cap as the production minimum", () => {
    expect(MINIMUM_HISTORY_LIMIT).toBe(DAEMON_HISTORY_ROW_CAP);
  });
});
