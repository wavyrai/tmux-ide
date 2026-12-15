import { describe, expect, it } from "vitest";
import type {
  CanonicalTerminalReplicaUpdate,
  TerminalDeliveryEnvelope,
  TerminalDeliveryOffer,
  TerminalDeliveryServerMessage,
  TerminalReplicaRow,
  TerminalReplicaSnapshot,
} from "@tmux-ide/contracts";
import {
  admitTerminalDeliveryChunk,
  admitTerminalDeliveryEnvelope,
  blankTerminalReplicaSnapshot,
  commitTerminalDelivery,
  completeTerminalDelivery,
  createTerminalDeliveryClientState,
  hashTerminalReplicaSnapshot,
  TerminalDeliveryAssembler,
  type TerminalDeliveryClientState,
} from "@tmux-ide/core";
import {
  SessionRuntimeTerminalDeliveryHub,
  TERMINAL_DELIVERY_MAX_PATCH_CELLS,
  TERMINAL_DELIVERY_PROOF_CELLS,
  type TerminalDeliveryConnection,
  type TerminalDeliveryOpenOptions,
  type TerminalDeliverySourceOwner,
} from "./terminal-delivery-hub.ts";
import type { SessionRuntimeTraceContext } from "./runtime-observability.ts";

const generation = "00000000-0000-4000-8000-000000000001";
const incarnation = `${generation}:0`;
// The app's offer: binary semantic delivery, partial history, pipelining, many-pane.
const OFFER: TerminalDeliveryOffer = {
  protocolVersions: [1, 109, 122, 124, 126],
  encodings: ["semantic-compact-v1"],
  richPlacements: false,
};
// Without capability 122: the client holds the whole history.
const COMPLETE: TerminalDeliveryOffer = { ...OFFER, protocolVersions: [1, 109, 124, 126] };
const COLS = 40;
const ROWS = 10;

function row(text: string): TerminalReplicaRow {
  const blank = blankTerminalReplicaSnapshot(COLS, 1).grid[0]!;
  return {
    wrapped: false,
    cells: blank.cells.map((cell, index) => ({ ...cell, grapheme: text[index] ?? " " })),
  };
}

/**
 * A shell that prints numbered lines, as the replica owner keeps it: each
 * state shares the row objects of the one before, like the interpreter's.
 */
class Shell {
  printed = 0;
  history: TerminalReplicaRow[] = [];
  grid: TerminalReplicaRow[] = Array.from({ length: ROWS }, () => row(""));
  revision = -1;
  /** The history row cap: the oldest rows go first, as at tmux's history-limit. */
  cap = Infinity;
  print(lines: number): void {
    for (let index = 0; index < lines; index++) {
      this.history.push(this.grid[0]!);
      if (this.history.length > this.cap) this.history.shift();
      this.grid = [...this.grid.slice(1), row(`line ${this.printed++}`)];
    }
  }
  /** The owner's rows rebuilt from a capture: equal content, new objects. */
  recapture(): void {
    const copy = (line: TerminalReplicaRow) => ({
      ...line,
      cells: line.cells.map((c) => ({ ...c })),
    });
    this.history = this.history.map(copy);
    this.grid = this.grid.map(copy);
  }
  /** The history the last emitted state held, to patch from. */
  emitted: TerminalReplicaRow[] = [];
  /**
   * What the owner emits after output: a patch that shares every row it keeps,
   * as the interpreter does (a seed rebuilds rows, so it loses their identity).
   * A recaptured history is not a shift of the emitted one: that goes as a seed.
   */
  commit(): CanonicalTerminalReplicaUpdate {
    const before = this.emitted;
    let trim = before.findIndex((line) => line === this.history[0]);
    if (trim < 0) trim = this.history.length === 0 ? before.length : -1;
    const retained = trim < 0 ? -1 : before.length - trim;
    const shifted =
      retained >= 0 &&
      retained <= this.history.length &&
      before.slice(trim).every((line, index) => line === this.history[index]);
    if (!shifted || this.revision < 0) {
      this.emitted = [...this.history];
      return this.seed();
    }
    const snapshot = this.snapshot();
    const base = this.revision;
    this.emitted = [...this.history];
    return {
      type: "terminal.patch",
      workspaceName: "workspace",
      semanticPaneId: "pane-a",
      generation,
      incarnation,
      baseRevision: base,
      revision: ++this.revision,
      cols: COLS,
      rows: ROWS,
      patch: {
        rows: this.grid.map((line, index) => ({ index, row: line })),
        historyDelta: { trim, append: this.history.slice(retained) },
      },
      stateHash: hashTerminalReplicaSnapshot(snapshot),
      hashAlgorithm: "fnv1a64-v1",
    } as CanonicalTerminalReplicaUpdate;
  }
  snapshot(): TerminalReplicaSnapshot {
    return { ...blankTerminalReplicaSnapshot(COLS, ROWS), grid: this.grid, history: this.history };
  }
  seed(): CanonicalTerminalReplicaUpdate {
    const snapshot = this.snapshot();
    return {
      type: "terminal.seed",
      workspaceName: "workspace",
      semanticPaneId: "pane-a",
      generation,
      incarnation,
      revision: ++this.revision,
      cols: COLS,
      rows: ROWS,
      stateHash: hashTerminalReplicaSnapshot(snapshot),
      hashAlgorithm: "fnv1a64-v1",
      snapshot,
    };
  }
}

class Owner implements TerminalDeliverySourceOwner {
  listener: ((update: CanonicalTerminalReplicaUpdate, trace: null) => void) | null = null;
  constructor(readonly shell: Shell) {}
  async subscribeSource(
    listener: (
      update: CanonicalTerminalReplicaUpdate,
      trace: SessionRuntimeTraceContext | null,
    ) => void,
  ) {
    this.listener = listener;
    // The owner serves its current state to a new subscriber at once.
    this.shell.emitted = [...this.shell.history];
    listener(this.shell.seed(), null);
    return {
      generation,
      semanticPaneId: "pane-a",
      close: async () => {
        this.listener = null;
      },
    };
  }
  /** New output while subscribed: a new state, as the interpreter commits it. */
  commit(): void {
    this.listener?.(this.shell.commit(), null);
  }
}

async function settle(): Promise<void> {
  for (let turn = 0; turn < 6; turn++) await new Promise((resolve) => setImmediate(resolve));
}

interface Viewer {
  readonly connection: TerminalDeliveryConnection;
  readonly messages: TerminalDeliveryServerMessage[];
  readonly commits: TerminalDeliveryEnvelope[];
  state: TerminalDeliveryClientState;
  consumed: number;
}

function rig() {
  const shell = new Shell();
  const owner = new Owner(shell);
  const hub = new SessionRuntimeTerminalDeliveryHub(generation, "workspace", () => owner);
  let clients = 0;
  const open = async (
    options: TerminalDeliveryOpenOptions = {},
    held?: TerminalDeliveryClientState,
    offer = OFFER,
  ): Promise<Viewer> => {
    const messages: TerminalDeliveryServerMessage[] = [];
    const connection = await hub.open(
      `stream-${clients++}`,
      "pane-a",
      offer,
      (message) => {
        messages.push(message);
      },
      undefined,
      undefined,
      { manyPane: true, ...options },
    );
    if (!connection.negotiation.accepted) throw new Error("negotiation failed");
    const negotiated = connection.negotiation.negotiated;
    return {
      connection,
      messages,
      commits: [],
      // A resumed client keeps its store and takes the new stream's nonce.
      state: held
        ? { ...held, negotiated }
        : createTerminalDeliveryClientState(negotiated, "workspace", "pane-a"),
      consumed: 0,
    };
  };
  /** Commit and acknowledge every complete delivery, as the app does. */
  const drain = async (viewer: Viewer, acknowledge = true) => {
    const converged = () =>
      hub.convergenceSnapshot().panes[0]?.revision === shell.revision &&
      viewer.state.appliedHash === hub.convergenceSnapshot().panes[0]?.stateHash &&
      viewer.consumed === viewer.messages.length;
    for (let round = 0; round < 200 && (round < 8 || !converged()); round++) {
      await settle();
      while (viewer.consumed < viewer.messages.length) {
        const envelope = viewer.messages[viewer.consumed]!;
        if (envelope.type !== "terminal.delivery") throw new Error(`unexpected ${envelope.type}`);
        if (viewer.messages.length - viewer.consumed < envelope.chunkCount + 1) break;
        let admitted = admitTerminalDeliveryEnvelope(viewer.state, envelope);
        const assembler = new TerminalDeliveryAssembler(envelope);
        for (let index = 1; index <= envelope.chunkCount; index++) {
          const chunk = viewer.messages[viewer.consumed + index]!;
          if (chunk.type !== "terminal.delivery.chunk") throw new Error("expected a chunk");
          admitted = admitTerminalDeliveryChunk(admitted, chunk);
          assembler.write(chunk);
        }
        const committed = commitTerminalDelivery(
          admitted,
          completeTerminalDelivery(admitted, assembler),
        );
        viewer.state = committed.state;
        viewer.consumed += envelope.chunkCount + 1;
        viewer.commits.push(envelope);
        if (acknowledge) viewer.connection.ack(committed.ack);
      }
    }
    expect(viewer.state.failed).toBe(false);
    expect(viewer.state.appliedHash).toBe(hub.convergenceSnapshot().panes[0]?.stateHash);
  };
  /** The client watched the pane print `lines` lines, a few at a time. */
  const watch = async (viewer: Viewer, lines: number, step = 50) => {
    for (let printed = 0; printed < lines; printed += step) {
      shell.print(step);
      owner.commit();
      await drain(viewer);
    }
  };
  return { shell, owner, hub, open, drain, watch };
}

const since = (viewer: Viewer, count: number) =>
  viewer.commits
    .slice(count)
    .map((envelope) => [envelope.frame, envelope.baseRevision, envelope.representationBytes]);

/** The size of the seed the client would get instead: its loaded rows plus the screen. */
const seedBytesFor = async (test: ReturnType<typeof rig>, loaded: number) => {
  const fresh = await test.open();
  await test.drain(fresh);
  const seed = fresh.commits[0]!;
  // A fresh client holds the 200-row tail; scale to the rows this client holds.
  return (seed.representationBytes * (loaded + ROWS)) / (200 + ROWS);
};

describe("#978: a pane that scrolled a deep history while away comes back as a patch", () => {
  // The client watched 1,000 lines print, so it holds all of them; then the
  // pane prints 300 more while the client is away.
  const WATCHED = 1_000;
  const AWAY = 300;

  it("on the same socket, hidden then visible", async () => {
    const test = rig();
    const viewer = await test.open();
    await test.drain(viewer);
    await test.watch(viewer, WATCHED);
    const loaded = viewer.state.canonicalSnapshot!.history.length;
    expect(loaded).toBeGreaterThanOrEqual(WATCHED);
    const before = viewer.commits.length;
    const base = viewer.state.appliedRevision;
    viewer.connection.setVisibility("hidden");
    await settle();
    test.shell.print(AWAY);
    viewer.connection.setVisibility("visible");
    await test.drain(viewer);
    const back = since(viewer, before);
    expect(back.map(([frame, baseRevision]) => [frame, baseRevision])).toEqual([["patch", base]]);
    const seedBytes = await seedBytesFor(test, loaded + AWAY);
    expect(back[0]![2]).toBeLessThan(seedBytes / 3);
  });

  it("on a new socket, resumed from the cursor", async () => {
    const test = rig();
    const viewer = await test.open();
    await test.drain(viewer);
    await test.watch(viewer, WATCHED);
    const held = viewer.state;
    await viewer.connection.close();
    test.shell.print(AWAY);
    const resumed = await test.open(
      {
        resume: {
          deliveryNonce: held.negotiated.deliveryNonce,
          incarnation: held.incarnation!,
          revision: held.appliedRevision,
          hash: held.appliedHash!,
        },
      },
      held,
    );
    await test.drain(resumed);
    expect(since(resumed, 0).map(([frame, base]) => [frame, base])).toEqual([
      ["patch", held.appliedRevision],
    ]);
    expect(resumed.connection.resumed?.revision).toBe(held.appliedRevision);
  });

  it("after the owner rebuilt its rows from a capture (a parked owner's return)", async () => {
    const test = rig();
    const viewer = await test.open();
    await test.drain(viewer);
    await test.watch(viewer, WATCHED);
    const before = viewer.commits.length;
    const base = viewer.state.appliedRevision;
    viewer.connection.setVisibility("hidden");
    await settle();
    test.shell.print(AWAY);
    test.shell.recapture();
    viewer.connection.setVisibility("visible");
    await test.drain(viewer);
    expect(since(viewer, before).map(([frame, baseRevision]) => [frame, baseRevision])).toEqual([
      ["patch", base],
    ]);
  });

  it("a few lines after a rebuild: proved by value, not by row identity", async () => {
    const test = rig();
    const viewer = await test.open();
    await test.drain(viewer);
    await test.watch(viewer, WATCHED);
    const before = viewer.commits.length;
    const base = viewer.state.appliedRevision;
    viewer.connection.setVisibility("hidden");
    await settle();
    // Small enough for a patch before #978; only the rebuilt rows stop it.
    test.shell.print(20);
    test.shell.recapture();
    viewer.connection.setVisibility("visible");
    await test.drain(viewer);
    expect(since(viewer, before).map(([frame, baseRevision]) => [frame, baseRevision])).toEqual([
      ["patch", base],
    ]);
  });

  it("with history the client never loaded (the 122 tail), after a rebuild", async () => {
    const test = rig();
    // 1,500 lines before the client arrives: it loads the 200-row tail.
    test.shell.print(1_500);
    const viewer = await test.open();
    await test.drain(viewer);
    expect(viewer.state.historyUnloaded?.rows).toBeGreaterThan(1_000);
    await test.watch(viewer, 400);
    const before = viewer.commits.length;
    const base = viewer.state.appliedRevision;
    viewer.connection.setVisibility("hidden");
    await settle();
    test.shell.print(AWAY);
    test.shell.recapture();
    viewer.connection.setVisibility("visible");
    await test.drain(viewer);
    expect(since(viewer, before).map(([frame, baseRevision]) => [frame, baseRevision])).toEqual([
      ["patch", base],
    ]);
  });

  it("without partial history (no 122), on the same socket", async () => {
    const test = rig();
    const viewer = await test.open({}, undefined, COMPLETE);
    await test.drain(viewer);
    await test.watch(viewer, WATCHED);
    expect(viewer.state.historyUnloaded).toBeNull();
    const before = viewer.commits.length;
    const base = viewer.state.appliedRevision;
    viewer.connection.setVisibility("hidden");
    await settle();
    test.shell.print(AWAY);
    test.shell.recapture();
    viewer.connection.setVisibility("visible");
    await test.drain(viewer);
    expect(since(viewer, before).map(([frame, baseRevision]) => [frame, baseRevision])).toEqual([
      ["patch", base],
    ]);
  });

  it("resumed from a delivery committed whose ACK was lost, at the history cap", async () => {
    const test = rig();
    test.shell.print(1_500);
    const viewer = await test.open();
    // Another client keeps the pane live, so its states keep their row objects.
    const keeper = await test.open();
    await test.drain(viewer);
    await test.drain(keeper);
    await test.watch(viewer, 200);
    // At the cap: the delivery in flight trims rows the client never loaded.
    test.shell.cap = test.shell.history.length;
    test.shell.print(30);
    test.owner.commit();
    await test.drain(viewer, false);
    const held = viewer.state;
    await viewer.connection.close();
    // The entry counts its largest history once and both screens.
    expect(test.hub.metrics()).toMatchObject({
      resumeBases: 1,
      resumeBaseBytes: (test.shell.history.length + 2 * ROWS) * COLS * 80,
    });
    // Fewer rows than the client holds: a patch outweighs no seed.
    test.shell.print(50);
    test.owner.commit();
    const resumed = await test.open(
      {
        resume: {
          deliveryNonce: held.negotiated.deliveryNonce,
          incarnation: held.incarnation!,
          revision: held.appliedRevision,
          hash: held.appliedHash!,
        },
      },
      held,
    );
    expect(resumed.connection.resumed?.revision).toBe(held.appliedRevision);
    await test.drain(resumed);
    expect(since(resumed, 0).map(([frame, base]) => [frame, base])).toEqual([
      ["patch", held.appliedRevision],
    ]);
  });

  // No client keeps the pane, so the hub drops its state and the owner reseeds
  // it on the next open (a parked owner's thaw): equal rows, new objects. The
  // trim at tmux's history-limit is then proved by row value, not identity.
  it("on the same socket at the history cap, after the owner rebuilt its rows (Home, then back)", async () => {
    const test = rig();
    test.shell.print(1_500);
    const viewer = await test.open();
    await test.drain(viewer);
    await test.watch(viewer, 200);
    test.shell.cap = test.shell.history.length;
    const before = viewer.commits.length;
    viewer.connection.setVisibility("hidden");
    await settle();
    test.shell.print(50);
    test.shell.recapture();
    test.owner.commit();
    viewer.connection.setVisibility("visible");
    await test.drain(viewer);
    expect(since(viewer, before).map(([frame]) => frame)).toEqual(["patch"]);
  });

  it("seeds only the tail when a long dwell at the cap printed more than a patch may carry", async () => {
    const test = rig();
    test.shell.print(2_000);
    test.shell.cap = 2_000;
    const viewer = await test.open();
    await test.drain(viewer);
    const before = viewer.commits.length;
    viewer.connection.setVisibility("hidden");
    await settle();
    // 1,700 rows of 40 cells: past TERMINAL_DELIVERY_MAX_PATCH_CELLS.
    test.shell.print(1_700);
    test.shell.recapture();
    test.owner.commit();
    viewer.connection.setVisibility("visible");
    await test.drain(viewer);
    expect(1_700 * COLS).toBeGreaterThan(TERMINAL_DELIVERY_MAX_PATCH_CELLS);
    const back = since(viewer, before);
    expect(back.map(([frame]) => frame)).toEqual(["seed"]);
    // The 200-row tail and the screen, not the 1,700 rows it printed.
    const tailSeedBytes = await seedBytesFor(test, 200);
    expect(back[0]![2]).toBeLessThan(tailSeedBytes * 1.25);
  }, 30_000);

  it("without partial history (no 122), at the history cap after the owner rebuilt its rows", async () => {
    const test = rig();
    test.shell.print(1_500);
    const viewer = await test.open({}, undefined, COMPLETE);
    await test.drain(viewer);
    await test.watch(viewer, 200);
    test.shell.cap = test.shell.history.length;
    const before = viewer.commits.length;
    viewer.connection.setVisibility("hidden");
    await settle();
    test.shell.print(50);
    test.shell.recapture();
    test.owner.commit();
    viewer.connection.setVisibility("visible");
    await test.drain(viewer);
    expect(since(viewer, before).map(([frame]) => frame)).toEqual(["patch"]);
  });

  it("resumed from a lost ACK at the history cap, after the owner reseeded the pane", async () => {
    const test = rig();
    test.shell.print(1_500);
    const viewer = await test.open();
    await test.drain(viewer);
    await test.watch(viewer, 200);
    test.shell.cap = test.shell.history.length;
    test.shell.print(30);
    test.owner.commit();
    await test.drain(viewer, false);
    const held = viewer.state;
    await viewer.connection.close();
    test.shell.print(50);
    const resumed = await test.open(
      {
        resume: {
          deliveryNonce: held.negotiated.deliveryNonce,
          incarnation: held.incarnation!,
          revision: held.appliedRevision,
          hash: held.appliedHash!,
        },
      },
      held,
    );
    await test.drain(resumed);
    expect(since(resumed, 0).map(([frame]) => frame)).toEqual(["patch"]);
  });

  it("still seeds when the patch would pass the patch bound, though smaller than the seed", async () => {
    const test = rig();
    const viewer = await test.open();
    await test.drain(viewer);
    await test.watch(viewer, 2_000, 100);
    const before = viewer.commits.length;
    viewer.connection.setVisibility("hidden");
    await settle();
    // 1,700 rows of 40 cells: past TERMINAL_DELIVERY_MAX_PATCH_CELLS, under the 2,000-row seed.
    test.shell.print(1_700);
    viewer.connection.setVisibility("visible");
    await test.drain(viewer);
    expect(1_700 * COLS).toBeGreaterThan(TERMINAL_DELIVERY_MAX_PATCH_CELLS);
    expect(since(viewer, before).map(([frame]) => frame)).toEqual(["seed"]);
  });

  it("without partial history (no 122), still seeds past the patch bound", async () => {
    const test = rig();
    const viewer = await test.open({}, undefined, COMPLETE);
    await test.drain(viewer);
    await test.watch(viewer, 2_000, 100);
    const before = viewer.commits.length;
    viewer.connection.setVisibility("hidden");
    await settle();
    test.shell.print(1_700);
    viewer.connection.setVisibility("visible");
    await test.drain(viewer);
    expect(since(viewer, before).map(([frame]) => frame)).toEqual(["seed"]);
  });

  it("seeds a client that holds only the 122 tail when the patch would outweigh its seed", async () => {
    const test = rig();
    test.shell.print(1_500);
    const viewer = await test.open();
    await test.drain(viewer);
    const before = viewer.commits.length;
    viewer.connection.setVisibility("hidden");
    await settle();
    // 400 rows of patch against a seed of the 200-row tail and the screen.
    test.shell.print(400);
    viewer.connection.setVisibility("visible");
    await test.drain(viewer);
    expect(since(viewer, before).map(([frame]) => frame)).toEqual(["seed"]);
  });

  // A client without 122 cannot hold this much: its seed would pass the
  // 16 MiB representation bound.
  it("seeds after a rebuild when the proof would compare more than 2^20 cells", async () => {
    const test = rig();
    // 26,300 rows of 40 cells the client never loaded: past TERMINAL_DELIVERY_PROOF_CELLS.
    test.shell.print(26_300);
    expect(26_300 * COLS).toBeGreaterThan(TERMINAL_DELIVERY_PROOF_CELLS);
    const viewer = await test.open();
    await test.drain(viewer);
    const before = viewer.commits.length;
    viewer.connection.setVisibility("hidden");
    await settle();
    test.shell.print(20);
    test.shell.recapture();
    viewer.connection.setVisibility("visible");
    await test.drain(viewer);
    expect(since(viewer, before).map(([frame]) => frame)).toEqual(["seed"]);
  }, 30_000);

  it("still seeds when a patch would not be smaller than the seed", async () => {
    const test = rig();
    const viewer = await test.open();
    await test.drain(viewer);
    // The client holds only the screen; far more printed while it was away.
    const before = viewer.commits.length;
    viewer.connection.setVisibility("hidden");
    await settle();
    test.shell.print(1_000);
    viewer.connection.setVisibility("visible");
    await test.drain(viewer);
    expect(since(viewer, before).map(([frame]) => frame)).toEqual(["seed"]);
  });
});

describe("#978: a seed that replaces a patch carries the 122 tail, not the rows the client loaded", () => {
  // The client opens on 1,500 rows and loads the 200-row tail; then it watches
  // 1,000 more lines print, so it holds 1,200 loaded rows.
  const deep = async (options: TerminalDeliveryOpenOptions = {}) => {
    const test = rig();
    test.shell.print(1_500);
    const viewer = await test.open(options);
    await test.drain(viewer);
    await test.watch(viewer, 1_000);
    expect(viewer.state.canonicalSnapshot!.history.length).toBe(1_200);
    return { test, viewer };
  };

  it("under 126, after a dwell that printed past the patch bound", async () => {
    const { test, viewer } = await deep();
    const before = viewer.commits.length;
    viewer.connection.setVisibility("hidden");
    await settle();
    // 1,700 rows of 40 cells: past TERMINAL_DELIVERY_MAX_PATCH_CELLS.
    test.shell.print(1_700);
    viewer.connection.setVisibility("visible");
    await test.drain(viewer);
    expect(1_700 * COLS).toBeGreaterThan(TERMINAL_DELIVERY_MAX_PATCH_CELLS);
    const back = since(viewer, before);
    expect(back.map(([frame]) => frame)).toEqual(["seed"]);
    expect(viewer.state.canonicalSnapshot!.history.length).toBe(200);
    expect(viewer.state.historyUnloaded!.rows).toBe(1_500 + 1_000 + 1_700 - 200);
    const tailSeedBytes = await seedBytesFor(test, 200);
    expect(back[0]![2]).toBeLessThan(tailSeedBytes * 1.25);
  }, 30_000);

  it("without 126, a reseed keeps the rows the client loaded", async () => {
    const { test, viewer } = await deep({ manyPane: false });
    const before = viewer.commits.length;
    viewer.connection.setVisibility("hidden");
    await settle();
    // Rows rebuilt from a capture: not a proved trim without 126, so a seed.
    test.shell.print(50);
    test.shell.recapture();
    test.owner.commit();
    viewer.connection.setVisibility("visible");
    await test.drain(viewer);
    expect(since(viewer, before).map(([frame]) => frame)).toEqual(["seed"]);
    expect(viewer.state.canonicalSnapshot!.history.length).toBe(1_200);
  }, 30_000);
});
