/**
 * A chat takes over the pane of a person, who can go on working in it until the
 * very last moment (#1238). Nothing that they started may end.
 */
import { describe, expect, it, vi } from "vitest";
import {
  bench,
  hasTmux,
  paneRuns,
  useChatBenchHooks,
  waitForIdleShell,
} from "./__fixtures__/chat-runtime-bench.ts";
import { startsPlaceholder } from "./__fixtures__/fake-chat-tmux.ts";
import type { TmuxRun } from "./chat-panes.ts";

useChatBenchHooks();

describe.skipIf(!hasTmux).sequential("a pane that a chat takes over", { timeout: 60_000 }, () => {
  async function rig() {
    const b = bench();
    const split = ["split-window", "-d", "-P", "-F", "#{pane_id}", "-t", b.target.sourcePane];
    const pane = b.run(split).trim();
    await waitForIdleShell(b, pane);
    let before: (args: readonly string[]) => Promise<void> | void = () => {};
    const run: TmuxRun = async (args, signal) => {
      await before(args);
      return b.tmux(args, signal);
    };
    const runtime = await b.start({ run });
    let agents = 0;
    let starting = () => {};
    const harness = b.harness as { launch: typeof b.harness.launch };
    const launch = harness.launch;
    harness.launch = (env) => {
      agents += 1;
      starting();
      return launch(env);
    };
    return {
      ...{ b, pane, runtime },
      agents: () => agents,
      whileStarting: (work: () => void) => (starting = work),
      before: (work: typeof before) => (before = work),
      shell: () => b.run(["display-message", "-p", "-t", pane, "#{pane_pid}"]).trim(),
      type: (...keys: string[]) => b.run(["send-keys", "-t", pane, ...keys]),
      runs: () => paneRuns(b, pane, "sleep 777"),
      create: (operationId = "op-take") =>
        runtime.create({
          operationId,
          intent: { target: { pane }, harness: "custom", placement: "here" },
        }),
    };
  }

  it.each(["in front", "suspended"])(
    "keeps a program that was started while the agent starts, %s",
    async (where) => {
      const r = await rig();
      const shell = r.shell();
      r.whileStarting(() => {
        r.type("sleep 777", "Enter");
        if (where === "in front") return;
        for (let tries = 0; !r.runs() && tries < 200; tries += 1);
        r.type("C-z");
      });
      await expect(r.create()).rejects.toMatchObject({
        code: "bad_request",
        message: "That pane is busy: sleep is running in it.",
      });
      expect(r.agents()).toBe(1);
      expect(r.shell()).toBe(shell);
      expect(r.runs()).toBe(true);
      expect(r.runtime.service.list()).toEqual([]);
    },
  );

  it("keeps a program that was started after the last look", async () => {
    const r = await rig();
    const shell = r.shell();
    r.before(async (args) => {
      if (!startsPlaceholder(args)) return;
      r.type("sleep 777", "Enter");
      const front = ["display-message", "-p", "-t", r.pane, "#{pane_current_command}"];
      await vi.waitFor(() => expect(r.b.run(front).trim()).toBe("sleep"), 10_000);
    });
    await expect(r.create()).rejects.toMatchObject({
      message: "The pane changed while the chat started, so it was left alone.",
    });
    expect(r.shell()).toBe(shell);
    expect(r.runs()).toBe(true);
    expect(r.runtime.service.list()).toEqual([]);
  });

  it("becomes one chat when two are asked for at once", async () => {
    const r = await rig();
    const asked = await Promise.allSettled([r.create("op-1"), r.create("op-2")]);
    expect(asked.map(({ status }) => status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(asked.find(({ status }) => status === "rejected")).toMatchObject({
      reason: { code: "bad_request", message: `Another chat is starting in pane ${r.pane}.` },
    });
    expect(r.agents()).toBe(1);
    expect(r.runtime.service.list()).toHaveLength(1);
    // And once it is one, it stays that one.
    await expect(r.create("op-3")).rejects.toMatchObject({
      message: `Pane ${r.pane} is a chat already.`,
    });
  });

  it("can be asked for again after a refusal", async () => {
    const r = await rig();
    r.type("sleep 777", "Enter");
    await vi.waitFor(() => expect(r.runs()).toBe(true), 10_000);
    await expect(r.create()).rejects.toMatchObject({ code: "bad_request" });
    r.type("C-c");
    await vi.waitFor(() => expect(r.runs()).toBe(false), 10_000);
    await expect(r.create()).resolves.toMatchObject({ pane: r.pane });
  });

  it.each(["looks at it", "starts the agent"])(
    "stays as it is when the daemon stops while it %s",
    async (when) => {
      const r = await rig();
      const shell = r.shell();
      let stopped: Promise<void> | undefined;
      const stop = () => void (stopped ??= r.runtime.dispose());
      let looks = 0;
      if (when === "starts the agent") r.whileStarting(stop);
      else
        r.before((args) => {
          if (args[0] === "show-options" && (looks += 1) === 2) stop();
        });
      await expect(r.create()).rejects.toMatchObject({
        code: "workspace_unavailable",
        message: "The daemon stops, so no chat was started.",
      });
      await stopped;
      expect(r.agents()).toBe(when === "starts the agent" ? 1 : 0);
      expect(r.shell()).toBe(shell);
      expect(r.runtime.service.list()).toEqual([]);
    },
  );
});
