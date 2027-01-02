import { createServer } from "node:http";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import {
  DEFAULT_SERVER_STARTUP_PROBE_ATTEMPTS,
  OWNER_SWEEP_INTERVAL_MS,
  createEmbeddedTmuxServerOwners,
} from "./embedded-tmux-server-owners.ts";

const mocks = vi.hoisted(() => ({ probe: vi.fn(), createNative: vi.fn() }));
vi.mock("./tmux-server-owner.ts", () => ({ createNativeTmuxServerOwner: mocks.createNative }));
vi.mock("./tmux-server-registration.ts", () => ({
  readTmuxServerRegistrations: () => [],
  writeTmuxServerRegistrations: vi.fn(),
  createDiagnosedTmuxServerProbe: () => mocks.probe,
  tmuxSelectorSocketPath: () => "/fixture/socket",
  tmuxServerSocketPresent: () => true,
  unixSocketRefusesConnections: async () => false,
  tmuxServerProcessReplaced: async () => false,
}));
const authority = {
  executablePath: "/fixture/tmux",
  socketSelector: { kind: "path", path: "/fixture/socket" },
};
beforeEach(() => {
  mocks.createNative.mockReset();
  mocks.probe.mockReset();
  mocks.probe.mockResolvedValue({ fingerprint: "verified", authority, valid: () => true });
});

describe("embedded owner initialization cleanup", () => {
  it("preserves the default owner's editor resolver on adopted scoped access and revokes access on disposal", async () => {
    const generation = "00000000-0000-4000-8000-000000000002";
    const target = {
      generation,
      workspaceName: "project",
      liveSessionId: "live-session.01234567890123456789",
      semanticPaneId: "pane-main",
    };
    const observation = {
      ...target,
      cwd: { kind: "absolute" as const, path: "/observed/live" },
      directory: "/observed/live",
    };
    const resolvePaneEditorContext = vi.fn(async () => observation);
    const dispose = vi.fn(async () => {});
    const embedded = await createEmbeddedTmuxServerOwners({
      environmentId: "00000000-0000-4000-8000-000000000001",
      defaultAuthority: {
        executablePath: "/fixture/tmux",
        socketSelector: { kind: "path", path: "/fixture/socket" },
      },
      defaultGeneration: generation,
      expectedDefaultProofDigest: "verified",
      defaultOwner: { resolvePaneEditorContext, dispose } as Parameters<
        typeof createEmbeddedTmuxServerOwners
      >[0]["defaultOwner"],
      stateDirectory: "/fixture",
      webSocketBaseUrl: "ws://localhost:1234",
    });
    const scope = { serverId: embedded.owners.registrations()[0]!.serverId, generation };
    try {
      expect(
        await embedded.owners.withOwner(scope, (owner) => owner.resolvePaneEditorContext(target)),
      ).toEqual(observation);
      expect(resolvePaneEditorContext).toHaveBeenCalledExactlyOnceWith(target);
    } finally {
      await embedded.dispose();
    }
    expect(() => embedded.owners.current(scope)).toThrow("disposed");
    expect(dispose).toHaveBeenCalledTimes(1);
  });
  it.each([
    ["a server it had", true],
    ["one it never saw", false],
  ])("calls the default removed after %s left the list: %s", async (_label, seen) => {
    if (!seen) mocks.probe.mockResolvedValue({ failure: "no-server" });
    const embedded = await createEmbeddedTmuxServerOwners({
      environmentId: "00000000-0000-4000-8000-000000000001",
      defaultAuthority: {
        executablePath: "/fixture/tmux",
        socketSelector: { kind: "path", path: "/fixture/socket" },
      },
      defaultGeneration: "00000000-0000-4000-8000-000000000002",
      expectedDefaultProofDigest: seen ? "verified" : null,
      defaultOwner: { dispose: async () => {} } as Parameters<
        typeof createEmbeddedTmuxServerOwners
      >[0]["defaultOwner"],
      stateDirectory: "/fixture",
      webSocketBaseUrl: "ws://localhost:1234",
    });
    expect(embedded.defaultRemoved).toBe(false);
    await embedded.owners.remove(embedded.owners.registrations()[0]!.serverId);
    expect(embedded.defaultRemoved).toBe(seen);
    await embedded.dispose();
  });
  it("looks for its servers as soon as it listens, not a sweep later (#1257)", async () => {
    vi.useFakeTimers();
    onTestFinished(() => void vi.useRealTimers());
    mocks.probe.mockResolvedValue({ failure: "no-server" });
    const embedded = await createEmbeddedTmuxServerOwners({
      environmentId: "00000000-0000-4000-8000-000000000001",
      defaultAuthority: {
        executablePath: "/fixture/tmux",
        socketSelector: { kind: "path", path: "/fixture/socket" },
      },
      defaultGeneration: "00000000-0000-4000-8000-000000000002",
      expectedDefaultProofDigest: null,
      defaultOwner: { dispose: async () => {} } as Parameters<
        typeof createEmbeddedTmuxServerOwners
      >[0]["defaultOwner"],
      stateDirectory: "/fixture",
      webSocketBaseUrl: "ws://localhost:1234",
    });
    expect(mocks.probe).not.toHaveBeenCalled();
    embedded.attach(createServer());
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.probe).toHaveBeenCalledTimes(1);
    await embedded.dispose();
  });
  it("gives up the owner that it is making when it stops (#1238)", async () => {
    mocks.createNative.mockImplementation(
      ({ signal }: { signal: AbortSignal }) =>
        new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason))),
    );
    const embedded = await createEmbeddedTmuxServerOwners({
      environmentId: "00000000-0000-4000-8000-000000000001",
      defaultAuthority: {
        executablePath: "/fixture/tmux",
        socketSelector: { kind: "path", path: "/fixture/socket" },
      },
      defaultGeneration: "00000000-0000-4000-8000-000000000002",
      expectedDefaultProofDigest: null,
      defaultOwner: { dispose: async () => {} } as Parameters<
        typeof createEmbeddedTmuxServerOwners
      >[0]["defaultOwner"],
      stateDirectory: "/fixture",
      webSocketBaseUrl: "ws://localhost:1234",
    });
    embedded.attach(createServer());
    await vi.waitFor(() => expect(mocks.createNative).toHaveBeenCalledOnce());
    await embedded.dispose();
  });
  it("starts without the default, retired exactly once, if its scope fails before adoption (#1257)", async () => {
    const dispose = vi.fn(async () => {});
    const failure = new Error("inventory initialization failed");
    const embedded = await createEmbeddedTmuxServerOwners({
      environmentId: "00000000-0000-4000-8000-000000000001",
      defaultAuthority: {
        executablePath: "/fixture/tmux",
        socketSelector: { kind: "path", path: "/fixture/socket" },
      },
      defaultGeneration: "00000000-0000-4000-8000-000000000002",
      expectedDefaultProofDigest: "verified",
      onDefaultScope: async () => {
        throw failure;
      },
      defaultOwner: { dispose } as Parameters<
        typeof createEmbeddedTmuxServerOwners
      >[0]["defaultOwner"],
      stateDirectory: "/fixture",
      webSocketBaseUrl: "ws://localhost:1234",
    });
    expect(embedded.owners.list()).toMatchObject([{ state: "offline", generation: null }]);
    await embedded.dispose();
    expect(dispose).toHaveBeenCalledExactlyOnceWith("server-gone");
  });

  // #1089: closing the last session ends the only server.
  describe("the default server ends and the embedder restarts for a new one", () => {
    const deadPid = 2 ** 22 - 3;
    const server = (pid: number, fingerprint = "verified", valid = true) => ({
      fingerprint,
      authority,
      valid: () => valid,
      nativeServerIdentity: { pid: String(pid), startTime: "100" },
    });
    const embed = async (adopted: object, watched = true, onSweep = () => {}) => {
      vi.useFakeTimers();
      mocks.probe.mockResolvedValue(adopted);
      const dispose = vi.fn(async () => {});
      const onServersChanged = vi.fn();
      const embedded = await createEmbeddedTmuxServerOwners({
        environmentId: "00000000-0000-4000-8000-000000000001",
        defaultAuthority: {
          executablePath: "/fixture/tmux",
          socketSelector: { kind: "path", path: "/fixture/socket" },
        },
        defaultGeneration: "00000000-0000-4000-8000-000000000002",
        expectedDefaultProofDigest: "verified",
        defaultOwner: { dispose } as Parameters<
          typeof createEmbeddedTmuxServerOwners
        >[0]["defaultOwner"],
        stateDirectory: "/fixture",
        webSocketBaseUrl: "ws://localhost:1234",
        replacementWatched: () => watched,
        onSweep,
        onServersChanged,
      });
      mocks.probe.mockClear();
      return { embedded, dispose, onServersChanged };
    };
    const sweep = () => vi.advanceTimersByTimeAsync(OWNER_SWEEP_INTERVAL_MS);
    afterEach(() => void vi.useRealTimers());

    it("says offline at the next sweep, tells the clients, and builds nothing for a new server", async () => {
      const { embedded, dispose, onServersChanged } = await embed(server(deadPid));
      mocks.probe.mockResolvedValue(server(process.pid, "another"));
      await sweep();
      expect(embedded.owners.list()[0]).toMatchObject({ state: "offline", generation: null });
      expect(dispose).toHaveBeenCalledExactlyOnceWith("server-gone");
      expect(onServersChanged).toHaveBeenCalledTimes(1);
      await sweep();
      await embedded.owners.observe();
      await embedded.owners.refresh();
      expect(mocks.createNative).not.toHaveBeenCalled();
      expect(embedded.newServerRestarts()).toBe(true);
      await embedded.dispose();
    });

    it("keeps a server that does not answer, or whose socket file is gone, while its process lives", async () => {
      const { embedded, dispose } = await embed(server(process.pid, "verified", false));
      mocks.probe.mockResolvedValue({ failure: "no-server" });
      for (let round = 0; round < 5; round++) await sweep();
      await embedded.owners.refresh();
      expect(embedded.owners.list()[0]).toMatchObject({ state: "online" });
      expect(dispose).not.toHaveBeenCalled();
      await embedded.dispose();
    });

    it("leaves the default alone when nobody would restart", async () => {
      const { embedded, dispose } = await embed(server(deadPid), false);
      await sweep();
      expect(embedded.owners.list()[0]).toMatchObject({ state: "online" });
      expect(dispose).not.toHaveBeenCalled();
      expect(embedded.newServerRestarts()).toBe(false);
      await embedded.dispose();
    });

    it("tells the embedder of every sweep, with one server and with several", async () => {
      const onSweep = vi.fn(() => {
        throw new Error("only logged");
      });
      const { embedded } = await embed(server(process.pid), false, onSweep);
      await sweep();
      expect(onSweep).toHaveBeenCalledTimes(1);
      await embedded.owners.register({
        label: "Other",
        selector: { kind: "path", path: "/other" },
      });
      await sweep();
      expect(onSweep).toHaveBeenCalledTimes(2);
      await embedded.dispose();
      await sweep();
      expect(onSweep).toHaveBeenCalledTimes(2);
    });

    it("builds an owner instead of restarting once another server is registered", async () => {
      const { embedded } = await embed(server(deadPid));
      await sweep();
      mocks.probe.mockImplementation(async (selector: { path: string }) =>
        selector.path === "/other" ? { failure: "no-server" } : server(process.pid, "another"),
      );
      mocks.createNative.mockResolvedValue({
        paneStreamRuntime: { coordinator: { shutdown: async () => {} } },
        dispose: async () => {},
      });
      await embedded.owners.register({
        label: "Other",
        selector: { kind: "path", path: "/other" },
      });
      expect(embedded.newServerRestarts()).toBe(false);
      await embedded.owners.refresh();
      expect(mocks.createNative).toHaveBeenCalledTimes(1);
      expect(embedded.owners.list()[0]).toMatchObject({ state: "online" });

      // The daemon has an owner for this server now, also once it is the only one again.
      const other = embedded.owners.list().find(({ label }) => label === "Other")!;
      await embedded.owners.remove(other.serverId);
      expect(embedded.owners.list()).toHaveLength(1);
      expect(embedded.newServerRestarts()).toBe(false);
      await embedded.dispose();
    });
  });

  // #840: listing servers while one tmux probe misses must not drop the default owner's streams.
  describe("a missed probe and the adopted default owner", () => {
    const timeout = { failure: "timeout", detail: "probe exceeded 500ms", durationMs: 500 };
    const verified = (pid: number) => ({
      fingerprint: "verified",
      authority,
      valid: () => true,
      nativeServerIdentity: { pid: String(pid), startTime: "100" },
    });
    const embed = async (dispose: (retirement?: string) => Promise<void>) =>
      createEmbeddedTmuxServerOwners({
        environmentId: "00000000-0000-4000-8000-000000000001",
        defaultAuthority: {
          executablePath: "/fixture/tmux",
          socketSelector: { kind: "path", path: "/fixture/socket" },
        },
        defaultGeneration: "00000000-0000-4000-8000-000000000002",
        expectedDefaultProofDigest: "verified",
        defaultOwner: { dispose } as Parameters<
          typeof createEmbeddedTmuxServerOwners
        >[0]["defaultOwner"],
        stateDirectory: "/fixture",
        webSocketBaseUrl: "ws://localhost:1234",
      });

    it("keeps the default owner and its generation while the server process lives", async () => {
      const dispose = vi.fn(async () => {});
      mocks.probe.mockResolvedValue(verified(process.pid));
      const embedded = await embed(dispose);
      const [before] = embedded.owners.list();
      mocks.probe.mockResolvedValue(timeout);
      const [after] = await embedded.owners.refresh();
      expect(after).toEqual(before);
      expect(after).toMatchObject({ state: "online" });
      expect(dispose).not.toHaveBeenCalled();
      expect(embedded.isDefaultCurrent()).toBe(true);
      expect(embedded.defaultRetired).toBe(false);
      await embedded.dispose();
      expect(dispose).toHaveBeenCalledExactlyOnceWith("shutdown");
    });

    it("retires the default owner as server-gone once its server process no longer exists", async () => {
      const dispose = vi.fn(async () => {});
      const deadPid = 2 ** 22 - 3; // above every platform's default pid range in CI and on macOS
      mocks.probe.mockResolvedValue(verified(deadPid));
      const embedded = await embed(dispose);
      mocks.probe.mockResolvedValue(timeout);
      expect((await embedded.owners.refresh())[0]).toMatchObject({ state: "offline" });
      expect(dispose).toHaveBeenCalledExactlyOnceWith("server-gone");
      expect(embedded.defaultRetired).toBe(true);
      await embedded.dispose();
    });

    it("asks again at startup instead of leaving the default owner unadopted", async () => {
      const dispose = vi.fn(async () => {});
      mocks.probe
        .mockResolvedValueOnce(timeout)
        .mockResolvedValueOnce(timeout)
        .mockResolvedValue(verified(process.pid));
      const embedded = await embed(dispose);
      expect(mocks.probe).toHaveBeenCalledTimes(DEFAULT_SERVER_STARTUP_PROBE_ATTEMPTS);
      expect(embedded.owners.list()[0]).toMatchObject({
        state: "online",
        generation: "00000000-0000-4000-8000-000000000002",
      });
      expect(dispose).not.toHaveBeenCalled();
      await embedded.dispose();
    });

    it("leaves the sole adopted default to the restart adapter and sweeps once there are more servers", async () => {
      vi.useFakeTimers();
      try {
        const dispose = vi.fn(async () => {});
        const deadPid = 2 ** 22 - 3;
        mocks.probe.mockResolvedValue(verified(deadPid));
        const embedded = await embed(dispose);
        const probes = mocks.probe.mock.calls.length;
        await vi.advanceTimersByTimeAsync(OWNER_SWEEP_INTERVAL_MS * 3);
        // Its server process is gone, but replacing a sole default is a generation restart.
        expect(mocks.probe.mock.calls.length).toBe(probes);
        expect(dispose).not.toHaveBeenCalled();
        // A second registered server makes the registry responsible for both.
        mocks.probe.mockResolvedValue(timeout);
        await embedded.owners.register({ label: "B", selector: { kind: "name", name: "b" } });
        await vi.advanceTimersByTimeAsync(OWNER_SWEEP_INTERVAL_MS);
        expect(dispose).toHaveBeenCalledExactlyOnceWith("server-gone");
        const settled = mocks.probe.mock.calls.length;
        expect(vi.getTimerCount()).toBe(1);
        await embedded.dispose();
        // The sweep timer goes with the owners; nothing keeps ticking.
        expect(vi.getTimerCount()).toBe(0);
        await vi.advanceTimersByTimeAsync(OWNER_SWEEP_INTERVAL_MS * 20);
        expect(mocks.probe.mock.calls.length).toBe(settled);
      } finally {
        vi.useRealTimers();
      }
    });

    it("tells the daemon which server its own socket has when it started without one, and nothing about others", async () => {
      const built: Array<{ serverId: string; tmux: object; workspaceRegistry: object }> = [];
      mocks.createNative.mockImplementation(
        async (options: { serverId: string; generation: string }) => {
          const owner = {
            serverId: options.serverId,
            generation: options.generation,
            tmux: {},
            workspaceRegistry: {},
            paneStreamRuntime: { coordinator: { shutdown: async () => {} } },
            dispose: async () => {},
          };
          built.push(owner);
          return owner;
        },
      );
      mocks.probe.mockResolvedValue({ failure: "no-server", detail: "", durationMs: 1 });
      const told: unknown[] = [];
      const embedded = await createEmbeddedTmuxServerOwners({
        environmentId: "00000000-0000-4000-8000-000000000001",
        defaultAuthority: {
          executablePath: "/fixture/tmux",
          socketSelector: { kind: "name", name: "a" },
        },
        defaultGeneration: "00000000-0000-4000-8000-000000000002",
        expectedDefaultProofDigest: null,
        defaultOwner: { dispose: async () => {} } as Parameters<
          typeof createEmbeddedTmuxServerOwners
        >[0]["defaultOwner"],
        stateDirectory: "/fixture",
        webSocketBaseUrl: "ws://localhost:1234",
        onDefaultServerOwner: (owner) => told.push(owner),
      });
      expect(told).toEqual([]);
      mocks.probe.mockImplementation(async (selector: { name: string }) =>
        selector.name === "b" ? { ...verified(process.pid), fingerprint: "other" } : null,
      );
      await embedded.owners.register({ label: "B", selector: { kind: "name", name: "b" } });
      expect(built).toHaveLength(1);
      expect(told).toEqual([]);
      mocks.probe.mockImplementation(async (selector: { name: string }) => ({
        ...verified(process.pid),
        fingerprint: selector.name,
      }));
      await embedded.owners.refresh();
      const [defaultServer] = embedded.owners.registrations();
      expect(told).toEqual([built.find((owner) => owner.serverId === defaultServer!.serverId)]);
      await embedded.dispose();
    });

    // Review B2 (R30, R32): the wiring that tells streams WHY, through the real `create` callback.
    it("replaces an unadopted default as server-replaced and retires its native owner as tmux-server-retired", async () => {
      const defaultDispose = vi.fn(async () => {});
      const shutdown = vi.fn(async (_close?: { code: number; reason: string }) => {});
      const nativeDispose = vi.fn(async () => {});
      mocks.createNative.mockImplementation(async (options: { serverId: string }) => ({
        serverId: options.serverId,
        paneStreamRuntime: { coordinator: { shutdown } },
        dispose: nativeDispose,
      }));
      // The server that answers is not the one the default owner was proven against,
      // so the default is not adopted and its registration is built as a native owner.
      const deadPid = 2 ** 22 - 3;
      mocks.probe.mockResolvedValue({ ...verified(deadPid), fingerprint: "another-server" });
      const embedded = await embed(defaultDispose);
      // The start itself builds nothing; the first look at the servers does.
      expect(mocks.createNative).not.toHaveBeenCalled();
      await embedded.owners.sweep();
      expect(mocks.createNative).toHaveBeenCalledTimes(1);
      expect(defaultDispose).toHaveBeenCalledExactlyOnceWith("server-replaced");
      expect(embedded.owners.list()[0]).toMatchObject({ state: "online" });
      expect(shutdown).not.toHaveBeenCalled();

      // Its server process is gone and the probe misses: the native owner is retired in place.
      mocks.probe.mockResolvedValue(timeout);
      expect((await embedded.owners.refresh())[0]).toMatchObject({ state: "offline" });
      expect(shutdown).toHaveBeenCalledWith({ code: 1012, reason: "tmux-server-retired" });
      expect(shutdown.mock.calls[0]).toEqual([{ code: 1012, reason: "tmux-server-retired" }]);
      expect(nativeDispose).toHaveBeenCalledExactlyOnceWith("server-gone");
      await embedded.dispose();
    });

    it("announces a server that came online or was retired, but not the daemon's own stop", async () => {
      const changed = vi.fn();
      mocks.createNative.mockImplementation(async (options: { serverId: string }) => ({
        serverId: options.serverId,
        paneStreamRuntime: { coordinator: { shutdown: vi.fn(async () => {}) } },
        dispose: vi.fn(async () => {}),
      }));
      const deadPid = 2 ** 22 - 3;
      mocks.probe.mockResolvedValue({ ...verified(deadPid), fingerprint: "another-server" });
      const embedded = await createEmbeddedTmuxServerOwners({
        environmentId: "00000000-0000-4000-8000-000000000001",
        defaultAuthority: {
          executablePath: "/fixture/tmux",
          socketSelector: { kind: "path", path: "/fixture/socket" },
        },
        defaultGeneration: "00000000-0000-4000-8000-000000000002",
        expectedDefaultProofDigest: "verified",
        defaultOwner: { dispose: vi.fn(async () => {}) } as Parameters<
          typeof createEmbeddedTmuxServerOwners
        >[0]["defaultOwner"],
        stateDirectory: "/fixture",
        webSocketBaseUrl: "ws://localhost:1234",
        onServersChanged: changed,
      });
      await embedded.owners.sweep(); // builds the native owner: one announcement
      expect(changed).toHaveBeenCalledTimes(1);
      mocks.probe.mockResolvedValue(timeout);
      await embedded.owners.refresh(); // its server process is gone: retired
      expect(changed).toHaveBeenCalledTimes(2);
      // A probe that changes nothing announces nothing.
      await embedded.owners.observe();
      expect(changed).toHaveBeenCalledTimes(2);
      await embedded.dispose();
      expect(changed).toHaveBeenCalledTimes(2);
    });

    it("tells a native owner's streams daemon-restarting when the generation restarts", async () => {
      const shutdown = vi.fn(async (_close?: { code: number; reason: string }) => {});
      const nativeDispose = vi.fn(async () => {});
      mocks.createNative.mockImplementation(async (options: { serverId: string }) => ({
        serverId: options.serverId,
        paneStreamRuntime: { coordinator: { shutdown } },
        dispose: nativeDispose,
      }));
      mocks.probe.mockResolvedValue({ ...verified(process.pid), fingerprint: "another-server" });
      const embedded = await embed(vi.fn(async () => {}));
      await embedded.owners.sweep();
      await embedded.dispose("generation-restart");
      expect(shutdown.mock.calls[0]).toEqual([{ code: 1012, reason: "daemon-restarting" }]);
      expect(nativeDispose).toHaveBeenCalledExactlyOnceWith("generation-restart");
    });

    it("asks nothing at the start when tmux did not answer there (#1257)", async () => {
      mocks.probe.mockClear();
      const embedded = await createEmbeddedTmuxServerOwners({
        environmentId: "00000000-0000-4000-8000-000000000001",
        defaultAuthority: {
          executablePath: "/fixture/tmux",
          socketSelector: { kind: "path", path: "/fixture/socket" },
        },
        defaultGeneration: "00000000-0000-4000-8000-000000000002",
        expectedDefaultProofDigest: null,
        defaultOwner: { dispose: async () => {} } as Parameters<
          typeof createEmbeddedTmuxServerOwners
        >[0]["defaultOwner"],
        stateDirectory: "/fixture",
        webSocketBaseUrl: "ws://localhost:1234",
      });
      expect(mocks.probe).not.toHaveBeenCalled();
      expect(embedded.owners.list()).toMatchObject([{ state: "offline" }]);
      await embedded.dispose();
    });

    it("does not wait out the retries when tmux itself says there is no server", async () => {
      mocks.probe.mockResolvedValue({ failure: "no-server", detail: "no server running" });
      const embedded = await embed(vi.fn(async () => {}));
      expect(mocks.probe).toHaveBeenCalledTimes(1);
      expect(embedded.owners.list()[0]).toMatchObject({ state: "offline" });
      await embedded.dispose();
    });
  });
});
