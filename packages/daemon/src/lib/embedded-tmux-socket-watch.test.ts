import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  OWNER_SWEEP_INTERVAL_MS,
  createEmbeddedTmuxServerOwners,
} from "./embedded-tmux-server-owners.ts";

/** A watch on a directory, as the test wants it: it can fail to open or break. */
const mocks = vi.hoisted(() => ({
  probe: vi.fn(),
  createNative: vi.fn(),
  watch: vi.fn(),
  socket: "",
}));
vi.mock("node:fs", async (original) => ({
  ...(await original<typeof import("node:fs")>()),
  watch: mocks.watch,
}));
vi.mock("./tmux-server-owner.ts", () => ({ createNativeTmuxServerOwner: mocks.createNative }));
vi.mock("./tmux-server-registration.ts", () => ({
  readTmuxServerRegistrations: () => [],
  writeTmuxServerRegistrations: vi.fn(),
  createDiagnosedTmuxServerProbe: () => mocks.probe,
  tmuxSelectorSocketPath: () => mocks.socket,
  tmuxServerSocketPresent: () => true,
  unixSocketRefusesConnections: async () => false,
  tmuxServerProcessReplaced: async () => false,
}));

class Watcher extends EventEmitter {
  close = vi.fn();
}

describe("the daemon's watch on tmux's socket directory (#1126)", () => {
  let root = "";
  beforeEach(() => {
    root = mkdtempSync("/tmp/tmux-embed-watch-");
    const directory = join(root, `tmux-${process.getuid!()}`);
    mkdirSync(directory);
    mocks.socket = join(directory, "default");
    for (const mock of [mocks.probe, mocks.createNative, mocks.watch]) mock.mockReset();
    mocks.probe.mockResolvedValue({ failure: "no-server" });
    mocks.createNative.mockImplementation(async (scope: object) => ({
      ...scope,
      paneStreamRuntime: { coordinator: { shutdown: async () => {} } },
      dispose: async () => {},
    }));
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    rmSync(root, { recursive: true, force: true });
  });
  /** A daemon that started without a tmux server. */
  const embed = (onSweep?: () => void) =>
    createEmbeddedTmuxServerOwners({
      onSweep,
      environmentId: "00000000-0000-4000-8000-000000000001",
      defaultAuthority: {
        executablePath: "/fixture/tmux",
        socketSelector: { kind: "name", name: "default" },
      },
      defaultGeneration: "00000000-0000-4000-8000-000000000002",
      expectedDefaultProofDigest: null,
      defaultOwner: { dispose: async () => {} } as Parameters<
        typeof createEmbeddedTmuxServerOwners
      >[0]["defaultOwner"],
      stateDirectory: root,
      webSocketBaseUrl: "ws://localhost:1234",
    });
  const serverStarts = () =>
    mocks.probe.mockResolvedValue({ fingerprint: "first", valid: () => true });

  it("finds a new server with the 2 s check when the watch can't start", async () => {
    mocks.watch.mockImplementation(() => {
      throw Object.assign(new Error("too many open files"), { code: "EMFILE" });
    });
    const embedded = await embed();
    try {
      expect(mocks.watch).toHaveBeenCalled();
      expect(embedded.owners.list()[0]).toMatchObject({ state: "offline" });
      serverStarts();
      await vi.advanceTimersByTimeAsync(OWNER_SWEEP_INTERVAL_MS);
      expect(embedded.owners.list()[0]).toMatchObject({ state: "online" });
    } finally {
      await embedded.dispose();
    }
  });

  it("finds a new server with the 2 s check when the watch breaks, and watches again", async () => {
    const watchers: Watcher[] = [];
    mocks.watch.mockImplementation(() => {
      const watcher = new Watcher();
      watchers.push(watcher);
      return watcher;
    });
    const embedded = await embed();
    try {
      expect(watchers).toHaveLength(1);
      // Without a listener for it, an "error" event ends the process.
      watchers[0]!.emit("error", new Error("the watch broke"));
      expect(watchers[0]!.close).toHaveBeenCalledTimes(1);
      serverStarts();
      await vi.advanceTimersByTimeAsync(OWNER_SWEEP_INTERVAL_MS);
      expect(embedded.owners.list()[0]).toMatchObject({ state: "online" });
      expect(watchers).toHaveLength(2);
    } finally {
      await embedded.dispose();
    }
  });

  it.each(["shutdown", "generation-restart"] as const)(
    "closes the watch when the daemon stops (%s)",
    async (retirement) => {
      const watcher = new Watcher();
      mocks.watch.mockReturnValue(watcher);
      const onSweep = vi.fn();
      const embedded = await embed(onSweep);
      await vi.advanceTimersByTimeAsync(OWNER_SWEEP_INTERVAL_MS);
      expect(onSweep).toHaveBeenCalledTimes(1);
      // The daemon stops while a look at a changed socket file is still due.
      const changed = mocks.watch.mock.calls[0]![2] as (event: string, file: string) => void;
      changed("rename", "default");
      expect(watcher.close).not.toHaveBeenCalled();
      await embedded.dispose(retirement);
      expect(watcher.close).toHaveBeenCalledTimes(1);
      // Nothing is left that could open it again: neither the sweep nor the look.
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(3 * OWNER_SWEEP_INTERVAL_MS);
      expect(onSweep).toHaveBeenCalledTimes(1);
      expect(mocks.watch).toHaveBeenCalledTimes(1);
    },
  );
});
