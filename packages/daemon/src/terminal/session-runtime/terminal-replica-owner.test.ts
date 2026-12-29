import { describe, expect, it, vi } from "vitest";
import type { CanonicalTerminalReplicaUpdate } from "@tmux-ide/contracts";
import type { MirrorSubscribeRequest, MirrorSubscription } from "../mirror/mirror-service.ts";
import { TerminalReplicaInterpreter } from "./terminal-replica-interpreter.ts";
import { PARK_AFTER_MS, SessionRuntimeTerminalReplicaOwner } from "./terminal-replica-owner.ts";
import { createSessionRuntimeObservability } from "./runtime-observability.ts";
import type { SessionRuntimeTraceContext } from "./runtime-observability.ts";
import { MirrorPaneHeldError } from "../mirror/pane-hold.ts";

const generation = "00000000-0000-4000-8000-000000000001";

describe("SessionRuntimeTerminalReplicaOwner", () => {
  it("reports canonical and raw listener retirement independently of retained upstream", async () => {
    const close = vi.fn(async () => {});
    const mirror = {
      subscribe: async (candidate: MirrorSubscribeRequest) => {
        queueMicrotask(() => {
          candidate.onLayout?.(layout(4, 1));
          candidate.onEvent({ type: "reset", cols: 4, rows: 1 });
          candidate.onEvent({ type: "seed", data: new TextEncoder().encode("BOOT") });
          candidate.onEvent({ type: "cursor", x: 0, y: 0 });
        });
        return { ...subscription(candidate), close };
      },
    };
    const owner = new SessionRuntimeTerminalReplicaOwner(
      generation,
      "workspace",
      "pane-a",
      mirror as never,
      { incarnation: `${generation}:0`, initialRevision: 0 },
    );
    try {
      for (let index = 0; index < 3; index++) {
        const source = await owner.subscribeSource(
          () => {},
          () => {},
        );
        expect(owner.qualificationSnapshot().listeners).toEqual({
          canonical: 1,
          raw: 1,
          upstream: 1,
        });
        await source.close();
        await source.close();
        expect(owner.qualificationSnapshot().listeners).toEqual({
          canonical: 0,
          raw: 0,
          upstream: 1,
        });
      }
      await owner.subscribeSource(
        () => {},
        () => {},
      );
      await owner.dispose();
      expect(owner.qualificationSnapshot().listeners).toEqual({
        canonical: 0,
        raw: 0,
        upstream: 0,
      });
      expect(close).toHaveBeenCalledOnce();
    } finally {
      await owner.dispose();
    }
  });

  it.each(["stable", "output", "layout", "content", "dimensions", "disposal"])(
    "admits native backing only for matching canonical state: %s",
    async (change) => {
      let request!: MirrorSubscribeRequest;
      let release!: (value: import("../mirror/native-grid-reader.ts").NativeGridReadResult) => void;
      let rawCurrent = true;
      const captureNativeBacking = vi.fn(
        () =>
          new Promise<import("../mirror/native-grid-reader.ts").NativeGridReadResult>((resolve) => {
            release = resolve;
          }),
      );
      const mirror = {
        subscribe: async (candidate: MirrorSubscribeRequest): Promise<MirrorSubscription> => {
          request = candidate;
          queueMicrotask(() => {
            candidate.onLayout?.(layout(4, 1));
            candidate.onEvent({ type: "reset", cols: 4, rows: 1 });
            candidate.onEvent({ type: "seed", data: new TextEncoder().encode("BOOT") });
            candidate.onEvent({ type: "cursor", x: 0, y: 0 });
          });
          return { ...subscription(candidate), captureNativeBacking };
        },
      };
      const owner = new SessionRuntimeTerminalReplicaOwner(
        generation,
        "workspace",
        "pane-a",
        mirror as never,
        { incarnation: `${generation}:0`, initialRevision: 0 },
      );
      try {
        await owner.subscribe(() => undefined);
        const before = owner.qualificationSnapshot();
        const pending = owner.captureNativeBacking();
        await vi.waitFor(() => expect(captureNativeBacking).toHaveBeenCalledOnce());
        if (change === "output")
          request.onEvent({ type: "delta", data: new TextEncoder().encode("X") });
        if (change === "layout") request.onLayout?.(layout(5, 1));
        if (change === "disposal") await owner.dispose();
        release({
          status: "captured",
          isCurrent: () => rawCurrent,
          snapshot: {
            cols: change === "dimensions" ? 3 : 4,
            rows: 1,
            history: 0,
            hscrolled: 0,
            limit: 2000,
            cursor: [0, 0],
            grid: [
              {
                flags: 0,
                cells: [...(change === "content" ? "WRNG" : "BOOT")].map((text) => ({
                  flags: 0,
                  width: 1,
                  bytesHex: Buffer.from(text).toString("hex"),
                  text,
                  attributes: 0,
                  foreground: 8,
                  background: 8,
                  underline: 8,
                  link: 0,
                  storageFlags: 0,
                })),
              },
            ],
          },
        });
        const result = await pending;
        if (change === "stable") {
          expect(result.status).toBe("captured");
          if (result.status !== "captured") throw new Error("Missing qualified backing");
          expect(result.authority).toEqual({
            generation,
            workspaceName: "workspace",
            semanticPaneId: "pane-a",
            incarnation: before.incarnation,
            revision: before.revision,
            stateHash: before.stateHash,
          });
          expect(result.isCurrent()).toBe(true);
          rawCurrent = false;
          expect(result.isCurrent()).toBe(false);
        } else
          expect(result.status).toBe(
            change === "content" || change === "dimensions" ? "mismatch" : "changed",
          );
      } finally {
        await owner.dispose();
      }
    },
  );

  it.each([false, true])(
    "reports native recovery faults to the lifecycle owner (bootstrapped: %s)",
    async (bootstrapped) => {
      let request!: MirrorSubscribeRequest;
      const onFault = vi.fn();
      const mirror = {
        subscribe: async (candidate: MirrorSubscribeRequest): Promise<MirrorSubscription> => {
          request = candidate;
          queueMicrotask(() => {
            candidate.onLayout?.(layout(4, 1));
            if (bootstrapped) {
              candidate.onEvent({ type: "reset", cols: 4, rows: 1 });
              candidate.onEvent({ type: "seed", data: new TextEncoder().encode("BOOT") });
              candidate.onEvent({ type: "cursor", x: 0, y: 0 });
            } else candidate.onEvent({ type: "fault", reason: "native-recovery-failed" });
          });
          return subscription(candidate);
        },
      };
      const owner = new SessionRuntimeTerminalReplicaOwner(
        generation,
        "workspace",
        "pane-a",
        mirror as never,
        { incarnation: `${generation}:0`, initialRevision: 0, onFault },
      );
      try {
        const opening = owner.subscribe(() => undefined);
        if (bootstrapped) {
          await opening;
          request.onEvent({ type: "fault", reason: "native-recovery-failed" });
        } else await expect(opening).rejects.toThrow("Native terminal recovery failed");
        expect(onFault).toHaveBeenCalledOnce();
        expect(onFault.mock.calls[0]![0]).toBeInstanceOf(Error);
      } finally {
        await owner.dispose();
      }
    },
  );

  it("fails a held pane's open with the hold, its time left and why (#872)", async () => {
    const onFault = vi.fn();
    const mirror = {
      subscribe: async (candidate: MirrorSubscribeRequest): Promise<MirrorSubscription> => {
        queueMicrotask(() => {
          candidate.onLayout?.(layout(4, 1));
          candidate.onEvent({
            type: "fault",
            reason: "native-recovery-failed",
            hold: { retryInMs: 12_000, why: "too-large" },
          });
        });
        return subscription(candidate);
      },
    };
    const owner = new SessionRuntimeTerminalReplicaOwner(
      generation,
      "workspace",
      "pane-a",
      mirror as never,
      { incarnation: `${generation}:0`, initialRevision: 0, onFault },
    );
    try {
      const opening = owner.subscribe(() => undefined);
      await expect(opening).rejects.toBeInstanceOf(MirrorPaneHeldError);
      await expect(opening).rejects.toMatchObject({
        name: "MirrorPaneHeldError",
        hold: { retryInMs: 12_000, why: "too-large" },
      });
      expect(onFault).toHaveBeenCalledOnce();
      expect(onFault.mock.calls[0]![0]).toBeInstanceOf(MirrorPaneHeldError);
    } finally {
      await owner.dispose();
    }
  });

  it("shares history checks and ignores counts overtaken by output or disposal", async () => {
    let request!: MirrorSubscribeRequest;
    const replies: Array<(size: number | null) => void> = [];
    const readHistorySize = vi.fn(
      () => new Promise<number | null>((resolve) => replies.push(resolve)),
    );
    const reseed = vi.fn();
    const mirror = {
      subscribe: async (candidate: MirrorSubscribeRequest): Promise<MirrorSubscription> => {
        request = candidate;
        queueMicrotask(() => {
          candidate.onLayout?.(layout(4, 1));
          candidate.onEvent({ type: "reset", cols: 4, rows: 1 });
          candidate.onEvent({ type: "seed", data: new TextEncoder().encode("BOOT") });
          candidate.onEvent({ type: "cursor", x: 0, y: 0 });
        });
        return { ...subscription(candidate), readHistorySize, reseed };
      },
    };
    const owner = new SessionRuntimeTerminalReplicaOwner(
      generation,
      "workspace",
      "pane-a",
      mirror as never,
      { incarnation: `${generation}:0`, initialRevision: 0 },
    );
    try {
      await owner.subscribe(() => undefined);
      await owner.subscribe(() => undefined);
      const output = () => request.onEvent({ type: "delta", data: new TextEncoder().encode("x") });
      output();
      output();
      await vi.waitFor(() => expect(readHistorySize).toHaveBeenCalledTimes(1));
      output();
      replies.shift()!(999);
      await vi.waitFor(() => expect(readHistorySize).toHaveBeenCalledTimes(2));
      expect(reseed).not.toHaveBeenCalled();
      replies.shift()!(999);
      await vi.waitFor(() => expect(reseed).toHaveBeenCalledTimes(1));
      output();
      await vi.waitFor(() => expect(readHistorySize).toHaveBeenCalledTimes(3));
      await owner.dispose();
      replies.shift()!(999);
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(reseed).toHaveBeenCalledTimes(1);
      expect(readHistorySize).toHaveBeenCalledTimes(3);
    } finally {
      await owner.dispose();
    }
  });

  describe("history size after a seed with reconstructed tabs (#737)", () => {
    // tmux keeps a tab cell's width through reflow; the reconstruction cannot,
    // so a narrowed pane can wrap at other places and count other rows. A new
    // capture paints the same rows again, so reseeding for it never ends.
    async function rig(seedText: string) {
      let request!: MirrorSubscribeRequest;
      const state = { gap: 7 };
      let history = 0;
      const readHistorySize = vi.fn(async () => history + state.gap);
      const emitSeed = () => {
        request.onLayout?.(layout(8, 1));
        request.onEvent({ type: "reset", cols: 8, rows: 1 });
        request.onEvent({ type: "seed", data: new TextEncoder().encode(seedText) });
        request.onEvent({ type: "cursor", x: 0, y: 0 });
      };
      const reseed = vi.fn(() => queueMicrotask(emitSeed));
      const mirror = {
        subscribe: async (candidate: MirrorSubscribeRequest): Promise<MirrorSubscription> => {
          request = candidate;
          queueMicrotask(emitSeed);
          return { ...subscription(candidate), readHistorySize, reseed };
        },
      };
      const owner = new SessionRuntimeTerminalReplicaOwner(
        generation,
        "workspace",
        "pane-a",
        mirror as never,
        { incarnation: `${generation}:0`, initialRevision: 0 },
      );
      const updates: CanonicalTerminalReplicaUpdate[] = [];
      await owner.subscribe((update) => {
        updates.push(update);
        const seed = update.type === "terminal.seed" ? update.snapshot : null;
        if (seed) history = seed.history.length;
      });
      /** One burst of output, then the history check it schedules. */
      const outputAndCheck = async () => {
        const checks = readHistorySize.mock.calls.length;
        request.onEvent({ type: "delta", data: new TextEncoder().encode("x") });
        await vi.waitFor(() => expect(readHistorySize.mock.calls.length).toBeGreaterThan(checks), {
          timeout: 2000,
        });
        await new Promise((resolve) => setTimeout(resolve, 20));
      };
      return { owner, state, reseed, outputAndCheck };
    }

    it("does not reseed again for the difference its own seed has", async () => {
      const r = await rig("A\tB");
      try {
        for (let burst = 0; burst < 4; burst++) await r.outputAndCheck();
        expect(r.reseed).not.toHaveBeenCalled();
      } finally {
        await r.owner.dispose();
      }
    });

    it("reseeds once when the difference changes, then accepts the new one", async () => {
      const r = await rig("A\tB");
      try {
        await r.outputAndCheck();
        r.state.gap = 9;
        await r.outputAndCheck();
        expect(r.reseed).toHaveBeenCalledTimes(1);
        for (let burst = 0; burst < 3; burst++) await r.outputAndCheck();
        expect(r.reseed).toHaveBeenCalledTimes(1);
      } finally {
        await r.owner.dispose();
      }
    });

    it("reseeds for a difference that appears after a seed that had none", async () => {
      // The ordinary case: a saved tab and no reflow. Later tmux drops history
      // (clear-history); that difference is not the seed's own.
      const r = await rig("A\tB");
      try {
        r.state.gap = 0;
        await r.outputAndCheck();
        await r.outputAndCheck();
        r.state.gap = -5;
        await r.outputAndCheck();
        expect(r.reseed).toHaveBeenCalledTimes(1);
      } finally {
        await r.owner.dispose();
      }
    });

    it("reseeds once when a recorded difference goes away", async () => {
      const r = await rig("A\tB");
      try {
        await r.outputAndCheck();
        r.state.gap = 0;
        await r.outputAndCheck();
        expect(r.reseed).toHaveBeenCalledTimes(1);
        await r.outputAndCheck();
        expect(r.reseed).toHaveBeenCalledTimes(1);
      } finally {
        await r.owner.dispose();
      }
    });

    it("leaves a seed without tabs alone while its history matches", async () => {
      const r = await rig("AB");
      try {
        r.state.gap = 0;
        await r.outputAndCheck();
        await r.outputAndCheck();
        expect(r.reseed).not.toHaveBeenCalled();
      } finally {
        await r.owner.dispose();
      }
    });

    it("still reseeds every time for a seed without tabs", async () => {
      const r = await rig("AB");
      try {
        await r.outputAndCheck();
        await r.outputAndCheck();
        expect(r.reseed.mock.calls.length).toBeGreaterThanOrEqual(2);
      } finally {
        await r.owner.dispose();
      }
    });
  });

  it("delegates interactive write priority synchronously", async () => {
    const delegated = vi.spyOn(TerminalReplicaInterpreter.prototype, "prioritizeNextWrite");
    const mirror = {
      subscribe: async (candidate: MirrorSubscribeRequest): Promise<MirrorSubscription> => {
        queueMicrotask(() => {
          candidate.onLayout?.(layout(4, 1));
          candidate.onEvent({ type: "reset", cols: 4, rows: 1 });
          candidate.onEvent({ type: "seed", data: new TextEncoder().encode("BOOT") });
          candidate.onEvent({ type: "cursor", x: 0, y: 0 });
        });
        return subscription(candidate);
      },
    };
    const owner = new SessionRuntimeTerminalReplicaOwner(
      generation,
      "workspace",
      "pane-a",
      mirror as never,
      { incarnation: `${generation}:0`, initialRevision: 0 },
    );
    owner.prioritizeNextWrite();
    expect(delegated).toHaveBeenCalledTimes(1);
    await owner.subscribe(() => undefined);
    await owner.dispose();
    delegated.mockRestore();
  });

  it("captures a controlled probe once at reset and leaves the following delta anonymous", async () => {
    let request: MirrorSubscribeRequest | undefined;
    const trace: SessionRuntimeTraceContext = {
      traceId: "00000000-0000-4000-8000-000000000099",
      scenario: "terminal-input-to-paint",
      authority: { generation, incarnation: `${generation}:0` },
    };
    const takeOutputTrace = vi
      .fn()
      .mockReturnValueOnce(null)
      .mockReturnValueOnce(trace)
      .mockReturnValue(null);
    const mirror = {
      subscribe: async (candidate: MirrorSubscribeRequest): Promise<MirrorSubscription> => {
        request = candidate;
        queueMicrotask(() => {
          candidate.onLayout?.(layout(4, 1));
          candidate.onEvent({ type: "reset", cols: 4, rows: 1 });
          candidate.onEvent({ type: "seed", data: new TextEncoder().encode("BOOT") });
          candidate.onEvent({ type: "cursor", x: 0, y: 0 });
        });
        return subscription(candidate);
      },
    };
    const owner = new SessionRuntimeTerminalReplicaOwner(
      generation,
      "workspace",
      "pane-a",
      mirror as never,
      {
        incarnation: `${generation}:0`,
        initialRevision: 0,
        takeOutputTrace,
      },
    );
    const observed: Array<SessionRuntimeTraceContext | null> = [];
    const liveSubscription = await owner.subscribe((_update, candidate) =>
      observed.push(candidate),
    );
    expect(observed).toEqual([null]);
    request!.onEvent({ type: "reset", cols: 4, rows: 1 });
    request!.onEvent({ type: "seed", data: new TextEncoder().encode("A") });
    request!.onEvent({ type: "cursor", x: 1, y: 0 });
    await vi.waitFor(() => expect(observed).toHaveLength(2));
    expect(observed[1]).toEqual(trace);
    request!.onEvent({ type: "delta", data: new TextEncoder().encode("B") });
    await vi.waitFor(() => expect(observed).toHaveLength(3));
    expect(observed[2]).toBeNull();
    expect(takeOutputTrace).toHaveBeenCalledTimes(3);
    await liveSubscription.close();
    await owner.dispose();
  });

  it("waits for one atomic capture seed, shares one parser after clients leave, and isolates listeners", async () => {
    let request: MirrorSubscribeRequest | undefined;
    let subscriptions = 0;
    const mirror = {
      subscribe: async (candidate: MirrorSubscribeRequest): Promise<MirrorSubscription> => {
        subscriptions += 1;
        request = candidate;
        setTimeout(() => {
          candidate.onLayout?.(layout(12, 3, "top"));
          candidate.onEvent({ type: "reset", cols: 12, rows: 2 });
          candidate.onEvent({ type: "seed", data: new TextEncoder().encode("abc") });
          candidate.onEvent({ type: "cursor", x: 1, y: 0 });
        }, 0);
        return {
          session: candidate.session,
          semanticPaneId: candidate.semanticPaneId,
          freeze: () => undefined,
          thaw: () => undefined,
          sendText: () => undefined,
          sendKey: () => undefined,
          close: async () => undefined,
        };
      },
    };
    const owner = new SessionRuntimeTerminalReplicaOwner(
      generation,
      "workspace",
      "pane-a",
      mirror as never,
      { incarnation: `${generation}:0`, initialRevision: 0 },
    );
    const firstUpdates: CanonicalTerminalReplicaUpdate[] = [];
    const first = await owner.subscribe((update) => firstUpdates.push(update));
    expect(firstUpdates.map((update) => [update.type, update.revision])).toEqual([
      ["terminal.seed", 0],
    ]);
    expect(firstUpdates[0]).toMatchObject({ cols: 12, rows: 2 });
    await first.close();

    const throwing = await owner.subscribe(() => {
      throw new Error("client paint failed");
    });
    const healthyUpdates: CanonicalTerminalReplicaUpdate[] = [];
    const healthy = await owner.subscribe((update) => healthyUpdates.push(update));
    request!.onEvent({ type: "delta", data: new TextEncoder().encode("Z") });
    await vi.waitFor(() => expect(healthyUpdates.at(-1)?.type).toBe("terminal.patch"));
    expect(subscriptions).toBe(1);
    await throwing.close();
    await healthy.close();
    await owner.dispose();
  });

  it("atomically projects a native top-border capture into canonical native content geometry", async () => {
    const updates: CanonicalTerminalReplicaUpdate[] = [];
    const mirror = {
      subscribe: async (candidate: MirrorSubscribeRequest): Promise<MirrorSubscription> => {
        queueMicrotask(() => {
          candidate.onLayout?.(layout(12, 3, "top"));
          candidate.onEvent({ type: "reset", cols: 12, rows: 2 });
          candidate.onEvent({ type: "seed", data: new TextEncoder().encode("populated") });
          candidate.onEvent({ type: "cursor", x: 9, y: 0 });
        });
        return subscription(candidate);
      },
    };
    const owner = new SessionRuntimeTerminalReplicaOwner(
      generation,
      "workspace",
      "pane-a",
      mirror as never,
      { incarnation: `${generation}:0`, initialRevision: 0 },
    );
    await owner.subscribe((update) => updates.push(update));
    expect(updates).toHaveLength(1);
    expect(updates[0]).toMatchObject({ type: "terminal.seed", cols: 12, rows: 2 });
    expect(
      updates[0]?.type === "terminal.seed" && updates[0].snapshot.grid[0]?.cells[0]?.grapheme,
    ).toBe("p");
    await owner.dispose();
  });

  it.each([
    ["off", 3, 3],
    ["top", 3, 4],
    ["bottom", 3, 4],
  ] as const)(
    "publishes exactly one %s-border seed at the native content geometry",
    async (status, nativeRows, visibleRows) => {
      const updates: CanonicalTerminalReplicaUpdate[] = [];
      const mirror = {
        subscribe: async (candidate: MirrorSubscribeRequest): Promise<MirrorSubscription> => {
          queueMicrotask(() => {
            candidate.onLayout?.(layout(8, visibleRows, status));
            candidate.onEvent({ type: "reset", cols: 8, rows: nativeRows });
            candidate.onEvent({
              type: "seed",
              data: new TextEncoder().encode("A界e\u0301\r\nheld"),
            });
            candidate.onEvent({ type: "delta", data: new TextEncoder().encode("-delta") });
            candidate.onEvent({ type: "cursor", x: 3, y: 1 });
          });
          return subscription(candidate);
        },
      };
      const owner = new SessionRuntimeTerminalReplicaOwner(
        generation,
        "workspace",
        "pane-a",
        mirror as never,
        { incarnation: `${generation}:0`, initialRevision: 0 },
      );
      await owner.subscribe((update) => updates.push(update));
      expect(updates).toHaveLength(1);
      expect(updates[0]).toMatchObject({
        type: "terminal.seed",
        revision: 0,
        cols: 8,
        rows: nativeRows,
        snapshot: { cursor: { x: 3, y: 1 } },
      });
      await owner.dispose();
    },
  );

  it.each(["top", "bottom"] as const)(
    "keeps an interior pane's full native height with %s border status",
    async (status) => {
      const updates: CanonicalTerminalReplicaUpdate[] = [];
      const mirror = {
        subscribe: async (candidate: MirrorSubscribeRequest): Promise<MirrorSubscription> => {
          queueMicrotask(() => {
            const base = layout(8, 10, status);
            candidate.onLayout?.({
              ...base,
              panes: [{ ...base.panes[0]!, top: 3, height: 4 }],
            });
            candidate.onEvent({ type: "reset", cols: 8, rows: 4 });
            candidate.onEvent({ type: "seed", data: new TextEncoder().encode("interior") });
            candidate.onEvent({ type: "cursor", x: 1, y: 0 });
          });
          return subscription(candidate);
        },
      };
      const owner = new SessionRuntimeTerminalReplicaOwner(
        generation,
        "workspace",
        "pane-a",
        mirror as never,
        { incarnation: `${generation}:0`, initialRevision: 0 },
      );
      await owner.subscribe((update) => updates.push(update));
      expect(updates).toHaveLength(1);
      expect(updates[0]).toMatchObject({ type: "terminal.seed", cols: 8, rows: 4 });
      await owner.dispose();
    },
  );

  it.each([
    ["right-margin wrap pending", 8, 8],
    ["cursor retained after a non-reflow width shrink", 106, 118],
  ] as const)(
    "normalizes tmux %s into the final canonical column",
    async (_label, cols, cursorX) => {
      const updates: CanonicalTerminalReplicaUpdate[] = [];
      const mirror = {
        subscribe: async (candidate: MirrorSubscribeRequest): Promise<MirrorSubscription> => {
          queueMicrotask(() => {
            candidate.onLayout?.(layout(cols, 4, "top"));
            candidate.onEvent({ type: "reset", cols, rows: 3 });
            candidate.onEvent({ type: "seed", data: new TextEncoder().encode("wrapped!") });
            candidate.onEvent({ type: "cursor", x: cursorX, y: 0 });
          });
          return subscription(candidate);
        },
      };
      const owner = new SessionRuntimeTerminalReplicaOwner(
        generation,
        "workspace",
        "pane-a",
        mirror as never,
        { incarnation: `${generation}:0`, initialRevision: 0 },
      );
      await owner.subscribe((update) => updates.push(update));
      expect(updates).toHaveLength(1);
      expect(updates[0]).toMatchObject({
        type: "terminal.seed",
        snapshot: { cursor: { x: cols - 1, y: 0 } },
      });
      await owner.dispose();
    },
  );

  it("retries one crossed layout epoch and commits only the current capture", async () => {
    let request: MirrorSubscribeRequest | undefined;
    let reseeds = 0;
    const updates: CanonicalTerminalReplicaUpdate[] = [];
    const emitCapture = (candidate: MirrorSubscribeRequest, visibleRows: number, text: string) => {
      candidate.onEvent({ type: "reset", cols: 8, rows: visibleRows - 1 });
      candidate.onEvent({ type: "seed", data: new TextEncoder().encode(text) });
      candidate.onEvent({ type: "cursor", x: 1, y: 0 });
    };
    const mirror = {
      subscribe: async (candidate: MirrorSubscribeRequest): Promise<MirrorSubscription> => {
        request = candidate;
        queueMicrotask(() => {
          candidate.onLayout?.(layout(8, 4, "top"));
          emitCapture(candidate, 4, "stale");
          candidate.onLayout?.(layout(8, 5, "top"));
        });
        return {
          ...subscription(candidate),
          reseed: () => {
            reseeds += 1;
            emitCapture(candidate, 5, "current");
          },
        };
      },
    };
    const owner = new SessionRuntimeTerminalReplicaOwner(
      generation,
      "workspace",
      "pane-a",
      mirror as never,
      { incarnation: `${generation}:0`, initialRevision: 0 },
    );
    await owner.subscribe((update) => updates.push(update));
    expect(request).toBeDefined();
    expect(reseeds).toBe(1);
    expect(updates).toHaveLength(1);
    expect(updates[0]).toMatchObject({ type: "terminal.seed", cols: 8, rows: 4 });
    expect(
      updates[0]?.type === "terminal.seed" && updates[0].snapshot.grid[0]?.cells[0]?.grapheme,
    ).toBe("c");
    await owner.dispose();
  });

  it.each(["lease-crossed", "native-recapture-required"] as const)(
    "fails closed after one retry for repeated %s with unchanged valid geometry",
    async (reason) => {
      let reseeds = 0;
      let zoomed = false;
      const faults: unknown[] = [];
      const updates: CanonicalTerminalReplicaUpdate[] = [];
      const observability = createSessionRuntimeObservability();
      const mirror = {
        subscribe: async (candidate: MirrorSubscribeRequest): Promise<MirrorSubscription> => {
          const capture = () => {
            candidate.onEvent({ type: "reset", cols: 8, rows: 3 });
            candidate.onEvent({
              type: "seed",
              data: new TextEncoder().encode("PRIVATE-CONTENT"),
              ...(reason === "native-recapture-required" ? { requiresNativeRecapture: true } : {}),
            });
            candidate.onEvent({ type: "cursor", x: 0, y: 0 });
            if (reason === "lease-crossed") {
              zoomed = !zoomed;
              candidate.onLayout?.({ ...layout(8, 4, "top"), zoomed });
            }
          };
          queueMicrotask(() => {
            candidate.onLayout?.(layout(8, 4, "top"));
            capture();
          });
          return {
            ...subscription(candidate),
            reseed: () => {
              reseeds++;
              capture();
            },
          };
        },
      };
      const owner = new SessionRuntimeTerminalReplicaOwner(
        generation,
        "workspace",
        "pane-a",
        mirror as never,
        {
          incarnation: `${generation}:0`,
          initialRevision: 0,
          observability,
          onFault: (error) => faults.push(error),
        },
      );
      try {
        await expect(owner.subscribe((update) => updates.push(update))).rejects.toThrow(
          /terminal reseed/u,
        );
        expect(reseeds).toBe(1);
        expect(faults).toHaveLength(1);
        expect(updates).toEqual([]);
        const spans = observability.snapshot().spans.filter((span) => span.terminalReseed);
        expect(spans.map((span) => span.operation)).toEqual([
          "terminal-replica-reseed-retry",
          "terminal-replica-reseed-exhausted",
        ]);
        for (const span of spans) {
          expect(span.terminalReseed).toMatchObject({
            reason,
            stage: reason === "lease-crossed" ? "before-commit" : "capture-qualification",
            captureCols: 8,
            captureRows: 3,
            layoutCols: 8,
            layoutRows: 3,
            currentLayoutCols: 8,
            currentLayoutRows: 3,
          });
          const diagnostic = span.terminalReseed!;
          expect(diagnostic.currentSubscriptionEpoch).toBe(diagnostic.captureSubscriptionEpoch);
          if (reason === "lease-crossed")
            expect(diagnostic.currentLeaseEpoch).toBeGreaterThan(diagnostic.captureLeaseEpoch!);
          else expect(diagnostic.currentLeaseEpoch).toBe(diagnostic.captureLeaseEpoch);
        }
        expect(JSON.stringify(spans)).not.toContain("PRIVATE-CONTENT");
      } finally {
        await owner.dispose();
      }
    },
  );

  it("survives twenty superseded capture leases and publishes only the final geometry", async () => {
    const updates: CanonicalTerminalReplicaUpdate[] = [];
    const faults: unknown[] = [];
    let reseeds = 0;
    let currentRows = 4;
    const mirror = {
      subscribe: async (candidate: MirrorSubscribeRequest): Promise<MirrorSubscription> => {
        const capture = () => {
          candidate.onEvent({ type: "reset", cols: 8, rows: currentRows - 1 });
          candidate.onEvent({ type: "seed", data: new TextEncoder().encode("final") });
          candidate.onEvent({ type: "cursor", x: 5, y: 0 });
          // Supersede after the capture was queued, before its commit can run.
          if (reseeds < 20) {
            currentRows++;
            candidate.onLayout?.(layout(8, currentRows, "top"));
          }
        };
        queueMicrotask(() => {
          candidate.onLayout?.(layout(8, currentRows, "top"));
          capture();
        });
        return {
          ...subscription(candidate),
          reseed: () => {
            reseeds++;
            capture();
          },
        };
      },
    };
    const owner = new SessionRuntimeTerminalReplicaOwner(
      generation,
      "workspace",
      "pane-a",
      mirror as never,
      {
        incarnation: `${generation}:0`,
        initialRevision: 0,
        onFault: (error) => faults.push(error),
      },
    );
    try {
      await owner.subscribe((update) => updates.push(update));
      expect(reseeds).toBe(20);
      expect(faults).toEqual([]);
      expect(updates).toHaveLength(1);
      expect(updates[0]).toMatchObject({ type: "terminal.seed", cols: 8, rows: 23 });
      expect(updates.some((update) => update.type === "terminal.tombstone")).toBe(false);
    } finally {
      await owner.dispose();
    }
  });

  it("ignores unrelated windows before and after its target lease without clearing or retrying", async () => {
    let reseeds = 0;
    const updates: CanonicalTerminalReplicaUpdate[] = [];
    const mirror = {
      subscribe: async (candidate: MirrorSubscribeRequest): Promise<MirrorSubscription> => {
        queueMicrotask(() => {
          candidate.onLayout?.(layoutFor("window-unrelated", "pane-other", 20, 6, "off"));
          candidate.onLayout?.(layoutFor("window-a", "pane-a", 8, 4, "top"));
          candidate.onEvent({ type: "reset", cols: 8, rows: 3 });
          candidate.onEvent({ type: "seed", data: new TextEncoder().encode("target") });
          candidate.onLayout?.(layoutFor("window-unrelated", "pane-other", 30, 7, "off"));
          candidate.onEvent({ type: "cursor", x: 1, y: 0 });
        });
        return {
          ...subscription(candidate),
          reseed: () => (reseeds += 1),
        };
      },
    };
    const owner = new SessionRuntimeTerminalReplicaOwner(
      generation,
      "workspace",
      "pane-a",
      mirror as never,
      { incarnation: `${generation}:0`, initialRevision: 0 },
    );
    await owner.subscribe((update) => updates.push(update));
    expect(reseeds).toBe(0);
    expect(updates).toHaveLength(1);
    expect(updates[0]).toMatchObject({ type: "terminal.seed", cols: 8, rows: 3 });
    await owner.dispose();
  });

  it.each(["target-absent", "malformed"] as const)(
    "invalidates a pending lease when its owning window becomes %s",
    async (failure) => {
      let reseeds = 0;
      const updates: CanonicalTerminalReplicaUpdate[] = [];
      const mirror = {
        subscribe: async (candidate: MirrorSubscribeRequest): Promise<MirrorSubscription> => {
          queueMicrotask(() => {
            candidate.onLayout?.(layoutFor("window-a", "pane-a", 8, 4, "top"));
            candidate.onEvent({ type: "reset", cols: 8, rows: 3 });
            candidate.onEvent({ type: "seed", data: new TextEncoder().encode("stale") });
            candidate.onLayout?.(
              failure === "target-absent"
                ? layoutFor("window-a", "pane-other", 8, 4, "top")
                : { ...layoutFor("window-a", "pane-a", 8, 4, "top"), cols: 0 },
            );
            candidate.onEvent({ type: "cursor", x: 1, y: 0 });
          });
          return {
            ...subscription(candidate),
            reseed: () => {
              reseeds += 1;
              candidate.onLayout?.(layoutFor("window-a", "pane-a", 8, 4, "top"));
              candidate.onEvent({ type: "reset", cols: 8, rows: 3 });
              candidate.onEvent({ type: "seed", data: new TextEncoder().encode("current") });
              candidate.onEvent({ type: "cursor", x: 1, y: 0 });
            },
          };
        },
      };
      const owner = new SessionRuntimeTerminalReplicaOwner(
        generation,
        "workspace",
        "pane-a",
        mirror as never,
        { incarnation: `${generation}:0`, initialRevision: 0 },
      );
      await owner.subscribe((update) => updates.push(update));
      expect(reseeds).toBe(1);
      expect(updates).toHaveLength(1);
      expect(
        updates[0]?.type === "terminal.seed" && updates[0].snapshot.grid[0]?.cells[0]?.grapheme,
      ).toBe("c");
      await owner.dispose();
    },
  );

  it("recaptures quiet native rows after a width shrink instead of reflowing the painted seed", async () => {
    let request: MirrorSubscribeRequest | undefined;
    let reseeds = 0;
    const updates: CanonicalTerminalReplicaUpdate[] = [];
    const mirror = {
      subscribe: async (candidate: MirrorSubscribeRequest) => {
        request = candidate;
        const emit = (cols: number) => {
          candidate.onEvent({ type: "reset", cols, rows: 3 });
          candidate.onEvent({
            type: "seed",
            data: new TextEncoder().encode(
              ["AAAAAAAA", "BBBBBBBB", "CCCCCCCC"].map((row) => row.slice(0, cols)).join("\r\n"),
            ),
          });
          candidate.onEvent({ type: "cursor", x: 0, y: 0 });
        };
        queueMicrotask(() => {
          candidate.onLayout?.(layout(8, 4, "top"));
          emit(8);
        });
        return {
          ...subscription(candidate),
          reseed: () => {
            reseeds++;
            emit(4);
          },
        };
      },
    };
    const owner = new SessionRuntimeTerminalReplicaOwner(
      generation,
      "workspace",
      "pane-a",
      mirror as never,
      { incarnation: `${generation}:0`, initialRevision: 0 },
    );
    try {
      await owner.subscribe((update) => updates.push(update));
      request!.onLayout?.(layout(4, 4, "top"));
      await vi.waitFor(() => expect(reseeds).toBe(1));
      await vi.waitFor(() => expect(updates.at(-1)?.type).toBe("terminal.seed"));
      const seed = updates.at(-1)!;
      expect(
        seed.type === "terminal.seed" &&
          seed.snapshot.grid
            .slice(0, 3)
            .map((row) => row.cells.map((cell) => cell.grapheme).join("")),
      ).toEqual(["AAAA", "BBBB", "CCCC"]);
      expect(updates.map((update) => update.type)).toEqual(["terminal.seed", "terminal.seed"]);
    } finally {
      await owner.dispose();
    }
  });

  it("fences an old owning window after a pane move and admits the new window lease", async () => {
    let request: MirrorSubscribeRequest | undefined;
    const updates: CanonicalTerminalReplicaUpdate[] = [];
    const mirror = {
      subscribe: async (candidate: MirrorSubscribeRequest): Promise<MirrorSubscription> => {
        request = candidate;
        queueMicrotask(() => {
          candidate.onLayout?.(layoutFor("window-a", "pane-a", 8, 4, "top"));
          candidate.onEvent({ type: "reset", cols: 8, rows: 3 });
          candidate.onEvent({ type: "seed", data: new TextEncoder().encode("a") });
          candidate.onEvent({ type: "cursor", x: 1, y: 0 });
        });
        return subscription(candidate);
      },
    };
    const owner = new SessionRuntimeTerminalReplicaOwner(
      generation,
      "workspace",
      "pane-a",
      mirror as never,
      { incarnation: `${generation}:0`, initialRevision: 0 },
    );
    await owner.subscribe((update) => updates.push(update));
    request!.onLayout?.(layoutFor("window-b", "pane-a", 10, 5, "top"));
    request!.onLayout?.(layoutFor("window-a", "pane-other", 8, 4, "top"));
    request!.onEvent({ type: "reset", cols: 10, rows: 4 });
    request!.onEvent({ type: "seed", data: new TextEncoder().encode("b") });
    request!.onEvent({ type: "cursor", x: 1, y: 0 });
    await vi.waitFor(() => expect(updates).toHaveLength(2));
    expect(updates.map((update) => [update.type, update.cols, update.rows])).toEqual([
      ["terminal.seed", 8, 3],
      ["terminal.seed", 10, 4],
    ]);
    await owner.dispose();
  });

  it("suppresses identical layout leases and recaptures only a true later geometry change", async () => {
    let request: MirrorSubscribeRequest | undefined;
    const updates: CanonicalTerminalReplicaUpdate[] = [];
    let reseeds = 0;
    const mirror = {
      subscribe: async (candidate: MirrorSubscribeRequest): Promise<MirrorSubscription> => {
        request = candidate;
        queueMicrotask(() => {
          candidate.onLayout?.(layout(8, 4, "top"));
          candidate.onEvent({ type: "reset", cols: 8, rows: 3 });
          candidate.onEvent({ type: "seed", data: new TextEncoder().encode("stable") });
          candidate.onEvent({ type: "cursor", x: 1, y: 0 });
        });
        return {
          ...subscription(candidate),
          reseed: () => {
            reseeds++;
          },
        };
      },
    };
    const owner = new SessionRuntimeTerminalReplicaOwner(
      generation,
      "workspace",
      "pane-a",
      mirror as never,
      { incarnation: `${generation}:0`, initialRevision: 0 },
    );
    await owner.subscribe((update) => updates.push(update));
    request!.onLayout?.(layout(8, 4, "top"));
    await Promise.resolve();
    expect(updates.map((update) => update.type)).toEqual(["terminal.seed"]);
    expect(reseeds).toBe(0);
    request!.onLayout?.(layout(9, 4, "top"));
    request!.onLayout?.(layout(10, 4, "top"));
    await vi.waitFor(() => expect(reseeds).toBe(1));
    expect(updates).toHaveLength(1);
    request!.onEvent({ type: "reset", cols: 10, rows: 3 });
    request!.onEvent({ type: "seed", data: new TextEncoder().encode("native") });
    request!.onEvent({ type: "cursor", x: 1, y: 0 });
    await vi.waitFor(() => expect(updates).toHaveLength(2));
    expect(updates[1]).toMatchObject({ type: "terminal.seed", cols: 10, rows: 3 });
    await owner.dispose();
  });

  it("keeps a pending capture valid across ordinary tmux focus changes", async () => {
    let reseeds = 0;
    const updates: CanonicalTerminalReplicaUpdate[] = [];
    const mirror = {
      subscribe: async (candidate: MirrorSubscribeRequest): Promise<MirrorSubscription> => {
        queueMicrotask(() => {
          const initial = layout(8, 4, "top");
          candidate.onLayout?.(initial);
          candidate.onEvent({ type: "reset", cols: 8, rows: 3 });
          candidate.onEvent({ type: "seed", data: new TextEncoder().encode("stable") });
          candidate.onLayout?.({
            ...initial,
            currentWindow: false,
            panes: initial.panes.map((pane) => ({ ...pane, active: false })),
          });
          candidate.onEvent({ type: "cursor", x: 1, y: 0 });
        });
        return {
          ...subscription(candidate),
          reseed: () => (reseeds += 1),
        };
      },
    };
    const owner = new SessionRuntimeTerminalReplicaOwner(
      generation,
      "workspace",
      "pane-a",
      mirror as never,
      { incarnation: `${generation}:0`, initialRevision: 0 },
    );
    await owner.subscribe((update) => updates.push(update));
    expect(reseeds).toBe(0);
    expect(updates).toHaveLength(1);
    expect(updates[0]).toMatchObject({ type: "terminal.seed", cols: 8, rows: 3 });
    await owner.dispose();
  });

  it.each([
    ["column mismatch", layout(9, 4, "top"), { cols: 8, rows: 3, x: 1, y: 0 }],
    ["off-row mismatch", layout(8, 4, "off"), { cols: 8, rows: 3, x: 1, y: 0 }],
    ["negative cursor", layout(8, 4, "top"), { cols: 8, rows: 3, x: -1, y: 0 }],
    ["non-integer cursor", layout(8, 4, "top"), { cols: 8, rows: 3, x: 1.5, y: 0 }],
    ["cursor row overflow", layout(8, 4, "top"), { cols: 8, rows: 3, x: 1, y: 3 }],
    [
      "duplicate pane identity",
      {
        ...layout(8, 4, "top"),
        panes: [...layout(8, 4, "top").panes, ...layout(8, 4, "top").panes],
      },
      { cols: 8, rows: 3, x: 1, y: 0 },
    ],
    [
      "wrong window identity",
      { ...layout(8, 4, "top"), semanticWindowId: null },
      { cols: 8, rows: 3, x: 1, y: 0 },
    ],
  ] as const)("retries once then fails closed for %s", async (_label, candidateLayout, native) => {
    let reseeds = 0;
    const faults: unknown[] = [];
    const observability = createSessionRuntimeObservability();
    const mirror = {
      subscribe: async (candidate: MirrorSubscribeRequest): Promise<MirrorSubscription> => {
        const emitInvalid = () => {
          candidate.onLayout?.(candidateLayout);
          candidate.onEvent({ type: "reset", cols: native.cols, rows: native.rows });
          candidate.onEvent({ type: "seed", data: new TextEncoder().encode("invalid") });
          candidate.onEvent({ type: "cursor", x: native.x, y: native.y });
        };
        queueMicrotask(emitInvalid);
        return {
          ...subscription(candidate),
          reseed: () => {
            reseeds += 1;
            emitInvalid();
          },
        };
      },
    };
    const owner = new SessionRuntimeTerminalReplicaOwner(
      generation,
      "workspace",
      "pane-a",
      mirror as never,
      {
        incarnation: `${generation}:0`,
        initialRevision: 0,
        onFault: (error) => faults.push(error),
        observability,
      },
    );
    await expect(owner.subscribe(() => undefined)).rejects.toThrow(/terminal reseed/u);
    expect(reseeds).toBe(1);
    expect(faults).toHaveLength(1);
    expect(observability.snapshot().spans.map((span) => span.operation)).toEqual(
      expect.arrayContaining([
        "terminal-replica-reseed-retry",
        "terminal-replica-reseed-exhausted",
      ]),
    );
    const expectedReason = _label.includes("cursor")
      ? "invalid-cursor"
      : _label === "column mismatch"
        ? "width-mismatch"
        : _label === "off-row mismatch"
          ? "height-mismatch"
          : "missing-lease";
    expect(
      observability
        .snapshot()
        .spans.filter((span) => span.terminalReseed)
        .map((span) => span.terminalReseed),
    ).toEqual([
      expect.objectContaining({ reason: expectedReason, stage: "capture-qualification" }),
      expect.objectContaining({ reason: expectedReason, stage: "capture-qualification" }),
    ]);
    expect(owner.qualificationSnapshot()).toMatchObject({ revision: null, stateHash: null });
    await owner.dispose();
  });

  it("fences delayed capture completion after disposal without retry or publication", async () => {
    let request: MirrorSubscribeRequest | undefined;
    let reseeds = 0;
    const updates: CanonicalTerminalReplicaUpdate[] = [];
    const mirror = {
      subscribe: async (candidate: MirrorSubscribeRequest): Promise<MirrorSubscription> => {
        request = candidate;
        return {
          ...subscription(candidate),
          reseed: () => (reseeds += 1),
        };
      },
    };
    const owner = new SessionRuntimeTerminalReplicaOwner(
      generation,
      "workspace",
      "pane-a",
      mirror as never,
      { incarnation: `${generation}:0`, initialRevision: 0 },
    );
    await Promise.resolve();
    request!.onLayout?.(layout(8, 4, "top"));
    request!.onEvent({ type: "reset", cols: 8, rows: 3 });
    request!.onEvent({ type: "seed", data: new TextEncoder().encode("late") });
    await owner.dispose();
    request!.onEvent({ type: "cursor", x: 1, y: 0 });
    await Promise.resolve();
    expect(reseeds).toBe(0);
    expect(updates).toEqual([]);
  });

  it("reports pane closure after the tombstone is revisioned", async () => {
    let request: MirrorSubscribeRequest | undefined;
    let closed = 0;
    const mirror = {
      subscribe: async (candidate: MirrorSubscribeRequest): Promise<MirrorSubscription> => {
        request = candidate;
        queueMicrotask(() => {
          candidate.onLayout?.(layout(4, 1));
          candidate.onEvent({ type: "reset", cols: 4, rows: 1 });
          candidate.onEvent({ type: "seed", data: new TextEncoder().encode("x") });
          candidate.onEvent({ type: "cursor", x: 0, y: 0 });
        });
        return {
          session: candidate.session,
          semanticPaneId: candidate.semanticPaneId,
          freeze: () => undefined,
          thaw: () => undefined,
          sendText: () => undefined,
          sendKey: () => undefined,
          close: async () => undefined,
        };
      },
    };
    const owner = new SessionRuntimeTerminalReplicaOwner(
      generation,
      "workspace",
      "pane-a",
      mirror as never,
      { incarnation: `${generation}:0`, initialRevision: 0, onClosed: () => (closed += 1) },
    );
    const updates: CanonicalTerminalReplicaUpdate[] = [];
    await owner.subscribe((update) => updates.push(update));
    request!.onEvent({ type: "closed" });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(updates.at(-1)?.type).toBe("terminal.tombstone");
    expect(closed).toBe(1);
  });
});

describe("each reseed the owner asks for names its reason (#990)", () => {
  async function seededOwner(
    options: {
      readonly requiresNativeRecapture?: boolean;
      readonly alternate?: boolean;
      readonly history?: { readonly historySize: number; readonly historyRows: number };
    } = {},
  ) {
    let request!: MirrorSubscribeRequest;
    const reseed = vi.fn();
    const readHistorySize = vi.fn(async () => 999);
    let captures = 0;
    const capture = () => {
      captures += 1;
      request.onEvent({ type: "reset", cols: 8, rows: 3 });
      request.onEvent({
        type: "seed",
        data: new TextEncoder().encode("BEFORE"),
        ...(options.requiresNativeRecapture && captures === 1
          ? { requiresNativeRecapture: true }
          : {}),
      });
      request.onEvent({
        type: "cursor",
        x: 6,
        y: 0,
        observedModes: { alternateScreen: options.alternate === true },
        ...options.history,
      });
    };
    const mirror = {
      subscribe: async (candidate: MirrorSubscribeRequest): Promise<MirrorSubscription> => {
        request = candidate;
        queueMicrotask(() => {
          candidate.onLayout?.(layout(8, 3));
          capture();
        });
        return {
          ...subscription(candidate),
          readHistorySize,
          reseed: (reason) => {
            reseed(reason);
            if (options.requiresNativeRecapture) capture();
          },
        };
      },
    };
    const owner = new SessionRuntimeTerminalReplicaOwner(
      generation,
      "workspace",
      "pane-a",
      mirror as never,
      { incarnation: `${generation}:0`, initialRevision: 0 },
    );
    await owner.subscribe(() => undefined);
    const write = (text: string) =>
      request.onEvent({ type: "delta", data: new TextEncoder().encode(text) });
    return { owner, request, reseed, readHistorySize, write };
  }

  it("history-gap: tmux counts other rows than the replica", async () => {
    const r = await seededOwner();
    try {
      r.write("x");
      await vi.waitFor(() => expect(r.reseed).toHaveBeenCalledTimes(1));
      expect(r.reseed).toHaveBeenCalledWith("history-gap");
    } finally {
      await r.owner.dispose();
    }
  });

  it("no history-gap for the rows that a smaller capture left out", async () => {
    // tmux counts 999 rows; the capture asked for the newest 256 of them.
    const r = await seededOwner({ history: { historySize: 999, historyRows: 256 } });
    try {
      r.write("x");
      await vi.waitFor(() => expect(r.readHistorySize).toHaveBeenCalledTimes(1));
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(r.reseed).not.toHaveBeenCalled();
    } finally {
      await r.owner.dispose();
    }
  });

  it("geometry: the pane's size changed", async () => {
    const r = await seededOwner();
    try {
      r.request.onLayout?.(layout(9, 3));
      await vi.waitFor(() => expect(r.reseed).toHaveBeenCalledTimes(1));
      expect(r.reseed).toHaveBeenCalledWith("geometry");
    } finally {
      await r.owner.dispose();
    }
  });

  it("native-recapture: the main screen behind a captured alternate one is unknown", async () => {
    const r = await seededOwner({ alternate: true });
    try {
      r.write("\x1b[?1049lAFTER");
      await vi.waitFor(() => expect(r.reseed).toHaveBeenCalled());
      expect(r.reseed.mock.calls[0]).toEqual(["native-recapture"]);
    } finally {
      await r.owner.dispose();
    }
  });

  it("capture-retry: a capture failed its qualification", async () => {
    const r = await seededOwner({ requiresNativeRecapture: true });
    try {
      expect(r.reseed.mock.calls).toEqual([["capture-retry"]]);
    } finally {
      await r.owner.dispose();
    }
  });
});

function subscription(candidate: MirrorSubscribeRequest): MirrorSubscription {
  return {
    session: candidate.session,
    semanticPaneId: candidate.semanticPaneId,
    freeze: () => undefined,
    thaw: () => undefined,
    reseed: () => undefined,
    sendText: () => undefined,
    sendKey: () => undefined,
    close: async () => undefined,
  };
}

function layout(width: number, height: number, paneBorderStatus: "top" | "bottom" | "off" = "off") {
  return layoutFor("window-a", "pane-a", width, height, paneBorderStatus);
}

function layoutFor(
  semanticWindowId: string,
  semanticPaneId: string,
  width: number,
  height: number,
  paneBorderStatus: "top" | "bottom" | "off" = "off",
) {
  return {
    type: "layout" as const,
    session: "workspace",
    semanticWindowId,
    windowName: "main",
    currentWindow: true,
    cols: width,
    rows: height,
    zoomed: false,
    paneBorderStatus,
    panes: [
      {
        semanticPaneId,
        left: 0,
        top: 0,
        width,
        height,
        active: true,
      },
    ],
  };
}

it("suppresses mixed-format recovery and ignores deltas until a fresh native owner capture", async () => {
  let request: MirrorSubscribeRequest | undefined;
  let reseeds = 0;
  const updates: CanonicalTerminalReplicaUpdate[] = [];
  const emit = (text: string, recapture = false) => {
    request!.onEvent({ type: "reset", cols: 8, rows: 3 });
    request!.onEvent({
      type: "seed",
      data: new TextEncoder().encode(text),
      ...(recapture ? { requiresNativeRecapture: true } : {}),
    });
    request!.onEvent({ type: "cursor", x: 0, y: 0 });
  };
  const mirror = {
    subscribe: async (candidate: MirrorSubscribeRequest) => {
      request = candidate;
      queueMicrotask(() => {
        candidate.onLayout?.(layout(8, 3));
        emit("INITIAL");
      });
      return {
        ...subscription(candidate),
        reseed: () => {
          reseeds++;
          emit("FRESH");
        },
      };
    },
  };
  const owner = new SessionRuntimeTerminalReplicaOwner(
    generation,
    "workspace",
    "pane-a",
    mirror as never,
    { incarnation: `${generation}:0`, initialRevision: 0 },
  );
  try {
    await owner.subscribe((update) => updates.push(update));
    emit("LOSSY", true);
    request!.onEvent({ type: "delta", data: new TextEncoder().encode("DUPLICATE") });
    await vi.waitFor(() => expect(reseeds).toBe(1));
    await vi.waitFor(() => expect(updates).toHaveLength(2));
    const texts = updates.map((update) =>
      update.type === "terminal.seed"
        ? update.snapshot.grid
            .map((row) => row.cells.map((cell) => cell.grapheme).join(""))
            .join("\n")
        : "patch",
    );
    expect(texts[0]).toContain("INITIAL");
    expect(texts[1]).toContain("FRESH");
    expect(texts.join("")).not.toMatch(/LOSSY|DUPLICATE/);
  } finally {
    await owner.dispose();
  }
});

it.each(["seed", "delta"] as const)(
  "keeps %s HT provenance through owner reseed admission",
  async (kind) => {
    const faults: unknown[] = [];
    let reseeds = 0;
    const mirror = {
      subscribe: async (candidate: MirrorSubscribeRequest): Promise<MirrorSubscription> => {
        queueMicrotask(() => {
          candidate.onLayout?.(layout(8, 1));
          candidate.onEvent({ type: "reset", cols: 8, rows: 1 });
          candidate.onEvent({ type: "seed", data: Buffer.from("A") });
          candidate.onEvent({ type: kind, data: Buffer.from("\tB") });
          candidate.onEvent({ type: "cursor", x: 8, y: 0 });
        });
        return {
          ...subscription(candidate),
          reseed: () => {
            reseeds++;
          },
        };
      },
    };
    const owner = new SessionRuntimeTerminalReplicaOwner(
      generation,
      "workspace",
      "pane-a",
      mirror as never,
      { incarnation: generation + ":tabs", initialRevision: 0, onFault: (e) => faults.push(e) },
    );
    const updates: CanonicalTerminalReplicaUpdate[] = [];
    try {
      // A captured tab is painted and a live one is cursor motion; neither faults.
      await owner.subscribe((u) => updates.push(u));
      expect(updates).toHaveLength(1);
      expect(faults).toHaveLength(0);
      expect(reseeds).toBe(0);
      const update = updates[0]!;
      const cells = update.type === "terminal.seed" ? update.snapshot.grid[0]!.cells : [];
      expect([cells[0]?.grapheme, cells[7]?.grapheme]).toEqual(["A", "B"]);
    } finally {
      await owner.dispose();
    }
  },
);

it("captures real committed history and restores it after subscriber disposal without wire changes", async () => {
  let source!: MirrorSubscribeRequest;
  const updates: CanonicalTerminalReplicaUpdate[] = [];
  const mirror = {
    subscribe: async (candidate: MirrorSubscribeRequest) => {
      source = candidate;
      queueMicrotask(() => {
        candidate.onLayout?.(layout(4, 2));
        candidate.onEvent({ type: "reset", cols: 4, rows: 2 });
        candidate.onEvent({
          type: "seed",
          data: new TextEncoder().encode("SAME\r\nSAME\r\nSAME\r\nSAME\r\n"),
        });
        candidate.onEvent({ type: "cursor", x: 0, y: 1 });
      });
      return subscription(candidate);
    },
  };
  const owner = new SessionRuntimeTerminalReplicaOwner(
    generation,
    "workspace",
    "pane-a",
    mirror as never,
    { incarnation: `${generation}:0`, initialRevision: 0 },
  );
  try {
    const first = await owner.subscribe((u) => updates.push(u));
    const initial = updates.at(-1)!;
    const captured = owner.captureHistoryAnchor(initial, 1);
    expect(captured.status).toBe("captured");
    if (captured.status !== "captured") throw Error("capture");
    await first.close();
    source.onEvent({ type: "delta", data: new TextEncoder().encode("NEXT\r\n") });
    await vi.waitFor(() =>
      expect(owner.qualificationSnapshot().revision).toBeGreaterThan(initial.revision),
    );
    const second = await owner.subscribe((u) => updates.push(u));
    const current = updates.at(-1)!;
    expect(owner.resolveHistoryAnchor(current, captured.token)).toMatchObject({
      status: "resolved",
      historyIndex: 1,
    });
    expect(owner.captureHistoryAnchor(initial, 1).status).toBe("captured");
    expect(JSON.stringify(current)).not.toContain(captured.token);
    source.onEvent({ type: "reset", cols: 4, rows: 2 });
    expect(owner.resolveHistoryAnchor(current, captured.token)).toEqual({ status: "unavailable" });
    await second.close();
    await owner.dispose();
    expect(owner.resolveHistoryAnchor(current, captured.token)).toEqual({ status: "unavailable" });
  } finally {
    await owner.dispose();
  }
});

describe("parking a pane nobody watches (perf F2)", () => {
  function parkRig() {
    const timers: Array<{ task: () => void; delayMs: number; cancelled: boolean }> = [];
    const calls: string[] = [];
    const faults: unknown[] = [];
    let request: MirrorSubscribeRequest | undefined;
    let historySize: number | null = 0;
    let nativeGate: Promise<void> | null = null;
    const mirror = {
      subscribe: async (candidate: MirrorSubscribeRequest): Promise<MirrorSubscription> => {
        request = candidate;
        setTimeout(() => {
          candidate.onLayout?.(layout(12, 3, "top"));
          candidate.onEvent({ type: "reset", cols: 12, rows: 2 });
          candidate.onEvent({
            type: "seed",
            data: new TextEncoder().encode("one\r\ntwo\r\nthree\r\nabc"),
          });
          candidate.onEvent({ type: "cursor", x: 3, y: 1 });
        }, 0);
        return {
          session: candidate.session,
          semanticPaneId: candidate.semanticPaneId,
          freeze: () => calls.push("freeze"),
          thaw: () => calls.push("thaw"),
          reseed: () => calls.push("reseed"),
          readHistorySize: async () => {
            calls.push("history-size");
            return historySize;
          },
          captureNativeBacking: async () => {
            calls.push("capture-native");
            if (!nativeGate) return { status: "unsupported" } as never;
            await nativeGate;
            return { status: "captured", snapshot: { version: 1 }, isCurrent: () => true } as never;
          },
          sendText: () => undefined,
          sendKey: () => undefined,
          close: async () => {
            calls.push("close");
          },
        };
      },
    };
    const owner = new SessionRuntimeTerminalReplicaOwner(
      generation,
      "workspace",
      "pane-a",
      mirror as never,
      {
        incarnation: `${generation}:0`,
        initialRevision: 0,
        onFault: (error) => faults.push(error),
        scheduler: {
          nowMs: () => 0,
          createId: () => "id",
          microtask: (task) => queueMicrotask(task),
          timer: (task, delayMs) => {
            const timer = { task, delayMs, cancelled: false };
            timers.push(timer);
            return { cancel: () => (timer.cancelled = true) };
          },
        },
      },
    );
    const pending = (delayMs: number) =>
      timers.filter((t) => t.delayMs === delayMs && !t.cancelled);
    const fireAll = (delayMs: number) => {
      for (const t of pending(delayMs)) {
        t.cancelled = true;
        t.task();
      }
    };
    /** The reseed tmux's recovery delivers after a thaw (or any recapture). */
    const reseed = (text: string) => {
      request!.onEvent({ type: "reset", cols: 12, rows: 2 });
      request!.onEvent({ type: "seed", data: new TextEncoder().encode(text) });
      request!.onEvent({ type: "cursor", x: 0, y: 1 });
    };
    return {
      owner,
      calls,
      faults,
      parkTimers: () => pending(PARK_AFTER_MS),
      /** The park grace period elapses. */
      fire: () => fireAll(PARK_AFTER_MS),
      fireHistoryCheck: () => fireAll(250),
      reseed,
      request: () => request!,
      setHistorySize: (size: number | null) => (historySize = size),
      holdNativeCapture: () => {
        let release!: () => void;
        nativeGate = new Promise<void>((resolve) => (release = resolve));
        return release;
      },
    };
  }
  const proofOf = (update: CanonicalTerminalReplicaUpdate) => {
    const { workspaceName, semanticPaneId, generation, incarnation, revision, stateHash } =
      update as CanonicalTerminalReplicaUpdate & { stateHash: string };
    return { workspaceName, semanticPaneId, generation, incarnation, revision, stateHash };
  };

  it("freezes its channel subscription PARK_AFTER_MS after the last listener leaves", async () => {
    const rig = parkRig();
    const first = await rig.owner.subscribe(() => undefined);
    const second = await rig.owner.subscribe(() => undefined);
    await first.close();
    expect(rig.parkTimers()).toEqual([]);
    await second.close();
    expect(rig.parkTimers()).toHaveLength(1);
    expect(rig.calls).toEqual([]);
    rig.fire();
    expect(rig.calls).toEqual(["freeze"]);
    expect(rig.owner.parked).toBe(true);
    await rig.owner.dispose();
  });

  it("serves the last frame first, then thaws, when a listener returns", async () => {
    const rig = parkRig();
    const first = await rig.owner.subscribe(() => undefined);
    await first.close();
    rig.fire();
    const order: string[] = [];
    const updates: CanonicalTerminalReplicaUpdate[] = [];
    await rig.owner.subscribe((update) => {
      updates.push(update);
      // What had been asked of tmux when the frame arrived.
      order.push(`frame after [${rig.calls.join(",")}]`);
    });
    // The retained seed arrives with the subscription, before the thaw is requested.
    expect(updates.map((update) => update.type)).toEqual(["terminal.seed"]);
    expect(updates[0]).toMatchObject({ cols: 12, rows: 2 });
    expect(order).toEqual(["frame after [freeze]"]);
    expect(rig.calls).toEqual(["freeze", "thaw"]);
    expect(rig.owner.parked).toBe(false);
    await rig.owner.dispose();
  });

  it("does not park a pane whose listener comes back within the grace period", async () => {
    const rig = parkRig();
    const first = await rig.owner.subscribe(() => undefined);
    await first.close();
    await rig.owner.subscribe(() => undefined);
    expect(rig.parkTimers()).toEqual([]);
    rig.fire();
    expect(rig.calls).toEqual([]);
    await rig.owner.dispose();
  });

  it("serves the retained frame with its original revision and stateHash, never as newer", async () => {
    const rig = parkRig();
    const before: CanonicalTerminalReplicaUpdate[] = [];
    const first = await rig.owner.subscribe((update) => before.push(update));
    await first.close();
    rig.fire();
    const after: CanonicalTerminalReplicaUpdate[] = [];
    await rig.owner.subscribe((update) => after.push(update));
    expect(after[0]).toMatchObject({
      type: "terminal.seed",
      revision: before[0]!.revision,
      stateHash: (before[0] as { stateHash: string }).stateHash,
    });
    await rig.owner.dispose();
  });

  it("thaws once for a listener that arrives right after the freeze, and parks again later", async () => {
    const rig = parkRig();
    const first = await rig.owner.subscribe(() => undefined);
    await first.close();
    rig.fire();
    // Arrives before tmux has even answered the pause: one thaw, no second freeze.
    const back = await rig.owner.subscribe(() => undefined);
    const also = await rig.owner.subscribe(() => undefined);
    expect(rig.calls).toEqual(["freeze", "thaw"]);
    await back.close();
    await also.close();
    rig.fire();
    expect(rig.calls).toEqual(["freeze", "thaw", "freeze"]);
    expect(rig.owner.parked).toBe(true);
    await rig.owner.dispose();
  });

  it("parks a source subscription (the delivery hub's) the same way", async () => {
    const rig = parkRig();
    const source = await rig.owner.subscribeSource(
      () => undefined,
      () => undefined,
    );
    await source.close();
    rig.fire();
    expect(rig.calls).toEqual(["freeze"]);
    await rig.owner.subscribeSource(
      () => undefined,
      () => undefined,
    );
    expect(rig.calls).toEqual(["freeze", "thaw"]);
    await rig.owner.dispose();
  });

  it("refuses native backing from a parked replica until the return reseed lands", async () => {
    const rig = parkRig();
    const first = await rig.owner.subscribe(() => undefined);
    await first.close();
    rig.fire();
    expect(await rig.owner.captureNativeBacking()).toEqual({ status: "changed" });
    const updates: CanonicalTerminalReplicaUpdate[] = [];
    await rig.owner.subscribe((update) => updates.push(update));
    // Thawed, but tmux's recovery has not reseeded yet: still stale.
    expect(await rig.owner.captureNativeBacking()).toEqual({ status: "changed" });
    expect(rig.calls).not.toContain("capture-native");
    rig.reseed("fresh");
    await vi.waitFor(() =>
      expect(updates.filter((u) => u.type === "terminal.seed")).toHaveLength(2),
    );
    await rig.owner.captureNativeBacking();
    expect(rig.calls).toContain("capture-native");
    await rig.owner.dispose();
  });

  it("refuses a native capture that was in flight when the pane parked", async () => {
    const rig = parkRig();
    const release = rig.holdNativeCapture();
    const first = await rig.owner.subscribe(() => undefined);
    await first.close();
    const capture = rig.owner.captureNativeBacking();
    await vi.waitFor(() => expect(rig.calls).toContain("capture-native"));
    rig.fire();
    release();
    // tmux's grid was read before the park, the replica is judged after it.
    expect(await capture).toEqual({ status: "changed" });
    await rig.owner.dispose();
  });

  it("answers history anchors as unavailable from the park until the return reseed lands", async () => {
    const rig = parkRig();
    const before: CanonicalTerminalReplicaUpdate[] = [];
    const first = await rig.owner.subscribe((update) => before.push(update));
    const seed = before[0]!;
    expect((seed as { snapshot: { history: unknown[] } }).snapshot.history).toHaveLength(2);
    const identity = proofOf(seed);
    const saved = rig.owner.captureHistoryAnchor(identity, 1);
    if (saved.status !== "captured") throw new Error("anchor was not captured before the park");
    expect(rig.owner.resolveHistoryAnchor(identity, saved.token).status).toBe("resolved");
    await first.close();
    // Left but not parked yet: the replica is still live, anchors still work.
    expect(rig.owner.captureHistoryAnchor(identity, 0).status).toBe("captured");
    rig.fire();
    // Parked: tmux has moved on, so a row index in this replica proves nothing.
    expect(rig.owner.captureHistoryAnchor(identity, 1)).toEqual({ status: "unavailable" });
    expect(rig.owner.resolveHistoryAnchor(identity, saved.token)).toEqual({
      status: "unavailable",
    });
    // A client returns and scrolls before the reseed lands: same answer, with
    // the retained frame's own (valid) proof.
    const back: CanonicalTerminalReplicaUpdate[] = [];
    await rig.owner.subscribe((update) => back.push(update));
    expect(proofOf(back[0]!)).toEqual(identity);
    expect(rig.owner.captureHistoryAnchor(identity, 1)).toEqual({ status: "unavailable" });
    expect(rig.owner.resolveHistoryAnchor(identity, saved.token)).toEqual({
      status: "unavailable",
    });
    // The reseed lands: anchors work again against the new frame, and the
    // anchor saved before the park is gone for good.
    rig.reseed("four\r\nfive\r\nsix\r\nnew");
    await vi.waitFor(() => expect(back.filter((u) => u.type === "terminal.seed")).toHaveLength(2));
    const fresh = proofOf(back.at(-1)!);
    const again = rig.owner.captureHistoryAnchor(fresh, 1);
    if (again.status !== "captured") throw new Error("anchor was not captured after the reseed");
    expect(rig.owner.resolveHistoryAnchor(fresh, again.token)).toMatchObject({
      status: "resolved",
      historyIndex: 1,
    });
    expect(rig.owner.resolveHistoryAnchor(fresh, saved.token)).toEqual({ status: "lost" });
    await rig.owner.dispose();
  });

  it("keeps a parked replica stale when a recapture lands while it is still parked", async () => {
    const rig = parkRig();
    const before: CanonicalTerminalReplicaUpdate[] = [];
    const first = await rig.owner.subscribe((update) => before.push(update));
    await first.close();
    rig.fire();
    // Another subscriber of the channel forced a capture: this replica gets a
    // fresh frame once, and falls behind again at once because it is frozen.
    const revision = rig.owner.qualificationSnapshot().revision;
    rig.reseed("four\r\nfive\r\nsix\r\nnew");
    await vi.waitFor(() => expect(rig.owner.qualificationSnapshot().revision).not.toBe(revision));
    const proof = {
      ...proofOf(before[0]!),
      revision: rig.owner.qualificationSnapshot().revision!,
      stateHash: rig.owner.qualificationSnapshot().stateHash!,
    };
    expect(rig.owner.parked).toBe(true);
    expect(rig.owner.captureHistoryAnchor(proof, 1)).toEqual({ status: "unavailable" });
    expect(await rig.owner.captureNativeBacking()).toEqual({ status: "changed" });
    expect(rig.calls).not.toContain("capture-native");
    await rig.owner.dispose();
  });

  /** Every seed a listener gets, and whether the owner calls it old then. */
  function watchFrames(rig: ReturnType<typeof parkRig>) {
    const seen: string[] = [];
    const listener = (update: CanonicalTerminalReplicaUpdate) => {
      if (update.type !== "terminal.seed") return;
      const text = update.snapshot.grid[0]!.cells.map((cell) => cell.grapheme).join("");
      seen.push(`${rig.owner.stale ? "old" : "current"}: ${text.trim()}`);
    };
    return { seen, listener };
  }

  it("calls a frame current only once the return reseed itself is published (#1167)", async () => {
    const rig = parkRig();
    const first = await rig.owner.subscribe(() => undefined);
    // Captured before the park, and still in the parser's queue after it.
    rig.reseed("BEFORE");
    void first.close();
    rig.fire();
    const { seen, listener } = watchFrames(rig);
    await rig.owner.subscribe(listener);
    rig.reseed("AFTER");
    await vi.waitFor(() => expect(seen.at(-1)).toContain("AFTER"));
    expect(seen).toEqual(["old: three", "old: BEFORE", "current: AFTER"]);
    await rig.owner.dispose();
  });

  it("does not take the return from an earlier park for the return from this one", async () => {
    const rig = parkRig();
    const first = await rig.owner.subscribe(() => undefined);
    await first.close();
    rig.fire();
    const second = await rig.owner.subscribe(() => undefined);
    rig.reseed("RETURN 1");
    void second.close();
    rig.fire();
    const { seen, listener } = watchFrames(rig);
    await rig.owner.subscribe(listener);
    rig.reseed("RETURN 2");
    await vi.waitFor(() => expect(seen.at(-1)).toContain("RETURN 2"));
    expect(seen).toEqual(["old: three", "old: RETURN 1", "current: RETURN 2"]);
    await rig.owner.dispose();
  });

  it("keeps a frame old when its capture arrived while the pane was still parked", async () => {
    const rig = parkRig();
    const first = await rig.owner.subscribe(() => undefined);
    await first.close();
    rig.fire();
    const { revision } = rig.owner.qualificationSnapshot();
    rig.reseed("PARKED");
    await vi.waitFor(() => expect(rig.owner.qualificationSnapshot().revision).not.toBe(revision));
    expect(rig.owner.stale).toBe(true);
    const { seen, listener } = watchFrames(rig);
    await rig.owner.subscribe(listener);
    rig.reseed("RETURN");
    await vi.waitFor(() => expect(seen.at(-1)).toContain("RETURN"));
    expect(seen).toEqual(["old: PARKED", "current: RETURN"]);
    await rig.owner.dispose();
  });

  it("asks again after a return reseed it cannot use, and is current after the next", async () => {
    const rig = parkRig();
    const first = await rig.owner.subscribe(() => undefined);
    await first.close();
    rig.fire();
    const { seen, listener } = watchFrames(rig);
    await rig.owner.subscribe(listener);
    // Taken at another size than the layout: refused, and asked for once more.
    rig.request().onEvent({ type: "reset", cols: 9, rows: 2 });
    rig.request().onEvent({ type: "seed", data: new TextEncoder().encode("WRONG") });
    rig.request().onEvent({ type: "cursor", x: 0, y: 1 });
    await vi.waitFor(() => expect(rig.calls).toContain("reseed"));
    expect(rig.owner.stale).toBe(true);
    // Accepted on arrival, but the pane is resized before it is published.
    rig.reseed("CROSSED");
    rig.request().onLayout?.(layout(14, 3, "top"));
    await vi.waitFor(() =>
      expect(rig.calls.filter((call) => call === "reseed").length).toBeGreaterThan(1),
    );
    expect(rig.owner.stale).toBe(true);
    rig.request().onEvent({ type: "reset", cols: 14, rows: 2 });
    rig.request().onEvent({ type: "seed", data: new TextEncoder().encode("RIGHT") });
    rig.request().onEvent({ type: "cursor", x: 0, y: 1 });
    await vi.waitFor(() => expect(rig.owner.stale).toBe(false));
    expect(seen).toEqual(["old: three", "current: RIGHT"]);
    await rig.owner.dispose();
  });

  it("gives up the owner when the return capture fails, so no old frame is held for good", async () => {
    const rig = parkRig();
    const first = await rig.owner.subscribe(() => undefined);
    await first.close();
    rig.fire();
    await rig.owner.subscribe(() => undefined);
    rig.request().onEvent({ type: "fault", reason: "native-recovery-failed" });
    expect(rig.faults).toHaveLength(1);
    await rig.owner.dispose();
  });

  it("never calls a frame old for a listener that comes and goes within the grace period", async () => {
    const rig = parkRig();
    let last = await rig.owner.subscribe(() => undefined);
    const { seen, listener } = watchFrames(rig);
    for (let turn = 0; turn < 5; turn++) {
      rig.reseed(`TURN ${turn}`);
      void last.close();
      last = await rig.owner.subscribe(listener);
    }
    await vi.waitFor(() => expect(seen.at(-1)).toContain("TURN 4"));
    // Each return got a frame at once, and none is held back.
    expect(seen.length).toBeGreaterThanOrEqual(5);
    expect(seen.filter((frame) => frame.startsWith("old"))).toEqual([]);
    expect(rig.calls).toEqual([]);
    await rig.owner.dispose();
  });

  it("does not ask for a reseed over a history-size difference while parked", async () => {
    const rig = parkRig();
    const first = await rig.owner.subscribe(() => undefined);
    // Output just before leaving schedules the history-size check.
    rig.request().onEvent({ type: "delta", data: new TextEncoder().encode("x") });
    await first.close();
    rig.fire();
    // tmux kept printing while parked: its history no longer matches the replica.
    rig.setHistorySize(500);
    rig.fireHistoryCheck();
    await vi.waitFor(() => expect(rig.calls).toContain("history-size"));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(rig.calls).not.toContain("reseed");
    await rig.owner.dispose();
  });

  it("asks for a reseed over a history-size difference when not parked", async () => {
    const rig = parkRig();
    await rig.owner.subscribe(() => undefined);
    rig.request().onEvent({ type: "delta", data: new TextEncoder().encode("x") });
    rig.setHistorySize(500);
    rig.fireHistoryCheck();
    await vi.waitFor(() => expect(rig.calls).toContain("reseed"));
    await rig.owner.dispose();
  });

  it("pins the park grace period at 10 s", () => {
    expect(PARK_AFTER_MS).toBe(10_000);
  });

  it("cancels a pending park on dispose", async () => {
    const rig = parkRig();
    const first = await rig.owner.subscribe(() => undefined);
    await first.close();
    expect(rig.parkTimers()).toHaveLength(1);
    await rig.owner.dispose();
    expect(rig.parkTimers()).toEqual([]);
  });

  it("leaves nothing behind when the owner is retired while parked", async () => {
    const rig = parkRig();
    const first = await rig.owner.subscribe(() => undefined);
    await first.close();
    rig.fire();
    expect(rig.owner.parked).toBe(true);
    // The tmux server owner retires and the runtime disposes this pane.
    await rig.owner.dispose("runtime-disposed");
    expect(rig.parkTimers()).toEqual([]);
    // The channel subscription is closed, never thawed or frozen again.
    expect(rig.calls).toEqual(["freeze", "close"]);
    rig.fire();
    expect(rig.calls).toEqual(["freeze", "close"]);
    await expect(rig.owner.subscribe(() => undefined)).rejects.toThrow("disposed");
  });
});
