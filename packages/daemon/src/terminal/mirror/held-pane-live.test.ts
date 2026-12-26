import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { resolveTmuxExecutable } from "../../lib/tmux-client-execution.ts";
import { ImpatientChannel } from "./__tests__/impatient-channel.ts";
import { MirrorService } from "./mirror-service.ts";
import { MirrorPaneHeldError } from "./pane-hold.ts";
import { SessionRuntimeTerminalReplicaOwner } from "../session-runtime/terminal-replica-owner.ts";

/**
 * #872, against a real tmux on a private socket: a pane whose screen alone is
 * over the size cap (#1067: history is left out first) fails its opens, is
 * then held, and the refusal says so (with the time left and "too-large"). A
 * person's retry asks tmux inside the hold, and `clear-history`, once the
 * screen is small, ends even a long hold within about a second, which is
 * when tmux reports the pane's new history size. Runs against
 * TMUX_IDE_BOUNDARY_TEST_BINARY when set, else the tmux on PATH; skipped on
 * tmux-ide's own tmux, which opens such a pane (#873).
 */
const binary = process.env.TMUX_IDE_BOUNDARY_TEST_BINARY ?? resolveTmuxExecutable();
const COLUMNS = 1_000;
const ROWS = 600;
/**
 * Every cell has its own two colours, some 35 bytes of them: a screen of
 * 600,000 cells is about 21 MB of text, over the 16 MiB cap.
 */
const PRINTED = 700;
const LINE = Array.from({ length: COLUMNS }, (_, cell) => {
  const shade = 100 + (cell % 100);
  return `\x1b[38;2;${shade};${shade};201;48;2;${300 - shade};101;102mx`;
}).join("");

describe("a pane whose screen is over the size cap", () => {
  it.for([
    ["captured in time", 0],
    ["captured late", Infinity],
  ] as const)(
    "%s: is held, says why, and opens soon after clear-history",
    async ([name, late], { skip }) => {
      ImpatientChannel.late = late;
      const root = mkdtempSync("/tmp/hpl-");
      const socketPath = join(root, "t.sock");
      const env = { ...process.env, HOME: root, TMUX: "", LC_ALL: "en_US.UTF-8" };
      const tmux = (...args: string[]) => {
        const result = spawnSync(binary, ["-S", socketPath, "-f", "/dev/null", ...args], {
          env,
          encoding: "utf8",
          timeout: 10_000,
        });
        if (result.status !== 0) throw new Error(`tmux ${args[0]}: ${result.stderr}`);
        return result.stdout.trim();
      };
      let mirror: MirrorService | undefined;
      let serverStarted = false;
      try {
        tmux("new-session", "-d", "-s", "holder", "-x", "80", "-y", "24", "cat");
        serverStarted = true;
        writeFileSync(join(root, "fill"), `${LINE}\n`.repeat(PRINTED));
        tmux("set-option", "-g", "history-limit", String(PRINTED + 5_000));
        tmux(
          "new-session",
          "-d",
          "-s",
          "wide",
          "-x",
          String(COLUMNS),
          "-y",
          String(ROWS),
          `cat ${join(root, "fill")}; printf '\\033[0m\\033]2;filled\\007'; exec cat`,
        );
        tmux("set-option", "-t", "wide", "status", "off");
        await vi.waitFor(
          () => expect(tmux("display-message", "-p", "-t", "wide", "#{pane_title}")).toBe("filled"),
          { timeout: 90_000, interval: 100 },
        );
        expect(
          Number(tmux("display-message", "-p", "-t", "wide", "#{history_size}")),
        ).toBeGreaterThan(PRINTED - ROWS - 10);

        // tmux-ide's own tmux seeds a pane over the native capture's budget from
        // its newest rows (#873), so this pane opens there: no hold to test.
        const nativeServer =
          spawnSync(
            binary,
            [
              "-S",
              socketPath,
              "capture-pane",
              "-p",
              "-V",
              "-R",
              "-S",
              "0",
              "-E",
              "0",
              "-t",
              "wide",
            ],
            { env, encoding: "utf8", timeout: 10_000 },
          ).status === 0;
        if (nativeServer)
          skip("tmux-ide's tmux opens this pane from its newest rows (#873): nothing is held");

        const service = new MirrorService({
          executable: binary,
          socketPath,
          configFile: "/dev/null",
          createIo: (session, handlers) =>
            new ImpatientChannel({
              executable: binary,
              socketPath,
              configFile: "/dev/null",
              session,
              handlers,
            }),
        });
        mirror = service;
        // A stream keeps the session's channel (its layout subscription); so
        // does this, or each open would get a new channel with no hold.
        const retention = await service.retainSession("wide");
        const pane = (await service.describeSession("wide")).panes[0]!.semanticPaneId;
        /** One open: "opened", the plain failure's message, or the hold. */
        const open = async (): Promise<"opened" | string | MirrorPaneHeldError> => {
          const owner = new SessionRuntimeTerminalReplicaOwner(
            randomUUID(),
            "wide",
            pane,
            service,
            {
              incarnation: randomUUID(),
              initialRevision: 0,
            },
          );
          let seeded = false;
          try {
            await owner.subscribe((update) => {
              if (update.type === "terminal.seed") seeded = true;
            });
            await vi.waitFor(() => expect(seeded).toBe(true), { timeout: 20_000, interval: 20 });
            return "opened";
          } catch (error) {
            return error instanceof MirrorPaneHeldError ? error : String(error);
          } finally {
            await owner.dispose().catch(() => undefined);
          }
        };

        // Real failures, then a refusal that says it is one. On a busy machine
        // the larger captures fail by their time first, and a refusal can come
        // before the rest of the last one has told its size.
        let failures = 0;
        let hold: MirrorPaneHeldError["hold"] | null = null;
        for (const from = performance.now(); performance.now() - from < 60_000; ) {
          const result = await open();
          if (result instanceof MirrorPaneHeldError) {
            expect(failures).toBeGreaterThanOrEqual(2);
            hold = result.hold;
            if (hold.why === "too-large") break;
            await new Promise((resolve) => setTimeout(resolve, 50));
          } else {
            expect(result).toBe("Error: Native terminal recovery failed");
            failures += 1;
          }
        }
        expect(hold?.why).toBe("too-large");
        expect(hold!.retryInMs).toBeGreaterThan(0);

        // A person's retry asks tmux inside the hold; each failure doubles it.
        // Late captures say only one at a time that they are too large, so there
        // it takes more retries until the smallest one fails again.
        let longest = 0;
        for (const from = performance.now(); longest <= 8_000; ) {
          expect(performance.now() - from).toBeLessThan(60_000);
          service.liftRecoveryHolds("wide", [pane]);
          expect(await open()).toBe("Error: Native terminal recovery failed");
          const longer = await open();
          if (longer instanceof MirrorPaneHeldError)
            longest = Math.max(longest, longer.hold.retryInMs);
          else expect(longer).toBe("Error: Native terminal recovery failed");
        }

        // clear-history: the pane opens long before that 16 s hold ends.
        ImpatientChannel.late = 0;
        tmux("send-keys", "-R", "-t", "wide");
        const clearedAt = performance.now();
        tmux("clear-history", "-t", "wide");
        let opened = false;
        while (!opened && performance.now() - clearedAt < 6_000) {
          const result = await open();
          if (result === "opened") opened = true;
          else {
            expect(result).toBeInstanceOf(MirrorPaneHeldError);
            await new Promise((resolve) => setTimeout(resolve, 100));
          }
        }
        const elapsedMs = performance.now() - clearedAt;
        expect(opened).toBe(true);
        await retention.close();
        process.stderr.write(
          `[held-pane, ${name}] ${tmux("display-message", "-p", "#{version}")}: first hold ${hold!.retryInMs} ms after ${failures} failures, ` +
            `opened ${elapsedMs.toFixed(0)} ms after clear-history\n`,
        );
      } finally {
        await mirror?.dispose().catch(() => undefined);
        if (serverStarted) spawnSync(binary, ["-S", socketPath, "kill-server"], { env });
        rmSync(root, { recursive: true, force: true });
      }
    },
    240_000,
  );
});
