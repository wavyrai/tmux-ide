import { testSessionKeys } from "../../test-support/session-key.ts";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { testInteractionContext } from "../../test-support/interaction-evidence.ts";
import { SessionSemanticMutationExecutor } from "../terminal/session-runtime/semantic-mutation-executor.ts";
import { watchEventLoop } from "./__tests__/event-loop-gap.ts";
import { createPaneTmux } from "./pane-tmux.ts";
import { WorkspaceMultiplexerAuthority } from "./workspace-multiplexer-verbs.ts";
import { createPinnedWorkspaceTmuxAsyncRunner } from "./workspace-pane-creation.ts";
import { WorkspaceRegistry } from "./workspace-registry.ts";
import { sendSignal } from "../../test-support/process-signal.ts";

/** Split, close, zoom, swap and rename on a private tmux that is slow or frozen (#1140). */

const executable = spawnSync("which", ["tmux"], { encoding: "utf8" }).stdout.trim();
const LOOP_LIMIT_MS = 1_000;
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});
const soon = (check: () => void) => vi.waitFor(check, 5_000);
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

type Intent = { readonly verb: string; readonly [field: string]: unknown };
const at = (pane: string) => ({ semanticPaneId: `pane.${pane}` });
const SPLIT = { verb: "workspace.window.split", ...at("a"), direction: "right" };
const ACTIONS: readonly (readonly [name: string, hook: string, command: string, intent: Intent])[] =
  [
    ["split", "after-split-window", "split-window", SPLIT],
    ["close pane", "after-kill-pane", "kill-pane", { verb: "workspace.pane.kill", ...at("b") }],
    [
      ...(["close window", "after-list-panes", "kill-window"] as const),
      { verb: "workspace.window.kill", target: { by: "pane", ...at("c") } },
    ],
    [
      ...(["zoom", "after-resize-pane", "resize-pane"] as const),
      { verb: "workspace.pane.zoom.toggle", ...at("a"), desired: "zoomed" },
    ],
    [
      ...(["swap", "after-list-panes", "swap-pane"] as const),
      {
        verb: "workspace.pane.swap",
        sourceSemanticPaneId: "pane.a",
        targetSemanticPaneId: "pane.b",
      },
    ],
    [
      ...(["rename pane", "after-select-pane", "select-pane"] as const),
      { verb: "workspace.rename", scope: "pane", ...at("a"), name: "new #[x] #{pid}, }" },
    ],
    [
      ...(["rename window", "after-rename-window", "rename-window"] as const),
      {
        ...{ verb: "workspace.rename", scope: "window", name: "new #[x] #{pid}, }" },
        target: { by: "pane", ...at("a") },
      },
    ],
    [
      ...(["rename session", "after-rename-session", "rename-session"] as const),
      { verb: "workspace.rename", scope: "session", name: "my.app 2" },
    ],
    ["close session", "", "kill-session", { verb: "workspace.session.kill" }],
  ];

describe.skipIf(!executable).sequential("actions on panes, live tmux", () => {
  vi.setConfig({ testTimeout: 40_000 });

  /** Session `work`: panes `a` and `b` in one window, `c` in another. Session `other` stays. */
  async function rig(timeoutMs = 5_000) {
    const dir = realpathSync(mkdtempSync("/tmp/zz-act-"));
    const socket = join(dir, "t");
    const tmux = (...args: string[]) => {
      const result = spawnSync(executable, ["-S", socket, "-f", "/dev/null", ...args], {
        encoding: "utf8",
        timeout: 5_000,
      });
      if (result.status !== 0) throw new Error(result.stderr || `tmux ${args[0]} failed`);
      return result.stdout.replace(/\n$/u, "");
    };
    const [a, pid, startTime] = tmux(
      ...["new-session", "-d", "-s", "work", "-x", "160", "-y", "40"],
      ...["-P", "-F", "#{pane_id}\t#{pid}\t#{start_time}", "cat"],
    ).split("\t") as [string, string, string];
    const b = tmux("split-window", "-d", "-t", a, "-P", "-F", "#{pane_id}", "cat");
    const c = tmux("new-window", "-d", "-t", "=work:", "-P", "-F", "#{pane_id}", "cat");
    tmux("new-session", "-d", "-s", "other", "cat");
    for (const [name, pane] of Object.entries({ a, b, c }))
      tmux("set-option", "-p", "-t", pane, "@tmux_ide_pane_id", `pane.${name}`);
    const freeze = () => sendSignal(pid, "SIGSTOP");
    const thaw = () => sendSignal(pid, "SIGCONT");

    const registry = new WorkspaceRegistry({
      dir: join(dir, "registry"),
      listSessions: () => ["work"],
    });
    registry.add({ name: "work", sessionName: "work", projectDir: dir });
    const tmuxAuthority = {
      executablePath: executable,
      socketSelector: { kind: "path", path: socket },
    } as const;
    const pinned = createPinnedWorkspaceTmuxAsyncRunner(tmuxAuthority, { timeoutMs });
    const sentToTmux: (readonly string[])[] = [];
    let beforeTmux: (command: string) => void = () => undefined;
    const generation = randomUUID();
    const multiplexer = new WorkspaceMultiplexerAuthority({
      daemonInstanceId: generation,
      registry,
      tmuxAuthority,
      io: {
        paneTmux: createPaneTmux({
          run: (args, signal, options) => {
            sentToTmux.push(args);
            beforeTmux(args[5] ?? "");
            return pinned(args, signal, options);
          },
          server: { pid, startTime },
        }),
      },
    });
    const executor = new SessionSemanticMutationExecutor({
      captureInteractionContext: testInteractionContext,
      ...testSessionKeys,
      resolveSession: () => registry.get("work")?.sessionName ?? null,
      execute: (operationId, intent, _timing, _execution, authorize, signal) =>
        multiplexer.mutate({ operationId, expectedDaemonInstanceId: generation, intent } as never, {
          authorize,
          signal,
        }),
      publishReceipt: (input) => ({ type: "interaction.receipt", sequence: 1, ...input }) as never,
    });
    cleanups.push(async () => {
      thaw();
      await executor.dispose();
      await multiplexer.dispose();
      spawnSync(executable, ["-S", socket, "kill-server"], { stdio: "ignore", timeout: 5_000 });
      rmSync(dir, { recursive: true, force: true });
    });
    const act = (intent: Intent, id = randomUUID(), authorizeBeforeEffect?: () => void) => {
      const result = executor.submit(id, { workspaceName: "work", ...intent } as never, {
        origin: "sdk",
        authorizeBeforeEffect,
      });
      result.catch(() => undefined);
      return result as Promise<Record<string, unknown>>;
    };
    /** Runs when this action goes to tmux, but before tmux has it. */
    const justBefore = (command: string, run: () => void) => {
      beforeTmux = (text) => {
        if (!text.includes(command)) return;
        beforeTmux = () => undefined;
        run();
      };
    };
    /** Everything these actions can change. */
    const state = () =>
      tmux(
        ...["list-panes", "-a", "-F"],
        "#{session_name}|#{window_id}|#{window_name}|#{pane_id}|#{pane_index}|#{window_zoomed_flag}|#{pane_title}|#{@ide_name}|#{@tmux_ide_pane_id}",
      );
    const count = (command: string) =>
      sentToTmux.filter((args) => args[5]?.includes(command)).length;
    const hook = (name: string, command: string) => tmux("set-hook", "-g", `${name}[90]`, command);
    const show = (pane: string, format: string) =>
      tmux("display-message", "-p", "-t", pane, format);
    return {
      ...{ a, b, c, tmux, freeze, thaw, executor, registry, act, justBefore },
      ...{ state, count, hook, show },
    };
  }

  it.each(ACTIONS)("does a %s right", async (name, _hook, _command, intent) => {
    const r = await rig();
    const before = r.state();
    expect(await r.act(intent)).toMatchObject({ outcome: "applied", verb: intent.verb });
    expect(r.state()).not.toBe(before);
    if (name === "rename session") {
      expect(r.registry.get("work")?.sessionName).toBe("my.app 2");
      expect(r.tmux("list-sessions", "-F", "#{session_name}")).toContain("my.app 2");
    }
    if (name === "rename pane") expect(r.show(r.a, "#{pane_title}")).toBe(intent.name);
    if (name === "rename window") expect(r.show(r.a, "#{window_name}")).toBe(intent.name);
  });

  // Nothing of closing a session has a hook that holds up its command.
  it.each(ACTIONS.filter(([, hook]) => hook))(
    "keeps the daemon going during a slow %s",
    async (_name, hook, _cmd, intent) => {
      const r = await rig();
      r.hook(hook, 'run-shell "sleep 2"');
      const loop = watchEventLoop();
      expect(await r.act(intent)).toMatchObject({ outcome: "applied" });
      await pause(50);
      expect(loop.stop()).toBeLessThan(LOOP_LIMIT_MS);
    },
  );

  it.each(ACTIONS)(
    "calls a %s on a frozen tmux uncertain, and does it only once",
    async (_name, _hook, command, intent) => {
      const r = await rig(1_500);
      r.justBefore(command, r.freeze);
      const id = randomUUID();
      const loop = watchEventLoop();
      await expect(r.act(intent, id)).rejects.toMatchObject({
        cause: { code: "mutation_unverified" },
      });
      expect(loop.stop()).toBeLessThan(LOOP_LIMIT_MS);
      r.thaw();
      await expect(r.act(intent, id)).rejects.toMatchObject({
        cause: { code: "mutation_unverified" },
      });
      expect(r.count(command)).toBe(1);
      await r.act({ ...SPLIT, ...at("c") }).catch(() => undefined);
    },
  );

  it.each(ACTIONS)(
    "refuses a %s when the caller lost its right to it while tmux was asked",
    async (_name, _hook, command, intent) => {
      const r = await rig();
      const before = r.state();
      let checks = 0;
      await expect(
        r.act(intent, randomUUID(), () => {
          if (++checks > 1) throw new Error("stale credential");
        }),
      ).rejects.toThrow();
      expect(checks).toBe(2);
      expect(r.count(command)).toBe(0);
      expect(r.state()).toBe(before);
    },
  );

  it("does nothing when a person changed the panes just before it", async () => {
    const cases: readonly [
      intentName: string,
      change: (r: Awaited<ReturnType<typeof rig>>) => void,
    ][] = [
      ["zoom", (r) => r.tmux("resize-pane", "-Z", "-t", r.a)],
      ["swap", (r) => r.tmux("swap-pane", "-s", r.a, "-t", r.b)],
      ["swap", (r) => r.tmux("break-pane", "-d", "-s", r.b)],
      ["close window", (r) => r.tmux("kill-window", "-t", r.a)],
      ["close pane", (r) => r.tmux("kill-pane", "-t", r.a)],
      ["split", (r) => r.tmux("set-option", "-p", "-t", r.a, "@tmux_ide_pane_id", "x")],
      ["rename window", (r) => r.tmux("break-pane", "-d", "-s", r.a)],
      ["rename window", (r) => r.tmux("split-window", "-d", "-t", r.a, "cat")],
    ];
    for (const [name, change] of cases) {
      const r = await rig();
      const [, , command, intent] = ACTIONS.find((action) => action[0] === name)!;
      let changed = "";
      r.justBefore(command, () => {
        change(r);
        changed = r.state();
      });
      await expect(r.act(intent), name).rejects.toMatchObject({
        cause: { code: "mutation_failed", context: { reason: "state-changed" } },
      });
      expect(r.state(), name).toBe(changed);
    }
  });

  it("never closes the last window through a pane that became the last one", async () => {
    const r = await rig();
    r.justBefore("kill-pane", () => {
      r.tmux("kill-pane", "-t", r.a);
      r.tmux("kill-window", "-t", r.c);
    });
    await expect(r.act({ verb: "workspace.pane.kill", ...at("b") })).rejects.toThrow();
    expect(r.state()).toContain("pane.b");
  });

  it("never closes the only pane of a window that became the last one", async () => {
    const r = await rig();
    r.justBefore("kill-pane", () => r.tmux("kill-window", "-t", r.a));
    await expect(r.act({ verb: "workspace.pane.kill", ...at("c") })).rejects.toThrow();
    expect(r.state()).toContain("pane.c");
  });

  it("never closes a window that became the last one", async () => {
    const r = await rig();
    r.justBefore("kill-window", () => r.tmux("kill-window", "-t", r.a));
    await expect(
      r.act({ verb: "workspace.window.kill", target: { by: "pane", ...at("c") } }),
    ).rejects.toThrow();
    expect(r.state()).toContain("pane.c");
  });

  it("doesn't call closing a pane failed because of what a hook says after it", async () => {
    const r = await rig();
    r.hook("after-kill-pane", `send-keys -t ${r.b} x`);
    await expect(r.act({ verb: "workspace.pane.kill", ...at("b") })).rejects.toMatchObject({
      cause: { code: "mutation_unverified" },
    });
    expect(r.state()).not.toContain("pane.b");
  });

  const createdBy = (r: Awaited<ReturnType<typeof rig>>, id: string) =>
    r
      .tmux("list-panes", "-a", "-F", "#{@tmux_ide_creation_id} #{pane_id}")
      .split("\n")
      .filter((line) => line.startsWith(`${id} `))
      .map((line) => line.split(" ")[1]!);

  it("marks the new pane before anyone can see it without an id", async () => {
    const r = await rig();
    const id = randomUUID();
    // What a mirror would find when it hears of the new pane.
    r.hook("window-layout-changed", "set-option -g @seen '#{P:<#{@tmux_ide_pane_id}>}'");
    const displayTitle = "a, #b} #[fg=red] it's %H; $HOME";
    const result = await r.act({ ...SPLIT, displayTitle }, id);
    const [pane] = createdBy(r, id);
    expect(r.show(pane!, "#{@tmux_ide_pane_id}")).toBe(result.semanticPaneId);
    expect(r.show(pane!, "#{@ide_name}")).toBe(displayTitle);
    expect(r.show(pane!, "#{@tmux_ide_name_source}")).toBe("manual");
    expect(r.show(r.a, "#{@tmux_ide_known_panes}")).toBe("");
    expect(r.count("split-")).toBe(1);
  });

  it("keeps the id that a mirror gave the new pane during a slow hook", async () => {
    const r = await rig();
    const id = randomUUID();
    r.hook(
      "after-split-window",
      'set-option -p @tmux_ide_pane_id pane.mirror ; run-shell "sleep 1"',
    );
    expect(await r.act(SPLIT, id)).toMatchObject({ semanticPaneId: "pane.mirror" });
    expect(createdBy(r, id)).toHaveLength(1);
  });

  it("marks the right pane when a hook moves it", async () => {
    const r = await rig();
    const id = randomUUID();
    r.hook("after-split-window", `swap-pane -d -t ${r.b}`);
    const before = r.state().match(/%\d+/gu)!;
    const result = await r.act(SPLIT, id);
    const [pane] = createdBy(r, id);
    expect(before).not.toContain(pane);
    expect(r.show(pane!, "#{@tmux_ide_pane_id}")).toBe(result.semanticPaneId);
    expect(r.show(r.b, "#{@tmux_ide_pane_id}")).toBe("pane.b");
  });

  it("finishes a split whose hook takes longer than tmux may take", async () => {
    const r = await rig(1_500);
    const id = randomUUID();
    r.hook("after-split-window", 'run-shell "sleep 4"');
    const result = await r.act(SPLIT, id);
    const [pane] = createdBy(r, id);
    expect(r.show(pane!, "#{@tmux_ide_pane_id}")).toBe(result.semanticPaneId);
    expect(r.count("split-window")).toBe(1);
  });

  it("closes a new pane that it can't mark only when that is surely its own", async () => {
    for (const [option, code, panes] of [
      ["@ide_role", "mutation_failed", 4],
      ["@tmux_ide_creation_id", "mutation_unverified", 5],
    ] as const) {
      const r = await rig();
      r.hook("after-set-option", `set-option -pu ${option}`);
      await expect(r.act(SPLIT), option).rejects.toMatchObject({ cause: { code } });
      expect(r.state().split("\n"), option).toHaveLength(panes);
    }
  });

  it("says that a split failed when there is no room for it", async () => {
    const r = await rig();
    r.tmux("resize-window", "-t", r.a, "-x", "2", "-y", "3");
    const before = r.state();
    await expect(r.act(SPLIT)).rejects.toMatchObject({ cause: { code: "mutation_failed" } });
    expect(r.state()).toBe(before);
  });

  it("follows a session whose rename takes longer than tmux may take", async () => {
    const r = await rig(1_500);
    r.hook("after-rename-session", 'run-shell "sleep 4"');
    await r.act({ verb: "workspace.rename", scope: "session", name: "later" });
    expect(r.registry.get("work")?.sessionName).toBe("later");
  });

  it("says that a rename to a name in use failed", async () => {
    const r = await rig();
    await expect(
      r.act({ verb: "workspace.rename", scope: "session", name: "other" }),
    ).rejects.toMatchObject({ cause: { code: "mutation_failed" } });
    expect(r.registry.get("work")?.sessionName).toBe("work");
  });

  it("calls closing a session that is gone unchanged", async () => {
    const r = await rig();
    r.tmux("kill-session", "-t", "=work");
    expect(await r.act({ verb: "workspace.session.kill" })).toMatchObject({ outcome: "unchanged" });
    expect(r.state()).toContain("other|");
  });

  it("closes the session it found, not one that takes its name on the way", async () => {
    const r = await rig();
    r.justBefore("kill-session", () => {
      r.tmux("rename-session", "-t", "=work", "renamed");
      r.tmux("rename-session", "-t", "=other", "work");
    });
    expect(await r.act({ verb: "workspace.session.kill" })).toMatchObject({ outcome: "applied" });
    expect(r.tmux("list-sessions", "-F", "#{session_name}")).toBe("work");
    expect(r.state()).not.toContain("pane.a");
  });

  it.each(["select-pane -t no-such-pane", "display-message -p noise"])(
    "closes a session though the user's own hook does `%s`",
    async (command) => {
      const r = await rig();
      r.hook("after-display-message", command);
      expect(await r.act({ verb: "workspace.session.kill" })).toMatchObject({ outcome: "applied" });
      expect(r.state()).not.toContain("work|");
      expect(await r.act({ verb: "workspace.session.kill" })).toMatchObject({
        outcome: "unchanged",
      });
    },
  );

  it("lets a split that tmux already has end with a known outcome on a stop", async () => {
    const r = await rig();
    r.hook("after-split-window", 'run-shell "sleep 1"');
    const running = r.act(SPLIT);
    await soon(() => expect(r.state().split("\n")).toHaveLength(5));
    await r.executor.dispose();
    expect(await running).toMatchObject({ outcome: "applied" });
  });

  it("stops within a few seconds while tmux is busy with a split", async () => {
    const r = await rig();
    r.hook("after-split-window", 'run-shell "sleep 30"');
    const running = r.act(SPLIT);
    const waiting = r.act({ verb: "workspace.pane.kill", ...at("b") });
    await soon(() => expect(r.state().split("\n")).toHaveLength(5));
    r.freeze();
    const loop = watchEventLoop();
    const started = Date.now();
    await r.executor.dispose();
    expect(Date.now() - started).toBeLessThan(4_000);
    expect(loop.stop()).toBeLessThan(LOOP_LIMIT_MS);
    await expect(running).rejects.toMatchObject({ cause: { code: "mutation_unverified" } });
    await expect(waiting).rejects.toMatchObject({ outcome: "rejected" });
    r.thaw();
    await pause(500);
    expect(r.state()).toContain("pane.b");
  });
});
