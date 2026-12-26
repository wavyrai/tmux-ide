/**
 * #993: a pane's queued canonical updates past the hub's pending budget become
 * one update of the newest state instead of faulting the pane's delivery.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import * as nativeSeeds from "./native-seed-backing.ts";
import type {
  CanonicalTerminalReplicaUpdate,
  TerminalDeliveryEnvelope,
  TerminalDeliveryServerMessage,
  TerminalReplicaPatchPayload,
  TerminalReplicaRow,
  TerminalReplicaSnapshot,
} from "@tmux-ide/contracts";
import * as core from "@tmux-ide/core";
import {
  admitTerminalDeliveryChunk,
  admitTerminalDeliveryEnvelope,
  applyTerminalReplicaPatch,
  blankTerminalReplicaSnapshot,
  commitTerminalDelivery,
  completeTerminalDelivery,
  createTerminalDeliveryClientState,
  hashTerminalReplicaSnapshot,
  hashTerminalReplicaTombstone,
  TerminalDeliveryAssembler,
  type TerminalDeliveryClientState,
} from "@tmux-ide/core";
import {
  SessionRuntimeTerminalDeliveryHub,
  type TerminalDeliverySourceOwner,
} from "./terminal-delivery-hub.ts";
import type { SessionRuntimeTraceContext } from "./runtime-observability.ts";
import { DAEMON_HISTORY_ROW_CAP } from "./terminal-interpreter-backend.ts";

const generation = "00000000-0000-4000-8000-000000000001";
const incarnation = `${generation}:0`;
const offer = {
  protocolVersions: [1],
  encodings: ["semantic-compact-v1" as const],
  richPlacements: false,
};
/** What the app offers for many panes: it takes a state of any history as a screen and a tail. */
const manyPaneOffer = { ...offer, protocolVersions: [1, 109, 122, 124, 126] };
/** The app's offer before many panes: older history rows stay with the daemon until asked for. */
const partialOffer = { ...offer, protocolVersions: [1, 109, 122] };
/** Rows a patch appends to history; two such patches pass the 1,000,000-cell budget. */
const OVERSIZED_ROWS = 6_500;
const COLS = 80;
/** The flood benchmark's wide pane: one update of a full daemon history is 1,400,000 cells. */
const FLOOD_COLS = 140;

type Listener = (
  update: CanonicalTerminalReplicaUpdate,
  trace: SessionRuntimeTraceContext | null,
) => void;

class FakeOwner implements TerminalDeliverySourceOwner {
  listener: Listener | null = null;
  async subscribeSource(listener: Listener) {
    this.listener = listener;
    return { generation, semanticPaneId: "pane-a", close: async () => {} };
  }
  emit(update: CanonicalTerminalReplicaUpdate, trace: SessionRuntimeTraceContext | null = null) {
    this.listener?.(update, trace);
  }
}

/** Runs zero-delay timers so a large seed is reduced across turns, as in the daemon. */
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
        return { cancel: () => timers.delete(timer) };
      },
    },
    async until(done: () => boolean) {
      for (let turn = 0; turn < 2_000; turn += 1) {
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

function row(grapheme: string, cols = COLS): TerminalReplicaRow {
  const blank = blankTerminalReplicaSnapshot(cols, 1).grid[0]!;
  return {
    ...blank,
    cells: blank.cells.map((cell, index) => (index === 0 ? { ...cell, grapheme } : cell)),
  };
}

function seedOf(
  revision: number,
  snapshot: TerminalReplicaSnapshot,
): Extract<CanonicalTerminalReplicaUpdate, { type: "terminal.seed" }> {
  return {
    type: "terminal.seed",
    workspaceName: "workspace",
    semanticPaneId: "pane-a",
    generation,
    incarnation,
    revision,
    cols: snapshot.cols,
    rows: snapshot.rows,
    stateHash: hashTerminalReplicaSnapshot(snapshot),
    hashAlgorithm: "fnv1a64-v1",
    snapshot,
  };
}

/** The source's patch from `base` and the state it produces. */
function patchOf(
  base: TerminalReplicaSnapshot,
  baseRevision: number,
  payload: TerminalReplicaPatchPayload,
  options: { revision?: number; incarnation?: string } = {},
) {
  const next = applyTerminalReplicaPatch(base, payload);
  const update: CanonicalTerminalReplicaUpdate = {
    type: "terminal.patch",
    workspaceName: "workspace",
    semanticPaneId: "pane-a",
    generation,
    incarnation: options.incarnation ?? incarnation,
    baseRevision,
    revision: options.revision ?? baseRevision + 1,
    cols: next.cols,
    rows: next.rows,
    stateHash: hashTerminalReplicaSnapshot(next),
    hashAlgorithm: "fnv1a64-v1",
    patch: payload,
  };
  return { update, next };
}

/** Appends OVERSIZED_ROWS history rows, dropping as many old ones as there are. */
function floodPayload(
  base: TerminalReplicaSnapshot,
  grapheme: string,
  x: number,
  rows = OVERSIZED_ROWS,
) {
  return {
    rows: [],
    historyDelta: {
      trim: Math.min(base.history.length, rows),
      append: Array.from({ length: rows }, () => row(grapheme, base.cols)),
    },
    cursor: { ...base.cursor, x },
  } satisfies TerminalReplicaPatchPayload;
}

/** A seed the hub reduces across turns (80 x 104 cells is over the cooperative threshold). */
function seedInReduction() {
  return seedOf(0, blankTerminalReplicaSnapshot(COLS, 104));
}

async function openHub(manyPane = false, offered = manyPane ? manyPaneOffer : offer) {
  const clock = cooperativeScheduler();
  const owner = new FakeOwner();
  const hub = new SessionRuntimeTerminalDeliveryHub(generation, "workspace", () => owner, clock);
  const messages: TerminalDeliveryServerMessage[] = [];
  const connection = await hub.open(
    "a",
    "pane-a",
    offered,
    (message) => {
      messages.push(message);
    },
    undefined,
    undefined,
    { manyPane },
  );
  if (!connection.negotiation.accepted) throw new Error("negotiation rejected");
  const client = {
    state: createTerminalDeliveryClientState(
      connection.negotiation.negotiated,
      "workspace",
      "pane-a",
    ) as TerminalDeliveryClientState,
    deliveries: [] as TerminalDeliveryEnvelope[],
  };
  let committed = 0;
  /** Commits and acknowledges each delivery as a client would, until `revision` is held. */
  const receive = async (revision: number) => {
    await clock.until(() => {
      for (const message of messages.slice(committed)) {
        committed += 1;
        if (message.type !== "terminal.delivery") continue;
        let admitted = admitTerminalDeliveryEnvelope(client.state, message);
        const assembler = new TerminalDeliveryAssembler(message);
        for (const chunk of messages)
          if (
            chunk.type === "terminal.delivery.chunk" &&
            chunk.transactionId === message.transactionId
          ) {
            admitted = admitTerminalDeliveryChunk(admitted, chunk);
            assembler.write(chunk);
          }
        const commit = commitTerminalDelivery(
          admitted,
          completeTerminalDelivery(admitted, assembler),
        );
        client.state = commit.state;
        client.deliveries.push(message);
        connection.ack(commit.ack);
      }
      return (
        client.deliveries.at(-1)?.canonicalRevision === revision ||
        messages.some((message) => message.type === "terminal.delivery.fault")
      );
    });
  };
  const faults = () => messages.filter((message) => message.type === "terminal.delivery.fault");
  return { clock, owner, hub, messages, client, receive, faults };
}

afterEach(() => {
  vi.restoreAllMocks();
});

// The flood-size states take seconds to build on a loaded machine.
describe("a pane's pending updates past the budget (#993)", { timeout: 60_000 }, () => {
  it("does not fault two oversized patches queued behind a seed in reduction; the client gets the newest state", async () => {
    const { owner, hub, client, receive, faults } = await openHub();
    const initial = seedInReduction();
    owner.emit(initial);
    await Promise.resolve();
    const first = patchOf(initial.snapshot, 0, floodPayload(initial.snapshot, "a", 1));
    const second = patchOf(first.next, 1, floodPayload(first.next, "b", 2));
    owner.emit(first.update);
    owner.emit(second.update);
    await receive(2);
    expect(faults()).toEqual([]);
    expect(client.deliveries.at(-1)).toMatchObject({
      canonicalRevision: 2,
      canonicalStateHash: hashTerminalReplicaSnapshot(second.next),
    });
    expect(client.state.canonicalSnapshot).toEqual(second.next);
    expect(hub.metrics()).toMatchObject({ inFlight: 0, queueDepth: 0 });
    await hub.close();
  });

  it("keeps one state when every update is over the budget by itself, as a 400,000 lines/s flood sends", async () => {
    const { owner, hub, client, receive, faults } = await openHub(true);
    const initial = seedOf(0, blankTerminalReplicaSnapshot(FLOOD_COLS, 104));
    owner.emit(initial);
    await Promise.resolve();
    let state = initial.snapshot;
    for (let revision = 1; revision <= 3; revision += 1) {
      const flood = patchOf(
        state,
        revision - 1,
        floodPayload(state, String(revision), revision, DAEMON_HISTORY_ROW_CAP),
      );
      owner.emit(flood.update);
      state = flood.next;
    }
    await receive(3);
    expect(faults()).toEqual([]);
    const delivered = client.deliveries.map((delivery) => delivery.canonicalRevision);
    expect(delivered).not.toContain(1);
    expect(delivered).not.toContain(2);
    expect(client.deliveries.at(-1)!.canonicalStateHash).toBe(hashTerminalReplicaSnapshot(state));
    expect(hub.metrics()).toMatchObject({ inFlight: 0, queueDepth: 0 });
    await hub.close();
  });

  it("holds one state within the source's history cap however many oversized updates it merges", async () => {
    const reduce = vi.spyOn(core, "applyTerminalReplicaUpdateCooperatively");
    const { owner, hub, client, receive, faults } = await openHub(true);
    const initial = seedOf(0, blankTerminalReplicaSnapshot(FLOOD_COLS, 104));
    owner.emit(initial);
    await Promise.resolve();
    const rows = 7_500;
    const updates = 6;
    let state = initial.snapshot;
    for (let revision = 1; revision <= updates; revision += 1) {
      const append = Array<TerminalReplicaRow>(rows).fill(row(String(revision % 10), FLOOD_COLS));
      const flood = patchOf(state, revision - 1, {
        rows: [],
        historyDelta: {
          trim: Math.max(0, state.history.length + rows - DAEMON_HISTORY_ROW_CAP),
          append,
        },
        cursor: { ...state.cursor, x: revision },
      });
      owner.emit(flood.update);
      state = flood.next;
    }
    // No cells of its own, and still not queued beside a state over the budget.
    const last = patchOf(state, updates, { rows: [], cursor: { ...state.cursor, x: 0 } });
    owner.emit(last.update);
    await receive(updates + 1);
    expect(faults()).toEqual([]);
    expect(client.deliveries.at(-1)!.canonicalStateHash).toBe(last.update.stateHash);
    // The seed in reduction, then the one state every later update merged into.
    const reduced = reduce.mock.calls.map(([, update]) => update);
    expect(reduced.map((update) => update.revision)).toEqual([0, updates + 1]);
    const merged = reduced[1]!;
    if (merged.type !== "terminal.seed") throw new Error("expected a merged seed");
    const { cols, grid, history } = merged.snapshot;
    expect(cols * (grid.length + history.length)).toBe(FLOOD_COLS * (104 + DAEMON_HISTORY_ROW_CAP));
    await hub.close();
  });

  it("queues a pane's end behind a state over the budget instead of faulting it", async () => {
    const { owner, hub, messages, clock } = await openHub();
    const initial = seedInReduction();
    owner.emit(initial);
    await Promise.resolve();
    const flood = patchOf(initial.snapshot, 0, floodPayload(initial.snapshot, "a", 1, 13_000));
    owner.emit(flood.update);
    owner.emit({
      type: "terminal.tombstone",
      workspaceName: "workspace",
      semanticPaneId: "pane-a",
      generation,
      incarnation,
      baseRevision: 1,
      revision: 2,
      cols: initial.snapshot.cols,
      rows: initial.snapshot.rows,
      stateHash: hashTerminalReplicaTombstone("pane-closed"),
      hashAlgorithm: "fnv1a64-v1",
      tombstone: { reason: "pane-closed" },
    });
    const ended = () =>
      messages.some(
        (message) =>
          message.type === "terminal.delivery.fault" ||
          (message.type === "terminal.delivery" && message.frame === "tombstone"),
      );
    await clock.until(ended);
    expect(messages).not.toContainEqual(expect.objectContaining({ reason: "state-too-large" }));
    await hub.close();
  });

  it("folds patches onto a seed queued behind the seed in reduction", async () => {
    const { owner, hub, client, receive, faults } = await openHub();
    const initial = seedInReduction();
    owner.emit(initial);
    await Promise.resolve();
    const queuedSeed = seedOf(1, {
      ...initial.snapshot,
      history: Array.from({ length: OVERSIZED_ROWS }, () => row("q")),
    });
    owner.emit(queuedSeed);
    const queued = patchOf(queuedSeed.snapshot, 1, floodPayload(queuedSeed.snapshot, "a", 1));
    owner.emit(queued.update);
    await receive(2);
    expect(faults()).toEqual([]);
    expect(client.deliveries.at(-1)).toMatchObject({
      canonicalRevision: 2,
      canonicalStateHash: queued.update.stateHash,
    });
    expect(client.state.canonicalSnapshot).toEqual(queued.next);
    await hub.close();
  });

  it("merges onto the state the client acknowledged, so its delivery patches from that base or seeds", async () => {
    const { owner, hub, client, receive, faults } = await openHub();
    const history = Array.from({ length: OVERSIZED_ROWS }, () => row("h"));
    const initial = seedOf(0, { ...blankTerminalReplicaSnapshot(COLS, 24), history });
    owner.emit(initial);
    await receive(0);
    const adjacent = patchOf(initial.snapshot, 0, { rows: [], cursor: initial.snapshot.cursor });
    owner.emit(adjacent.update);
    await receive(1);
    // Both arrive before the hub's drain runs: each replaces the whole history.
    const first = patchOf(adjacent.next, 1, {
      rows: [],
      history,
      cursor: { ...initial.snapshot.cursor, x: 1 },
    });
    const second = patchOf(first.next, 2, {
      rows: [],
      history,
      cursor: { ...initial.snapshot.cursor, x: 2 },
    });
    owner.emit(first.update);
    owner.emit(second.update);
    await receive(3);
    expect(faults()).toEqual([]);
    const merged = client.deliveries.at(-1)!;
    expect(merged.canonicalRevision).toBe(3);
    if (merged.frame === "patch") expect(merged.baseRevision).toBe(1);
    else expect(merged.frame).toBe("seed");
    expect(client.deliveries.map((delivery) => delivery.canonicalRevision)).toEqual([0, 1, 3]);
    expect(client.state.canonicalSnapshot).toEqual(second.next);
    expect(hub.metrics()).toMatchObject({ inFlight: 0, queueDepth: 0 });
    await hub.close();
  });

  it("lets a newer seed replace the patches queued before it, keeping its native backing", async () => {
    const take = vi.spyOn(nativeSeeds, "takeNativeSeedBacking");
    take.mockReturnValue({ encoded: new Uint8Array([1]), chargedBytes: 1_000 });
    const { owner, hub, client, receive, faults } = await openHub();
    const initial = seedInReduction();
    owner.emit(initial);
    await Promise.resolve();
    const queuedSeed = seedOf(1, {
      ...initial.snapshot,
      history: Array.from({ length: OVERSIZED_ROWS }, () => row("q")),
    });
    owner.emit(queuedSeed);
    owner.emit(
      patchOf(queuedSeed.snapshot, 1, { rows: [], cursor: { ...queuedSeed.snapshot.cursor, x: 1 } })
        .update,
    );
    expect(hub.metrics().nativeBackingBytes).toBe(2_000);
    const newest = seedOf(5, {
      ...initial.snapshot,
      history: Array.from({ length: OVERSIZED_ROWS }, () => row("n")),
      cursor: { ...initial.snapshot.cursor, x: 3 },
    });
    owner.emit(newest);
    // The seed in reduction and the newest seed hold backing; the replaced seed's is released.
    expect(hub.metrics().nativeBackingBytes).toBe(2_000);
    await receive(5);
    expect(faults()).toEqual([]);
    expect(client.deliveries.map((delivery) => delivery.canonicalRevision)).not.toContain(1);
    expect(client.deliveries.at(-1)).toMatchObject({
      canonicalRevision: 5,
      canonicalStateHash: newest.stateHash,
    });
    expect(client.state.canonicalSnapshot).toEqual(newest.snapshot);
    expect(hub.retainedNativeBacking("pane-a", newest)).not.toBeNull();
    await hub.close();
  });

  it("delivers the newest trace among the merged updates", async () => {
    const { owner, hub, client, receive, faults } = await openHub();
    const initial = seedInReduction();
    owner.emit(initial);
    await Promise.resolve();
    const first = patchOf(initial.snapshot, 0, floodPayload(initial.snapshot, "a", 1));
    const second = patchOf(first.next, 1, floodPayload(first.next, "b", 2));
    owner.emit(first.update, {
      traceId: "00000000-0000-4000-8000-0000000000f1",
      scenario: "terminal-input-to-paint",
      authority: { generation, incarnation },
    });
    owner.emit(second.update);
    await receive(2);
    expect(faults()).toEqual([]);
    expect(client.deliveries.at(-1)).toMatchObject({
      canonicalRevision: 2,
      performanceTraceId: "00000000-0000-4000-8000-0000000000f1",
    });
    await hub.close();
  });

  it("counts the merged state by its own cells", async () => {
    const { owner, hub, receive, faults } = await openHub();
    const initial = seedInReduction();
    owner.emit(initial);
    await Promise.resolve();
    const queuedSeed = seedOf(1, {
      ...initial.snapshot,
      history: Array.from({ length: OVERSIZED_ROWS }, () => row("q")),
    });
    owner.emit(queuedSeed);
    // Merged: a seed of 80 x (104 + 6,500) = 528,320 cells, more than the patch's 520,000.
    const merged = patchOf(queuedSeed.snapshot, 1, floodPayload(queuedSeed.snapshot, "a", 1));
    owner.emit(merged.update);
    // 476,000 cells: past the budget only when the merged seed counts its own cells.
    const next = patchOf(merged.next, 2, floodPayload(merged.next, "b", 2, 5_950));
    owner.emit(next.update);
    // 8,000 cells that patch no queued revision: queued, not merged, within the budget.
    owner.emit(patchOf(next.next, 7, floodPayload(next.next, "c", 3, 100)).update);
    await receive(3);
    expect(faults()).toEqual([]);
    await hub.close();
  });

  describe("still faults an overflow it cannot merge", () => {
    const cases: Array<{
      name: string;
      newest: (
        initial: ReturnType<typeof seedInReduction>,
        queued: ReturnType<typeof patchOf>,
      ) => CanonicalTerminalReplicaUpdate;
    }> = [
      {
        name: "a patch that skips a revision",
        newest: (_initial, queued) =>
          patchOf(queued.next, 3, floodPayload(queued.next, "b", 2)).update,
      },
      {
        name: "a patch of another incarnation",
        newest: (_initial, queued) =>
          patchOf(queued.next, 2, floodPayload(queued.next, "b", 2), {
            incarnation: `${generation}:1`,
          }).update,
      },
      {
        name: "a seed older than the queued patch",
        newest: (initial) =>
          seedOf(1, {
            ...initial.snapshot,
            history: Array.from({ length: OVERSIZED_ROWS }, () => row("s")),
          }),
      },
    ];
    it.each(cases)("$name", async ({ newest }) => {
      const { owner, hub, client, receive, faults } = await openHub();
      const initial = seedInReduction();
      owner.emit(initial);
      await Promise.resolve();
      const queued = patchOf(initial.snapshot, 0, floodPayload(initial.snapshot, "a", 1), {
        revision: 2,
      });
      owner.emit(queued.update);
      owner.emit(newest(initial, queued));
      await receive(-1);
      expect(faults()).toEqual([expect.objectContaining({ reason: "state-too-large" })]);
      expect(client.deliveries).toEqual([]);
      await hub.close();
    });
  });
});

// #1017: a pane that starts to flood. The client holds its short history whole,
// so the rows printed since are all "newer than what it holds": sent as they
// are, they pass the 16 MiB representation limit and end the pane's stream.
describe("a flood after a short history (#1017)", { timeout: 60_000 }, () => {
  const busy = (revision: number): TerminalReplicaRow => {
    const blank = blankTerminalReplicaSnapshot(FLOOD_COLS, 1).grid[0]!;
    return {
      ...blank,
      cells: blank.cells.map((cell, index) => ({
        ...cell,
        grapheme: String((index + revision) % 10),
        foreground: { kind: "indexed" as const, index: index % 2 },
      })),
    };
  };
  const cases = [
    { client: "122", manyPane: false, updates: 1 },
    { client: "122", manyPane: false, updates: 2 },
    { client: "126", manyPane: true, updates: 1 },
    { client: "126", manyPane: true, updates: 2 },
  ];
  it.each(cases)(
    "sends a $client client a screen and a tail after $updates full-history update(s)",
    async ({ manyPane, updates }) => {
      const { owner, hub, client, receive, faults } = await openHub(
        manyPane,
        manyPane ? manyPaneOffer : partialOffer,
      );
      const initial = seedOf(0, blankTerminalReplicaSnapshot(FLOOD_COLS, 24));
      owner.emit(initial);
      await receive(0);
      let state = initial.snapshot;
      for (let revision = 1; revision <= updates; revision += 1) {
        const flood = patchOf(state, revision - 1, {
          rows: [],
          historyDelta: {
            trim: state.history.length,
            append: Array<TerminalReplicaRow>(DAEMON_HISTORY_ROW_CAP).fill(busy(revision)),
          },
          cursor: { ...state.cursor, x: revision },
        });
        owner.emit(flood.update);
        state = flood.next;
      }
      await receive(updates);
      expect(faults()).toEqual([]);
      const last = client.deliveries.at(-1)!;
      expect(last.canonicalStateHash).toBe(hashTerminalReplicaSnapshot(state));
      expect(last.frame).toBe("seed");
      expect(client.state.canonicalSnapshot!.history).toHaveLength(200);
      await hub.close();
    },
  );
});
