import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { SessionRuntimeSemanticIntent } from "@tmux-ide/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { testInteractionContext } from "../../../test-support/interaction-evidence.ts";
import { TmuxExternalInteractionObserver } from "../../lib/tmux-external-interaction-observer.ts";
import { WorkspaceMultiplexerAuthority } from "../../lib/workspace-multiplexer-verbs.ts";
import { createPinnedWorkspaceTmuxAsyncRunner } from "../../lib/workspace-pane-creation.ts";
import { WorkspaceRegistry } from "../../lib/workspace-registry.ts";
import { MirrorService } from "../mirror/mirror-service.ts";
import { SessionRuntimeRegistry } from "./registry.ts";
import type { SessionRuntimeReceiptInput } from "./semantic-mutation-executor.ts";
import { readSessionKeys } from "./session-key.ts";

/** The queue of a session over renames and a server restart, on a private tmux (#1172). */

const executable = spawnSync("which", ["tmux"], { encoding: "utf8" }).stdout.trim();
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

describe.skipIf(!executable).sequential("a renamed session, live tmux", () => {
  vi.setConfig({ testTimeout: 40_000 });

  async function rig() {
    const dir = realpathSync(mkdtempSync("/tmp/zz-key-"));
    const socket = join(dir, "t");
    const tmux = (...args: string[]) => {
      const result = spawnSync(executable, ["-S", socket, "-f", "/dev/null", ...args], {
        encoding: "utf8",
        timeout: 5_000,
      });
      if (result.status !== 0) throw new Error(result.stderr || `tmux ${args[0]} failed`);
      return result.stdout.trimEnd();
    };
    /** A session with one pane that shows what is typed into it. */
    const open = (session: string, semanticPaneId = "pane.a") => {
      const format = ["-P", "-F", "#{pane_id}"];
      const size = ["-x", "100", "-y", "30"];
      const pane = tmux("new-session", "-d", "-s", session, ...size, ...format, "cat");
      tmux("set-option", "-p", "-t", pane, "@tmux_ide_pane_id", semanticPaneId);
      return pane;
    };
    const pane = open("old");
    const workspaces = new WorkspaceRegistry({
      dir: join(dir, "registry"),
      listSessions: () => ["old"],
    });
    workspaces.add({ name: "work", sessionName: "old", projectDir: dir });
    const tmuxAuthority = {
      executablePath: executable,
      socketSelector: { kind: "path", path: socket },
    } as const;
    const generation = randomUUID();
    const multiplexer = new WorkspaceMultiplexerAuthority({
      ...{ daemonInstanceId: generation, registry: workspaces, tmuxAuthority },
    });
    // Of its own, like a new daemon's: one authority stays with its first server.
    const newRunner = () => createPinnedWorkspaceTmuxAsyncRunner({ ...tmuxAuthority });
    const run = newRunner();
    const mirrorOptions = { executable, socketPath: socket, configFile: "/dev/null" };
    const receipts: SessionRuntimeReceiptInput[] = [];
    const registry = new SessionRuntimeRegistry({
      generation,
      mirror: mirrorOptions,
      semanticMutations: {
        captureInteractionContext: testInteractionContext,
        resolveSession: (name) => workspaces.get(name)?.sessionName ?? null,
        findSessionKeys: (signal) => readSessionKeys(run, signal),
        execute: (operationId, intent, _timing, execution, authorize, signal) => {
          const request = { operationId, expectedDaemonInstanceId: generation, intent };
          return intent.verb === "workspace.pane.send"
            ? multiplexer.sendToPane(request as never, execution, { authorize, signal })
            : multiplexer.mutate(request as never, undefined, { authorize, signal });
        },
        publishReceipt: (receipt) => {
          receipts.push(receipt);
          return { type: "interaction.receipt", sequence: receipts.length, ...receipt };
        },
      },
    });
    const observer = new TmuxExternalInteractionObserver({
      ...{ daemonInstanceId: generation, registry: workspaces, tmuxAuthority },
      onObserved: (observation) =>
        observation.operationId !== null &&
        registry.observeTmuxInteraction({ ...observation, operationId: observation.operationId }),
    });
    await observer.start();
    cleanups.push(async () => {
      await registry.dispose();
      await multiplexer.dispose();
      await observer.dispose();
      spawnSync(executable, ["-S", socket, "kill-server"], { stdio: "ignore", timeout: 5_000 });
      rmSync(dir, { recursive: true, force: true });
    });

    const send = (text: string, workspaceName = "work", operationId: string = randomUUID()) => {
      const intent = {
        ...{ verb: "workspace.pane.send", workspaceName, semanticPaneId: "pane.a" },
        ...{ text, submit: true, origin: "sdk" },
      } as SessionRuntimeSemanticIntent;
      const result = registry.submitAutomationIntent(operationId, intent, {
        ...{ origin: "sdk", ...testInteractionContext(intent) },
        authorizeBeforeEffect: () => undefined,
      });
      result.catch(() => undefined);
      return result;
    };
    const rename = async (name: string) => {
      const session = workspaces.get("work")!.sessionName;
      const consumer = registry.connect(session, "test", randomUUID());
      return consumer.submitIntent(consumer.acquireController(), randomUUID(), {
        ...{ verb: "workspace.rename", workspaceName: "work", scope: "session", name },
      } as SessionRuntimeSemanticIntent);
    };
    /** The lines that arrived: `cat` repeats what the terminal shows, so each counts once. */
    const arrived = (target: string) => {
      const lines = tmux("capture-pane", "-p", "-t", target).split("\n").filter(Boolean);
      return lines.filter((_, index) => index % 2 === 0);
    };
    /** Each send takes this long in tmux, so that the next ones have to wait. */
    const slow = (seconds: number) =>
      tmux("set-hook", "-g", "after-send-keys[90]", `run-shell "sleep ${seconds}"`);
    return {
      ...{ tmux, open, pane, workspaces, registry, newRunner, mirrorOptions },
      ...{ send, rename, arrived, slow },
    };
  }

  describe.each(["attached", "not attached"])("daemon %s", (state) => {
    it("keeps the order over a rename in the app, and sends a repeated id once", async () => {
      const r = await rig();
      if (state === "attached") await r.registry.prewarmSession("old");
      r.slow(0.3);
      const id = randomUUID();
      const first = r.send("0", "work", id);
      const renamed = r.rename("new");
      const during = ["1", "2", "3"].map((text) => r.send(text));
      expect(await renamed).toMatchObject({ outcome: "applied", name: "new" });
      const after = r.send("4");
      const again = r.send("0", "work", id);
      expect(await first).toMatchObject({ outcome: "applied" });
      expect(await again).toMatchObject({ outcome: "replayed" });
      await Promise.all([...during, after]);
      expect(r.tmux("list-sessions", "-F", "#{session_name}")).toBe("new");
      expect(r.arrived(r.pane)).toEqual(["0", "1", "2", "3", "4"]);
    });

    it("keeps a new session on the old name apart after a rename in tmux", async () => {
      const r = await rig();
      if (state === "attached") await r.registry.prewarmSession("old");
      r.slow(1);
      const waiting = r.send("for the renamed one");
      await vi.waitFor(() => expect(r.arrived(r.pane)).toHaveLength(1), 5_000);
      r.tmux("rename-session", "-t", "=old", "new");
      const fresh = r.open("old");
      r.workspaces.add({ name: "renamed", sessionName: "new", projectDir: "/tmp" });
      const behind = r.send("behind it", "renamed");
      const other = r.send("for the new one");
      // The first arrives, but the send can't prove it: its session has another name.
      await waiting.catch(() => undefined);
      await Promise.all([behind, other]);
      expect(r.arrived(r.pane)).toEqual(["for the renamed one", "behind it"]);
      expect(r.arrived(fresh)).toEqual(["for the new one"]);
    });
  });

  it("knows the same key from its own client as from the list, and another after a restart", async () => {
    const r = await rig();
    const keys = (run = r.newRunner()) => readSessionKeys(run, AbortSignal.timeout(5_000));
    const sameServerOnly = r.newRunner();
    await keys(sameServerOnly);
    const mirror = new MirrorService(r.mirrorOptions);
    cleanups.push(() => mirror.dispose());
    expect(mirror.liveSessionId("old")).toBeNull();
    await mirror.subscribeLayout("old", () => undefined);
    const before = (await keys()).get("old");
    expect(mirror.liveSessionId("old")).toBe(before);

    r.tmux("rename-session", "-t", "=old", "new");
    await vi.waitFor(() => expect(mirror.liveSessionId("old")).toBeNull(), 5_000);
    expect((await keys()).get("new")).toBe(before);

    r.tmux("kill-server");
    await vi.waitFor(() => r.open("old"), 5_000);
    expect(r.tmux("display-message", "-p", "-t", "=old:", "#{session_id}")).toBe("$0");
    const after = (await keys()).get("old");
    expect(after).toMatch(/^live-session\./u);
    expect(after).not.toBe(before);
    // A daemon that still holds the old server's socket gets no key at all.
    await expect(keys(sameServerOnly)).rejects.toThrow("Unix socket authority changed");
  });
});
