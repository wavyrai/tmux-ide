import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CanonicalTerminalReplicaUpdate } from "@tmux-ide/contracts";
import { applyTerminalReplicaUpdate } from "@tmux-ide/core";
import { resolveTmuxExecutable } from "../../lib/tmux-client-execution.ts";
import { MirrorControlChannel } from "./control-channel.ts";
import { MirrorService } from "./mirror-service.ts";
import { SessionRuntimeTerminalReplicaOwner } from "../session-runtime/terminal-replica-owner.ts";

/**
 * #1067, against a real tmux on a private socket: a pane whose history was too
 * large gets all of it again once it fits, and what a pane shows is never
 * taken for tmux's own framing. Runs against TMUX_IDE_BOUNDARY_TEST_BINARY
 * when set, else the tmux on PATH.
 */
const binary = process.env.TMUX_IDE_BOUNDARY_TEST_BINARY ?? resolveTmuxExecutable();
const COLUMNS = 1_000;
/** About 20 MB of text, over the 16 MiB cap. */
const WIDE_ROWS = 20_000;

describe("what a pane's capture holds", () => {
  let root: string;
  let service: MirrorService;
  let retention: { close(): Promise<void> | void };
  let exits: (string | null)[];
  const tmux = (...args: string[]) => {
    const result = spawnSync(binary, ["-S", join(root, "t.sock"), "-f", "/dev/null", ...args], {
      env: { ...process.env, HOME: root, TMUX: "", LC_ALL: "en_US.UTF-8", PS1: "$ " },
      encoding: "utf8",
      timeout: 10_000,
    });
    if (result.status !== 0) throw new Error(`tmux ${args[0]}: ${result.stderr}`);
    return result.stdout.trim();
  };
  /** Runs a command in the pane's shell and waits until it is done. */
  const shell = async (command: string) => {
    const done = randomUUID();
    tmux("send-keys", "-t", "work", `${command}; printf '\\033]2;${done}\\007'`, "Enter");
    await vi.waitFor(
      () => expect(tmux("display-message", "-p", "-t", "work", "#{pane_title}")).toBe(done),
      { timeout: 60_000, interval: 50 },
    );
  };
  /**
   * tmux-ide's own tmux opens a pane from its newest rows and fetches the rest
   * (#873): no capture there is too large, so nothing is left out.
   */
  const native = () =>
    spawnSync(
      binary,
      [
        ...["-S", join(root, "t.sock"), "capture-pane", "-p", "-V", "-R"],
        ...["-S", "0", "-E", "0", "-t", "work"],
      ],
      { timeout: 10_000 },
    ).status === 0;
  /** One new open: its rows of history, once at least so many, and its screen. */
  const open = async (atLeast = 0) => {
    const pane = (await service.describeSession("work")).panes[0]!.semanticPaneId;
    const owner = new SessionRuntimeTerminalReplicaOwner(randomUUID(), "work", pane, service, {
      incarnation: randomUUID(),
      initialRevision: 0,
    });
    let state: Parameters<typeof applyTerminalReplicaUpdate>[0] = null;
    try {
      await owner.subscribe((update: CanonicalTerminalReplicaUpdate) => {
        const from = update.type === "terminal.seed" ? null : state;
        state = applyTerminalReplicaUpdate(from, update).state ?? state;
      });
      await vi.waitFor(
        () => expect(state?.snapshot?.history.length ?? -1).toBeGreaterThanOrEqual(atLeast),
        { timeout: 20_000 },
      );
      const { history, grid } = state!.snapshot!;
      const text = grid.map((row) =>
        row.cells
          .map((cell) => cell.grapheme)
          .join("")
          .trimEnd(),
      );
      return { history: history.length, text };
    } finally {
      await owner.dispose();
    }
  };

  beforeEach(async () => {
    root = mkdtempSync("/tmp/rhl-");
    exits = [];
    tmux("new-session", "-d", "-s", "holder", "-x", "80", "-y", "24", "cat");
    tmux("set-option", "-g", "history-limit", String(WIDE_ROWS));
    tmux(...["new-session", "-d", "-s", "work", "-x", String(COLUMNS), "-y", "20"], "exec /bin/sh");
    tmux("set-option", "-t", "work", "status", "off");
    const socketPath = join(root, "t.sock");
    service = new MirrorService({
      executable: binary,
      socketPath,
      configFile: "/dev/null",
      createIo: (session, handlers) =>
        new MirrorControlChannel({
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
        }),
    });
    retention = await service.retainSession("work");
  });
  afterEach(async () => {
    await retention?.close();
    await service?.dispose().catch(() => undefined);
    spawnSync(binary, ["-S", join(root, "t.sock"), "kill-server"]);
    rmSync(root, { recursive: true, force: true });
  });

  const fillWide = () => shell(`yes ${"x".repeat(COLUMNS)} | head -n ${WIDE_ROWS}`);

  it("is all of the history again on a person's retry, once the wide rows are gone", async ({
    skip,
  }) => {
    if (native()) skip("no capture is too large on tmux-ide's own tmux (#873)");
    await fillWide();
    expect((await open()).history).toBeLessThan(1_000);
    await shell("seq 1 30000");
    const pane = (await service.describeSession("work")).panes[0]!.semanticPaneId;
    service.liftRecoveryHolds("work", [pane]);
    expect((await open()).history).toBeGreaterThan(9_000);
    expect(exits).toEqual([]);
  }, 120_000);

  it("is all of the history again after clear-history with output right after it", async ({
    skip,
  }) => {
    if (native()) skip("no capture is too large on tmux-ide's own tmux (#873)");
    await fillWide();
    expect((await open()).history).toBeLessThan(1_000);
    tmux("clear-history", "-t", "work");
    await shell("seq 1 5000");
    // tmux reports the new size about once a second.
    await vi.waitFor(async () => expect((await open()).history).toBeGreaterThan(4_900), {
      timeout: 10_000,
      interval: 250,
    });
    expect(exits).toEqual([]);
  }, 120_000);

  it("may read like tmux's own framing", async () => {
    const rows = Array.from({ length: 3_000 }, (_, row) => `%end 1 ${row + 1} 0`);
    writeFileSync(join(root, "rows"), [...rows, "%exit", "%output %8 no", "LAST"].join("\n"));
    await shell(`cat ${join(root, "rows")}`);
    const { text, history } = await open(2_900);
    expect(text.join("\n")).toContain("%exit\n%output %8 no\nLAST");
    expect(history).toBeLessThan(3_100);
    expect(exits).toEqual([]);
  }, 60_000);
});
