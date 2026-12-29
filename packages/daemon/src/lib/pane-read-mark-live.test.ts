import { testSessionKeys } from "../../test-support/session-key.ts";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SessionSemanticMutationExecutor } from "../terminal/session-runtime/semantic-mutation-executor.ts";
import { InteractionReceiptJournal } from "./interaction-receipt-journal.ts";
import {
  CARRIED_READ_MARK_PREFIX,
  registerInternalReadOperation,
} from "./tmux-interaction-options.ts";
import {
  TmuxExternalInteractionObserver,
  type ExternalTmuxInteraction,
} from "./tmux-external-interaction-observer.ts";
import { resolveTmuxExecutable } from "./tmux-client-execution.ts";
import { WorkspaceMultiplexerAuthority } from "./workspace-multiplexer-verbs.ts";
import { createPaneTmux } from "./pane-tmux.ts";
import { createPinnedWorkspaceTmuxAsyncRunner } from "./workspace-pane-creation.ts";
import { WorkspaceRegistry } from "./workspace-registry.ts";

const binary = process.env.TMUX_IDE_BOUNDARY_TEST_BINARY ?? resolveTmuxExecutable();
const MARK = "@tmux_ide_read_operation";

describe("a pane read whose capture waits in a user's slow hook", () => {
  let root: string;
  let pane: string;
  let observer: TmuxExternalInteractionObserver;
  let executor: SessionSemanticMutationExecutor;
  let seen: ExternalTmuxInteraction[];
  const args = (...command: string[]) => ["-S", join(root, "s"), ...command];
  const env = () => ({ ...process.env, HOME: root, TMUX: "" });
  const tmux = (...command: string[]) =>
    execFileSync(binary, args(...command), { encoding: "utf8", env: env(), cwd: root }).trim();
  /** What others do while the read waits. */
  const later = (seconds: number, ...command: string[]) => {
    const child = spawn(
      "/bin/sh",
      ["-c", `sleep ${seconds}; exec "$0" "$@"`, binary, ...args(...command)],
      { env: env(), stdio: "ignore" },
    );
    return new Promise<number | null>((resolve) => child.once("close", resolve));
  };
  const read = () =>
    executor.submit(
      randomUUID(),
      {
        verb: "workspace.pane.read",
        workspaceName: "work",
        semanticPaneId: "pane.read",
        origin: "sdk",
      },
      { origin: "sdk" },
    );

  beforeEach(async () => {
    root = mkdtempSync("/tmp/pane-read-mark-");
    tmux("-f", "/dev/null", "new-session", "-d", "-s", "work", "echo READ-ME; exec cat");
    pane = tmux("display-message", "-p", "-t", "work", "#{pane_id}");
    tmux("set-option", "-p", "-t", pane, "@tmux_ide_pane_id", "pane.read");
    await vi.waitFor(() => expect(tmux("capture-pane", "-p", "-t", pane)).toContain("READ-ME"));
    // In front of the observer's hook, as in a user's configuration.
    tmux("set-hook", "-g", "after-capture-pane", "run-shell 'sleep 1.5'");
    const daemonInstanceId = randomUUID();
    const authority = {
      executablePath: binary,
      socketSelector: { kind: "path" as const, path: join(root, "s") },
    };
    const registry = new WorkspaceRegistry({
      dir: join(root, "registry"),
      listSessions: () => ["work"],
    });
    registry.add({ name: "work", sessionName: "work", projectDir: root });
    const multiplexer = new WorkspaceMultiplexerAuthority({
      daemonInstanceId,
      registry,
      io: {
        paneTmux: createPaneTmux({
          run: createPinnedWorkspaceTmuxAsyncRunner(authority),
          server: null,
        }),
        canonicalProjectDir: (path) => path,
      },
    });
    const receipts = new InteractionReceiptJournal();
    const context = {
      destination: {
        kind: "pane" as const,
        environmentId: randomUUID(),
        serverScope: { serverId: `tmux-server.${"a".repeat(32)}`, generation: daemonInstanceId },
        workspaceName: "work",
        semanticPaneId: "pane.read",
        paneLifetimeId: randomUUID(),
      },
      source: null,
    };
    executor = new SessionSemanticMutationExecutor({
      captureInteractionContext: () => context,
      ...testSessionKeys,
      resolveSession: () => "work",
      execute: (id, intent) =>
        multiplexer.readPane(id, intent as Parameters<typeof multiplexer.readPane>[1]),
      publishReceipt: (receipt) => receipts.publish(receipt),
      observationTimeoutMs: 1_500,
    });
    seen = [];
    observer = new TmuxExternalInteractionObserver({
      daemonInstanceId,
      tmuxAuthority: authority,
      resolveCapturedTarget: (target) => ({
        workspaceName: "work",
        semanticPaneId: target.semanticPaneId,
      }),
      onObserved: (interaction) => {
        seen.push(interaction);
        return interaction.operationId === null
          ? false
          : executor.observe({ ...interaction, operationId: interaction.operationId });
      },
    });
    observer.start();
    await vi.waitFor(() => expect(observer.available).toBe(true));
  });

  afterEach(async () => {
    await executor.dispose();
    await observer.dispose();
    spawnSync(binary, args("kill-server"), { stdio: "ignore", env: env() });
    rmSync(root, { recursive: true, force: true });
  });

  it("is answered when others mark the pane or remove a mark meanwhile", async () => {
    const others = [
      later(0.7, "set-option", "-p", "-t", pane, MARK, "of-another-reader"),
      later(1, "set-option", "-pu", "-t", pane, MARK),
    ];
    await expect(read()).resolves.toMatchObject({ text: expect.stringContaining("READ-ME") });
    expect(await Promise.all(others)).toEqual([0, 0]);
    expect(tmux("list-buffers", "-F", "#{buffer_name}")).not.toContain("tmux-ide-read-by-");
    expect(seen.map(({ operationId }) => typeof operationId)).toEqual(["string"]);
  });

  it("leaves the mark of a reader that still waits, which stays unreported", async () => {
    const mark = registerInternalReadOperation(pane);
    const other = later(
      0.7,
      ...["set-option", "-p", "-t", pane, MARK, mark, ";", "capture-pane", "-p", "-t", pane],
    );
    await expect(read()).resolves.toMatchObject({ text: expect.stringContaining("READ-ME") });
    expect(await other).toBe(0);
    await vi.waitFor(() => expect(tmux("show-options", "-pqv", "-t", pane, MARK)).toBe(""));
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(seen.map(({ operationId }) => typeof operationId)).toEqual(["string"]);
  });

  it("does not take a user's own buffer name for a mark", async () => {
    const mark = registerInternalReadOperation(pane);
    const named = (name: string) => later(0, "capture-pane", "-b", name, "-t", pane);
    expect(await named("mine")).toBe(0);
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    expect(tmux("show-buffer", "-b", "mine")).toContain("READ-ME");
    // The option still counts for such a capture: this one is ours.
    tmux("set-option", "-p", "-t", pane, MARK, mark, ";", "capture-pane", "-b", "mine", "-t", pane);
    expect(tmux("show-options", "-pqv", "-t", pane, MARK)).toBe("");
    expect(await named("mine")).toBe(0);
    await vi.waitFor(() => expect(seen).toHaveLength(2));
    expect(seen.map(({ operationId }) => operationId)).toEqual([null, null]);
  }, 20_000);

  it.each([
    ["a command", "' ; set-option -g @injected yes ; '"],
    ["a command in quotes", '" ; set-option -g @injected yes ; "'],
    ["a format", "#{l:x}#(touch injected)"],
    ["a field separator", "a|b"],
    ["too long a name", "a".repeat(400)],
  ])("ignores a mark that holds %s", async (_what, value) => {
    // An ignored mark leaves the option in force, so this capture is not reported.
    const mark = registerInternalReadOperation(pane);
    const name = CARRIED_READ_MARK_PREFIX + value;
    tmux("set-option", "-p", "-t", pane, MARK, mark, ";", "capture-pane", "-b", name, "-t", pane);
    expect(tmux("show-options", "-pqv", "-t", pane, MARK)).toBe("");
    expect(await later(0, "capture-pane", "-p", "-t", pane)).toBe(0);
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    expect(seen[0]!.operationId).toBeNull();
    expect(tmux("show-options", "-gqv", "@injected")).toBe("");
    expect(existsSync(join(root, "injected"))).toBe(false);
  });
});
