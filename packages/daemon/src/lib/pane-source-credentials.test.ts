import { TmuxError } from "@tmux-ide/tmux-bridge";
import { describe, expect, it, vi } from "vitest";
import { tmuxCommandsOf } from "../../test-support/tmux-batched-commands.ts";
import { TmuxReadStopped } from "./bounded-tmux-read.ts";
import {
  PANE_SOURCE_CREDENTIAL_OPTION,
  PaneSourceCredentialAuthority,
  reconcilePaneSourceCredentialsAtStartup,
} from "./pane-source-credentials.ts";
import { TmuxNotAnsweringError } from "./tmux-unanswered.ts";

/** Panes with stamps, their installed tokens, and something to do around each tmux command. */
function fixture(count: number) {
  const panes = new Map(
    Array.from({ length: count }, (_, index) => [`%${index}`, "alpha"] as const),
  );
  const tokens = new Map<string, string>();
  const calls: string[] = [];
  let before = async (_call: number): Promise<void> => undefined;
  let after = async (_call: number): Promise<void> => undefined;
  const tmux = (args: readonly string[]): string => {
    if (args[0] === "list-panes")
      return [...panes]
        .filter(([, session]) => `=${session}:` === args[3])
        .map(([pane]) => `${pane}\tpane.${pane.slice(1)}\t${tokens.get(pane) ?? ""}`)
        .join("\n");
    tokens.set(args[3]!, args[5]!);
    return "";
  };
  const run = vi.fn(async (args: readonly string[], _signal?: AbortSignal) => {
    const call = calls.push(args[0] === "list-panes" ? "list" : "set");
    await before(call);
    const output = tmuxCommandsOf(args).map(tmux).join("");
    await after(call);
    return output;
  });
  const authority = new PaneSourceCredentialAuthority({ run });
  const binding = (pane: string, token = tokens.get(pane)) =>
    authority.resolveBinding(token, panes.get(pane) ?? "alpha", undefined);
  return {
    ...{ panes, tokens, run, calls, authority, binding },
    beforeCall: (hook: typeof before) => (before = hook),
    afterCall: (hook: typeof after) => (after = hook),
  };
}

describe("PaneSourceCredentialAuthority", () => {
  it("deduplicates workspace aliases before concurrent startup reconciliation", async () => {
    const f = fixture(1);
    await expect(
      reconcilePaneSourceCredentialsAtStartup(f.authority, ["alpha", "alpha"]),
    ).resolves.toBe("complete");
    expect(f.calls).toEqual(["list", "set"]);
    const token = f.tokens.get("%0");
    const binding = (await f.authority.resolveBinding(token, "alpha", "pane.0"))!;
    expect(binding).toMatchObject({
      session: "alpha",
      runtimePaneId: "%0",
      semanticPaneId: "pane.0",
    });
    expect(binding.bindingId).toMatch(/^[0-9a-f-]{36}$/u);
    expect(await f.authority.resolveBinding(token, "alpha", "pane.other")).toBeNull();
    expect(await f.authority.resolveBinding(token, "alpha", "pane.0")).toEqual(binding);
  });

  it("bounds startup reconciliation and aborts ignored late work", async () => {
    const f = fixture(1);
    let answer!: () => void;
    f.beforeCall(() => new Promise((resolve) => (answer = resolve)));
    await expect(reconcilePaneSourceCredentialsAtStartup(f.authority, ["alpha"], 5)).resolves.toBe(
      "timed-out",
    );
    expect(f.run.mock.calls[0]![1]!.aborted).toBe(true);
    answer();
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(f.calls).toEqual(["list"]);
  });

  it("stops between batches when it is aborted, and grants none of its tokens", async () => {
    const f = fixture(200);
    const controller = new AbortController();
    f.afterCall(async (done) => {
      if (done === 2) controller.abort();
    });
    await expect(f.authority.reconcileSession("alpha", controller.signal)).rejects.toThrow();
    expect(f.calls).toEqual(["list", "set"]);
    expect(f.tokens.size).toBeGreaterThan(0);
    for (const pane of f.tokens.keys()) expect(await f.binding(pane)).toBeNull();
  });

  it("gives one pane one token when two passes come together", async () => {
    const f = fixture(2);
    await Promise.all([
      f.authority.reconcileSession("alpha", new AbortController().signal),
      f.authority.reconcileSession("alpha", new AbortController().signal),
    ]);
    expect(f.calls).toEqual(["list", "set", "list"]);
    for (const pane of f.panes.keys()) expect((await f.binding(pane))?.runtimePaneId).toBe(pane);
  });

  it("lets those who wait share one look, which begins after they asked", async () => {
    const f = fixture(1);
    await f.authority.reconcileSession("alpha");
    const token = f.tokens.get("%0");
    f.calls.length = 0;
    const answers: (() => void)[] = [];
    f.beforeCall(() => new Promise((resolve) => void answers.push(resolve)));
    const first = f.binding("%0", token);
    await vi.waitFor(() => expect(answers).toHaveLength(1));
    const later = [f.binding("%0", token), f.binding("%0", token), f.binding("%0", token)];
    answers[0]!();
    expect((await first)?.runtimePaneId).toBe("%0");
    await vi.waitFor(() => expect(answers).toHaveLength(2));
    // It went before the second look: what the first one saw says nothing to them.
    f.panes.delete("%0");
    answers[1]!();
    expect(await Promise.all(later)).toEqual([null, null, null]);
    expect(f.calls).toEqual(["list", "list"]);
  });

  it("waits for a pass that has just given the pane its token", async () => {
    const f = fixture(1);
    let installed!: () => void;
    const held = new Promise<void>((resolve) => (installed = resolve));
    f.afterCall(async (call) => {
      if (call === 2) await held;
    });
    const pass = f.authority.reconcileSession("alpha");
    await vi.waitFor(() => expect(f.tokens.get("%0")).toBeTruthy());
    const binding = f.binding("%0");
    installed();
    expect((await binding)?.runtimePaneId).toBe("%0");
    await pass;
  });

  it("revokes the token it replaces", async () => {
    const f = fixture(1);
    await f.authority.reconcileSession("alpha");
    const first = f.tokens.get("%0")!;
    f.tokens.set("%0", "tampered-by-same-user-process");
    await f.authority.reconcileSession("alpha");
    expect((await f.binding("%0"))?.runtimePaneId).toBe("%0");
    expect(await f.binding("%0", first)).toBeNull();
  });

  it("revokes a closed pane's token by itself, and no other session's", async () => {
    const f = fixture(2);
    f.panes.set("%9", "beta");
    await f.authority.reconcileSession("alpha");
    await f.authority.reconcileSession("beta");
    f.panes.delete("%0");
    await f.authority.reconcileSession("alpha");
    f.run.mockClear();
    expect(await f.binding("%0")).toBeNull();
    // Refused as unknown, not after another look at tmux.
    expect(f.run).not.toHaveBeenCalled();
    const beta = f.tokens.get("%9");
    expect((await f.binding("%9"))?.runtimePaneId).toBe("%9");
    expect(f.tokens.get("%9")).toBe(beta);
  });

  it("gives a pane that took another's semantic id its own token", async () => {
    const f = fixture(1);
    await f.authority.reconcileSession("alpha");
    const [old] = [...f.tokens.values()];
    expect(f.run).toHaveBeenCalledWith(
      [
        ...["list-panes", "-s", "-t", "=alpha:", "-F"],
        `#{pane_id}\t#{@tmux_ide_pane_id}\t#{${PANE_SOURCE_CREDENTIAL_OPTION}}`,
      ],
      expect.any(AbortSignal),
      { inventory: true },
    );
    f.panes.delete("%0");
    f.panes.set("%3", "alpha");
    await f.authority.reconcileSession("alpha");
    expect(await f.binding("%0", old)).toBeNull();
    expect((await f.authority.resolveBinding(f.tokens.get("%3"), "alpha", "pane.3"))!).toBeTruthy();
    // And a daemon that starts again knows none of the old ones.
    const next = new PaneSourceCredentialAuthority({ run: f.run });
    const before = f.tokens.get("%3");
    await next.reconcileSession("alpha");
    expect(await next.resolveBinding(before, "alpha", "pane.3")).toBeNull();
  });

  it("gives no right when the session is gone", async () => {
    const f = fixture(1);
    await f.authority.reconcileSession("alpha");
    f.beforeCall(async () => {
      throw new Error("session disappeared");
    });
    expect(await f.binding("%0")).toBeNull();
  });

  it.each([
    [
      "in time",
      Object.assign(new TmuxReadStopped("tmux took too long"), { stdout: "", stderr: "" }),
    ],
    ["at all", new TmuxError("refused", "TMUX_UNAVAILABLE")],
  ])("says so when tmux does not answer %s, and knows the pane afterwards", async (_, silence) => {
    const f = fixture(1);
    await f.authority.reconcileSession("alpha");
    const token = f.tokens.get("%0");
    f.beforeCall(async () => {
      throw silence;
    });
    const answer = f.binding("%0");
    await expect(answer).rejects.toThrow(TmuxNotAnsweringError);
    await expect(answer).rejects.toThrow("so nothing was sent");
    f.beforeCall(async () => undefined);
    expect((await f.binding("%0", token))?.runtimePaneId).toBe("%0");
  });

  it("gives no right once it is disposed, also while tmux was asked", async () => {
    const f = fixture(1);
    await f.authority.reconcileSession("alpha");
    f.beforeCall(async () => f.authority.dispose());
    expect(await f.binding("%0")).toBeNull();
    expect(await f.binding("%0")).toBeNull();
  });
});
