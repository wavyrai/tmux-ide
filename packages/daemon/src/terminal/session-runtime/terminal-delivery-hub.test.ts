import { StockCaptureTabUnavailableError } from "./stock-capture-fidelity.ts";
import { projectNativeGridRow } from "../mirror/native-grid-projection.ts";
import { decodeNativeGridCapture } from "../mirror/native-grid-capture.ts";
import * as nativeSeeds from "./native-seed-backing.ts";
import { rememberNativeSeedBacking, takeNativeSeedBacking } from "./native-seed-backing.ts";
import type { NativeGridCapture } from "../mirror/native-grid-capture.ts";
import { describe, expect, it, vi } from "vitest";
import { _resetLogStateForTests, getLogBuffer } from "../../lib/log.ts";
import * as core from "@tmux-ide/core";
import type {
  CanonicalTerminalReplicaUpdate,
  TerminalReplicaSnapshot,
  TerminalDeliveryAck,
  TerminalDeliveryEnvelope,
  TerminalDeliveryServerMessage,
} from "@tmux-ide/contracts";
import {
  blankTerminalReplicaSnapshot,
  admitTerminalDeliveryChunk,
  admitTerminalDeliveryEnvelope,
  commitTerminalDelivery,
  completeTerminalDelivery,
  createTerminalDeliveryClientState,
  decodeCompactSemanticTerminalUpdate,
  hashTerminalReplicaSnapshot,
  hashTerminalReplicaTombstone,
  TerminalDeliveryAssembler,
  TerminalDeliveryStateTooLargeError,
  type TerminalDeliveryClientState,
} from "@tmux-ide/core";
import {
  SessionRuntimeTerminalDeliveryHub,
  selectExactSemanticRepresentation,
  type TerminalDeliverySourceOwner,
} from "./terminal-delivery-hub.ts";
import {
  createSessionRuntimeObservability,
  type SessionRuntimeStageSpan,
  type SessionRuntimeTraceContext,
} from "./runtime-observability.ts";
import { terminalDeliveryObservationOrdinal } from "./terminal-delivery-observation-identity.ts";

const generation = "00000000-0000-4000-8000-000000000001";

class FakeOwner implements TerminalDeliverySourceOwner {
  listener:
    | ((update: CanonicalTerminalReplicaUpdate, trace: SessionRuntimeTraceContext | null) => void)
    | null = null;
  raw:
    | ((record: {
        baseRevision: number;
        revision: number;
        bytes: Uint8Array;
        contiguous: boolean;
      }) => void)
    | null = null;
  closes = 0;
  subscriptions = 0;
  async subscribeSource(
    listener: (
      update: CanonicalTerminalReplicaUpdate,
      trace: SessionRuntimeTraceContext | null,
    ) => void,
    onRaw: (record: {
      baseRevision: number;
      revision: number;
      bytes: Uint8Array;
      contiguous: boolean;
    }) => void,
  ) {
    this.subscriptions += 1;
    this.listener = listener;
    this.raw = onRaw;
    return {
      generation,
      semanticPaneId: "pane-a",
      close: async () => {
        this.closes += 1;
      },
    };
  }
  emit(
    update: CanonicalTerminalReplicaUpdate,
    trace: SessionRuntimeTraceContext | null = null,
  ): void {
    this.listener?.(update, trace);
  }
}

function trace(id: string): SessionRuntimeTraceContext {
  return {
    traceId: id,
    scenario: "terminal-input-to-paint",
    authority: { generation, incarnation: `${generation}:0` },
  };
}

function seed(revision = 0, incarnation = `${generation}:0`): CanonicalTerminalReplicaUpdate {
  const snapshot = blankTerminalReplicaSnapshot(2, 1);
  return {
    type: "terminal.seed",
    workspaceName: "workspace",
    semanticPaneId: "pane-a",
    generation,
    incarnation,
    revision,
    cols: 2,
    rows: 1,
    stateHash: hashTerminalReplicaSnapshot(snapshot),
    hashAlgorithm: "fnv1a64-v1",
    snapshot,
  };
}

function tombstone(revision: number): CanonicalTerminalReplicaUpdate {
  return {
    type: "terminal.tombstone",
    workspaceName: "workspace",
    semanticPaneId: "pane-a",
    generation,
    incarnation: `${generation}:0`,
    baseRevision: revision - 1,
    revision,
    cols: 2,
    rows: 1,
    stateHash: hashTerminalReplicaTombstone("pane-closed"),
    hashAlgorithm: "fnv1a64-v1",
    tombstone: { reason: "pane-closed" },
  };
}

function patch(revision: number, x: number): CanonicalTerminalReplicaUpdate {
  const snapshot = blankTerminalReplicaSnapshot(2, 1);
  const next = { ...snapshot, cursor: { ...snapshot.cursor, x } };
  return {
    type: "terminal.patch",
    workspaceName: "workspace",
    semanticPaneId: "pane-a",
    generation,
    incarnation: `${generation}:0`,
    baseRevision: revision - 1,
    revision,
    cols: 2,
    rows: 1,
    stateHash: hashTerminalReplicaSnapshot(next),
    hashAlgorithm: "fnv1a64-v1",
    patch: { rows: [], cursor: next.cursor },
  };
}

function ack(envelope: TerminalDeliveryEnvelope): TerminalDeliveryAck {
  return {
    type: "terminal.delivery.ack",
    workspaceName: envelope.workspaceName,
    semanticPaneId: envelope.semanticPaneId,
    generation: envelope.generation,
    incarnation: envelope.incarnation,
    deliveryNonce: envelope.deliveryNonce,
    transactionId: envelope.transactionId,
    canonicalRevision: envelope.canonicalRevision,
    canonicalStateHash: envelope.canonicalStateHash,
    representationHash: envelope.representationHash,
  };
}

async function settle(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
}

function assembledBytes(
  envelope: TerminalDeliveryEnvelope,
  messages: readonly TerminalDeliveryServerMessage[],
): Uint8Array {
  const assembler = new TerminalDeliveryAssembler(envelope);
  for (const message of messages)
    if (
      message.type === "terminal.delivery.chunk" &&
      message.transactionId === envelope.transactionId
    )
      assembler.write(message);
  return assembler.complete();
}

function commitMessages(
  state: TerminalDeliveryClientState,
  envelope: TerminalDeliveryEnvelope,
  messages: readonly TerminalDeliveryServerMessage[],
) {
  let admitted = admitTerminalDeliveryEnvelope(state, envelope);
  const assembler = new TerminalDeliveryAssembler(envelope);
  for (const message of messages)
    if (
      message.type === "terminal.delivery.chunk" &&
      message.transactionId === envelope.transactionId
    ) {
      admitted = admitTerminalDeliveryChunk(admitted, message);
      assembler.write(message);
    }
  return commitTerminalDelivery(admitted, completeTerminalDelivery(admitted, assembler));
}

describe("SessionRuntimeTerminalDeliveryHub", () => {
  it("negotiates an offer of 16 capability numbers and delivers to it", async () => {
    const owner = new FakeOwner();
    const hub = new SessionRuntimeTerminalDeliveryHub(generation, "workspace", () => owner);
    const messages: TerminalDeliveryServerMessage[] = [];
    const client = await hub.open(
      "reader",
      "pane-a",
      {
        protocolVersions: [1, ...Array.from({ length: 15 }, (_, index) => 200 + index)],
        encodings: ["semantic-compact-v1"],
        richPlacements: false,
      },
      (message) => {
        messages.push(message);
      },
    );
    expect(client.negotiation).toMatchObject({
      accepted: true,
      negotiated: { encoding: "semantic-compact-v1" },
    });
    owner.emit(seed());
    await settle();
    expect(
      messages.some((message) => message.type === "terminal.delivery" && message.frame === "seed"),
    ).toBe(true);
    await client.close();
    await hub.close();
  });

  it("retains only live delivery baselines through redraw pressure and releases them on convergence", async () => {
    const owner = new FakeOwner();
    const hub = new SessionRuntimeTerminalDeliveryHub(generation, "workspace", () => owner);
    const offer = {
      protocolVersions: [1],
      encodings: ["semantic-compact-v1"],
      richPlacements: false,
    } as const;
    const messages = Array.from({ length: 3 }, () => [] as TerminalDeliveryServerMessage[]);
    const clients = await Promise.all(
      messages.map((output, index) =>
        hub.open(`reader-${index}`, "pane-a", offer, (message) => {
          output.push(message);
        }),
      ),
    );
    const latest = (index: number) =>
      messages[index]!.findLast(
        (message): message is TerminalDeliveryEnvelope => message.type === "terminal.delivery",
      )!;
    owner.emit(seed());
    await settle();
    clients[0]!.ack(ack(latest(0)));
    clients[2]!.ack(ack(latest(2)));
    owner.emit(patch(1, 1));
    await settle();
    clients[0]!.ack(ack(latest(0)));
    clients[2]!.ack(ack(latest(2)));
    clients[2]!.setVisibility("hidden");
    for (let revision = 2; revision <= 160; revision += 1) {
      owner.emit(patch(revision, revision % 2));
      await settle();
      expect(latest(0).frame).toBe("patch");
      clients[0]!.ack(ack(latest(0)));
      expect(hub.metrics().canonicalRevisions).toBeLessThanOrEqual(3);
      messages[0]!.length = 0;
    }
    // The stalled initial transaction and hidden reader retain distinct
    // baselines, but none of the intervening 159 screen revisions survive.
    expect(hub.metrics().canonicalRevisions).toBe(3);
    clients[1]!.ack(ack(latest(1)));
    await settle();
    expect(latest(1)).toMatchObject({ frame: "patch", canonicalRevision: 160 });
    clients[1]!.ack(ack(latest(1)));
    expect(hub.metrics().canonicalRevisions).toBe(2);
    clients[2]!.setVisibility("visible");
    await settle();
    expect(latest(2)).toMatchObject({ frame: "patch", canonicalRevision: 160 });
    clients[2]!.ack(ack(latest(2)));
    expect(hub.metrics().canonicalRevisions).toBe(1);
    await Promise.all(clients.map((client) => client.close()));
    expect(hub.metrics()).toMatchObject({ canonicalRevisions: 0, clients: 0, inFlight: 0 });
    const reopened: TerminalDeliveryServerMessage[] = [];
    const reconnect = await hub.open("reconnect", "pane-a", offer, (message) => {
      reopened.push(message);
    });
    owner.emit(seed(160));
    await settle();
    expect(reopened.find((message) => message.type === "terminal.delivery")).toMatchObject({
      frame: "seed",
      canonicalRevision: 160,
    });
    await reconnect.close();
    expect(hub.metrics().canonicalRevisions).toBe(0);
  });

  it("prunes ACK-superseded representations only after divergent clients advance", async () => {
    const owner = new FakeOwner();
    const hub = new SessionRuntimeTerminalDeliveryHub(generation, "workspace", () => owner);
    const firstMessages: TerminalDeliveryServerMessage[] = [];
    const secondMessages: TerminalDeliveryServerMessage[] = [];
    const offer = {
      protocolVersions: [1],
      encodings: ["semantic-compact-v1"],
      richPlacements: false,
    } as const;
    const first = await hub.open("first", "pane-a", offer, (message) =>
      firstMessages.push(message),
    );
    const second = await hub.open("second", "pane-a", offer, (message) =>
      secondMessages.push(message),
    );
    owner.emit(seed());
    await settle();
    const firstEnvelope = firstMessages.find(
      (message): message is TerminalDeliveryEnvelope => message.type === "terminal.delivery",
    );
    const secondEnvelope = secondMessages.find(
      (message): message is TerminalDeliveryEnvelope => message.type === "terminal.delivery",
    );
    expect(firstEnvelope).toBeDefined();
    expect(secondEnvelope).toBeDefined();
    expect(hub.metrics().representationCacheBytes).toBeGreaterThan(0);
    first.ack(ack(firstEnvelope!));
    expect(hub.metrics().representationCacheBytes).toBeGreaterThan(0);
    second.ack(ack(secondEnvelope!));
    expect(hub.metrics().representationCacheBytes).toBe(0);

    await first.close();
    await second.close();
    const reconnectMessages: TerminalDeliveryServerMessage[] = [];
    const reconnect = await hub.open("reconnect", "pane-a", offer, (message) =>
      reconnectMessages.push(message),
    );
    owner.emit(seed());
    await settle();
    const reconnectEnvelope = reconnectMessages.find(
      (message): message is TerminalDeliveryEnvelope => message.type === "terminal.delivery",
    );
    expect(reconnectEnvelope).toBeDefined();
    reconnect.ack(ack(reconnectEnvelope!));
    expect(hub.metrics().representationCacheBytes).toBe(0);
    await reconnect.close();
    await hub.close();
  });

  it("selects the exact representable semantic representation without discarding a valid patch", () => {
    const candidate = (frame: "patch" | "seed" | "tombstone", bytes: number) => ({
      payload: { frame },
      bytes: new Uint8Array(bytes),
    });
    const tooLarge = () => {
      throw new TerminalDeliveryStateTooLargeError(16 * 1024 * 1024 + 1);
    };
    const seed = vi.fn(() => candidate("seed", 1024));

    expect(
      selectExactSemanticRepresentation(() => candidate("patch", 512 * 1024), seed).payload.frame,
    ).toBe("patch");
    expect(seed).not.toHaveBeenCalled();

    const observedSmallerPatch = selectExactSemanticRepresentation(
      () => candidate("patch", 740_307),
      () => candidate("seed", 2_194_552),
    );
    expect(observedSmallerPatch.payload.frame).toBe("patch");
    expect(observedSmallerPatch.bytes).toHaveLength(740_307);
    expect(observedSmallerPatch.observation).toEqual({
      attemptedPatchBytes: 740_307,
      attemptedSeedBytes: 2_194_552,
      selectionStatus: "patch-preferred",
    });

    const observedSmallerSeed = selectExactSemanticRepresentation(
      () => candidate("patch", 740_307),
      () => candidate("seed", 600_000),
    );
    expect(observedSmallerSeed.payload.frame).toBe("seed");
    expect(observedSmallerSeed.bytes).toHaveLength(600_000);
    expect(observedSmallerSeed.observation?.selectionStatus).toBe("seed-preferred");

    const observedTie = selectExactSemanticRepresentation(
      () => candidate("patch", 740_307),
      () => candidate("seed", 740_307),
    );
    expect(observedTie.payload.frame).toBe("patch");
    expect(observedTie.observation?.selectionStatus).toBe("patch-preferred");
    const unobservedSmallerPatch = candidate("patch", 740_307);
    expect(
      selectExactSemanticRepresentation(
        () => unobservedSmallerPatch,
        () => candidate("seed", 2_194_552),
        false,
      ),
    ).toBe(unobservedSmallerPatch);

    const validLargePatch = selectExactSemanticRepresentation(
      () => candidate("patch", 512 * 1024 + 1),
      tooLarge,
    );
    expect(validLargePatch.payload.frame).toBe("patch");
    expect(validLargePatch.bytes).toHaveLength(512 * 1024 + 1);
    expect(validLargePatch.observation).toEqual({
      attemptedPatchBytes: 512 * 1024 + 1,
      attemptedSeedBytes: 16 * 1024 * 1024 + 1,
      selectionStatus: "patch-fallback",
    });

    const validSeed = selectExactSemanticRepresentation(tooLarge, () =>
      candidate("seed", 16 * 1024 * 1024),
    );
    expect(validSeed.payload.frame).toBe("seed");
    expect(validSeed.bytes).toHaveLength(16 * 1024 * 1024);
    expect(validSeed.observation).toEqual({
      attemptedPatchBytes: 16 * 1024 * 1024 + 1,
      attemptedSeedBytes: 16 * 1024 * 1024,
      selectionStatus: "seed-preferred",
    });
    const unobservedPatch = candidate("patch", 512 * 1024 + 1);
    expect(selectExactSemanticRepresentation(() => unobservedPatch, tooLarge, false)).toBe(
      unobservedPatch,
    );
    const directSeed = candidate("seed", 321);
    expect(selectExactSemanticRepresentation(() => directSeed, seed).observation).toEqual({
      attemptedPatchBytes: null,
      attemptedSeedBytes: 321,
      selectionStatus: "direct-seed",
    });
    const directTombstone = candidate("tombstone", 123);
    expect(selectExactSemanticRepresentation(() => directTombstone, seed).observation).toEqual({
      attemptedPatchBytes: null,
      attemptedSeedBytes: null,
      selectionStatus: "direct-tombstone",
    });

    expect(() => selectExactSemanticRepresentation(tooLarge, tooLarge)).toThrow(
      TerminalDeliveryStateTooLargeError,
    );
    expect(() =>
      selectExactSemanticRepresentation(
        () => {
          throw new Error("patch encoding failed");
        },
        () => candidate("seed", 1),
      ),
    ).toThrow("patch encoding failed");
    expect(() =>
      selectExactSemanticRepresentation(
        () => candidate("patch", 512 * 1024 + 1),
        () => {
          throw new Error("seed encoding failed");
        },
      ),
    ).toThrow("seed encoding failed");
  });

  it("keeps alternate-screen full-grid updates as compact patches without resending normal history", async () => {
    const owner = new FakeOwner();
    const clock = cooperativeScheduler();
    // Encoding correctness must not depend on coverage instrumentation consuming
    // the cooperative wall-clock budget; yield behavior has separate tests.
    clock.scheduler.nowMs = () => 0;
    const hub = new SessionRuntimeTerminalDeliveryHub(generation, "workspace", () => owner, clock);
    const messages: TerminalDeliveryServerMessage[] = [];
    const delivered = (revision: number) => {
      const envelope = messages.find(
        (m): m is TerminalDeliveryEnvelope =>
          m.type === "terminal.delivery" && m.canonicalRevision === revision,
      );
      return (
        !!envelope &&
        messages.filter(
          (m) => m.type === "terminal.delivery.chunk" && m.transactionId === envelope.transactionId,
        ).length === envelope.chunkCount
      );
    };
    const connection = await hub.open(
      "alternate-history",
      "pane-a",
      { protocolVersions: [1], encodings: ["semantic-compact-v1"], richPlacements: false },
      (message) => messages.push(message),
    );
    try {
      const blank = blankTerminalReplicaSnapshot(250, 70);
      let snapshot: TerminalReplicaSnapshot = {
        ...blank,
        modes: { ...blank.modes, alternateScreen: true },
        history: Array.from({ length: 1000 }, () => blank.grid[0]!),
      };
      owner.emit({
        type: "terminal.seed",
        workspaceName: "workspace",
        semanticPaneId: "pane-a",
        generation,
        incarnation: `${generation}:0`,
        revision: 0,
        cols: 250,
        rows: 70,
        stateHash: hashTerminalReplicaSnapshot(snapshot),
        hashAlgorithm: "fnv1a64-v1",
        snapshot,
      });
      await clock.until(() => delivered(0));
      connection.ack(
        ack(messages.findLast((m) => m.type === "terminal.delivery") as TerminalDeliveryEnvelope),
      );
      for (let revision = 1; revision <= 3; revision++) {
        const grid = Array.from({ length: 70 }, (_, y) => ({
          wrapped: false,
          cells: Array.from({ length: 250 }, (_, x) => ({
            ...blank.grid[0]!.cells[0]!,
            grapheme: String.fromCharCode(65 + ((x + y + revision) % 26)),
            foreground: { kind: "rgb" as const, value: 0xabcdef },
            background: { kind: "rgb" as const, value: 0x123456 },
          })),
        }));
        snapshot = { ...snapshot, grid };
        owner.emit({
          type: "terminal.patch",
          workspaceName: "workspace",
          semanticPaneId: "pane-a",
          generation,
          incarnation: `${generation}:0`,
          baseRevision: revision - 1,
          revision,
          cols: 250,
          rows: 70,
          stateHash: hashTerminalReplicaSnapshot(snapshot),
          hashAlgorithm: "fnv1a64-v1",
          patch: { rows: grid.map((row, index) => ({ index, row })) },
        });
        await clock.until(() => delivered(revision));
        const envelope = messages.findLast(
          (m) => m.type === "terminal.delivery",
        ) as TerminalDeliveryEnvelope;
        expect(envelope.frame).toBe("patch");
        expect(envelope.canonicalStateHash).toBe(hashTerminalReplicaSnapshot(snapshot));
        const decoded = decodeCompactSemanticTerminalUpdate(assembledBytes(envelope, messages));
        expect(decoded.frame).toBe("patch");
        if (decoded.frame !== "patch") throw new Error("expected patch");
        expect(decoded.patch.history).toBeUndefined();
        expect(decoded.patch.rows).toHaveLength(70);
        connection.ack(ack(envelope));
      }
      expect(hub.metrics()).toMatchObject({ inFlight: 0, queueDepth: 0, reseeds: 1 });
      expect(messages.filter((m) => m.type === "terminal.delivery").map((m) => m.frame)).toEqual([
        "seed",
        "patch",
        "patch",
        "patch",
      ]);
    } finally {
      await connection.close();
      await hub.close();
    }
  });

  it("selects the smaller exact over-threshold representation through the real hub", async () => {
    const runCase = async (
      baseRevision: number,
      patchShape: "patch-smaller" | "seed-smaller" | "tie",
      expectedFrame: "patch" | "seed",
    ) => {
      const owner = new FakeOwner();
      const spans: SessionRuntimeStageSpan[] = [];
      const hub = new SessionRuntimeTerminalDeliveryHub(generation, "workspace", () => owner, {
        observability: createSessionRuntimeObservability({ onSpan: (span) => spans.push(span) }),
      });
      const messages: TerminalDeliveryServerMessage[] = [];
      const connection = await hub.open(
        `size-${patchShape}`,
        "pane-a",
        { protocolVersions: [1], encodings: ["semantic-v1"], richPlacements: false },
        (message) => messages.push(message),
      );
      const blank = blankTerminalReplicaSnapshot(2, 1);
      const initialSnapshot = {
        ...blank,
        history: Array.from({ length: 3_000 }, () => blank.grid[0]!),
      };
      owner.emit({
        type: "terminal.seed",
        workspaceName: "workspace",
        semanticPaneId: "pane-a",
        generation,
        incarnation: `${generation}:0`,
        revision: baseRevision,
        cols: 2,
        rows: 1,
        stateHash: hashTerminalReplicaSnapshot(initialSnapshot),
        hashAlgorithm: "fnv1a64-v1",
        snapshot: initialSnapshot,
      });
      await settle();
      const initialEnvelope = messages.findLast(
        (message) => message.type === "terminal.delivery",
      ) as TerminalDeliveryEnvelope;
      connection.ack(ack(initialEnvelope));
      const targetSnapshot = {
        ...initialSnapshot,
        cursor: { ...initialSnapshot.cursor, x: 1 },
      };
      const commonPatch = {
        rows: [] as { index: number; row: TerminalReplicaSnapshot["grid"][number] }[],
        history: targetSnapshot.history,
        cursor: targetSnapshot.cursor,
      };
      const richPatch = {
        ...commonPatch,
        dimensions: { cols: 2, rows: 1 },
        rows: targetSnapshot.grid.map((row, index) => ({ index, row })),
        modes: targetSnapshot.modes,
        placements: targetSnapshot.placements,
        bootstrap: targetSnapshot.bootstrap,
      };
      const tiePatch = {
        ...commonPatch,
        rows: targetSnapshot.grid.map((row, index) => ({ index, row })),
        modes: targetSnapshot.modes,
        bootstrap: targetSnapshot.bootstrap,
      };
      owner.emit({
        type: "terminal.patch",
        workspaceName: "workspace",
        semanticPaneId: "pane-a",
        generation,
        incarnation: `${generation}:0`,
        baseRevision,
        revision: baseRevision + 1,
        cols: 2,
        rows: 1,
        stateHash: hashTerminalReplicaSnapshot(targetSnapshot),
        hashAlgorithm: "fnv1a64-v1",
        patch:
          patchShape === "seed-smaller" ? richPatch : patchShape === "tie" ? tiePatch : commonPatch,
      });
      await settle();
      const envelope = messages.findLast(
        (message) => message.type === "terminal.delivery",
      ) as TerminalDeliveryEnvelope;
      expect(envelope.frame).toBe(expectedFrame);
      expect(envelope.representationBytes).toBeGreaterThan(512 * 1024);
      const observation = spans.findLast(
        (span) =>
          span.operation === "terminal-delivery-encode-enqueue" &&
          span.terminalDelivery?.canonicalRevision === baseRevision + 1,
      )?.terminalDelivery;
      expect(observation?.attemptedPatchBytes).toBeGreaterThan(512 * 1024);
      expect(observation?.attemptedSeedBytes).toBeGreaterThan(512 * 1024);
      if (patchShape === "tie")
        expect(observation?.attemptedPatchBytes).toBe(observation?.attemptedSeedBytes);
      else if (expectedFrame === "patch")
        expect(observation?.attemptedPatchBytes).toBeLessThan(observation?.attemptedSeedBytes ?? 0);
      else
        expect(observation?.attemptedSeedBytes).toBeLessThan(observation?.attemptedPatchBytes ?? 0);
      connection.ack(ack(envelope));
      expect(hub.metrics()).toMatchObject({
        inFlight: 0,
        queueDepth: 0,
        reseeds: expectedFrame === "seed" ? 2 : 1,
      });
      await connection.close();
      await hub.close();
    };
    await runCase(0, "patch-smaller", "patch");
    await runCase(0, "seed-smaller", "seed");
    await runCase(10, "tie", "patch");
  });

  it("closes a source that resolves after reset and allows a clean retry", async () => {
    let resolveLate!: (source: {
      generation: string;
      semanticPaneId: string;
      close: () => Promise<void>;
    }) => void;
    const lateClose = vi.fn(async () => undefined);
    const lateOwner: TerminalDeliverySourceOwner = {
      subscribeSource: vi.fn(
        () =>
          new Promise((resolve) => {
            resolveLate = resolve;
          }),
      ),
    };
    const retryOwner = new FakeOwner();
    const owners: TerminalDeliverySourceOwner[] = [lateOwner, retryOwner];
    const hub = new SessionRuntimeTerminalDeliveryHub(
      generation,
      "workspace",
      () => owners.shift()!,
    );
    const offer = {
      protocolVersions: [1],
      encodings: ["semantic-v1"],
      richPlacements: false,
    } as const;
    const opening = hub.open("client", "pane-a", offer, () => undefined);
    await Promise.resolve();
    await hub.resetForSessionRestart();
    resolveLate({ generation, semanticPaneId: "pane-a", close: lateClose });

    await expect(opening).rejects.toThrow("retired during startup");
    expect(lateClose).toHaveBeenCalledOnce();
    const retry = await hub.open("client", "pane-a", offer, () => undefined);
    expect(retryOwner.subscriptions).toBe(1);
    await retry.close();
    await hub.close();
  });

  it("closes a source that resolves after hub shutdown", async () => {
    let resolveLate!: (source: {
      generation: string;
      semanticPaneId: string;
      close: () => Promise<void>;
    }) => void;
    const lateClose = vi.fn(async () => undefined);
    const owner: TerminalDeliverySourceOwner = {
      subscribeSource: vi.fn(
        () =>
          new Promise((resolve) => {
            resolveLate = resolve;
          }),
      ),
    };
    const hub = new SessionRuntimeTerminalDeliveryHub(generation, "workspace", () => owner);
    const opening = hub.open(
      "client",
      "pane-a",
      { protocolVersions: [1], encodings: ["semantic-v1"], richPlacements: false },
      () => undefined,
    );
    await Promise.resolve();
    await hub.close();
    resolveLate({ generation, semanticPaneId: "pane-a", close: lateClose });

    await expect(opening).rejects.toThrow("retired during startup");
    expect(lateClose).toHaveBeenCalledOnce();
  });

  it("counts a detached source close until its asynchronous rejection settles", async () => {
    const owner = new FakeOwner();
    let rejectClose!: (error: Error) => void;
    const deferred = new Promise<void>((_resolve, reject) => {
      rejectClose = reject;
    });
    owner.subscribeSource = async (...args) => {
      const source = await FakeOwner.prototype.subscribeSource.apply(owner, args);
      return { ...source, close: () => deferred };
    };
    const hub = new SessionRuntimeTerminalDeliveryHub(generation, "workspace", () => owner);
    try {
      await hub.open(
        "reader",
        "pane-a",
        {
          protocolVersions: [1],
          encodings: ["semantic-v1"],
          richPlacements: false,
        },
        () => {},
      );
      owner.emit(seed());
      await settle();
      owner.emit(tombstone(1));
      await settle();
      expect(hub.metrics()).toMatchObject({
        sourceSubscriptions: 0,
        pendingSourceCloses: 1,
        sourceCloseFailures: 0,
      });
      // close() retains its existing non-waiting behavior for the detached source.
      await hub.close();
      expect(hub.metrics().pendingSourceCloses).toBe(1);
      rejectClose(new Error("deferred source close failure"));
      await settle();
      expect(hub.metrics()).toMatchObject({
        sourceSubscriptions: 0,
        pendingSourceCloses: 0,
        sourceCloseFailures: 1,
      });
    } finally {
      rejectClose(new Error("test cleanup"));
      await hub.close();
    }
  });

  it.each(["last-client", "hub"] as const)(
    "retains failed source-close evidence after %s removal",
    async (path) => {
      const owner = new FakeOwner();
      owner.subscribeSource = async (...args) => {
        const source = await FakeOwner.prototype.subscribeSource.apply(owner, args);
        return {
          ...source,
          close: async () => {
            throw new Error("injected source close failure");
          },
        };
      };
      const hub = new SessionRuntimeTerminalDeliveryHub(generation, "workspace", () => owner);
      try {
        const connection = await hub.open(
          "reader",
          "pane-a",
          {
            protocolVersions: [1],
            encodings: ["semantic-v1"],
            richPlacements: false,
          },
          () => {},
        );
        if (path === "last-client") await connection.close();
        else await hub.close();
        expect(hub.metrics()).toMatchObject({ sourceSubscriptions: 0, sourceCloseFailures: 1 });
      } finally {
        await hub.close();
      }
    },
  );

  it("reserves concurrent opens before awaiting pane startup so capacity cannot oversubscribe", async () => {
    let release!: () => void;
    const startGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const owner = new FakeOwner();
    owner.subscribeSource = async (...args) => {
      await startGate;
      return FakeOwner.prototype.subscribeSource.apply(owner, args);
    };
    const hub = new SessionRuntimeTerminalDeliveryHub(generation, "workspace", () => owner);
    const offer = {
      protocolVersions: [1],
      encodings: ["semantic-v1"],
      richPlacements: false,
    } as const;
    const admitted = Array.from({ length: 64 }, (_, index) =>
      hub.open(`client-${index}`, "pane-a", offer, () => undefined),
    );

    await expect(hub.open("client-64", "pane-a", offer, () => undefined)).rejects.toThrow(
      "Terminal delivery client limit reached",
    );
    expect(hub.metrics()).toMatchObject({
      sourceSubscriptions: 0,
      pendingSourceSubscriptions: 1,
      pendingClients: 64,
    });
    release();
    const connections = await Promise.all(admitted);
    expect(hub.metrics()).toMatchObject({
      clients: 64,
      connections: 64,
      sourceSubscriptions: 1,
      pendingSourceSubscriptions: 0,
      pendingClients: 0,
    });
    expect(owner.subscriptions).toBe(1);
    await Promise.all(connections.slice(1).map((connection) => connection.close()));
    expect(hub.metrics().sourceSubscriptions).toBe(1);
    expect(owner.closes).toBe(0);
    await connections[0]!.close();
    expect(hub.metrics()).toMatchObject({
      connections: 0,
      sourceSubscriptions: 0,
      pendingSourceSubscriptions: 0,
      pendingClients: 0,
    });
    expect(owner.closes).toBe(1);
    await hub.close();
  });

  it("rejects incompatible protocol offers before allocating pane state", async () => {
    const owner = new FakeOwner();
    const hub = new SessionRuntimeTerminalDeliveryHub(generation, "workspace", () => owner);
    const messages: TerminalDeliveryServerMessage[] = [];
    const connection = await hub.open(
      "old-client",
      "pane-a",
      { protocolVersions: [2], encodings: ["semantic-v1"], richPlacements: false },
      (message) => messages.push(message),
    );
    expect(connection.negotiation).toEqual({
      accepted: false,
      reason: "protocol-version-mismatch",
    });
    expect(owner.subscriptions).toBe(0);
    expect(messages).toHaveLength(0);
    await hub.close();
  });

  it("fans one canonical seed to eight isolated clients with one in-flight each", async () => {
    const owner = new FakeOwner();
    const hub = new SessionRuntimeTerminalDeliveryHub(generation, "workspace", () => owner);
    const messages: TerminalDeliveryServerMessage[][] = Array.from({ length: 8 }, () => []);
    const connections = await Promise.all(
      messages.map((sink, index) =>
        hub.open(
          `client-${index}`,
          "pane-a",
          { protocolVersions: [1], encodings: ["semantic-v1"], richPlacements: false },
          (message) => sink.push(message),
        ),
      ),
    );
    owner.emit(seed());
    await settle();
    expect(messages.every((sink) => sink[0]?.type === "terminal.delivery")).toBe(true);
    expect(hub.metrics().inFlight).toBe(8);
    expect(hub.convergenceSnapshot().clients).toHaveLength(8);
    for (let index = 0; index < connections.length; index += 1)
      connections[index]!.ack(ack(messages[index]![0] as TerminalDeliveryEnvelope));
    expect(hub.metrics().inFlight).toBe(0);
    await hub.close();
  });

  it.each([2, 4, 8])(
    "converges %i mixed semantic, ANSI diff and raw consumers on one canonical tuple",
    async (count) => {
      const owner = new FakeOwner();
      const hub = new SessionRuntimeTerminalDeliveryHub(generation, "workspace", () => owner);
      const encodings = ["semantic-v1", "ansi-diff-v1", "ansi-raw-v1"] as const;
      const sinks = Array.from({ length: count }, () => [] as TerminalDeliveryServerMessage[]);
      const connections = await Promise.all(
        sinks.map((sink, index) =>
          hub.open(
            `mixed-${index}`,
            "pane-a",
            {
              protocolVersions: [1],
              encodings: [encodings[index % encodings.length]!],
              richPlacements: false,
            },
            (message) => sink.push(message),
          ),
        ),
      );
      for (let index = 0; index < count; index += 1) {
        const result = connections[index]!.negotiation;
        expect(result.accepted && result.negotiated.encoding).toBe(
          encodings[index % encodings.length],
        );
      }
      owner.emit(seed());
      await settle();
      for (let index = 0; index < count; index += 1)
        connections[index]!.ack(ack(sinks[index]![0] as TerminalDeliveryEnvelope));
      owner.raw?.({
        baseRevision: 0,
        revision: 1,
        bytes: new TextEncoder().encode("\u001b[2G"),
        contiguous: true,
      });
      owner.emit(patch(1, 1));
      await settle();
      const envelopes = sinks.map(
        (sink) =>
          sink.findLast(
            (message) => message.type === "terminal.delivery",
          ) as TerminalDeliveryEnvelope,
      );
      expect(
        new Set(
          envelopes.map(
            (envelope) => `${envelope.canonicalRevision}:${envelope.canonicalStateHash}`,
          ),
        ).size,
      ).toBe(1);
      expect(envelopes[0]!.canonicalRevision).toBe(1);
      for (let index = 0; index < count; index += 1) {
        const encoding = encodings[index % encodings.length];
        expect(envelopes[index]!.canonicalEquivalent).toBe(encoding === "semantic-v1");
        if (encoding === "ansi-raw-v1") expect(envelopes[index]!.frame).toBe("patch");
      }
      for (let index = 0; index < count; index += 1)
        connections[index]!.ack(ack(envelopes[index]!));
      expect(hub.metrics().inFlight).toBe(0);
      const convergence = hub.convergenceSnapshot();
      expect(convergence.panes).toEqual([
        expect.objectContaining({
          semanticPaneId: "pane-a",
          incarnation: `${generation}:0`,
          revision: 1,
          stateHash: envelopes[0]!.canonicalStateHash,
        }),
      ]);
      expect(
        new Set(
          convergence.clients.map((client) => `${client.baselineRevision}:${client.baselineHash}`),
        ).size,
      ).toBe(1);
      expect(convergence.clients.every((client) => client.queueDepth === 0)).toBe(true);
      await hub.close();
    },
  );

  it.each(["semantic-v1", "semantic-compact-v1"] as const)(
    "lets %s fast clients advance while a stalled sink retains only one flight and latest pointer",
    async (encoding) => {
      const owner = new FakeOwner();
      const hub = new SessionRuntimeTerminalDeliveryHub(generation, "workspace", () => owner);
      const slowMessages: TerminalDeliveryServerMessage[] = [];
      const fastMessages: TerminalDeliveryServerMessage[] = [];
      let releaseSlow!: () => void;
      const blocked = new Promise<void>((resolve) => {
        releaseSlow = resolve;
      });
      const slow = await hub.open(
        "slow",
        "pane-a",
        { protocolVersions: [1], encodings: [encoding], richPlacements: false },
        (message) => {
          slowMessages.push(message);
          return blocked;
        },
      );
      const fast = await hub.open(
        "fast",
        "pane-a",
        { protocolVersions: [1], encodings: [encoding], richPlacements: false },
        (message) => fastMessages.push(message),
      );
      owner.emit(seed());
      await settle();
      fast.ack(ack(fastMessages[0] as TerminalDeliveryEnvelope));
      for (let revision = 1; revision <= 20; revision += 1)
        owner.emit(patch(revision, revision % 2));
      await settle();
      const latest = fastMessages.findLast(
        (message) => message.type === "terminal.delivery",
      ) as TerminalDeliveryEnvelope;
      expect(latest.canonicalRevision).toBe(20);
      expect(latest.encoding).toBe(encoding);
      fast.ack(ack(latest));
      expect(hub.metrics()).toMatchObject({ clients: 2, inFlight: 1, latestPointers: 1 });
      expect(hub.metrics().maxQueueDepth).toBeLessThanOrEqual(2);
      expect(hub.convergenceSnapshot().clients).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ clientId: "slow", inFlightRevision: 0, latestRevision: 20 }),
          expect.objectContaining({ clientId: "fast", baselineRevision: 20 }),
        ]),
      );
      expect(slowMessages.filter((message) => message.type === "terminal.delivery")).toHaveLength(
        1,
      );
      releaseSlow();
      await settle();
      slow.ack(ack(slowMessages[0] as TerminalDeliveryEnvelope));
      await settle();
      const resumed = slowMessages.findLast(
        (message) => message.type === "terminal.delivery",
      ) as TerminalDeliveryEnvelope;
      expect(resumed.canonicalRevision).toBe(20);
      expect(resumed.frame).toBe("patch");
      expect(resumed.encoding).toBe(encoding);
      expect(resumed.canonicalStateHash).toBe(latest.canonicalStateHash);
      slow.ack(ack(resumed));
      await Promise.all([slow.close(), fast.close()]);
      await hub.close();
    },
  );

  it("reports a stalled sink retirement while a healthy sibling keeps advancing", async () => {
    const owner = new FakeOwner();
    const timers = new Set<() => void>();
    const hub = new SessionRuntimeTerminalDeliveryHub(generation, "workspace", () => owner, {
      scheduler: {
        nowMs: () => 0,
        createId: () => crypto.randomUUID(),
        microtask: queueMicrotask,
        timer: (callback) => {
          timers.add(callback);
          return {
            cancel: () => {
              timers.delete(callback);
            },
          };
        },
      },
    });
    const slowMessages: TerminalDeliveryServerMessage[] = [];
    const fastMessages: TerminalDeliveryServerMessage[] = [];
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const offer = {
      protocolVersions: [1] as const,
      encodings: ["semantic-v1"] as const,
      richPlacements: false,
    };
    const slow = await hub.open("slow-timeout", "pane-a", offer, (message) => {
      slowMessages.push(message);
      return blocked;
    });
    const fast = await hub.open("fast", "pane-a", offer, (message) => {
      fastMessages.push(message);
    });
    let retirement: string | undefined;
    void slow.closed?.then((reason) => {
      retirement = reason;
    });
    owner.emit(seed());
    await settle();
    fast.ack(ack(fastMessages[0] as TerminalDeliveryEnvelope));
    await settle();
    expect(timers.size).toBe(1);
    for (const callback of [...timers]) callback();
    await settle();
    expect(retirement).toBe("sink-failed");
    expect(hub.metrics().clients).toBe(1);
    expect(owner.closes).toBe(0);
    release();
    slow.ack(ack(slowMessages[0] as TerminalDeliveryEnvelope));
    owner.emit(patch(1, 1));
    await settle();
    expect(slowMessages).toHaveLength(1);
    const advanced = fastMessages.findLast(
      (message) => message.type === "terminal.delivery",
    ) as TerminalDeliveryEnvelope;
    expect(advanced.canonicalRevision).toBe(1);
    fast.ack(ack(advanced));
    const reconnectMessages: TerminalDeliveryServerMessage[] = [];
    const reconnect = await hub.open("slow-timeout", "pane-a", offer, (message) => {
      reconnectMessages.push(message);
    });
    await settle();
    expect(owner.subscriptions).toBe(1);
    expect(reconnectMessages[0]).toMatchObject({ frame: "seed", canonicalRevision: 1 });
    await reconnect.close();
    await fast.close();
    await hub.close();
  });

  it("preempts a blocked representation with source close and tolerates its racing ACK", async () => {
    const owner = new FakeOwner();
    const hub = new SessionRuntimeTerminalDeliveryHub(generation, "workspace", () => owner);
    const messages: TerminalDeliveryServerMessage[] = [];
    let releaseRepresentation!: () => void;
    const blockedRepresentation = new Promise<void>((resolve) => {
      releaseRepresentation = resolve;
    });
    const connection = await hub.open(
      "slow",
      "pane-a",
      { protocolVersions: [1], encodings: ["semantic-v1"], richPlacements: false },
      (message) => {
        messages.push(message);
        return message.type === "terminal.delivery" ? blockedRepresentation : undefined;
      },
    );
    owner.emit(seed());
    await settle();
    const displaced = messages[0] as TerminalDeliveryEnvelope;

    owner.emit(tombstone(1));
    await settle();
    expect(messages.at(-1)).toMatchObject({
      type: "terminal.delivery.fault",
      reason: "source-closed",
    });

    // The renderer may have applied the representation immediately before it
    // observed close. That authenticated ACK belongs to the displaced flight,
    // and must not transform honest lifecycle racing into protocol failure.
    connection.ack(ack(displaced));
    expect(
      messages.filter(
        (message) =>
          message.type === "terminal.delivery.fault" && message.reason === "protocol-violation",
      ),
    ).toHaveLength(0);
    releaseRepresentation();
    await settle();
    await connection.close();
    await hub.close();
  });

  it("accepts only an exact duplicate ACK and faults mutated replays", async () => {
    const owner = new FakeOwner();
    const hub = new SessionRuntimeTerminalDeliveryHub(generation, "workspace", () => owner);
    const messages: TerminalDeliveryServerMessage[] = [];
    const connection = await hub.open(
      "client",
      "pane-a",
      { protocolVersions: [1], encodings: ["semantic-v1"], richPlacements: false },
      (message) => messages.push(message),
    );
    owner.emit(seed());
    await settle();
    const accepted = ack(messages[0] as TerminalDeliveryEnvelope);
    connection.ack(accepted);
    connection.ack(accepted);
    expect(messages.some((message) => message.type === "terminal.delivery.fault")).toBe(false);
    connection.ack({ ...accepted, canonicalStateHash: "0000000000000000" });
    await settle();
    expect(messages.at(-1)?.type).toBe("terminal.delivery.fault");
    await connection.close();
    await hub.close();
  });

  it("rejects an ACK sent before any representation chunk reaches the sink", async () => {
    const owner = new FakeOwner();
    const hub = new SessionRuntimeTerminalDeliveryHub(generation, "workspace", () => owner);
    const messages: TerminalDeliveryServerMessage[] = [];
    let connection!: Awaited<ReturnType<typeof hub.open>>;
    connection = await hub.open(
      "eager-client",
      "pane-a",
      { protocolVersions: [1], encodings: ["semantic-v1"], richPlacements: false },
      (message) => {
        messages.push(message);
        if (message.type === "terminal.delivery") connection.ack(ack(message));
      },
    );
    owner.emit(seed());
    await settle();
    expect(messages.map((message) => message.type)).toEqual([
      "terminal.delivery",
      "terminal.delivery.fault",
    ]);
    await connection.close();
    await hub.close();
  });

  it("drops queued canonical work on restart and delivers the terminal fault first", async () => {
    const owner = new FakeOwner();
    const hub = new SessionRuntimeTerminalDeliveryHub(generation, "workspace", () => owner);
    const messages: TerminalDeliveryServerMessage[] = [];
    await hub.open(
      "client",
      "pane-a",
      { protocolVersions: [1], encodings: ["semantic-v1"], richPlacements: false },
      (message) => messages.push(message),
    );
    owner.emit(seed());
    await hub.resetForSessionRestart();
    await settle();
    expect(messages.map((message) => message.type)).toEqual(["terminal.delivery.fault"]);
    expect(owner.closes).toBe(1);
    await hub.close();
  });

  it("rebinds a reopened semantic pane without a frozen client retaining the dead owner", async () => {
    const owners = [new FakeOwner(), new FakeOwner()];
    let ownerIndex = 0;
    const hub = new SessionRuntimeTerminalDeliveryHub(
      generation,
      "workspace",
      () => owners[ownerIndex++]!,
    );
    const live: TerminalDeliveryServerMessage[] = [];
    const frozen: TerminalDeliveryServerMessage[] = [];
    const liveConnection = await hub.open(
      "live",
      "pane-a",
      { protocolVersions: [1], encodings: ["semantic-v1"], richPlacements: false },
      (message) => live.push(message),
    );
    const frozenConnection = await hub.open(
      "frozen",
      "pane-a",
      { protocolVersions: [1], encodings: ["semantic-v1"], richPlacements: false },
      (message) => frozen.push(message),
    );
    owners[0]!.emit(seed());
    await settle();
    liveConnection.ack(ack(live[0] as TerminalDeliveryEnvelope));
    frozenConnection.ack(ack(frozen[0] as TerminalDeliveryEnvelope));
    frozenConnection.setVisibility("frozen");
    owners[0]!.emit(tombstone(1));
    await settle();
    expect(live.findLast((message) => message.type === "terminal.delivery")).toMatchObject({
      frame: "tombstone",
    });
    expect(frozen.at(-1)?.type).toBe("terminal.delivery.fault");
    const reopened: TerminalDeliveryServerMessage[] = [];
    const reopenedConnection = await hub.open(
      "reopened",
      "pane-a",
      { protocolVersions: [1], encodings: ["semantic-v1"], richPlacements: false },
      (message) => reopened.push(message),
    );
    owners[1]!.emit(seed(2, `${generation}:1`));
    await settle();
    expect(reopened[0]).toMatchObject({ type: "terminal.delivery", canonicalRevision: 2 });
    expect(owners[0]!.closes).toBeGreaterThan(0);
    await Promise.all([
      liveConnection.close(),
      frozenConnection.close(),
      reopenedConnection.close(),
    ]);
    await hub.close();
  });

  it("keeps hidden/frozen clients quiet and background clients cadence-bound", async () => {
    const owner = new FakeOwner();
    const hub = new SessionRuntimeTerminalDeliveryHub(generation, "workspace", () => owner);
    const hidden: TerminalDeliveryServerMessage[] = [];
    const background: TerminalDeliveryServerMessage[] = [];
    const hiddenConnection = await hub.open(
      "hidden",
      "pane-a",
      { protocolVersions: [1], encodings: ["semantic-v1"], richPlacements: false },
      (message) => hidden.push(message),
    );
    const backgroundConnection = await hub.open(
      "background",
      "pane-a",
      { protocolVersions: [1], encodings: ["semantic-v1"], richPlacements: false },
      (message) => background.push(message),
    );
    hiddenConnection.setVisibility("hidden");
    backgroundConnection.setVisibility("background");
    owner.emit(seed());
    await Promise.resolve();
    expect(hidden).toHaveLength(0);
    expect(background).toHaveLength(0);
    await new Promise((resolve) => setTimeout(resolve, 120));
    await settle();
    expect(background[0]?.type).toBe("terminal.delivery");
    hiddenConnection.setVisibility("visible");
    await settle();
    expect(hidden[0]?.type).toBe("terminal.delivery");
    await Promise.all([hiddenConnection.close(), backgroundConnection.close()]);
    await hub.close();
  });

  it("coalesces a frozen revision flood into one exact latest patch on thaw", async () => {
    const owner = new FakeOwner();
    const spans: SessionRuntimeStageSpan[] = [];
    const hub = new SessionRuntimeTerminalDeliveryHub(generation, "workspace", () => owner, {
      observability: createSessionRuntimeObservability({ onSpan: (span) => spans.push(span) }),
    });
    const messages: TerminalDeliveryServerMessage[] = [];
    const connection = await hub.open(
      "frozen-client",
      "pane-a",
      { protocolVersions: [1], encodings: ["semantic-v1"], richPlacements: false },
      (message) => messages.push(message),
    );
    owner.emit(seed());
    await settle();
    connection.ack(ack(messages[0] as TerminalDeliveryEnvelope));
    connection.setVisibility("frozen");
    const before = messages.filter((message) => message.type === "terminal.delivery").length;
    for (let revision = 1; revision <= 20; revision += 1) owner.emit(patch(revision, revision % 2));
    await settle();
    expect(messages.filter((message) => message.type === "terminal.delivery")).toHaveLength(before);
    connection.setVisibility("visible");
    await settle();
    const resumed = messages.findLast(
      (message) => message.type === "terminal.delivery",
    ) as TerminalDeliveryEnvelope;
    expect(resumed).toMatchObject({ frame: "patch", canonicalRevision: 20 });
    expect(
      spans.findLast(
        (span) =>
          span.operation === "terminal-delivery-encode-enqueue" &&
          span.terminalDelivery?.canonicalRevision === 20,
      )?.terminalDelivery,
    ).toMatchObject({
      representation: "patch",
      representationBytes: resumed.representationBytes,
      attemptedPatchBytes: resumed.representationBytes,
      attemptedSeedBytes: null,
      selectionStatus: "patch-preferred",
    });
    expect(hub.metrics().latestPointers).toBe(1);
    await connection.close();
    await hub.close();
  });

  it("preserves the latest controlled probe through coalesced untraced state", async () => {
    const owner = new FakeOwner();
    const hub = new SessionRuntimeTerminalDeliveryHub(generation, "workspace", () => owner);
    const messages: TerminalDeliveryServerMessage[] = [];
    const connection = await hub.open(
      "trace-client",
      "pane-a",
      { protocolVersions: [1], encodings: ["semantic-v1"], richPlacements: false },
      (message) => messages.push(message),
    );
    owner.emit(seed());
    await settle();
    connection.ack(ack(messages[0] as TerminalDeliveryEnvelope));

    const first = trace("00000000-0000-4000-8000-000000000091");
    owner.emit(patch(1, 1), first);
    owner.emit(patch(2, 0));
    await settle();
    let delivered = messages.findLast(
      (message) => message.type === "terminal.delivery",
    ) as TerminalDeliveryEnvelope;
    expect(delivered).toMatchObject({ canonicalRevision: 2, performanceTraceId: first.traceId });
    connection.ack(ack(delivered));

    const traceA = trace("00000000-0000-4000-8000-000000000092");
    const traceB = trace("00000000-0000-4000-8000-000000000093");
    owner.emit(patch(3, 1), traceA);
    owner.emit(patch(4, 0), traceB);
    await settle();
    delivered = messages.findLast(
      (message) => message.type === "terminal.delivery",
    ) as TerminalDeliveryEnvelope;
    expect(delivered).toMatchObject({ canonicalRevision: 4, performanceTraceId: traceB.traceId });
    await connection.close();
    await hub.close();
  });

  it("joins trace-null enqueue and settlement by exact delivery identity", async () => {
    const owner = new FakeOwner();
    const spans: SessionRuntimeStageSpan[] = [];
    const observability = createSessionRuntimeObservability({ onSpan: (span) => spans.push(span) });
    const hub = new SessionRuntimeTerminalDeliveryHub(generation, "workspace", () => owner, {
      observability,
    });
    const messages: TerminalDeliveryServerMessage[] = [];
    const connection = await hub.open(
      "identity-client",
      "pane-a",
      { protocolVersions: [1], encodings: ["semantic-v1"], richPlacements: false },
      (message) => messages.push(message),
      {
        clientId: "opentui:42",
        surface: "opentui",
        laneId: "lane-a",
        requestId: "00000000-0000-4000-8000-000000000010",
      },
    );
    owner.emit(seed());
    await settle();
    connection.ack(ack(messages[0] as TerminalDeliveryEnvelope));
    owner.emit(patch(1, 1));
    await settle();
    const envelope = messages.findLast(
      (message) => message.type === "terminal.delivery",
    ) as TerminalDeliveryEnvelope;
    expect(terminalDeliveryObservationOrdinal(envelope)).toBeGreaterThan(0);
    connection.ack(ack(envelope));
    const encode = spans.findLast(
      (span) =>
        span.operation === "terminal-delivery-encode-enqueue" &&
        span.terminalDelivery?.canonicalRevision === 1,
    );
    const settled = spans.findLast(
      (span) =>
        span.operation === "terminal-delivery-settled" &&
        span.terminalDelivery?.canonicalRevision === 1,
    );
    expect(encode).toMatchObject({ traceId: null, clockKind: "performance-now" });
    expect(settled).toMatchObject({ traceId: null, clockKind: "performance-now" });
    expect(encode?.terminalDelivery).toMatchObject({
      workspaceName: "workspace",
      semanticPaneId: "pane-a",
      canonicalGeneration: generation,
      canonicalIncarnation: `${generation}:0`,
      canonicalRevision: 1,
      canonicalStateHash: envelope.canonicalStateHash,
      transactionId: envelope.transactionId,
      representation: "patch",
      selectionStatus: "patch-preferred",
      deliveryClientId: "opentui:42",
      deliverySurface: "opentui",
      deliveryLaneId: "lane-a",
      deliveryRequestId: "00000000-0000-4000-8000-000000000010",
      deliveryNonce: envelope.deliveryNonce,
    });
    expect(settled?.terminalDelivery).toMatchObject({
      workspaceName: "workspace",
      semanticPaneId: "pane-a",
      canonicalGeneration: generation,
      canonicalIncarnation: `${generation}:0`,
      canonicalRevision: 1,
      canonicalStateHash: envelope.canonicalStateHash,
      deliveryOrdinal: encode?.terminalDelivery?.deliveryOrdinal,
      transactionId: envelope.transactionId,
      queueDepth: 0,
      inFlight: 0,
      inFlightBytes: 0,
      deliveryClientId: "opentui:42",
      deliverySurface: "opentui",
      deliveryLaneId: "lane-a",
      deliveryRequestId: "00000000-0000-4000-8000-000000000010",
      deliveryNonce: envelope.deliveryNonce,
    });
    const readyStatus = spans.findLast(
      (span) =>
        span.operation === "terminal-delivery-subscriber-status" &&
        span.terminalDelivery?.canonicalRevision === 1,
    );
    expect(readyStatus?.terminalDelivery).toMatchObject({
      workspaceName: "workspace",
      semanticPaneId: "pane-a",
      canonicalGeneration: generation,
      canonicalIncarnation: `${generation}:0`,
      canonicalRevision: 1,
      canonicalStateHash: envelope.canonicalStateHash,
      deliveryClientId: "opentui:42",
      deliverySurface: "opentui",
      deliveryLaneId: "lane-a",
      deliveryRequestId: "00000000-0000-4000-8000-000000000010",
      deliveryPurpose: "terminal-surface",
      deliveryVisibility: "visible",
      deliveryBaselineRevision: 1,
      deliveryBaselineHash: envelope.canonicalStateHash,
      deliveryInFlightRevision: null,
      deliveryInFlightHash: null,
      deliveryLatestRevision: null,
      deliveryClientQueueDepth: 0,
    });
    expect(readyStatus?.terminalDelivery?.deliveryStatusOrdinal).toBeGreaterThan(0);
    expect(
      spans.filter((span) => span.operation === "terminal-delivery-subscriber-lifecycle"),
    ).toEqual([
      expect.objectContaining({
        terminalDelivery: expect.objectContaining({
          deliveryLifecycleEvent: "open",
          deliveryPurpose: "terminal-surface",
          deliveryLifecycleOrdinal: 1,
          deliveryClientId: "opentui:42",
          deliverySurface: "opentui",
          deliveryLaneId: "lane-a",
          deliveryRequestId: "00000000-0000-4000-8000-000000000010",
        }),
      }),
    ]);
    await connection.close();
    expect(
      spans.filter((span) => span.operation === "terminal-delivery-subscriber-lifecycle"),
    ).toEqual([
      expect.objectContaining({
        terminalDelivery: expect.objectContaining({ deliveryLifecycleEvent: "open" }),
      }),
      expect.objectContaining({
        terminalDelivery: expect.objectContaining({
          deliveryLifecycleEvent: "close",
          deliveryLifecycleOrdinal: 2,
        }),
      }),
    ]);
    await hub.close();
  });

  it("delivers and ACKs the smaller exact large representation through adjacent updates", async () => {
    const owner = new FakeOwner();
    const spans: SessionRuntimeStageSpan[] = [];
    const observability = createSessionRuntimeObservability({ onSpan: (span) => spans.push(span) });
    const hub = new SessionRuntimeTerminalDeliveryHub(generation, "workspace", () => owner, {
      observability,
    });
    const messages: TerminalDeliveryServerMessage[] = [];
    const connection = await hub.open(
      "large-client",
      "pane-a",
      { protocolVersions: [1], encodings: ["semantic-v1"], richPlacements: false },
      (message) => messages.push(message),
    );
    const initial = seed();
    if (initial.type !== "terminal.seed") throw new Error("test seed unavailable");
    owner.emit(initial);
    await settle();
    connection.ack(ack(messages[0] as TerminalDeliveryEnvelope));
    const append = (base: TerminalReplicaSnapshot, revision: number, graphemeBytes: number) => {
      const row = {
        wrapped: false,
        cells: [
          { ...base.grid[0]!.cells[0]!, grapheme: "x".repeat(graphemeBytes) },
          base.grid[0]!.cells[1]!,
        ],
      };
      const snapshot = { ...base, history: [...base.history, row] };
      return {
        snapshot,
        update: {
          type: "terminal.patch" as const,
          workspaceName: "workspace",
          semanticPaneId: "pane-a",
          generation,
          incarnation: `${generation}:0`,
          baseRevision: revision - 1,
          revision,
          cols: snapshot.cols,
          rows: snapshot.rows,
          stateHash: hashTerminalReplicaSnapshot(snapshot),
          hashAlgorithm: "fnv1a64-v1" as const,
          patch: { rows: [], historyDelta: { trim: 0, append: [row] } },
        },
      };
    };
    const first = append(initial.snapshot, 1, 14 * 1024 * 1024);
    owner.emit(first.update);
    await settle();
    const firstEnvelope = messages.findLast(
      (message) => message.type === "terminal.delivery",
    ) as TerminalDeliveryEnvelope;
    expect(firstEnvelope).toMatchObject({ frame: "patch", canonicalRevision: 1 });
    const second = append(first.snapshot, 2, 3 * 1024 * 1024);
    owner.emit(second.update);
    await settle();
    expect(messages.filter((message) => message.type === "terminal.delivery").at(-1)).toBe(
      firstEnvelope,
    );
    connection.ack(ack(firstEnvelope));
    await settle();
    const secondEnvelope = messages.findLast(
      (message) => message.type === "terminal.delivery",
    ) as TerminalDeliveryEnvelope;
    expect(secondEnvelope).toMatchObject({ frame: "patch", canonicalRevision: 2 });
    expect(secondEnvelope.representationBytes).toBeLessThanOrEqual(16 * 1024 * 1024);
    expect(messages.some((message) => message.type === "terminal.delivery.fault")).toBe(false);
    connection.ack(ack(secondEnvelope));
    expect(hub.metrics()).toMatchObject({ reseeds: 1, inFlight: 0, queueDepth: 0 });
    expect(
      spans.findLast(
        (span) =>
          span.operation === "terminal-delivery-encode-enqueue" &&
          span.terminalDelivery?.canonicalRevision === 2,
      )?.terminalDelivery,
    ).toMatchObject({
      representation: "patch",
      selectionStatus: "patch-fallback",
      canonicalStateHash: second.update.stateHash,
    });
    const impossible = append(second.snapshot, 3, 17 * 1024 * 1024);
    owner.emit(impossible.update);
    await settle();
    expect(
      messages.findLast((message) => message.type === "terminal.delivery.fault"),
    ).toMatchObject({ reason: "state-too-large" });
    expect(spans.findLast((span) => span.operation === "terminal-delivery-fault")).toMatchObject({
      terminalDelivery: {
        workspaceName: "workspace",
        semanticPaneId: "pane-a",
        faultReason: "state-too-large",
      },
    });
    await connection.close();
    await hub.close();
  }, 60_000);

  it("delivers a compact 5000-row state through the real hub, coalesces exactly, and reseeds reconnects", async ({
    onTestFinished,
  }) => {
    const owner = new FakeOwner();
    const spans: SessionRuntimeStageSpan[] = [];
    const hub = new SessionRuntimeTerminalDeliveryHub(generation, "workspace", () => owner, {
      observability: createSessionRuntimeObservability({ onSpan: (span) => spans.push(span) }),
    });
    onTestFinished(() => hub.close());
    const messages: TerminalDeliveryServerMessage[] = [];
    const connection = await hub.open(
      "compact-client",
      "pane-a",
      {
        protocolVersions: [1],
        encodings: ["semantic-compact-v1", "semantic-v1"],
        richPlacements: false,
      },
      (message) => messages.push(message),
    );
    expect(connection.negotiation).toMatchObject({
      accepted: true,
      negotiated: { encoding: "semantic-compact-v1" },
    });
    if (!connection.negotiation.accepted) throw new Error("compact negotiation rejected");
    let clientState = createTerminalDeliveryClientState(
      connection.negotiation.negotiated,
      "workspace",
      "pane-a",
    );
    const blank = blankTerminalReplicaSnapshot(132, 40);
    const historyRow = blank.grid[0]!;
    const snapshots = [{ ...blank, history: Array.from({ length: 5_000 }, () => historyRow) }];
    const canonicalUpdate = (
      revision: number,
      snapshot: TerminalReplicaSnapshot,
    ): CanonicalTerminalReplicaUpdate =>
      revision === 0
        ? {
            type: "terminal.seed",
            workspaceName: "workspace",
            semanticPaneId: "pane-a",
            generation,
            incarnation: `${generation}:0`,
            revision,
            cols: snapshot.cols,
            rows: snapshot.rows,
            stateHash: hashTerminalReplicaSnapshot(snapshot),
            hashAlgorithm: "fnv1a64-v1",
            snapshot,
          }
        : {
            type: "terminal.patch",
            workspaceName: "workspace",
            semanticPaneId: "pane-a",
            generation,
            incarnation: `${generation}:0`,
            baseRevision: revision - 1,
            revision,
            cols: snapshot.cols,
            rows: snapshot.rows,
            stateHash: hashTerminalReplicaSnapshot(snapshot),
            hashAlgorithm: "fnv1a64-v1",
            patch: { rows: [], cursor: snapshot.cursor },
          };

    // Coverage instrumentation slows compact encoding of the 5000-row seed
    // (CI measured late delivery at ~12 s, not a stall). Only the coverage job
    // sets this flag; every other run keeps the strict 10 s guard.
    const seedDeadlineMs = process.env.TMUX_IDE_TEST_COVERAGE === "1" ? 30_000 : 10_000;
    const seedStartedAt = performance.now();
    owner.emit(canonicalUpdate(0, snapshots[0]!));
    try {
      await vi.waitFor(
        () => {
          expect(
            messages.filter((message) => message.type === "terminal.delivery.fault"),
            "compact seed must not be refused",
          ).toEqual([]);
          expect(
            messages.some((message) => message.type === "terminal.delivery"),
            JSON.stringify({
              metrics: hub.metrics(),
              recentSpans: spans.slice(-8),
              messageTypes: messages.map((message) => message.type),
            }),
          ).toBe(true);
        },
        { timeout: seedDeadlineMs },
      );
    } catch (error) {
      // Keep the original deadline and failure. Observe late completion only
      // after a failure so CI distinguishes slow encoding from stalled work.
      let lateDelivery = false;
      try {
        await vi.waitFor(
          () => expect(messages.some((message) => message.type === "terminal.delivery")).toBe(true),
          { timeout: 20_000 },
        );
        lateDelivery = true;
      } catch {
        // The original assertion below remains the reported test failure.
      }
      console.error("compact seed after-deadline diagnostic", {
        elapsedMs: performance.now() - seedStartedAt,
        lateDelivery,
        metrics: hub.metrics(),
        recentSpans: spans.slice(-8),
        messageTypes: messages.map((message) => message.type),
      });
      throw error;
    }
    const first = messages.find(
      (message) => message.type === "terminal.delivery",
    ) as TerminalDeliveryEnvelope;
    expect(first).toMatchObject({
      encoding: "semantic-compact-v1",
      frame: "seed",
      canonicalRevision: 0,
    });
    expect(first.representationBytes).toBeLessThan(16 * 1024 * 1024);
    expect(
      spans.findLast(
        (span) =>
          span.operation === "terminal-delivery-encode-enqueue" &&
          span.terminalDelivery?.canonicalRevision === 0,
      )?.terminalDelivery,
    ).toMatchObject({
      selectedEncoding: "semantic-compact-v1",
      selectionStatus: "direct-seed",
      attemptedPatchBytes: null,
      attemptedCompactPatchBytes: null,
      attemptedCompactSeedBytes: first.representationBytes,
    });
    expect(
      spans.findLast(
        (span) =>
          span.operation === "terminal-delivery-encode-enqueue" &&
          span.terminalDelivery?.canonicalRevision === 0,
      )?.terminalDelivery?.attemptedLegacySeedBytes,
    ).toBeNull();
    expect(decodeCompactSemanticTerminalUpdate(assembledBytes(first, messages))).toEqual({
      frame: "seed",
      revision: 0,
      snapshot: snapshots[0],
    });
    const firstCommit = commitMessages(clientState, first, messages);
    clientState = firstCommit.state;

    for (let revision = 1; revision <= 2; revision += 1) {
      const prior = snapshots.at(-1)!;
      const next = { ...prior, cursor: { ...prior.cursor, x: revision } };
      snapshots.push(next);
      owner.emit(canonicalUpdate(revision, next));
    }
    await settle();
    connection.ack(firstCommit.ack);
    await vi.waitFor(
      () =>
        expect(messages.findLast((message) => message.type === "terminal.delivery")).toMatchObject({
          canonicalRevision: 2,
        }),
      { timeout: 10_000 },
    );
    const coalesced = messages.findLast(
      (message) => message.type === "terminal.delivery",
    ) as TerminalDeliveryEnvelope;
    expect(coalesced).toMatchObject({ frame: "patch", canonicalRevision: 2, baseRevision: 0 });
    expect(decodeCompactSemanticTerminalUpdate(assembledBytes(coalesced, messages))).toMatchObject({
      frame: "patch",
      revision: 2,
      baseRevision: 0,
    });
    const coalescedCommit = commitMessages(clientState, coalesced, messages);
    clientState = coalescedCommit.state;
    expect(clientState.canonicalSnapshot).toEqual(snapshots[2]);
    connection.ack(coalescedCommit.ack);

    const next = { ...snapshots[2]!, cursor: { ...snapshots[2]!.cursor, x: 3 } };
    snapshots.push(next);
    owner.emit(canonicalUpdate(3, next));
    await settle();
    const adjacent = messages.findLast(
      (message) => message.type === "terminal.delivery",
    ) as TerminalDeliveryEnvelope;
    expect(adjacent).toMatchObject({ frame: "patch", canonicalRevision: 3 });
    const adjacentCommit = commitMessages(clientState, adjacent, messages);
    clientState = adjacentCommit.state;
    expect(clientState.canonicalSnapshot).toEqual(snapshots[3]);
    connection.ack(adjacentCommit.ack);
    expect(hub.metrics()).toMatchObject({ inFlight: 0, queueDepth: 0 });
    expect(messages.some((message) => message.type === "terminal.delivery.fault")).toBe(false);

    const reconnectMessages: TerminalDeliveryServerMessage[] = [];
    const reconnect = await hub.open(
      "compact-reconnect",
      "pane-a",
      {
        protocolVersions: [1],
        encodings: ["semantic-compact-v1", "semantic-v1"],
        richPlacements: false,
      },
      (message) => reconnectMessages.push(message),
    );
    await vi.waitFor(
      () =>
        expect(reconnectMessages.some((message) => message.type === "terminal.delivery")).toBe(
          true,
        ),
      { timeout: 10_000 },
    );
    const reseed = reconnectMessages[0] as TerminalDeliveryEnvelope;
    expect(reseed).toMatchObject({ frame: "seed", canonicalRevision: 3 });
    expect(decodeCompactSemanticTerminalUpdate(assembledBytes(reseed, reconnectMessages))).toEqual({
      frame: "seed",
      revision: 3,
      snapshot: snapshots[3],
    });
    if (!reconnect.negotiation.accepted) throw new Error("compact reconnect negotiation rejected");
    const reconnectCommit = commitMessages(
      createTerminalDeliveryClientState(reconnect.negotiation.negotiated, "workspace", "pane-a"),
      reseed,
      reconnectMessages,
    );
    expect(reconnectCommit.state.canonicalSnapshot).toEqual(snapshots[3]);
    reconnect.ack(reconnectCommit.ack);
    await Promise.all([connection.close(), reconnect.close()]);
    await hub.close();
  }, 60_000);

  it("faults only when the compact and legacy exact seeds are both unrepresentable", async () => {
    const owner = new FakeOwner();
    const spans: SessionRuntimeStageSpan[] = [];
    const hub = new SessionRuntimeTerminalDeliveryHub(generation, "workspace", () => owner, {
      observability: createSessionRuntimeObservability({ onSpan: (span) => spans.push(span) }),
    });
    const messages: TerminalDeliveryServerMessage[] = [];
    await hub.open(
      "compact-impossible",
      "pane-a",
      {
        protocolVersions: [1],
        encodings: ["semantic-compact-v1", "semantic-v1"],
        richPlacements: false,
      },
      (message) => messages.push(message),
    );
    const blank = blankTerminalReplicaSnapshot(132, 40);
    const longA = "a".repeat(1_500);
    const longB = "b".repeat(1_500);
    const row = {
      wrapped: false,
      cells: Array.from({ length: 132 }, (_, index) => ({
        ...blank.grid[0]!.cells[0]!,
        grapheme: index % 2 === 0 ? longA : longB,
      })),
    };
    const snapshot = {
      ...blank,
      grid: Array.from({ length: 40 }, () => row),
      history: Array.from({ length: 60 }, () => row),
    };
    owner.emit({
      type: "terminal.seed",
      workspaceName: "workspace",
      semanticPaneId: "pane-a",
      generation,
      incarnation: `${generation}:0`,
      revision: 0,
      cols: snapshot.cols,
      rows: snapshot.rows,
      stateHash: hashTerminalReplicaSnapshot(snapshot),
      hashAlgorithm: "fnv1a64-v1",
      snapshot,
    });
    await vi.waitFor(
      () =>
        expect(messages.some((message) => message.type === "terminal.delivery.fault")).toBe(true),
      { timeout: 10_000 },
    );
    expect(
      messages.findLast((message) => message.type === "terminal.delivery.fault"),
    ).toMatchObject({ reason: "state-too-large" });
    const failure = spans.findLast((span) => span.operation === "terminal-delivery-fault");
    expect(failure?.terminalDelivery).toMatchObject({
      faultReason: "state-too-large",
      selectedEncoding: "semantic-compact-v1",
      selectionStatus: "direct-seed",
      attemptedLegacyPatchBytes: null,
      attemptedCompactPatchBytes: null,
    });
    expect(failure?.terminalDelivery).toMatchObject({
      attemptedLegacySeedBytes: null,
      attemptedLegacySeedAtLeastBytes: 16 * 1024 * 1024 + 1,
      attemptedLegacySeedSizeCapped: true,
    });
    expect(failure?.terminalDelivery?.attemptedCompactSeedBytes).toBeGreaterThan(16 * 1024 * 1024);
    expect(
      spans.findLast((span) => span.operation === "terminal-delivery-encode-enqueue")
        ?.terminalDelivery,
    ).toMatchObject({
      selectedEncoding: "semantic-compact-v1",
      selectionStatus: "direct-seed",
    });
    await hub.close();
  }, 60_000);

  it("falls back per envelope when compact structure rejects an exact legacy-representable seed", async () => {
    const owner = new FakeOwner();
    const spans: SessionRuntimeStageSpan[] = [];
    const hub = new SessionRuntimeTerminalDeliveryHub(generation, "workspace", () => owner, {
      observability: createSessionRuntimeObservability({ onSpan: (span) => spans.push(span) }),
    });
    const messages: TerminalDeliveryServerMessage[] = [];
    const connection = await hub.open(
      "compact-legacy-fallback",
      "pane-a",
      {
        protocolVersions: [1],
        encodings: ["semantic-compact-v1", "semantic-v1"],
        richPlacements: false,
      },
      (message) => messages.push(message),
    );
    if (!connection.negotiation.accepted) throw new Error("fallback negotiation rejected");
    expect(connection.negotiation.negotiated).toMatchObject({
      encoding: "semantic-compact-v1",
      fallbackEncoding: "semantic-v1",
    });
    const compactOnlyMessages: TerminalDeliveryServerMessage[] = [];
    const compactOnly = await hub.open(
      "compact-only",
      "pane-a",
      {
        protocolVersions: [1],
        encodings: ["semantic-compact-v1"],
        richPlacements: false,
      },
      (message) => compactOnlyMessages.push(message),
    );
    const blank = blankTerminalReplicaSnapshot(1, 1);
    const placement = {
      id: "i",
      kind: "k",
      row: 0,
      column: 0,
      columns: 1,
      rows: 1,
      contentDigest: "d",
    };
    const snapshot = {
      ...blank,
      placements: Array.from({ length: 170_000 }, () => placement),
    };
    owner.emit({
      type: "terminal.seed",
      workspaceName: "workspace",
      semanticPaneId: "pane-a",
      generation,
      incarnation: `${generation}:0`,
      revision: 0,
      cols: 1,
      rows: 1,
      stateHash: hashTerminalReplicaSnapshot(snapshot),
      hashAlgorithm: "fnv1a64-v1",
      snapshot,
    });
    await settle();
    const envelope = messages[0] as TerminalDeliveryEnvelope;
    expect(envelope).toMatchObject({ encoding: "semantic-v1", frame: "seed" });
    const committed = commitMessages(
      createTerminalDeliveryClientState(connection.negotiation.negotiated, "workspace", "pane-a"),
      envelope,
      messages,
    );
    expect(committed.state.canonicalSnapshot).toEqual(snapshot);
    connection.ack(committed.ack);
    expect(messages.some((message) => message.type === "terminal.delivery.fault")).toBe(false);
    expect(compactOnlyMessages).toContainEqual(
      expect.objectContaining({ type: "terminal.delivery.fault", reason: "state-too-large" }),
    );
    expect(
      compactOnlyMessages.some(
        (message) => message.type === "terminal.delivery" && message.encoding === "semantic-v1",
      ),
    ).toBe(false);
    await compactOnly.close();
    expect(
      spans.findLast(
        (span) =>
          span.operation === "terminal-delivery-encode-enqueue" &&
          span.terminalDelivery?.selectedEncoding === "semantic-v1",
      )?.terminalDelivery,
    ).toMatchObject({
      selectedEncoding: "semantic-v1",
      selectionStatus: "legacy-seed-fallback",
      attemptedCompactPatchBytes: null,
      attemptedLegacyPatchBytes: null,
    });
    await connection.close();
    await hub.close();
  }, 60_000);

  it("does not let a compact-only cache entry suppress a later client's negotiated fallback", async () => {
    const owner = new FakeOwner();
    const hub = new SessionRuntimeTerminalDeliveryHub(generation, "workspace", () => owner);
    const compactMessages: TerminalDeliveryServerMessage[] = [];
    const fallbackMessages: TerminalDeliveryServerMessage[] = [];
    const compact = await hub.open(
      "compact-first",
      "pane-a",
      { protocolVersions: [1], encodings: ["semantic-compact-v1"], richPlacements: false },
      (message) => compactMessages.push(message),
    );
    const fallback = await hub.open(
      "fallback-second",
      "pane-a",
      {
        protocolVersions: [1],
        encodings: ["semantic-compact-v1", "semantic-v1"],
        richPlacements: false,
      },
      (message) => fallbackMessages.push(message),
    );
    const blank = blankTerminalReplicaSnapshot(2, 1);
    const snapshot = {
      ...blank,
      grid: [
        {
          ...blank.grid[0]!,
          cells: [
            { ...blank.grid[0]!.cells[0]!, grapheme: "x".repeat(4_097) },
            blank.grid[0]!.cells[1]!,
          ],
        },
      ],
    };
    owner.emit({
      type: "terminal.seed",
      workspaceName: "workspace",
      semanticPaneId: "pane-a",
      generation,
      incarnation: `${generation}:0`,
      revision: 0,
      cols: 2,
      rows: 1,
      stateHash: hashTerminalReplicaSnapshot(snapshot),
      hashAlgorithm: "fnv1a64-v1",
      snapshot,
    });
    await settle();
    expect(compactMessages).toContainEqual(
      expect.objectContaining({ type: "terminal.delivery.fault", reason: "state-too-large" }),
    );
    expect(fallbackMessages[0]).toMatchObject({
      type: "terminal.delivery",
      encoding: "semantic-v1",
    });
    await compact.close();
    await fallback.close();
    await hub.close();
  });
});

/** Explicitly release I/O turns while observing a suspended large reduction. */
function cooperativeScheduler() {
  const timers = new Set<{ task: () => void; delay: number }>();
  return {
    scheduler: {
      nowMs: () => performance.now(),
      createId: () => crypto.randomUUID(),
      microtask: (task: () => void) => queueMicrotask(task),
      timer: (task: () => void, delay: number) => {
        const timer = { task, delay };
        timers.add(timer);
        return {
          cancel: () => {
            timers.delete(timer);
          },
        };
      },
    },
    async until(done: () => boolean) {
      for (let turn = 0; turn < 400; turn += 1) {
        if (done()) return;
        for (const timer of [...timers])
          if (timer.delay === 0) {
            timers.delete(timer);
            timer.task();
          }
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      expect(done()).toBe(true);
    },
  };
}

function largeSeed(): Extract<CanonicalTerminalReplicaUpdate, { type: "terminal.seed" }> {
  const snapshot = blankTerminalReplicaSnapshot(80, 104);
  return {
    ...seed(),
    type: "terminal.seed",
    cols: 80,
    rows: 104,
    snapshot,
    stateHash: hashTerminalReplicaSnapshot(snapshot),
  } as Extract<CanonicalTerminalReplicaUpdate, { type: "terminal.seed" }>;
}
const cooperativeOffer = {
  protocolVersions: [1],
  encodings: ["semantic-compact-v1" as const],
  richPlacements: false,
};

describe("cooperative canonical hub reduction", () => {
  it("lets another pane deliver while serializing a patch behind an unfinished seed", async () => {
    const clock = cooperativeScheduler();
    const a = new FakeOwner();
    const b = new FakeOwner();
    const hub = new SessionRuntimeTerminalDeliveryHub(
      generation,
      "workspace",
      (id) => (id === "pane-a" ? a : b),
      clock,
    );
    const messagesA: TerminalDeliveryServerMessage[] = [];
    const messagesB: TerminalDeliveryServerMessage[] = [];
    const client = await hub.open("a", "pane-a", cooperativeOffer, (m) => {
      messagesA.push(m);
    });
    await hub.open("b", "pane-b", cooperativeOffer, (m) => {
      messagesB.push(m);
    });
    const initial = largeSeed();
    a.emit(initial);
    b.emit({ ...seed(), semanticPaneId: "pane-b" });
    await settle();
    expect(messagesA).toHaveLength(0);
    expect(messagesB.some((m) => m.type === "terminal.delivery")).toBe(true);
    expect(hub.convergenceSnapshot().panes.map((p) => p.semanticPaneId)).toEqual(["pane-b"]);
    const snapshot = { ...initial.snapshot, cursor: { ...initial.snapshot.cursor, x: 1 } };
    a.emit({
      ...patch(1, 1),
      cols: 80,
      rows: 104,
      stateHash: hashTerminalReplicaSnapshot(snapshot),
      type: "terminal.patch",
      patch: { rows: [], cursor: snapshot.cursor },
    });
    await clock.until(() =>
      hub
        .convergenceSnapshot()
        .panes.some((p) => p.semanticPaneId === "pane-a" && p.revision === 1),
    );
    await clock.until(() => messagesA.some((m) => m.type === "terminal.delivery"));
    const first = messagesA.find((m) => m.type === "terminal.delivery") as TerminalDeliveryEnvelope;
    if (first.canonicalRevision === 0) client.ack(ack(first));
    await settle();
    expect(messagesA.findLast((m) => m.type === "terminal.delivery")).toMatchObject({
      canonicalRevision: 1,
      canonicalStateHash: hashTerminalReplicaSnapshot(snapshot),
    });
    await hub.close();
  });

  it("processes a queued tombstone after the seed and stops subsequent work", async () => {
    const clock = cooperativeScheduler();
    const owner = new FakeOwner();
    const hub = new SessionRuntimeTerminalDeliveryHub(generation, "workspace", () => owner, clock);
    const messages: TerminalDeliveryServerMessage[] = [];
    await hub.open("a", "pane-a", cooperativeOffer, (message) => {
      messages.push(message);
    });
    owner.emit(largeSeed());
    await settle();
    owner.emit({ ...tombstone(1), cols: 80, rows: 104 });
    owner.emit(seed(2));
    await clock.until(() => messages.some((message) => message.type === "terminal.delivery.fault"));
    expect(
      messages.findLast((message) => message.type === "terminal.delivery.fault"),
    ).toMatchObject({ reason: "source-closed" });
    expect(
      messages
        .filter((message) => message.type === "terminal.delivery")
        .every((message) => message.canonicalRevision < 2),
    ).toBe(true);
    await hub.close();
  });

  it.each(["connection", "reset", "hub"])(
    "cancels suspended work on %s retirement",
    async (mode) => {
      const clock = cooperativeScheduler();
      const owner = new FakeOwner();
      const hub = new SessionRuntimeTerminalDeliveryHub(
        generation,
        "workspace",
        () => owner,
        clock,
      );
      const messages: TerminalDeliveryServerMessage[] = [];
      const client = await hub.open("a", "pane-a", cooperativeOffer, (m) => {
        messages.push(m);
      });
      owner.emit(largeSeed());
      await settle();
      const retiredListener = owner.listener!;
      const retiredRaw = owner.raw!;
      if (mode === "connection") await client.close();
      else if (mode === "reset") await hub.resetForSessionRestart();
      else await hub.close();
      await settle();
      expect(messages.some((m) => m.type === "terminal.delivery")).toBe(false);
      expect(hub.convergenceSnapshot().panes).toHaveLength(0);
      if (mode !== "hub") {
        const fresh: TerminalDeliveryServerMessage[] = [];
        await hub.open("fresh", "pane-a", cooperativeOffer, (m) => {
          fresh.push(m);
        });
        retiredListener(seed(100), null);
        retiredRaw({
          baseRevision: 99,
          revision: 100,
          bytes: new Uint8Array([65]),
          contiguous: true,
        });
        owner.emit(seed());
        await settle();
        expect(fresh.find((m) => m.type === "terminal.delivery")).toMatchObject({
          canonicalRevision: 0,
        });
        expect(hub.metrics().rawJournalBytes).toBe(0);
      }
      await hub.close();
    },
  );

  it.each(["count", "cells", "unsafe"])(
    "bounds pending %s and permits a fresh source without disturbing another pane",
    async (kind) => {
      const clock = cooperativeScheduler();
      const a = new FakeOwner();
      const b = new FakeOwner();
      const hub = new SessionRuntimeTerminalDeliveryHub(
        generation,
        "workspace",
        (id) => (id === "pane-a" ? a : b),
        clock,
      );
      const messages: TerminalDeliveryServerMessage[] = [];
      const sibling: TerminalDeliveryServerMessage[] = [];
      await hub.open("a", "pane-a", cooperativeOffer, (m) => {
        messages.push(m);
      });
      await hub.open("b", "pane-b", cooperativeOffer, (m) => {
        sibling.push(m);
      });
      a.emit(largeSeed());
      await settle();
      if (kind === "count") for (let i = 1; i <= 129; i += 1) a.emit(patch(i, i % 2));
      else {
        const oversized = largeSeed();
        a.emit({
          ...oversized,
          snapshot: {
            ...oversized.snapshot,
            cols: kind === "unsafe" ? Number.MAX_SAFE_INTEGER : 80,
            history: kind === "cells" ? Array(13_000).fill(oversized.snapshot.grid[0]) : [],
          },
        });
      }
      // Patches no queued revision, so it cannot merge into the queued state (#993).
      if (kind === "cells") a.emit(patch(2, 1));
      b.emit({ ...seed(), semanticPaneId: "pane-b" });
      await settle();
      expect(messages.find((m) => m.type === "terminal.delivery.fault")).toMatchObject({
        reason: "state-too-large",
      });
      expect(messages.some((m) => m.type === "terminal.delivery")).toBe(false);
      expect(sibling.some((m) => m.type === "terminal.delivery")).toBe(true);
      const fresh: TerminalDeliveryServerMessage[] = [];
      await hub.open("fresh", "pane-a", cooperativeOffer, (m) => {
        fresh.push(m);
      });
      a.emit(seed());
      await settle();
      expect(fresh.find((m) => m.type === "terminal.delivery")).toMatchObject({
        canonicalRevision: 0,
      });
      expect(a.subscriptions).toBe(2);
      await hub.close();
    },
  );

  it("rejects an overflowing synchronous startup and closes its source", async () => {
    let closes = 0;
    const owner: TerminalDeliverySourceOwner = {
      async subscribeSource(listener) {
        for (let revision = 0; revision < 130; revision += 1) listener(seed(revision), null);
        return {
          generation,
          semanticPaneId: "pane-a",
          close: async () => {
            closes += 1;
          },
        };
      },
    };
    const hub = new SessionRuntimeTerminalDeliveryHub(generation, "workspace", () => owner);
    await expect(hub.open("a", "pane-a", cooperativeOffer, () => {})).rejects.toThrow(
      "retired during startup",
    );
    expect(closes).toBe(1);
    expect(hub.metrics().connections).toBe(0);
    await hub.close();
  });

  it.each(["hidden", "frozen"] as const)(
    "retains %s visibility while a seed finishes",
    async (visibility) => {
      const clock = cooperativeScheduler();
      const owner = new FakeOwner();
      const hub = new SessionRuntimeTerminalDeliveryHub(
        generation,
        "workspace",
        () => owner,
        clock,
      );
      const messages: TerminalDeliveryServerMessage[] = [];
      const client = await hub.open("a", "pane-a", cooperativeOffer, (m) => {
        messages.push(m);
      });
      owner.emit(largeSeed());
      await settle();
      client.setVisibility(visibility);
      await clock.until(() => hub.convergenceSnapshot().panes.length === 1);
      expect(messages).toHaveLength(0);
      client.setVisibility("visible");
      await clock.until(() => messages.some((message) => message.type === "terminal.delivery"));
      expect(messages.find((m) => m.type === "terminal.delivery")).toMatchObject({
        frame: "seed",
        canonicalRevision: 0,
      });
      await hub.close();
    },
  );
});

describe("cooperative compact representation ownership", () => {
  it("shares one pending encode, keeps ACK state empty, and lets one subscriber leave", async () => {
    const encode = vi.spyOn(core, "encodeCompactSemanticTerminalUpdateCooperatively");
    const clock = cooperativeScheduler();
    const owner = new FakeOwner();
    const sibling = new FakeOwner();
    const hub = new SessionRuntimeTerminalDeliveryHub(
      generation,
      "workspace",
      (id) => (id === "pane-a" ? owner : sibling),
      clock,
    );
    const a: TerminalDeliveryServerMessage[] = [];
    const b: TerminalDeliveryServerMessage[] = [];
    const other: TerminalDeliveryServerMessage[] = [];
    try {
      const first = await hub.open("a", "pane-a", cooperativeOffer, (m) => {
        a.push(m);
      });
      await hub.open("b", "pane-a", cooperativeOffer, (m) => {
        b.push(m);
      });
      await hub.open("other", "pane-b", cooperativeOffer, (m) => {
        other.push(m);
      });
      const initial = largeSeed();
      owner.emit(initial);
      await clock.until(() => encode.mock.calls.length === 1);
      expect(a).toHaveLength(0);
      expect(b).toHaveLength(0);
      expect(hub.metrics().inFlight).toBe(0);
      expect(hub.metrics().representationCacheBytes).toBe(0);
      const signal = encode.mock.calls[0]![1].signal!;
      await first.close();
      expect(signal.aborted).toBe(false);
      sibling.emit({ ...seed(), semanticPaneId: "pane-b" });
      await settle();
      expect(other.some((m) => m.type === "terminal.delivery")).toBe(true);
      expect(b).toHaveLength(0);
      await clock.until(() => b.some((m) => m.type === "terminal.delivery"));
      expect(encode).toHaveBeenCalledTimes(1);
      const envelope = b.find((m) => m.type === "terminal.delivery") as TerminalDeliveryEnvelope;
      expect(core.decodeCompactSemanticTerminalUpdate(assembledBytes(envelope, b))).toEqual({
        frame: "seed",
        revision: 0,
        snapshot: initial.snapshot,
      });
      expect(a).toHaveLength(0);
    } finally {
      await hub.close();
      encode.mockRestore();
    }
  });

  it("pins the encoding revision while a newer canonical update arrives", async () => {
    const encode = vi.spyOn(core, "encodeCompactSemanticTerminalUpdateCooperatively");
    const clock = cooperativeScheduler();
    const owner = new FakeOwner();
    const hub = new SessionRuntimeTerminalDeliveryHub(generation, "workspace", () => owner, clock);
    const messages: TerminalDeliveryServerMessage[] = [];
    try {
      const client = await hub.open("a", "pane-a", cooperativeOffer, (m) => {
        messages.push(m);
      });
      const initial = largeSeed();
      owner.emit(initial);
      await clock.until(() => encode.mock.calls.length === 1);
      const next = { ...initial.snapshot, cursor: { ...initial.snapshot.cursor, x: 1 } };
      owner.emit({
        ...patch(1, 1),
        cols: 80,
        rows: 104,
        stateHash: hashTerminalReplicaSnapshot(next),
        type: "terminal.patch",
        patch: { rows: [], cursor: next.cursor },
      });
      await settle();
      expect(hub.convergenceSnapshot().panes[0]?.revision).toBe(1);
      expect(hub.metrics().canonicalRevisions).toBe(2);
      expect(messages).toHaveLength(0);
      await clock.until(() => messages.some((m) => m.type === "terminal.delivery"));
      const initialEnvelope = messages.find(
        (m) => m.type === "terminal.delivery",
      ) as TerminalDeliveryEnvelope;
      expect(initialEnvelope.canonicalRevision).toBe(0);
      client.ack(ack(initialEnvelope));
      await settle();
      const latest = messages.findLast(
        (m) => m.type === "terminal.delivery",
      ) as TerminalDeliveryEnvelope;
      expect(latest).toMatchObject({ frame: "patch", canonicalRevision: 1, baseRevision: 0 });
      expect(encode).toHaveBeenCalledTimes(1);
      client.ack(ack(latest));
      expect(hub.metrics().canonicalRevisions).toBe(1);
    } finally {
      await hub.close();
      encode.mockRestore();
    }
  });

  it("bounds distinct pending encodes while another pane stays responsive", async () => {
    const signals: AbortSignal[] = [];
    const encode = vi
      .spyOn(core, "encodeCompactSemanticTerminalUpdateCooperatively")
      .mockImplementation(
        (_payload, options) =>
          new Promise((_resolve, reject) => {
            const signal = options.signal!;
            signals.push(signal);
            signal.addEventListener("abort", () => reject(signal.reason), { once: true });
          }),
      );
    const clock = cooperativeScheduler();
    const owner = new FakeOwner();
    const sibling = new FakeOwner();
    const hub = new SessionRuntimeTerminalDeliveryHub(
      generation,
      "workspace",
      (paneId) => (paneId === "pane-a" ? owner : sibling),
      clock,
    );
    const messages: TerminalDeliveryServerMessage[] = [];
    try {
      await hub.open("client-0", "pane-a", cooperativeOffer, () => {});
      const initial = largeSeed();
      owner.emit(initial);
      await clock.until(() => signals.length === 1);
      for (let revision = 1; revision <= 32; revision += 1) {
        const next = { ...initial.snapshot, cursor: { ...initial.snapshot.cursor, x: revision } };
        owner.emit({
          ...patch(revision, revision),
          cols: 80,
          rows: 104,
          stateHash: hashTerminalReplicaSnapshot(next),
          type: "terminal.patch",
          patch: { rows: [], cursor: next.cursor },
        });
        await settle();
        await hub.open(`client-${revision}`, "pane-a", cooperativeOffer, (m) => {
          messages.push(m);
        });
        await settle();
      }
      expect(encode).toHaveBeenCalledTimes(32);
      expect(messages).toContainEqual(expect.objectContaining({ reason: "state-too-large" }));
      expect(hub.metrics().inFlight).toBe(0);
      const other: TerminalDeliveryServerMessage[] = [];
      await hub.open("client-0", "pane-b", cooperativeOffer, (m) => {
        other.push(m);
      });
      sibling.emit({ ...seed(), semanticPaneId: "pane-b" });
      await settle();
      expect(other.some((m) => m.type === "terminal.delivery")).toBe(true);
    } finally {
      await hub.close();
      expect(signals.every((signal) => signal.aborted)).toBe(true);
      encode.mockRestore();
    }
  });

  it.each(["close", "hide", "reset", "tombstone"])(
    "cancels unfinished bytes on %s",
    async (retirement) => {
      const encode = vi.spyOn(core, "encodeCompactSemanticTerminalUpdateCooperatively");
      const clock = cooperativeScheduler();
      const owner = new FakeOwner();
      const hub = new SessionRuntimeTerminalDeliveryHub(
        generation,
        "workspace",
        () => owner,
        clock,
      );
      const messages: TerminalDeliveryServerMessage[] = [];
      try {
        const client = await hub.open("a", "pane-a", cooperativeOffer, (m) => {
          messages.push(m);
        });
        owner.emit(largeSeed());
        await clock.until(() => encode.mock.calls.length === 1);
        const signal = encode.mock.calls[0]![1].signal!;
        if (retirement === "close") await client.close();
        else if (retirement === "hide") client.setVisibility("hidden");
        else if (retirement === "reset") await hub.resetForSessionRestart();
        else {
          owner.emit({ ...tombstone(1), cols: 80, rows: 104 });
          await settle();
        }
        expect(signal.aborted).toBe(true);
        await settle();
        expect(messages.some((m) => m.type === "terminal.delivery")).toBe(false);
        expect(hub.metrics().representationCacheBytes).toBe(0);
        expect(hub.metrics().inFlight).toBe(0);
        if (retirement === "hide") {
          client.setVisibility("visible");
          await clock.until(() => messages.some((m) => m.type === "terminal.delivery"));
          expect(encode).toHaveBeenCalledTimes(2);
        }
      } finally {
        await hub.close();
        encode.mockRestore();
      }
    },
  );
});

describe("native seed backing retention", () => {
  it("roundtrips allocated erased tails independently of the used boundary", () => {
    const native = blankNative();
    const colored = {
      ...native,
      grid: [
        {
          ...native.grid[0]!,
          used: 0,
          cells: native.grid[0]!.cells.map((cell) => ({ ...cell, background: 16777233 })),
        },
      ],
    };
    const canonical = {
      ...blankTerminalReplicaSnapshot(2, 1),
      grid: [projectNativeGridRow(colored.grid[0], 2)!],
    };
    expect(rememberNativeSeedBacking(canonical, colored)).toBe(true);
    const backing = takeNativeSeedBacking(canonical)!;
    expect(backing.chargedBytes).toBe(backing.encoded.byteLength + 256);
    expect(decodeNativeGridCapture(new TextDecoder().decode(backing.encoded))).toEqual(colored);
  });

  it("enforces the aggregate charge budget and releases committed backing on close", async () => {
    // Synthetic accounting isolates hub ownership from allocation cost. The
    // producer's serialized payload bound is independently checked below.
    const take = vi.spyOn(nativeSeeds, "takeNativeSeedBacking");
    const owner = new FakeOwner();
    const hub = new SessionRuntimeTerminalDeliveryHub(generation, "workspace", () => owner);
    try {
      await hub.open("reader", "pane-a", cooperativeOffer, () => {});
      take.mockReturnValue({
        encoded: new Uint8Array([1]),
        chargedBytes: nativeSeeds.MAX_RETAINED_NATIVE_BACKING_BYTES,
      });
      owner.emit(seed());
      await settle();
      expect(hub.metrics().nativeBackingBytes).toBe(nativeSeeds.MAX_RETAINED_NATIVE_BACKING_BYTES);
      owner.emit(seed(1));
      await settle();
      expect(hub.retainedNativeBacking("pane-a", seed(1))).toBeNull();
      expect(hub.metrics().nativeBackingBytes).toBe(nativeSeeds.MAX_RETAINED_NATIVE_BACKING_BYTES);
    } finally {
      await hub.close();
      take.mockRestore();
    }
    expect(hub.metrics().nativeBackingBytes).toBe(0);
  });

  it("rejects an oversized native payload", () => {
    const native = blankNative();
    const huge = {
      flags: 0,
      width: 1,
      bytesHex: "",
      text: "",
      attributes: 0,
      foreground: 8,
      background: 8,
      underline: 8,
      link: 0,
      storageFlags: 0,
    };
    // Shared fixture cells exercise the serializer limit without first
    // allocating a million independent native objects.
    const large = { ...native, grid: [{ flags: 0, used: 0, cells: Array(1000000).fill(huge) }] };
    const canonical = {
      ...blankTerminalReplicaSnapshot(2, 1),
      grid: [projectNativeGridRow(large.grid[0], 2)!],
    };
    expect(rememberNativeSeedBacking(canonical, large)).toBe(false);
  });

  it("retains an exact old revision until its reader advances, then releases its charge", async () => {
    const owner = new FakeOwner();
    const hub = new SessionRuntimeTerminalDeliveryHub(generation, "workspace", () => owner);
    const messages: TerminalDeliveryServerMessage[] = [];
    try {
      const client = await hub.open("reader", "pane-a", cooperativeOffer, (m) => {
        messages.push(m);
      });
      const initial = seed();
      if (initial.type !== "terminal.seed") throw new Error("seed expected");
      const native = blankNative();
      expect(rememberNativeSeedBacking(initial.snapshot, native)).toBe(true);
      owner.emit(initial);
      // Ownership is acquired before the scheduled reducer runs.
      expect(hub.metrics().nativeBackingBytes).toBeGreaterThan(0);
      expect(takeNativeSeedBacking(initial.snapshot)).toBeUndefined();
      await settle();
      const first = messages.find(
        (m) => m.type === "terminal.delivery",
      ) as TerminalDeliveryEnvelope;
      owner.emit(patch(1, 1));
      await settle();
      const retained = hub.retainedNativeBacking("pane-a", initial);
      expect(retained?.status).toBe("retained");
      if (retained?.status !== "retained") throw new Error("capture expected");
      const response = retained.encodeBody(new Uint8Array());
      expect(decodeNativeGridCapture(new TextDecoder().decode(response))).toMatchObject(native);
      response.fill(0);
      expect(
        decodeNativeGridCapture(new TextDecoder().decode(retained.encodeBody(new Uint8Array()))),
      ).toMatchObject(native);
      expect(retained.isCurrent()).toBe(true);
      expect(hub.retainedNativeBacking("pane-a", { ...initial, stateHash: "wrong" })).toBeNull();
      client.ack(ack(first));
      await settle();
      const last = messages.findLast(
        (m) => m.type === "terminal.delivery",
      ) as TerminalDeliveryEnvelope;
      expect(last.canonicalRevision).toBe(1);
      client.ack(ack(last));
      expect(retained.isCurrent()).toBe(false);
      expect(hub.retainedNativeBacking("pane-a", initial)).toBeNull();
      expect(hub.metrics().nativeBackingBytes).toBe(0);
    } finally {
      await hub.close();
    }
  });

  it("releases a pending lease when the hub closes before reduction", async () => {
    const owner = new FakeOwner();
    const hub = new SessionRuntimeTerminalDeliveryHub(generation, "workspace", () => owner);
    await hub.open("reader", "pane-a", cooperativeOffer, () => {});
    const initial = seed();
    if (initial.type !== "terminal.seed") throw new Error("seed expected");
    rememberNativeSeedBacking(initial.snapshot, blankNative());
    owner.emit(initial);
    expect(hub.metrics().nativeBackingBytes).toBeGreaterThan(0);
    await hub.close();
    expect(hub.metrics().nativeBackingBytes).toBe(0);
  });

  it("does not associate native backing after held output changes the canonical view", () => {
    const snapshot = blankTerminalReplicaSnapshot(2, 1);
    expect(
      rememberNativeSeedBacking(
        { ...snapshot, cursor: { ...snapshot.cursor, x: 1 } },
        blankNative(),
      ),
    ).toBe(false);
    const changed = {
      ...snapshot,
      grid: [
        {
          ...snapshot.grid[0]!,
          cells: [{ ...snapshot.grid[0]!.cells[0]!, grapheme: "x" }, snapshot.grid[0]!.cells[1]!],
        },
      ],
    };
    expect(rememberNativeSeedBacking(changed, blankNative())).toBe(false);
    expect(takeNativeSeedBacking(changed)).toBeUndefined();
  });
});

function blankNative(): NativeGridCapture {
  return {
    version: 2,
    cols: 2,
    rows: 1,
    history: 0,
    hscrolled: 0,
    limit: 100,
    cursor: [0, 0],
    grid: [
      {
        used: 2,
        flags: 0,
        cells: Array.from({ length: 2 }, () => ({
          flags: 0,
          width: 1,
          bytesHex: "20",
          text: " ",
          attributes: 0,
          foreground: 8,
          background: 8,
          underline: 8,
          link: 0,
          storageFlags: 0,
        })),
      },
    ],
  };
}

it("negotiates a failed stock pane without poisoning healthy source ownership", async () => {
  const healthy = new FakeOwner();
  const hub = new SessionRuntimeTerminalDeliveryHub(generation, "workspace", (pane) =>
    pane === "bad"
      ? {
          subscribeSource: async () => {
            throw new StockCaptureTabUnavailableError();
          },
        }
      : healthy,
  );
  const offer = {
    protocolVersions: [1],
    encodings: ["semantic-v1"],
    richPlacements: false,
  } as const;
  const bad: TerminalDeliveryServerMessage[] = [];
  const good: TerminalDeliveryServerMessage[] = [];
  const a = await hub.open("reader", "bad", offer, (m) => {
    bad.push(m);
  });
  const b = await hub.open("reader", "pane-a", offer, (m) => {
    good.push(m);
  });
  expect(a.negotiation.accepted).toBe(true);
  expect(bad).toEqual([
    expect.objectContaining({
      type: "terminal.delivery.fault",
      reason: "source-closed",
      message: new StockCaptureTabUnavailableError().message,
    }),
  ]);
  healthy.emit(seed());
  await settle();
  expect(good.some((m) => m.type === "terminal.delivery")).toBe(true);
  hub.failPaneCapture("pane-a", new StockCaptureTabUnavailableError());
  await settle();
  expect(good.at(-1)).toMatchObject({
    type: "terminal.delivery.fault",
    message: new StockCaptureTabUnavailableError().message,
  });
  await a.close();
  await b.close();
  await hub.close();
});

it.each([
  ["scheduled", false],
  ["sending", false],
  ["scheduled", true],
  ["sending", true],
] as const)(
  "retires capability-fault delivery synchronously while its sink is blocked (%s, tombstone=%s)",
  async (mode, withTombstone) => {
    const owner = new FakeOwner();
    const sibling = new FakeOwner();
    const hub = new SessionRuntimeTerminalDeliveryHub(generation, "workspace", (pane) =>
      pane === "pane-a" ? owner : sibling,
    );
    const siblingMessages: TerminalDeliveryServerMessage[] = [];
    const siblingConnection = await hub.open(
      "reader",
      "pane-b",
      { protocolVersions: [1], encodings: ["semantic-v1"], richPlacements: false },
      (message) => {
        siblingMessages.push(message);
      },
    );
    const messages: TerminalDeliveryServerMessage[] = [];
    let releaseFault!: () => void;
    let releaseRepresentation!: () => void;
    const faultBlocked = new Promise<void>((resolve) => {
      releaseFault = resolve;
    });
    const representationBlocked = new Promise<void>((resolve) => {
      releaseRepresentation = resolve;
    });
    const connection = await hub.open(
      "reader",
      "pane-a",
      { protocolVersions: [1], encodings: ["semantic-v1"], richPlacements: false },
      (message) => {
        messages.push(message);
        if (message.type === "terminal.delivery.fault") return faultBlocked;
        if (mode === "sending" && message.type === "terminal.delivery")
          return representationBlocked;
      },
    );
    let retired = false;
    void connection.closed?.then(() => {
      retired = true;
    });
    try {
      owner.emit(seed());
      await settle();
      if (mode === "scheduled") connection.ack(ack(messages[0] as TerminalDeliveryEnvelope));
      owner.emit(patch(1, 1));
      hub.failPaneCapture("pane-a", new StockCaptureTabUnavailableError());
      await settle();
      const faultIndex = messages.findIndex(
        (message) => message.type === "terminal.delivery.fault",
      );
      expect(faultIndex).toBeGreaterThan(-1);
      // The actionable fault is still blocked: unrelated delivery must progress.
      sibling.emit({ ...seed(), semanticPaneId: "pane-b" });
      await settle();
      siblingConnection.ack(ack(siblingMessages[0] as TerminalDeliveryEnvelope));
      sibling.emit({ ...patch(1, 1), semanticPaneId: "pane-b" });
      await settle();
      expect(
        siblingMessages
          .filter((message) => message.type === "terminal.delivery")
          .map((message) => message.canonicalRevision),
      ).toEqual([0, 1]);
      // Owner disposal can publish its terminal tombstone before transport drains.
      if (withTombstone) owner.emit(tombstone(2));
      releaseRepresentation();
      await settle();
      expect(retired).toBe(false);
      releaseFault();
      await settle();
      expect(retired).toBe(true);
      expect(
        messages.slice(faultIndex + 1).filter((message) => message.type === "terminal.delivery"),
      ).toEqual([]);
      expect(messages.filter((message) => message.type === "terminal.delivery.fault")).toHaveLength(
        1,
      );
    } finally {
      releaseFault();
      releaseRepresentation();
      await connection.close();
      await siblingConnection.close();
      await hub.close();
    }
  },
);

it.each([false, true])(
  "handles pre-capability-fault NACK identity without broadening unrelated feedback (mismatch=%s)",
  async (mismatch) => {
    const owner = new FakeOwner();
    const sibling = new FakeOwner();
    const hub = new SessionRuntimeTerminalDeliveryHub(generation, "workspace", (pane) =>
      pane === "pane-a" ? owner : sibling,
    );
    const messages: TerminalDeliveryServerMessage[] = [];
    const healthy: TerminalDeliveryServerMessage[] = [];
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const offer = {
      protocolVersions: [1],
      encodings: ["semantic-v1"],
      richPlacements: false,
    } as const;
    const connection = await hub.open("reader", "pane-a", offer, (message) => {
      messages.push(message);
      if (message.type === "terminal.delivery.fault" && message.reason === "source-closed")
        return blocked;
    });
    const other = await hub.open("reader", "pane-b", offer, (message) => {
      healthy.push(message);
    });
    try {
      owner.emit(seed());
      await settle();
      const envelope = messages[0] as TerminalDeliveryEnvelope;
      expect(envelope.type).toBe("terminal.delivery");
      hub.failPaneCapture("pane-a", new StockCaptureTabUnavailableError());
      await settle();
      const nack = {
        type: "terminal.delivery.nack" as const,
        workspaceName: envelope.workspaceName,
        semanticPaneId: envelope.semanticPaneId,
        generation: envelope.generation,
        incarnation: envelope.incarnation,
        deliveryNonce: envelope.deliveryNonce,
        transactionId: mismatch ? "00000000-0000-4000-8000-000000000099" : envelope.transactionId,
        reason: "decode-failed" as const,
        appliedRevision: -1,
      };
      expect(() => connection.nack({ ...nack, reason: "invalid" } as never)).toThrow();
      connection.nack(nack);
      // Matched displaced ACK already follows the same race-safe contract.
      if (!mismatch) connection.ack(ack(envelope));
      sibling.emit({ ...seed(), semanticPaneId: "pane-b" });
      await settle();
      other.ack(ack(healthy[0] as TerminalDeliveryEnvelope));
      sibling.emit({ ...patch(1, 1), semanticPaneId: "pane-b" });
      await settle();
      expect(
        healthy
          .filter((message) => message.type === "terminal.delivery")
          .map((message) => message.canonicalRevision),
      ).toEqual([0, 1]);
      expect(hub.metrics().nacks).toBe(0);
      release();
      await settle();
      expect(
        messages
          .filter((message) => message.type === "terminal.delivery.fault")
          .map((message) => message.reason),
      ).toEqual(mismatch ? ["source-closed", "protocol-violation"] : ["source-closed"]);

      expect(messages.filter((message) => message.type === "terminal.delivery")).toHaveLength(1);
    } finally {
      release();
      await connection.close();
      await other.close();
      await hub.close();
    }
  },
);

describe("binary and compact clients sharing canonical delivery", () => {
  it("keeps independent ACK baselines and identical canonical lifecycle state", async () => {
    const owner = new FakeOwner();
    const hub = new SessionRuntimeTerminalDeliveryHub(generation, "workspace", () => owner);
    const outputs: TerminalDeliveryServerMessage[][] = [[], []];
    const clients = await Promise.all(
      outputs.map((out, index) =>
        hub.open(
          `mixed-${index}`,
          "pane-a",
          {
            protocolVersions: index ? [1] : [1, 109],
            encodings: ["semantic-compact-v1"],
            richPlacements: false,
          },
          (message) => {
            out.push(message);
          },
        ),
      ),
    );
    try {
      const states = clients.map((client) => {
        if (!client.negotiation.accepted) throw new Error("rejected");
        return createTerminalDeliveryClientState(
          client.negotiation.negotiated,
          "workspace",
          "pane-a",
        );
      });
      for (const update of [seed(), patch(1, 1), tombstone(2)]) {
        owner.emit(update);
        await vi.waitFor(() => {
          for (const out of outputs)
            expect(
              out.some(
                (message) =>
                  message.type === "terminal.delivery" &&
                  message.canonicalRevision === update.revision,
              ),
            ).toBe(true);
        });
        for (let index = 0; index < clients.length; index++) {
          const envelope = outputs[index]!.findLast(
            (message): message is TerminalDeliveryEnvelope => message.type === "terminal.delivery",
          )!;
          expect(envelope.encoding).toBe(index ? "semantic-compact-v1" : "semantic-binary-v1");
          const committed = commitMessages(states[index]!, envelope, outputs[index]!);
          states[index] = committed.state;
          expect(committed.ack.canonicalStateHash).toBe(update.stateHash);
          await clients[index]!.ack(committed.ack);
        }
      }
    } finally {
      await Promise.all(clients.map((client) => client.close()));
      await hub.close();
    }
  });
});

describe("terminal delivery fault log", () => {
  const faultLines = () =>
    getLogBuffer().filter(
      (entry) => entry.component === "terminal-delivery" && entry.msg === "fault sent to client",
    );
  const offer = {
    protocolVersions: [1],
    encodings: ["semantic-v1"],
    richPlacements: false,
  } as const;

  it("records a restart fault with its pane and no message text", async () => {
    _resetLogStateForTests();
    const owner = new FakeOwner();
    const hub = new SessionRuntimeTerminalDeliveryHub(generation, "workspace", () => owner);
    await hub.open("client", "pane-a", offer, () => undefined);
    await hub.resetForSessionRestart();
    await settle();
    expect(faultLines().map((entry) => entry.data)).toEqual([
      {
        reason: "source-closed",
        cause: "source-restarted",
        pane: "pane-a",
        workspace: "workspace",
      },
    ]);
    expect(JSON.stringify(faultLines())).not.toContain("Terminal source restarted");
    await hub.close();
  });

  it("records the capture-unavailable fault with its cause", async () => {
    _resetLogStateForTests();
    const hub = new SessionRuntimeTerminalDeliveryHub(generation, "workspace", () => ({
      subscribeSource: async () => {
        throw new StockCaptureTabUnavailableError();
      },
    }));
    const connection = await hub.open("client", "bad", offer, () => undefined);
    expect(faultLines().map((entry) => entry.data)).toEqual([
      {
        reason: "source-closed",
        cause: "capture-unavailable",
        pane: "bad",
        workspace: "workspace",
      },
    ]);
    await connection.close();
    await hub.close();
  });

  it("records every fault the hub raises for a client", async () => {
    _resetLogStateForTests();
    const owner = new FakeOwner();
    const hub = new SessionRuntimeTerminalDeliveryHub(generation, "workspace", () => owner);
    const messages: TerminalDeliveryServerMessage[] = [];
    const connection = await hub.open("client", "pane-a", offer, (message) => {
      messages.push(message);
    });
    owner.emit(seed());
    await settle();
    owner.emit(tombstone(1));
    await settle();
    const sent = messages.filter((message) => message.type === "terminal.delivery.fault");
    expect(sent.length).toBeGreaterThan(0);
    expect(faultLines().map((entry) => entry.data?.reason)).toEqual(
      sent.map((message) => (message as { reason: string }).reason),
    );
    expect(faultLines().every((entry) => entry.data?.pane === "pane-a")).toBe(true);
    await connection.close();
    await hub.close();
  });
});

it("tells the pane's owner when a person can see it or asks for older rows", async () => {
  for (const manyPane of [false, true]) {
    const owner = Object.assign(new FakeOwner(), { wantHistory: vi.fn() });
    const hub = new SessionRuntimeTerminalDeliveryHub(generation, "workspace", () => owner);
    const connection = await hub.open(
      "client",
      "pane-a",
      {
        protocolVersions: manyPane ? [1, 122, 126] : [1, 122],
        encodings: ["semantic-compact-v1"],
        richPlacements: false,
      },
      () => undefined,
      undefined,
      undefined,
      { manyPane },
    );
    expect(owner.wantHistory).toHaveBeenCalledTimes(1);
    connection.setVisibility("background");
    expect(owner.wantHistory).toHaveBeenCalledTimes(1);
    connection.setVisibility("visible");
    expect(owner.wantHistory).toHaveBeenCalledTimes(2);
    if (!connection.negotiation.accepted) throw new Error("refused");
    connection.historyRequest!({
      type: "terminal.delivery.history-request",
      workspaceName: "workspace",
      semanticPaneId: "pane-a",
      generation,
      deliveryNonce: connection.negotiation.negotiated.deliveryNonce,
      incarnation: `${generation}:0`,
      canonicalRevision: 0,
      unloadedRows: 0,
      maxRows: 10,
    });
    expect(owner.wantHistory).toHaveBeenCalledTimes(3);
    await hub.close();
  }
});
