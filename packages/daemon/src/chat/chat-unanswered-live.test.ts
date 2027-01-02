/**
 * tmux stops answering at any point while the daemon makes a chat (#1238).
 * Whether tmux did the last thing or not: the same request, sent again, gives
 * one chat in one pane, and the daemon serves everybody else meanwhile.
 */
import { spawnSync } from "node:child_process";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { describe, expect, it } from "vitest";
import type { WorkspaceChatCreateArguments } from "@tmux-ide/contracts";
import { TmuxReadStopped } from "../lib/bounded-tmux-read.ts";
import { createServerGenerationFencedTmuxAsyncRunner } from "../lib/tmux-server-generation-runner.ts";
import {
  bench,
  chatOption,
  cleanups,
  hasTmux,
  paneFacts,
  useChatBenchHooks,
  waitForIdleShell,
} from "./__fixtures__/chat-runtime-bench.ts";
import { startsPlaceholder } from "./__fixtures__/fake-chat-tmux.ts";
import type { TmuxRun } from "./chat-panes.ts";
import { sendSignal } from "../../test-support/process-signal.ts";

const executable = spawnSync("sh", ["-c", "command -v tmux"], { encoding: "utf8" }).stdout.trim();
const LIMIT_MS = 800;
/** A daemon that is blocked by the frozen tmux stands still for at least LIMIT_MS. */
const LOOP_LIMIT_MS = 250;
useChatBenchHooks();

describe.skipIf(!hasTmux).sequential("a chat and a silent tmux", { timeout: 120_000 }, () => {
  type Placement = WorkspaceChatCreateArguments["placement"];
  async function rig(placement: Placement) {
    const b = bench();
    const [pid = "", startTime = ""] = b
      .run(["display-message", "-p", "#{pid} #{start_time}"])
      .trim()
      .split(" ");
    const real: TmuxRun = createServerGenerationFencedTmuxAsyncRunner(
      { executablePath: executable, socketSelector: { kind: "path", path: b.tmuxSocket } },
      { pid, startTime },
      { timeoutMs: LIMIT_MS },
    );
    const thaw = () => sendSignal(pid, "SIGCONT");
    const split = ["split-window", "-d", "-P", "-F", "#{pane_id}", "-t", b.target.sourcePane];
    const pane = b.run(split).trim();
    await waitForIdleShell(b, pane);
    let through: (args: readonly string[], run: () => Promise<string>) => Promise<string> = (
      _args,
      run,
    ) => run();
    // Its own passes would be asked beside the request.
    const runtime = await b.start({
      run: (args, signal) => through(args, () => real(args, signal)),
      watchIntervalMs: 3_600_000,
    });
    cleanups.push(thaw);
    return {
      ...{ b, runtime, pane, thaw },
      freeze: () => sendSignal(pid, "SIGSTOP"),
      through: (next: typeof through) => (through = next),
      shell: b.run(["display-message", "-p", "-t", pane, "#{pane_pid}"]).trim(),
      create: () =>
        runtime.create({
          operationId: "op-silent",
          intent: { target: { pane }, harness: "custom", placement },
        }),
      panes: () => b.run(["list-panes", "-a", "-F", "#{pane_id}"]).trim().split("\n"),
    };
  }
  type Rig = Awaited<ReturnType<typeof rig>>;
  /** Exactly one chat, in one pane, with everything that makes it one. */
  function expectOneChat(r: Rig, placement: Placement, made: Awaited<ReturnType<Rig["create"]>>) {
    const { b, runtime } = r;
    expect(runtime.service.list().map(({ chatId }) => chatId)).toEqual([made.chatId]);
    expect(r.panes()).toHaveLength(placement === "here" ? 2 : 3);
    const facts = paneFacts(b, made.pane);
    expect(chatOption(facts.option, facts.pid)?.chatId).toBe(made.chatId);
    const option = (name: string) => b.run(["show-options", "-pqv", "-t", made.pane, name]).trim();
    expect(option("remain-on-exit")).toBe("on");
    expect(option("@tmux_ide_pane_id")).toBe(made.semanticPaneId);
    // The pane that the chat was asked for from is as it was, or is the chat.
    const now = b.run(["display-message", "-p", "-t", r.pane, "#{pane_pid}"]).trim();
    if (placement === "here") expect(made.pane).toBe(r.pane);
    else expect(now).toBe(r.shell);
  }

  const placements = ["right", "window", "here"] as const;
  it.each(
    placements.flatMap((placement) => [true, false].map((does) => [placement, does] as const)),
  )(
    "makes one chat (%s) whichever answer is missing; tmux does it all the same: %s",
    async (placement, does) => {
      for (let silentAt = 1, silences = 1; silences > 0; silentAt += 1) {
        const r = await rig(placement);
        silences = 0;
        let asked = 0;
        r.through(async (_args, run) => {
          asked += 1;
          if (asked !== silentAt) return run();
          silences += 1;
          if (does) await run();
          throw Object.assign(new TmuxReadStopped(), { stdout: "", stderr: "" });
        });
        let made = await r.create().catch((error: unknown) => {
          expect(error).toMatchObject({ name: "ChatPaneCreateError" });
          return null;
        });
        made ??= await r.create();
        expectOneChat(r, placement, made);
      }
    },
  );

  it.each(placements)("says so within the limit when tmux is frozen (%s)", async (placement) => {
    const r = await rig(placement);
    let frozen = false;
    r.through((args, run) => {
      if (startsPlaceholder(args) && !frozen) {
        r.freeze();
        frozen = true;
      }
      return run();
    });
    const delay = monitorEventLoopDelay({ resolution: 5 });
    delay.enable();
    const unknown = {
      code: "workspace_unavailable",
      message: expect.stringContaining("nobody knows whether the chat was started") as string,
    };
    await expect(r.create()).rejects.toMatchObject(unknown);
    await expect(r.create()).rejects.toMatchObject(unknown);
    delay.disable();
    expect(delay.max / 1e6).toBeLessThan(LOOP_LIMIT_MS);
    expect(r.runtime.service.list()).toHaveLength(1);
    r.thaw();
    expectOneChat(r, placement, await r.create());
  });
});
