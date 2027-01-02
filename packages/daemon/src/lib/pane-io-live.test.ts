import { testSessionKeys } from "../../test-support/session-key.ts";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import type { InteractionReceipt, SessionRuntimeSemanticIntent } from "@tmux-ide/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { testInteractionContext } from "../../test-support/interaction-evidence.ts";
import { SessionSemanticMutationExecutor } from "../terminal/session-runtime/semantic-mutation-executor.ts";
import { watchEventLoop } from "./__tests__/event-loop-gap.ts";
import {
  randomSendText,
  receivedText,
  recordedInput,
  recordInput,
  SEND_TEXTS,
} from "./__tests__/send-texts.ts";
import { createPaneTmux, PANE_ORDER_OPTION } from "./pane-tmux.ts";
import { TmuxExternalInteractionObserver } from "./tmux-external-interaction-observer.ts";
import { INTERNAL_SEND_OPERATION_OPTION } from "./tmux-interaction-options.ts";
import { WorkspaceMultiplexerAuthority } from "./workspace-multiplexer-verbs.ts";
import { createPinnedWorkspaceTmuxAsyncRunner } from "./workspace-pane-creation.ts";
import { WorkspaceRegistry } from "./workspace-registry.ts";
import { sendSignal } from "../../test-support/process-signal.ts";

/** Sends and reads on a private tmux that is slow, frozen or gone (#1119). */

const executable = spawnSync("which", ["tmux"], { encoding: "utf8" }).stdout.trim();
const LOOP_LIMIT_MS = 1_000;
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});
/** For what tmux shows a moment later; a busy machine can take a while. */
const soon = (check: () => void) => vi.waitFor(check, 5_000);
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe.skipIf(!executable).sequential("sends and reads, live tmux", () => {
  vi.setConfig({ testTimeout: 40_000 });

  /** Two panes, `a` and `b`, that show what is typed into them. */
  async function rig(timeoutMs = 5_000) {
    const dir = realpathSync(mkdtempSync("/tmp/zz-pio-"));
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
      ...["new-session", "-d", "-s", "work", "-x", "100", "-y", "30"],
      ...["-P", "-F", "#{pane_id}\t#{pid}\t#{start_time}", "cat"],
    ).split("\t") as [string, string, string];
    const b = tmux("split-window", "-d", "-t", a, "-P", "-F", "#{pane_id}", "cat");
    tmux("set-option", "-p", "-t", a, "@tmux_ide_pane_id", "pane.a");
    tmux("set-option", "-p", "-t", b, "@tmux_ide_pane_id", "pane.b");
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
    /** Each command with its text, and a way to let tmux run it once more. */
    const sentToTmux: { readonly text: string; readonly again: () => Promise<string> }[] = [];
    // `if-shell -F` takes any text that starts with 0 for false, so a condition
    // on the bare mark, which starts with this id, would fail 1 time in 16.
    const generation = `0${randomUUID().slice(1)}`;
    const multiplexer = new WorkspaceMultiplexerAuthority({
      daemonInstanceId: generation,
      registry,
      tmuxAuthority,
      io: {
        paneTmux: createPaneTmux({
          run: (args, signal, options) => {
            sentToTmux.push({
              text: [...args, options?.input].join(" "),
              again: () => pinned(args, undefined, options),
            });
            return pinned(args, signal, options);
          },
          server: { pid, startTime },
        }),
      },
    });
    const receipts: InteractionReceipt[] = [];
    const executor = new SessionSemanticMutationExecutor({
      captureInteractionContext: testInteractionContext,
      ...testSessionKeys,
      resolveSession: () => "work",
      execute: (operationId, intent, _timing, execution, authorize, signal) => {
        const request = { operationId, expectedDaemonInstanceId: generation, intent };
        if (intent.verb === "workspace.pane.read")
          return multiplexer.readPane(operationId, intent, execution, { authorize, signal });
        return multiplexer.sendToPane(request as never, execution, { authorize, signal });
      },
      publishReceipt: (input) => {
        const receipt = { type: "interaction.receipt", sequence: receipts.length + 1, ...input };
        receipts.push(receipt as InteractionReceipt);
        return receipt as InteractionReceipt;
      },
    });
    const observer = new TmuxExternalInteractionObserver({
      daemonInstanceId: generation,
      tmuxAuthority,
      registry,
      onObserved: (observation) =>
        observation.operationId !== null &&
        executor.observe({ ...observation, operationId: observation.operationId }),
    });
    await observer.start();
    cleanups.push(async () => {
      thaw();
      await executor.dispose();
      await multiplexer.dispose();
      await observer.dispose();
      spawnSync(executable, ["-S", socket, "kill-server"], { stdio: "ignore", timeout: 5_000 });
      rmSync(dir, { recursive: true, force: true });
    });

    const submit = (intent: SessionRuntimeSemanticIntent, operationId = randomUUID()) => {
      const result = executor.submit(operationId, intent, { origin: "sdk" });
      result.catch(() => undefined);
      return result;
    };
    const at = (pane: "a" | "b") =>
      ({ workspaceName: "work", semanticPaneId: `pane.${pane}`, origin: "sdk" }) as const;
    const send = (pane: "a" | "b", text: string, options: { id?: string; submit?: boolean } = {}) =>
      submit(
        { verb: "workspace.pane.send", ...at(pane), text, submit: options.submit ?? true },
        options.id,
      );
    const read = async (pane: "a" | "b") => {
      const result = await submit({ verb: "workspace.pane.read", ...at(pane) });
      return (result as { text: string }).text;
    };
    const screen = (pane: string) => tmux("capture-pane", "-p", "-t", pane);
    /** A hook of the user, beside the ones of the observer. */
    const hook = (name: string, command: string) => tmux("set-hook", "-g", `${name}[90]`, command);
    return {
      ...{ dir, a, b, tmux, freeze, thaw, executor, receipts, sentToTmux },
      ...{ send, read, screen, hook },
    };
  }

  it("keeps the daemon and other panes going while a user's hook takes 4 s", async () => {
    const r = await rig();
    const slow = `if-shell -F '#{==:#{pane_id},${r.a}}' 'run-shell "sleep 4"'`;
    r.hook("after-send-keys", slow);
    r.hook("after-capture-pane", slow);
    const loop = watchEventLoop();
    const started = Date.now();
    const slowSend = r.send("a", "SLOW").then(() => Date.now() - started);
    await r.send("b", "QUICK");
    expect(await r.read("b")).toContain("QUICK");
    expect(Date.now() - started).toBeLessThan(3_500);
    expect(await slowSend).toBeGreaterThan(3_500);
    expect(await r.read("a")).toContain("SLOW");
    expect(loop.stop()).toBeLessThan(LOOP_LIMIT_MS);
  });

  it("keeps a read to itself when tmux says afterwards that its reader has no right", async () => {
    const r = await rig();
    let looks = 0;
    const intent = {
      ...{ verb: "workspace.pane.read", workspaceName: "work" },
      ...{ semanticPaneId: "pane.a", origin: "sdk" },
    } as const;
    const answer = r.executor.submit(randomUUID(), intent, {
      origin: "sdk",
      // At first, right before the capture, and once the text is there.
      authorizeBeforeEffect: async () => {
        await pause(1);
        if ((looks += 1) === 3) throw new Error("revoked");
      },
    });
    await expect(answer).rejects.toMatchObject({ outcome: "rejected" });
    expect(looks).toBe(3);
  });

  it("calls a send to a frozen tmux unknown, and does not send it twice", async () => {
    const r = await rig(1_500);
    // Freeze it between the listing and the send itself.
    const id = randomUUID();
    const marker = `LATE-${id.slice(0, 8)}`;
    const push = r.sentToTmux.push.bind(r.sentToTmux);
    r.sentToTmux.push = (command) => {
      if (command.text.includes(marker)) r.freeze();
      return push(command);
    };
    const loop = watchEventLoop();
    await expect(r.send("a", marker, { id })).rejects.toMatchObject({ outcome: "unknown" });
    expect(loop.stop()).toBeLessThan(LOOP_LIMIT_MS);
    expect(r.receipts.map((receipt) => receipt.phase)).toEqual(["accepted", "timed-out"]);
    r.thaw();
    await expect(r.send("a", marker, { id })).rejects.toMatchObject({ outcome: "unknown" });
    expect(r.sentToTmux.filter(({ text }) => text.endsWith(marker))).toHaveLength(1);
    // What a later read shows is final.
    const shown = await r.read("a");
    await pause(1_000);
    expect(r.screen(r.a).trimEnd()).toBe(shown.trimEnd());
  });

  it("refuses a send that reaches tmux after a newer read or send of the pane", async () => {
    const r = await rig();
    await r.send("a", "FIRST");
    const late = r.sentToTmux.find(({ text }) => text.endsWith("FIRST"))!;
    const wait = () => soon(() => expect(r.screen(r.a)).toContain("FIRST"));
    await wait();
    const shown = await r.read("a");
    // The same command once more, as a tmux that was frozen would run it.
    expect(await late.again()).toMatch(/^[0-9a-f]{16} /u);
    // Refused, and so its text doesn't stay behind in tmux either.
    expect(r.tmux("list-buffers")).not.toContain("tmux-ide-send-");
    await pause(300);
    expect(r.screen(r.a).trimEnd()).toBe(shown.trimEnd());
    // Another pane has its own order.
    await r.send("b", "OTHER");
    await soon(() => expect(r.screen(r.b)).toContain("OTHER"));
  });

  it("goes on when the clock went back, or when something else is in the option", async () => {
    const r = await rig();
    for (const value of [String(Date.now() + 3_600_000), "9999999999999", "abc", "5"]) {
      r.tmux("set-option", "-p", "-t", r.a, PANE_ORDER_OPTION, value);
      const marker = `M${randomUUID().slice(0, 8)}`;
      await r.send("a", marker);
      expect(await r.read("a")).toContain(marker);
    }
  });

  it("cleans up its own mark and buffer after a send without an answer", async () => {
    const r = await rig(1_000);
    const mark = () =>
      r.tmux("display-message", "-p", "-t", r.a, `#{${INTERNAL_SEND_OPERATION_OPTION}}`);
    r.hook("after-load-buffer", 'run-shell "sleep 3"');
    await expect(r.send("a", "x")).rejects.toMatchObject({ outcome: "unknown" });
    await soon(() =>
      expect(r.tmux("list-buffers", "-F", "#{buffer_name}")).not.toContain("tmux-ide-send"),
    );
    r.tmux("set-hook", "-gu", "after-load-buffer[90]");

    const seen: string[] = [];
    r.hook(
      "after-set-option",
      `if-shell -F '#{!=:#{${INTERNAL_SEND_OPERATION_OPTION}},}' 'run-shell "sleep 3"'`,
    );
    const look = setInterval(() => seen.push(mark()), 100);
    cleanups.push(() => clearInterval(look));
    await expect(r.send("a", "x", { submit: false })).rejects.toMatchObject({
      outcome: "unknown",
    });
    r.tmux("set-hook", "-gu", "after-set-option[90]");
    clearInterval(look);
    expect(seen.some((value) => value !== "")).toBe(true);
    await soon(() => expect(mark()).toBe(""));
  });

  it("leaves the mark of another operation alone", async () => {
    const r = await rig(1_000);
    const other = `other:${randomUUID()}`;
    r.hook(
      "after-send-keys",
      `set-option -p -t ${r.a} ${INTERNAL_SEND_OPERATION_OPTION} ${other} ; run-shell "sleep 3"`,
    );
    await expect(r.send("a", "x", { submit: false })).rejects.toMatchObject({
      outcome: "unknown",
    });
    await pause(1_000);
    expect(r.tmux("display-message", "-p", "-t", r.a, `#{${INTERNAL_SEND_OPERATION_OPTION}}`)).toBe(
      other,
    );
  });

  it("stops within a few seconds of a frozen tmux, without blocking", async () => {
    const r = await rig();
    r.hook("after-send-keys", 'run-shell "sleep 30"');
    const running = r.send("a", "RUNNING");
    const waiting = r.send("a", "WAITING");
    await soon(() => expect(r.screen(r.a)).toContain("RUNNING"));
    r.freeze();
    const loop = watchEventLoop();
    const started = Date.now();
    await r.executor.dispose();
    expect(Date.now() - started).toBeLessThan(4_000);
    expect(loop.stop()).toBeLessThan(LOOP_LIMIT_MS);
    await expect(running).rejects.toMatchObject({ outcome: "unknown" });
    await expect(waiting).rejects.toMatchObject({ outcome: "rejected" });
    r.thaw();
    r.tmux("set-hook", "-gu", "after-send-keys[90]");
    await pause(500);
    expect(r.screen(r.a)).not.toContain("WAITING");
  });

  it("calls a send to a pane that closed meanwhile failed", async () => {
    const r = await rig();
    r.tmux("set-option", "-g", "remain-on-exit", "on");
    r.tmux("send-keys", "-t", r.a, "C-d");
    await soon(() => expect(r.tmux("display-message", "-p", "-t", r.a, "#{pane_dead}")).toBe("1"));
    await expect(r.send("a", "x")).rejects.toMatchObject({ outcome: "rejected" });
  });

  it.each([true, false])("delivers every byte of a text (Enter: %s)", async (submit) => {
    const r = await rig();
    const file = join(r.dir, "input");
    r.tmux("respawn-pane", "-k", "-t", r.a, recordInput(file));
    await soon(() => expect(statSync(file).size).toBe(0));
    const texts = [
      ...Object.entries(SEND_TEXTS),
      ...Array.from({ length: 60 }, (_, seed) => [`random ${seed}`, randomSendText(seed + 1)]),
    ] as [string, string][];
    for (const [name, text] of texts) {
      const from = statSync(file).size;
      await r.send("a", text, { submit });
      const expected = receivedText(text, submit);
      expect(await recordedInput(file, from, expected), name).toBe(expected);
    }
  });

  it("says unknown when the pane goes away after the text went in", async () => {
    const r = await rig();
    r.hook("after-send-keys", `kill-pane -t ${r.a} ; send-keys -t ${r.a} x`);
    await expect(r.send("a", "x", { submit: false })).rejects.toMatchObject({ outcome: "unknown" });
    r.tmux("set-hook", "-gu", "after-send-keys[90]");
    // For a pane that is gone beforehand it is still certain.
    r.hook("after-list-panes", `kill-pane -t ${r.b}`);
    r.tmux("new-window", "-d", "-t", "=work:", "cat");
    await expect(r.send("b", "x")).rejects.toMatchObject({ outcome: "rejected" });
  });

  it("carries text of the largest size and any characters", async () => {
    const r = await rig();
    const text = `it's "$HOME" #{pid} ; \\; \`x\` ${"é".repeat(20)}`;
    await r.send("a", text);
    expect(await r.read("a")).toContain(text);
    // With Enter the text doesn't travel in a tmux command, so it has no limit of 16 KB.
    const file = join(r.dir, "input");
    r.tmux("respawn-pane", "-k", "-t", r.b, recordInput(file));
    await soon(() => expect(statSync(file).size).toBe(0));
    const large = "it's\n  # a line\u001b\n".repeat(12_000);
    for (const submit of [true, false]) {
      const from = statSync(file).size;
      const text = submit ? large.replaceAll("\u001b", "") : `${large}🙂`;
      await r.send("b", text, { submit });
      const expected = receivedText(text, submit);
      expect(await recordedInput(file, from, expected)).toBe(expected);
    }
    // Around the size from which it is pasted, with the most quoting there can be.
    for (const size of [1_999, 2_000, 2_001, 16_220, 17_000]) {
      const from = statSync(file).size;
      const text = "'\n".repeat(size).slice(0, size);
      await r.send("b", text, { submit: false });
      expect(await recordedInput(file, from, text)).toBe(text);
    }
    expect(r.tmux("list-buffers")).not.toContain("tmux-ide-send-");
  });
});
