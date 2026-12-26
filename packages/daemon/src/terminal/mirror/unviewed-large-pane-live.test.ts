import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CanonicalTerminalReplicaUpdate } from "@tmux-ide/contracts";
import { applyTerminalReplicaUpdate } from "@tmux-ide/core";
import { resolveTmuxExecutable } from "../../lib/tmux-client-execution.ts";
import {
  PARK_AFTER_MS,
  SessionRuntimeTerminalReplicaOwner,
} from "../session-runtime/terminal-replica-owner.ts";
import { SYSTEM_SESSION_RUNTIME_SCHEDULER } from "../session-runtime/runtime-scheduler.ts";
import { MirrorControlChannel } from "./control-channel.ts";
import { MirrorService } from "./mirror-service.ts";

/** Waits of a left pane end when a test says so, not after 10 s. */
const waits = vi.hoisted(() => ({ due: [] as (() => void)[] }));
vi.mock("./unviewed-panes.ts", async (load) => {
  const real = await load<typeof import("./unviewed-panes.ts")>();
  class LeftPanes<Pane> extends real.LeftPanes<Pane> {
    constructor(pause: (panes: Pane[]) => void) {
      super(pause, (callback) => {
        let cancelled = false;
        waits.due.push(() => void (cancelled || callback()));
        return () => void (cancelled = true);
      });
    }
  }
  return { ...real, LeftPanes };
});
const endWaits = () => waits.due.splice(0).forEach((run) => run());

const binary = process.env.TMUX_IDE_BOUNDARY_TEST_BINARY ?? resolveTmuxExecutable();
const COLUMNS = 1_000;
/** About 20 MB of text, over the 16 MiB cap. */
const WIDE_ROWS = 20_000;
const REDUCED_ROWS = 256;

/**
 * #1062 with #1067, against a real tmux on a private socket: a pane whose
 * history is too large to capture is paused while nobody views it. Its return
 * asks for the newest rows only, not for all of them once more.
 */
describe("a paused pane whose history is too large", () => {
  let root: string;
  let service: MirrorService;
  let retention: { close(): Promise<void> | void };
  let commands: string[];
  let outputs: number;
  let owners: SessionRuntimeTerminalReplicaOwner[];
  let exits: (string | null)[];
  const args = (...rest: string[]) => ["-S", join(root, "t.sock"), "-f", "/dev/null", ...rest];
  const tmux = (...rest: string[]) => {
    const result = spawnSync(binary, args(...rest), {
      env: { ...process.env, HOME: root, TMUX: "", LC_ALL: "en_US.UTF-8", PS1: "$ " },
      encoding: "utf8",
      timeout: 10_000,
    });
    if (result.status !== 0) throw new Error(`tmux ${rest[0]}: ${result.stderr}`);
    return result.stdout.trimEnd();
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
  /** How much history the text captures since the last call asked for, without repeats. */
  const asked = () => {
    const starts = commands.splice(0).flatMap((command) => {
      const start = /capture-pane -p -e -J -S -(\d*) /u.exec(command)?.[1];
      return start === undefined ? [] : [start === "" ? "all" : Number(start)];
    });
    return [...new Set(starts)];
  };
  const owner = async (parks: (() => void)[] = []) => {
    const pane = (await service.describeSession("work")).panes[0]!.semanticPaneId;
    const made = new SessionRuntimeTerminalReplicaOwner(randomUUID(), "work", pane, service, {
      incarnation: randomUUID(),
      initialRevision: 0,
      scheduler: {
        ...SYSTEM_SESSION_RUNTIME_SCHEDULER,
        timer: (task, delayMs) => {
          if (delayMs !== PARK_AFTER_MS)
            return SYSTEM_SESSION_RUNTIME_SCHEDULER.timer(task, delayMs);
          let cancelled = false;
          parks.push(() => void (cancelled || task()));
          return { cancel: () => (cancelled = true) };
        },
      },
    });
    owners.push(made);
    return made;
  };
  /** What a viewer holds once its replica is current. */
  const view = async (from: SessionRuntimeTerminalReplicaOwner) => {
    let state: Parameters<typeof applyTerminalReplicaUpdate>[0] = null;
    let current = false;
    const viewer = await from.subscribe((update: CanonicalTerminalReplicaUpdate) => {
      const base = update.type === "terminal.seed" ? null : state;
      state = applyTerminalReplicaUpdate(base, update).state ?? state;
      current ||= update.type === "terminal.seed" && !from.stale;
    });
    await vi.waitFor(() => expect(current).toBe(true), { timeout: 30_000 });
    const rows = () => {
      const { history, grid } = state!.snapshot!;
      const text = [...history, ...grid].map((row) =>
        row.cells
          .map((cell) => cell.grapheme || " ")
          .join("")
          .trimEnd(),
      );
      while (text.at(-1) === "") text.pop();
      return text;
    };
    return { viewer, rows };
  };
  const newest = (count: number) =>
    tmux("capture-pane", "-p", "-t", "work", "-S", String(-count))
      .split("\n")
      .map((row) => row.trimEnd())
      .slice(-count);
  /** The pane is paused now: what it prints does not reach the daemon. */
  const printUnseen = async (command: string) => {
    endWaits();
    await new Promise((resolve) => setTimeout(resolve, 300));
    outputs = 0;
    await shell(command);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(outputs).toBe(0);
  };

  beforeEach(async ({ skip }) => {
    root = mkdtempSync("/tmp/ulp-");
    commands = [];
    owners = [];
    exits = [];
    outputs = 0;
    waits.due.length = 0;
    tmux("new-session", "-d", "-s", "holder", "-x", "80", "-y", "24", "cat");
    // tmux-ide's own tmux opens a pane from its newest rows and fetches the
    // rest (#873): no capture there is too large.
    if (
      spawnSync(binary, args(..."capture-pane -p -V -R -S 0 -E 0 -t holder".split(" "))).status ===
      0
    )
      skip("no capture is too large on tmux-ide's own tmux (#873)");
    tmux("set-option", "-g", "history-limit", String(WIDE_ROWS));
    tmux(...["new-session", "-d", "-s", "work", "-x", String(COLUMNS), "-y", "20"], "exec /bin/sh");
    tmux("set-option", "-t", "work", "status", "off");
    const socketPath = join(root, "t.sock");
    service = new MirrorService({
      executable: binary,
      socketPath,
      configFile: "/dev/null",
      onOutputObserved: () => (outputs += 1),
      createIo: (session, handlers) => {
        const io = new MirrorControlChannel({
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
        return new Proxy(io, {
          get(target, key) {
            const value: unknown = Reflect.get(target, key, target);
            if (typeof value !== "function") return value;
            return (...rest: unknown[]) => {
              if (typeof rest[0] === "string") commands.push(rest[0]);
              return (value as (...all: unknown[]) => unknown).apply(target, rest);
            };
          },
        });
      },
    });
    retention = await service.retainSession("work");
    await shell(`yes ${"x".repeat(COLUMNS)} | head -n ${WIDE_ROWS}`);
  });
  afterEach(async () => {
    await Promise.allSettled(owners.map((each) => each.dispose()));
    await retention?.close();
    await service?.dispose().catch(() => undefined);
    spawnSync(binary, args("kill-server"));
    rmSync(root, { recursive: true, force: true });
  });

  it("returns with its newest rows, also those printed meanwhile", async () => {
    const parks: (() => void)[] = [];
    const kept = await owner(parks);
    commands.length = 0;
    const first = await view(kept);
    expect(asked()).toEqual(["all", REDUCED_ROWS]);

    // The same replica, parked and resumed.
    await first.viewer.close();
    for (const park of parks.splice(0)) park();
    expect(kept.parked).toBe(true);
    await printUnseen("echo while-parked");
    commands.length = 0;
    const resumed = await view(kept);
    expect(asked()).toEqual([REDUCED_ROWS]);
    expect(resumed.rows().join("\n")).toContain("\nwhile-parked\n");
    expect(resumed.rows()).toEqual(newest(resumed.rows().length));
    await resumed.viewer.close();
    await kept.dispose();

    // A new open of the pane.
    await printUnseen("echo while-closed");
    commands.length = 0;
    const opened = await view(await owner());
    expect(asked()).toEqual([REDUCED_ROWS]);
    expect(opened.rows().join("\n")).toContain("\nwhile-closed\n");
    expect(opened.rows()).toEqual(newest(opened.rows().length));
    expect(opened.rows().length).toBeGreaterThan(REDUCED_ROWS);
    expect(exits).toEqual([]);
  }, 180_000);

  it("returns with all of its history when that was cleared meanwhile", async () => {
    const first = await owner();
    await (await view(first)).viewer.close();
    await first.dispose();
    await printUnseen("true");
    tmux("clear-history", "-t", "work");
    await shell("seq 1 5000");
    expect(outputs).toBe(0);
    // tmux reports the new size about once a second, for a paused pane too.
    await new Promise((resolve) => setTimeout(resolve, 2_500));
    commands.length = 0;
    const opened = await view(await owner());
    expect(asked()).toEqual(["all"]);
    expect(opened.rows()).toEqual(newest(6_000));
    expect(opened.rows().length).toBeGreaterThan(5_000);
    expect(exits).toEqual([]);
  }, 180_000);
});
