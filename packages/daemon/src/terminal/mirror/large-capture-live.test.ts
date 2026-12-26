import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { CanonicalTerminalReplicaUpdate } from "@tmux-ide/contracts";
import { applyTerminalReplicaUpdate } from "@tmux-ide/core";
import { resolveTmuxExecutable } from "../../lib/tmux-client-execution.ts";
import { ImpatientChannel } from "./__tests__/impatient-channel.ts";
import type { MirrorChannelHandlers } from "./control-channel.ts";
import { MirrorService } from "./mirror-service.ts";
import { SessionRuntimeTerminalReplicaOwner } from "../session-runtime/terminal-replica-owner.ts";

/**
 * #1067, against a real tmux on a private socket: a capture that is late or
 * far too large is the affair of its own pane. The pane beside it keeps its
 * subscription and echoes typing once the large reply has passed, and the pane
 * itself opens with less history. Runs against TMUX_IDE_BOUNDARY_TEST_BINARY
 * when set, else the tmux on PATH.
 */
const binary = process.env.TMUX_IDE_BOUNDARY_TEST_BINARY ?? resolveTmuxExecutable();
/** 40,000 full rows of 1,000 columns: about 40 MB of text, over twice the cap. */
const COLUMNS = 1_000;
const PRINTED = 40_000;

describe("a capture that is late or too large", () => {
  it.each([
    ["too large", 0],
    ["late, and too large", 2],
  ])(
    "costs the pane beside it nothing but time: %s",
    async (_name, late) => {
      ImpatientChannel.late = late;
      const root = mkdtempSync("/tmp/lcl-");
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
      const owners: SessionRuntimeTerminalReplicaOwner[] = [];
      let mirror: MirrorService | undefined;
      try {
        tmux("new-session", "-d", "-s", "holder", "-x", "80", "-y", "24", "cat");
        tmux("set-option", "-g", "history-limit", String(PRINTED + 5_000));
        tmux(
          ...["new-session", "-d", "-s", "work", "-x", String(COLUMNS), "-y", "20"],
          `yes ${"x".repeat(COLUMNS)} | head -n ${PRINTED}; printf 'LARGE\\n\\033]2;filled\\007'; exec cat`,
        );
        tmux("set-option", "-t", "work", "status", "off");
        const large = tmux("display-message", "-p", "-t", "work", "#{pane_id}");
        await vi.waitFor(
          () => expect(tmux("display-message", "-p", "-t", large, "#{pane_title}")).toBe("filled"),
          { timeout: 60_000, interval: 100 },
        );
        const beside = tmux(
          ...["new-window", "-d", "-P", "-F", "#{pane_id}", "-t", "work", "exec cat"],
        );

        let channels = 0;
        const exits: (string | null)[] = [];
        const service = new MirrorService({
          executable: binary,
          socketPath,
          configFile: "/dev/null",
          createIo: (session, handlers: MirrorChannelHandlers) => {
            channels += 1;
            return new ImpatientChannel({
              executable: binary,
              socketPath,
              configFile: "/dev/null",
              session,
              handlers: {
                ...handlers,
                onExit: (reason) => {
                  exits.push(reason);
                  handlers.onExit(reason);
                },
              },
            });
          },
        });
        mirror = service;
        const retention = await service.retainSession("work");
        const panes = (await service.describeSession("work")).panes;
        const open = async (runtime: string) => {
          const semantic = panes.find(
            (pane) => (pane.title === "filled") === (runtime === large),
          )!.semanticPaneId;
          const view = {
            ended: false,
            state: null as Parameters<typeof applyTerminalReplicaUpdate>[0],
          };
          const owner = new SessionRuntimeTerminalReplicaOwner(
            randomUUID(),
            "work",
            semantic,
            service,
            { incarnation: randomUUID(), initialRevision: 0, onFault: () => (view.ended = true) },
          );
          owners.push(owner);
          const text = () =>
            (view.state?.snapshot?.grid ?? [])
              .map((row) =>
                row.cells
                  .map((cell) => cell.grapheme)
                  .join("")
                  .trimEnd(),
              )
              .join("\n");
          const started = owner.subscribe((update: CanonicalTerminalReplicaUpdate) => {
            view.state =
              applyTerminalReplicaUpdate(
                update.type === "terminal.seed" ? null : view.state,
                update,
              ).state ?? view.state;
          });
          return { view, text, started };
        };
        const until = async (check: () => boolean, timeout = 30_000) => {
          const from = performance.now();
          await vi.waitFor(() => expect(check()).toBe(true), { timeout, interval: 5 });
          return Math.round(performance.now() - from);
        };

        const sibling = await open(beside);
        await sibling.started;
        tmux("send-keys", "-t", beside, "before", "Enter");
        const usual = await until(() => sibling.text().includes("before"));

        // The large capture is asked for, and typing goes to the pane beside it.
        const from = performance.now();
        const wide = await open(large);
        // The late captures fail this open twice at most; a person tries again.
        let opening = wide;
        let opened = wide.started.then(
          () => true,
          () => false,
        );
        // Someone types beside it, all the while.
        let done = false;
        const echoes: number[] = [];
        const typing = (async () => {
          for (let line = 0; !done; line++) {
            tmux("send-keys", "-t", beside, `line-${line}.`, "Enter");
            echoes.push(await until(() => sibling.text().includes(`line-${line}.`)));
          }
        })();
        typing.catch(() => undefined);
        for (let retry = 0; !(await opened) && retry < 5; retry++) {
          service.liftRecoveryHolds(
            "work",
            panes.map((pane) => pane.semanticPaneId),
          );
          opening = await open(large);
          opened = opening.started.then(
            () => true,
            () => false,
          );
        }
        await until(() => opening.text().includes("LARGE"));
        const shown = Math.round(performance.now() - from);
        done = true;
        await typing;
        const longest = Math.max(...echoes);
        tmux("send-keys", "-t", large, "typed", "Enter");
        const typed = await until(() => opening.text().includes("typed"));

        expect(exits).toEqual([]);
        expect(channels).toBe(1);
        expect(sibling.view.ended).toBe(false);
        process.stderr.write(
          `[large-capture] ${tmux("display-message", "-p", "#{version}")}: echo beside it ${usual} ms ` +
            `before, ${longest} ms at most during (${echoes.length} lines); its own screen after ${shown} ms, echo ${typed} ms, ` +
            `history ${opening.view.state?.snapshot?.history.length} rows\n`,
        );
        await retention.close();
      } finally {
        for (const owner of owners) await owner.dispose().catch(() => undefined);
        await mirror?.dispose().catch(() => undefined);
        spawnSync(binary, ["-S", socketPath, "kill-server"], { env });
        rmSync(root, { recursive: true, force: true });
      }
    },
    180_000,
  );
});
