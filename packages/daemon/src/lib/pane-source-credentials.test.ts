import { describe, expect, it, vi } from "vitest";
import { tmuxCommandsOf } from "../../test-support/tmux-batched-commands.ts";
import {
  PANE_SOURCE_CREDENTIAL_OPTION,
  PaneSourceCredentialAuthority,
  reconcilePaneSourceCredentialsAtStartup,
} from "./pane-source-credentials.ts";

describe("PaneSourceCredentialAuthority", () => {
  it("deduplicates workspace aliases before concurrent startup reconciliation", async () => {
    const installed = new Map<string, string>();
    const issuedTokens: string[] = [];
    const execute = (args: readonly string[]) => {
      if (args[0] === "list-panes") return `%1\tpane.editor\t${installed.get("%1") ?? ""}`;
      if (args[0] === "set-option") {
        installed.set(args[3]!, args[5]!);
        issuedTokens.push(args[5]!);
        return "";
      }
      throw new Error(`unexpected tmux call: ${args.join(" ")}`);
    };
    const run = vi.fn(execute);
    const runAsync = vi.fn(async (args: readonly string[]) =>
      tmuxCommandsOf(args).map(execute).join(""),
    );
    const authority = new PaneSourceCredentialAuthority({ run, runAsync });

    await expect(
      reconcilePaneSourceCredentialsAtStartup(authority, ["alpha", "alpha"]),
    ).resolves.toBe("complete");

    expect(runAsync).toHaveBeenCalledTimes(2);
    expect(issuedTokens).toHaveLength(1);
    expect(authority.resolve(issuedTokens[0], "alpha", "pane.editor")).toBe("pane.editor");
    const binding = authority.resolveBinding(issuedTokens[0], "alpha", "pane.editor")!;
    expect(binding).toMatchObject({
      session: "alpha",
      runtimePaneId: "%1",
      semanticPaneId: "pane.editor",
    });
    expect(binding.bindingId).toMatch(/^[0-9a-f-]{36}$/u);
    expect(authority.resolveBinding(issuedTokens[0], "alpha", "pane.other")).toBeNull();
    expect(authority.resolveBinding(issuedTokens[0], "alpha", "pane.editor")).toEqual(binding);
    authority.rotateSession("alpha");
    expect(authority.resolveBinding(issuedTokens[0], "alpha", "pane.editor")).toBeNull();
    expect(authority.resolveBinding(issuedTokens[1], "alpha", "pane.editor")?.bindingId).not.toBe(
      binding.bindingId,
    );
  });

  it("bounds startup reconciliation and aborts ignored late work", async () => {
    let observedSignal: AbortSignal | undefined;
    let releaseListPanes: ((rows: string) => void) | undefined;
    let setOptionCalls = 0;
    const authority = new PaneSourceCredentialAuthority({
      run: () => "",
      runAsync: (args, signal) => {
        observedSignal = signal;
        if (args[0] !== "list-panes") {
          setOptionCalls += 1;
          return Promise.resolve("");
        }
        return new Promise<string>((resolve) => {
          releaseListPanes = resolve;
        });
      },
    });

    await expect(reconcilePaneSourceCredentialsAtStartup(authority, ["alpha"], 5)).resolves.toBe(
      "timed-out",
    );
    expect(observedSignal?.aborted).toBe(true);

    releaseListPanes?.("%1\tpane.editor\t");
    await Promise.resolve();
    await Promise.resolve();
    expect(setOptionCalls).toBe(0);
  });

  it("reconciles credential grants through the async monitor shell", async () => {
    const installed = new Map<string, string>();
    const run = vi.fn((args: readonly string[]): string => {
      if (args[0] === "list-panes") return `%1\tsemantic-1\t${installed.get("%1") ?? ""}`;
      if (args[0] === "set-option") {
        installed.set(args[3]!, args[5]!);
        return "";
      }
      throw new Error(`unexpected tmux call: ${args.join(" ")}`);
    });
    const runAsync = vi.fn(async (args: readonly string[]) =>
      tmuxCommandsOf(args).map(run).join(""),
    );
    const authority = new PaneSourceCredentialAuthority({ run, runAsync });

    await authority.reconcileSessionAsync("alpha");

    const credential = installed.get("%1");
    expect(credential).toBeTruthy();
    expect(runAsync).toHaveBeenCalledTimes(2);
    expect(authority.resolve(credential, "alpha", "semantic-1")).toBe("semantic-1");
  });

  describe("an async pass that another one overtakes", () => {
    /** Panes with stamps, their installed tokens, and a hook after each async tmux command. */
    function fixture(count: number) {
      const panes = new Map(
        Array.from({ length: count }, (_, index) => [`%${index}`, "alpha"] as const),
      );
      const tokens = new Map<string, string>();
      const run = vi.fn((args: readonly string[]): string => {
        if (args[0] === "list-panes")
          return [...panes]
            .filter(([, session]) => `=${session}:` === args[3])
            .map(([pane]) => `${pane}\tpane.${pane.slice(1)}\t${tokens.get(pane) ?? ""}`)
            .join("\n");
        tokens.set(args[3]!, args[5]!);
        return "";
      });
      const calls: string[] = [];
      let after = (_call: number): void => undefined;
      const authority = new PaneSourceCredentialAuthority({
        run,
        runAsync: async (args) => {
          const output = tmuxCommandsOf(args).map(run).join("");
          calls.push(args[0] === "list-panes" ? "list" : "set");
          after(calls.length);
          return output;
        },
      });
      const binding = (pane: string, token = tokens.get(pane)) =>
        authority.resolveBinding(token, panes.get(pane) ?? "alpha", undefined);
      return {
        ...{ panes, tokens, run, calls, authority, binding },
        afterCall: (hook: typeof after) => (after = hook),
      };
    }

    it.each([
      ["its listing", 1, 1, ["list", "list"]],
      ["its only batch", 1, 2, ["list", "set", "list"]],
      ["the first of its batches", 200, 2, ["list", "set", "list"]],
    ])(
      "leaves the newer tokens alone when that happens after %s",
      async (_when, count, call, expected) => {
        const f = fixture(count);
        let newer = new Map<string, string>();
        f.afterCall((done) => {
          if (done !== call) return;
          f.authority.reconcileSession("alpha");
          newer = new Map(f.tokens);
        });
        await f.authority.reconcileSessionAsync("alpha");
        expect(f.calls).toEqual(expected);
        expect(f.tokens).toEqual(newer);
        for (const pane of f.panes.keys()) expect(f.binding(pane)?.runtimePaneId, pane).toBe(pane);
        expect(f.tokens).toEqual(newer);
      },
    );

    it("tries three times and then leaves the grants to the passes that overtook it", async () => {
      const f = fixture(1);
      f.afterCall(() => f.authority.reconcileSession("alpha"));
      await f.authority.reconcileSessionAsync("alpha");
      expect(f.calls).toEqual(["list", "list", "list"]);
      expect(f.binding("%0")?.runtimePaneId).toBe("%0");
    });

    it("stops between batches when it is aborted, and grants none of its tokens", async () => {
      const f = fixture(200);
      const controller = new AbortController();
      f.afterCall((done) => {
        if (done === 2) controller.abort();
      });
      await expect(f.authority.reconcileSessionAsync("alpha", controller.signal)).rejects.toThrow();
      expect(f.calls).toEqual(["list", "set"]);
      expect(f.tokens.size).toBeGreaterThan(0);
      for (const pane of f.tokens.keys()) expect(f.binding(pane)).toBeNull();
    });

    it("revokes the token it replaces", async () => {
      const f = fixture(1);
      await f.authority.reconcileSessionAsync("alpha");
      const first = f.tokens.get("%0")!;
      f.tokens.set("%0", "tampered-by-same-user-process");
      await f.authority.reconcileSessionAsync("alpha");
      expect(f.binding("%0")?.runtimePaneId).toBe("%0");
      expect(f.binding("%0", first)).toBeNull();
    });

    it("revokes a closed pane's token by itself, and no other session's", async () => {
      const f = fixture(2);
      f.panes.set("%9", "beta");
      await f.authority.reconcileSessionAsync("alpha");
      await f.authority.reconcileSessionAsync("beta");
      f.panes.delete("%0");
      await f.authority.reconcileSessionAsync("alpha");
      f.run.mockClear();
      expect(f.binding("%0")).toBeNull();
      // Refused as unknown, not after another look at tmux.
      expect(f.run).not.toHaveBeenCalled();
      const beta = f.tokens.get("%9");
      expect(f.binding("%9")?.runtimePaneId).toBe("%9");
      expect(f.tokens.get("%9")).toBe(beta);
    });
  });

  it("mints exact pane grants, revokes churn, and invalidates on generation restart", () => {
    let topology: ReadonlyArray<readonly [string, string]> = [
      ["%1", "pane.editor"],
      ["%2", "pane.tests"],
    ];
    const options = new Map<string, string>();
    const run = vi.fn((args: readonly string[]) => {
      if (args[0] === "list-panes")
        return topology
          .map(([runtimePaneId, semanticPaneId]) =>
            [runtimePaneId, semanticPaneId, options.get(runtimePaneId) ?? ""].join("\t"),
          )
          .join("\n");
      if (args[0] === "set-option") {
        options.set(args[3]!, args[5]!);
        return "";
      }
      return "";
    });
    const first = new PaneSourceCredentialAuthority({ run });
    first.rotateSession("alpha");
    expect(run).toHaveBeenCalledWith([
      "list-panes",
      "-s",
      "-t",
      "=alpha:",
      "-F",
      `#{pane_id}\t#{@tmux_ide_pane_id}\t#{${PANE_SOURCE_CREDENTIAL_OPTION}}`,
    ]);
    const editor = options.get("%1")!;
    const tests = options.get("%2")!;
    expect(run).toHaveBeenCalledWith([
      "set-option",
      "-p",
      "-t",
      "%1",
      PANE_SOURCE_CREDENTIAL_OPTION,
      editor,
    ]);
    expect(first.resolve(editor, "alpha", "pane.editor")).toBe("pane.editor");
    expect(first.resolve(editor, "alpha", "pane.tests")).toBeNull();

    topology = [
      ["%2", "pane.tests"],
      ["%3", "pane.editor"],
    ];
    first.reconcileSession("alpha");
    expect(first.resolve(editor, "alpha", "pane.editor")).toBeNull();
    expect(options.get("%3")).toBeTruthy();
    expect(first.resolve(tests, "alpha", "pane.tests")).toBe("pane.tests");

    const replacement = new PaneSourceCredentialAuthority({ run });
    replacement.rotateSession("alpha");
    expect(replacement.resolve(tests, "alpha", "pane.tests")).toBeNull();
  });

  it("revokes and rotates when the pane option no longer matches daemon state", () => {
    const options = new Map<string, string>();
    const authority = new PaneSourceCredentialAuthority({
      run: (args) => {
        if (args[0] === "list-panes") {
          return `%1\tpane.editor\t${options.get("%1") ?? ""}`;
        }
        if (args[0] === "set-option") options.set(args[3]!, args[5]!);
        return "";
      },
    });
    authority.rotateSession("alpha");
    const first = options.get("%1")!;
    options.set("%1", "tampered-by-same-user-process");
    authority.reconcileSession("alpha");
    const replacement = options.get("%1")!;
    expect(replacement).not.toBe(first);
    expect(authority.resolve(first, "alpha", "pane.editor")).toBeNull();
    expect(authority.resolve(replacement, "alpha", "pane.editor")).toBe("pane.editor");
  });

  it("fails closed when live tmux identity cannot be reconciled", () => {
    let unavailable = false;
    const options = new Map<string, string>();
    const authority = new PaneSourceCredentialAuthority({
      run: (args) => {
        if (args[0] === "list-panes") {
          if (unavailable) throw new Error("session disappeared");
          return `%1\tpane.editor\t${options.get("%1") ?? ""}`;
        }
        if (args[0] === "set-option") options.set(args[3]!, args[5]!);
        return "";
      },
    });
    authority.rotateSession("alpha");
    const credential = options.get("%1")!;
    unavailable = true;
    expect(authority.resolve(credential, "alpha", "pane.editor")).toBeNull();
  });
});
