import { describe, expect, it } from "vitest";
import type {
  CanonicalTerminalReplicaUpdate,
  TerminalDeliveryAck,
  TerminalDeliveryEnvelope,
  TerminalDeliveryOffer,
  TerminalDeliveryServerMessage,
  TerminalReplicaPatchPayload,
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
  decodeBinarySemanticTerminalUpdate,
  hashTerminalReplicaSnapshot,
  hashTerminalReplicaTombstone,
  TerminalDeliveryAssembler,
} from "@tmux-ide/core";
import {
  SessionRuntimeTerminalDeliveryHub,
  type TerminalDeliveryConnection,
  type TerminalDeliverySourceOwner,
} from "./terminal-delivery-hub.ts";
import {
  SYSTEM_SESSION_RUNTIME_SCHEDULER,
  type SessionRuntimeScheduler,
} from "./runtime-scheduler.ts";
import type { SessionRuntimeTraceContext } from "./runtime-observability.ts";

const generation = "00000000-0000-4000-8000-000000000001";
const MANY_PANE: TerminalDeliveryOffer = {
  protocolVersions: [1, 126],
  encodings: ["semantic-v1"],
  richPlacements: false,
};
const TODAY: TerminalDeliveryOffer = {
  protocolVersions: [1],
  encodings: ["semantic-v1"],
  richPlacements: false,
};

class Owner implements TerminalDeliverySourceOwner {
  listener: ((update: CanonicalTerminalReplicaUpdate, trace: null) => void) | null = null;
  subscriptions = 0;
  closes = 0;
  stale = false;
  constructor(readonly pane: string) {}
  async subscribeSource(
    listener: (
      update: CanonicalTerminalReplicaUpdate,
      trace: SessionRuntimeTraceContext | null,
    ) => void,
  ) {
    this.subscriptions += 1;
    this.listener = listener;
    return {
      generation,
      semanticPaneId: this.pane,
      close: async () => {
        this.closes += 1;
      },
    };
  }
  emit(update: CanonicalTerminalReplicaUpdate): void {
    this.listener?.(update, null);
  }
}

function seed(pane: string, revision: number, x = 0): CanonicalTerminalReplicaUpdate {
  const blank = blankTerminalReplicaSnapshot(2, 1);
  const snapshot = { ...blank, cursor: { ...blank.cursor, x } };
  return {
    type: "terminal.seed",
    workspaceName: "workspace",
    semanticPaneId: pane,
    generation,
    incarnation: `${generation}:0`,
    revision,
    cols: 2,
    rows: 1,
    stateHash: hashTerminalReplicaSnapshot(snapshot),
    hashAlgorithm: "fnv1a64-v1",
    snapshot,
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
  for (let turn = 0; turn < 4; turn++) await new Promise((resolve) => setImmediate(resolve));
}

/** Timers run only when a test fires them; everything else is the system's. */
function rig() {
  const owners = new Map<string, Owner>();
  const made: string[] = [];
  const timers: { task: () => void; delayMs: number; cancelled: boolean }[] = [];
  const scheduler: SessionRuntimeScheduler = {
    ...SYSTEM_SESSION_RUNTIME_SCHEDULER,
    timer: (task, delayMs) => {
      const timer = { task, delayMs, cancelled: false };
      timers.push(timer);
      return { cancel: () => (timer.cancelled = true) };
    },
  };
  const hub = new SessionRuntimeTerminalDeliveryHub(
    generation,
    "workspace",
    (pane) => {
      made.push(pane);
      let owner = owners.get(pane);
      if (!owner) owners.set(pane, (owner = new Owner(pane)));
      return owner;
    },
    { scheduler },
  );
  const inbox = new Map<string, TerminalDeliveryServerMessage[]>();
  const open = async (
    pane: string,
    offer: TerminalDeliveryOffer,
    initialVisibility?: "visible" | "background" | "hidden",
    client = "stream",
    selection = true,
  ): Promise<TerminalDeliveryConnection> => {
    const messages: TerminalDeliveryServerMessage[] = [];
    inbox.set(pane, messages);
    return hub.open(
      client,
      pane,
      offer,
      (message) => {
        messages.push(message);
      },
      undefined,
      undefined,
      { manyPane: selection, ...(initialVisibility ? { initialVisibility } : {}) },
    );
  };
  const envelopes = (pane: string) =>
    (inbox.get(pane) ?? []).filter(
      (message): message is TerminalDeliveryEnvelope => message.type === "terminal.delivery",
    );
  const pendingDelays = () => timers.filter((timer) => !timer.cancelled).map((t) => t.delayMs);
  const fire = (delayMs: number) => {
    for (const timer of timers.splice(0))
      if (timer.cancelled) continue;
      else if (timer.delayMs === delayMs) timer.task();
      else timers.push(timer);
  };
  const owner = (pane: string) => owners.get(pane);
  return { hub, open, envelopes, owner, made, pendingDelays, fire };
}

describe("capability 126: a pane whose source ends", () => {
  function tombstone(
    pane: string,
    revision: number,
    reason: "pane-closed" | "session-restarted",
  ): CanonicalTerminalReplicaUpdate {
    return {
      type: "terminal.tombstone",
      workspaceName: "workspace",
      semanticPaneId: pane,
      generation,
      incarnation: `${generation}:0`,
      baseRevision: revision - 1,
      revision,
      cols: 2,
      rows: 1,
      hashAlgorithm: "fnv1a64-v1",
      stateHash: hashTerminalReplicaTombstone(reason),
      tombstone: { reason },
    };
  }

  it.each([
    ["session-restarted", ["state-too-large"]],
    ["pane-closed", ["source-closed"]],
  ] as const)("%s sends %j", async (reason, faults) => {
    const { hub, owner, fire } = rig();
    const messages: TerminalDeliveryServerMessage[] = [];
    await hub.open(
      "stream",
      "pane-a",
      MANY_PANE,
      (message) => {
        messages.push(message);
      },
      undefined,
      undefined,
      { manyPane: true },
    );
    owner("pane-a")!.emit(seed("pane-a", 0));
    await settle();
    // The seed is not acknowledged: a final state cannot be delivered.
    owner("pane-a")!.emit(tombstone("pane-a", 1, reason));
    await settle();
    fire(0);
    await settle();
    expect(
      messages.flatMap((message) =>
        message.type === "terminal.delivery.fault" ? [message.reason] : [],
      ),
    ).toEqual(faults);
  });

  it.each([
    ["alone", false],
    ["with another client on the pane", true],
  ])("reopens on the new source, %s", async (_name, shared) => {
    const { hub, open, envelopes, owner, fire } = rig();
    let reopened: Promise<TerminalDeliveryConnection> | undefined;
    let subscribed = 0;
    await hub.open(
      "stream",
      "pane-a",
      MANY_PANE,
      (message) => {
        if (message.type !== "terminal.delivery.fault") return;
        subscribed = owner("pane-a")!.subscriptions;
        reopened = open("pane-a", MANY_PANE, undefined, "stream-again");
      },
      undefined,
      undefined,
      { manyPane: true },
    );
    if (shared) await open("pane-a", MANY_PANE, undefined, "stream-other");
    owner("pane-a")!.emit(seed("pane-a", 0));
    await settle();
    owner("pane-a")!.emit(tombstone("pane-a", 1, "session-restarted"));
    await settle();
    expect(reopened).toBeUndefined();
    fire(0);
    await settle();
    await reopened;
    expect(owner("pane-a")!.subscriptions).toBe(subscribed + 1);
    owner("pane-a")!.emit(seed("pane-a", 2));
    await settle();
    expect(envelopes("pane-a").at(-1)!.canonicalRevision).toBe(2);
  });
});

describe("capability 126: a pane's source while a client is opening it", () => {
  it("is released when a hidden client takes over a visible one's delivery", async () => {
    const { hub, open, owner } = rig();
    const first = await open("pane-a", MANY_PANE);
    if (!first.negotiation.accepted) throw new Error("not negotiated");
    // The socket was lost: the pane comes back as a status pane, with a cursor
    // that names the delivery still open here.
    await hub.open("stream-again", "pane-a", MANY_PANE, () => {}, undefined, undefined, {
      manyPane: true,
      initialVisibility: "hidden",
      resume: {
        deliveryNonce: first.negotiation.negotiated.deliveryNonce,
        incarnation: `${generation}:0`,
        revision: 0,
        hash: hashTerminalReplicaSnapshot(blankTerminalReplicaSnapshot(2, 1)),
      },
    });
    await settle();
    expect(owner("pane-a")!.subscriptions).toBe(1);
    expect(owner("pane-a")!.closes).toBe(1);
  });

  it("stays when the client that asked for it hides first", async () => {
    const { open, owner } = rig();
    const first = await open("pane-a", MANY_PANE, "hidden");
    first.setVisibility("visible");
    const second = open("pane-a", MANY_PANE, undefined, "stream-again");
    first.setVisibility("hidden");
    await second;
    await settle();
    expect(owner("pane-a")!.subscriptions - owner("pane-a")!.closes).toBe(1);
  });

  it("closes with its last client while another pane is opening", async () => {
    const { open, owner } = rig();
    const first = await open("pane-a", MANY_PANE);
    const other = open("pane-b", MANY_PANE);
    await first.close();
    expect(owner("pane-a")!.closes).toBe(1);
    await other;
    expect(owner("pane-b")!.closes).toBe(0);
  });
});

describe("capability 126: visible, warm and status panes (#975)", () => {
  it("a status pane makes no owner, subscribes no source and gets no seed", async () => {
    const { open, envelopes, made } = rig();
    const connection = await open("pane-a", MANY_PANE, "hidden");
    expect(connection.negotiation.accepted).toBe(true);
    await settle();
    expect(made).toEqual([]);
    expect(envelopes("pane-a")).toEqual([]);
  });

  it("a status pane made visible subscribes once and gets one seed", async () => {
    const { open, envelopes, owner } = rig();
    const connection = await open("pane-a", MANY_PANE, "hidden");
    connection.setVisibility("visible");
    await settle();
    expect(owner("pane-a")!.subscriptions).toBe(1);
    owner("pane-a")!.emit(seed("pane-a", 4));
    await settle();
    expect(
      envelopes("pane-a").map((envelope) => [envelope.frame, envelope.canonicalRevision]),
    ).toEqual([["seed", 4]]);
  });

  it("a hidden 126 pane releases its source and sends nothing more", async () => {
    const { open, envelopes, owner } = rig();
    const connection = await open("pane-a", MANY_PANE);
    owner("pane-a")!.emit(seed("pane-a", 0));
    await settle();
    connection.ack(ack(envelopes("pane-a")[0]!));
    connection.setVisibility("hidden");
    await settle();
    expect(owner("pane-a")!.closes).toBe(1);
    for (let revision = 1; revision <= 20; revision++)
      owner("pane-a")!.emit(seed("pane-a", revision, revision % 2));
    await settle();
    expect(envelopes("pane-a")).toHaveLength(1);
  });

  it("without 126 a hidden pane keeps its source (today's path)", async () => {
    const { open, envelopes, owner } = rig();
    const connection = await open("pane-a", TODAY, "hidden");
    owner("pane-a")!.emit(seed("pane-a", 0));
    await settle();
    expect(envelopes("pane-a")).toHaveLength(1);
    connection.ack(ack(envelopes("pane-a")[0]!));
    connection.setVisibility("hidden");
    await settle();
    expect(owner("pane-a")!.closes).toBe(0);
  });

  it("holds a stale owner's retained seed until its reseed lands", async () => {
    const { open, envelopes, owner } = rig();
    const connection = await open("pane-a", MANY_PANE, "hidden");
    connection.setVisibility("visible");
    await settle();
    const source = owner("pane-a")!;
    source.stale = true;
    source.emit(seed("pane-a", 3, 0));
    await settle();
    expect(envelopes("pane-a")).toEqual([]);
    source.stale = false;
    source.emit(seed("pane-a", 4, 1));
    await settle();
    expect(
      envelopes("pane-a").map((envelope) => [envelope.frame, envelope.canonicalRevision]),
    ).toEqual([["seed", 4]]);
  });

  it("a warm pane gets its newest state on the 250 ms cadence, today's background on 100 ms", async () => {
    const warm = rig();
    await warm.open("pane-a", MANY_PANE, "background");
    warm.owner("pane-a")!.emit(seed("pane-a", 0));
    await settle();
    expect(warm.envelopes("pane-a")).toEqual([]);
    expect(warm.pendingDelays()).toEqual([250]);
    warm.fire(250);
    await settle();
    expect(warm.envelopes("pane-a")).toHaveLength(1);

    const today = rig();
    const connection = await today.open("pane-a", TODAY);
    connection.setVisibility("background");
    today.owner("pane-a")!.emit(seed("pane-a", 0));
    await settle();
    expect(today.pendingDelays()).toEqual([100]);
  });

  it("keeps at most four warm panes per connection: a fifth makes the oldest a status pane", async () => {
    const { hub, open, owner } = rig();
    const panes = ["pane-1", "pane-2", "pane-3", "pane-4", "pane-5"];
    for (const pane of panes) await open(pane, MANY_PANE, "background");
    await settle();
    const visibility = Object.fromEntries(
      hub.convergenceSnapshot().clients.map((client) => [client.semanticPaneId, client.visibility]),
    );
    expect(visibility).toEqual({
      "pane-1": "hidden",
      "pane-2": "background",
      "pane-3": "background",
      "pane-4": "background",
      "pane-5": "background",
    });
    expect(owner("pane-1")!.closes).toBe(1);
    expect(panes.slice(1).map((pane) => owner(pane)!.closes)).toEqual([0, 0, 0, 0]);
  });

  it("another connection's warm panes do not count against this one's four", async () => {
    const { hub, open } = rig();
    for (const pane of ["pane-1", "pane-2", "pane-3", "pane-4"])
      await open(pane, MANY_PANE, "background", "stream-a");
    await open("pane-5", MANY_PANE, "background", "stream-b");
    expect(hub.convergenceSnapshot().clients.every((c) => c.visibility === "background")).toBe(
      true,
    );
  });

  it("pressure pauses warm panes, then makes them status panes; visible panes keep flowing", async () => {
    const { hub, open, envelopes, owner, pendingDelays, fire } = rig();
    const shown = await open("pane-v", MANY_PANE, "visible");
    const warm = await open("pane-w", MANY_PANE, "background");
    shown.pressure!("pause-warm");
    owner("pane-w")!.emit(seed("pane-w", 0));
    owner("pane-v")!.emit(seed("pane-v", 0));
    await settle();
    expect(pendingDelays()).toEqual([]);
    expect(envelopes("pane-v")).toHaveLength(1);
    warm.pressure!("clear");
    expect(pendingDelays()).toEqual([250]);
    warm.pressure!("demote-warm");
    fire(250);
    await settle();
    expect(envelopes("pane-w")).toEqual([]);
    expect(owner("pane-w")!.closes).toBe(1);
    expect(owner("pane-v")!.closes).toBe(0);
    expect(
      hub.convergenceSnapshot().clients.find((c) => c.semanticPaneId === "pane-w")!.visibility,
    ).toBe("hidden");
    expect(shown.onScreen!()).toBe(true);
    expect(warm.onScreen!()).toBe(false);
  });

  it("a client that offers 126 without a many-pane selection gets today's path (review round 1)", async () => {
    // The pane stream applies 126 only with a selection; the hub must agree,
    // or such a client gets released sources and the warm cap with no ladder.
    const { open, envelopes, owner, made } = rig();
    const connection = await open("pane-a", MANY_PANE, "hidden", "stream", false);
    await settle();
    expect(made).toEqual(["pane-a"]);
    owner("pane-a")!.emit(seed("pane-a", 0));
    await settle();
    expect(envelopes("pane-a")).toHaveLength(1);
    connection.ack(ack(envelopes("pane-a")[0]!));
    connection.setVisibility("hidden");
    await settle();
    expect(owner("pane-a")!.closes).toBe(0);
    expect(connection.pressure).toBeUndefined();
    expect(connection.onScreen).toBeUndefined();
  });

  it("offers no pressure or on-screen hooks without 126", async () => {
    const { open } = rig();
    const connection = await open("pane-a", TODAY);
    expect(connection.pressure).toBeUndefined();
    expect(connection.onScreen).toBeUndefined();
  });
});

describe("capability 126: the scroll operation in binary patches (#975)", () => {
  const COLS = 4;
  const row = (text: string): TerminalReplicaRow => {
    const blank = blankTerminalReplicaSnapshot(COLS, 1).grid[0]!;
    return {
      wrapped: false,
      cells: blank.cells.map((cell, index) => ({ ...cell, grapheme: text[index] ?? " " })),
    };
  };
  const before: TerminalReplicaSnapshot = {
    ...blankTerminalReplicaSnapshot(COLS, 3),
    grid: ["AAAA", "BBBB", "CCCC"].map(row),
    history: [row("0000")],
  };
  const canonical = (
    baseRevision: number,
    target: TerminalReplicaSnapshot,
    patch: TerminalReplicaPatchPayload,
  ): CanonicalTerminalReplicaUpdate => ({
    type: "terminal.patch",
    workspaceName: "workspace",
    semanticPaneId: "pane-a",
    generation,
    incarnation: `${generation}:0`,
    baseRevision,
    revision: baseRevision + 1,
    cols: COLS,
    rows: 3,
    stateHash: hashTerminalReplicaSnapshot(target),
    hashAlgorithm: "fnv1a64-v1",
    patch,
  });
  const seeded: CanonicalTerminalReplicaUpdate = {
    type: "terminal.seed",
    workspaceName: "workspace",
    semanticPaneId: "pane-a",
    generation,
    incarnation: `${generation}:0`,
    revision: 0,
    cols: COLS,
    rows: 3,
    stateHash: hashTerminalReplicaSnapshot(before),
    hashAlgorithm: "fnv1a64-v1",
    snapshot: before,
  };
  // A one-line scroll as the replica publishes it: every row index changed.
  const after: TerminalReplicaSnapshot = {
    ...before,
    grid: [before.grid[1]!, before.grid[2]!, row("DDDD")],
    history: [...before.history, before.grid[0]!],
  };
  const scrolled = canonical(0, after, {
    rows: after.grid.map((line, index) => ({ index, row: line })),
    historyDelta: { trim: 0, append: [before.grid[0]!] },
  });
  // The same scroll on the alternate screen: no row joins history.
  const alternate: TerminalReplicaSnapshot = { ...after, history: before.history };
  const alternateScrolled = canonical(0, alternate, {
    rows: alternate.grid.map((line, index) => ({ index, row: line })),
  });

  async function run(protocolVersions: number[], next = scrolled, selection = true) {
    const { hub, owner } = rig();
    const messages: TerminalDeliveryServerMessage[] = [];
    const connection = await hub.open(
      "stream",
      "pane-a",
      { protocolVersions, encodings: ["semantic-compact-v1"], richPlacements: false },
      (message) => {
        messages.push(message);
      },
      undefined,
      undefined,
      { manyPane: selection },
    );
    if (!connection.negotiation.accepted) throw new Error("expected negotiation");
    let state = createTerminalDeliveryClientState(
      connection.negotiation.negotiated,
      "workspace",
      "pane-a",
    );
    const commit = () => {
      const envelope = messages.findLast(
        (message): message is TerminalDeliveryEnvelope => message.type === "terminal.delivery",
      )!;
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
      const completed = completeTerminalDelivery(admitted, assembler);
      const committed = commitTerminalDelivery(admitted, completed);
      state = committed.state;
      connection.ack(committed.ack);
      return { envelope, decoded: decodeBinarySemanticTerminalUpdate(assembler.complete()) };
    };
    owner("pane-a")!.emit(seeded);
    await settle();
    commit();
    owner("pane-a")!.emit(next);
    await settle();
    const delivered = commit();
    if (delivered.decoded.frame !== "patch") throw new Error("expected a patch");
    return {
      patch: delivered.decoded.patch,
      hash: state.appliedHash,
      snapshot: state.canonicalSnapshot,
      envelope: delivered.envelope,
    };
  }

  it("sends a 126 binary client one scroll and the new row, landing on the exact hash", async () => {
    const { patch, hash } = await run([1, 109, 126]);
    expect(patch.scroll).toEqual({ up: 1, intoHistory: true });
    expect(patch.rows.map((change) => change.index)).toEqual([2]);
    expect(patch.historyDelta).toBeUndefined();
    expect(hash).toBe(hashTerminalReplicaSnapshot(after));
  });

  it("sends today's client today's patch: every row, no scroll", async () => {
    const { patch, hash } = await run([1, 109]);
    expect(patch.scroll).toBeUndefined();
    expect(patch.rows).toHaveLength(3);
    expect(hash).toBe(hashTerminalReplicaSnapshot(after));
  });

  it("sends no scroll to a client that offers 126 without a many-pane selection", async () => {
    const { patch, hash } = await run([1, 109, 126], scrolled, false);
    expect(patch.scroll).toBeUndefined();
    expect(patch.rows).toHaveLength(3);
    expect(hash).toBe(hashTerminalReplicaSnapshot(after));
  });

  it("scrolls a partial-history (122) client's loaded rows, landing on its exact hash", async () => {
    const { patch, envelope, hash } = await run([1, 109, 122, 126]);
    expect(patch.scroll).toEqual({ up: 1, intoHistory: true });
    expect(patch.rows.map((change) => change.index)).toEqual([2]);
    expect(envelope.history).toBe("partial");
    expect(hash).toBe(hashTerminalReplicaSnapshot(after));
  });

  it("keeps the plain patch on the alternate screen, where no row joins history", async () => {
    const { patch, hash } = await run([1, 109, 126], alternateScrolled);
    expect(patch.scroll).toBeUndefined();
    expect(patch.rows).toHaveLength(3);
    expect(hash).toBe(hashTerminalReplicaSnapshot(alternate));
  });

  it("resends a held row that changed while the screen scrolled", async () => {
    const edited: TerminalReplicaSnapshot = {
      ...after,
      grid: [after.grid[0]!, row("XXXX"), after.grid[2]!],
    };
    const { patch, hash } = await run(
      [1, 109, 126],
      canonical(0, edited, {
        rows: edited.grid.map((line, index) => ({ index, row: line })),
        historyDelta: { trim: 0, append: [before.grid[0]!] },
      }),
    );
    expect(patch.scroll).toEqual({ up: 1, intoHistory: true });
    expect(patch.rows.map((change) => change.index)).toEqual([1, 2]);
    expect(hash).toBe(hashTerminalReplicaSnapshot(edited));
  });

  it("never scrolls a top row into history when another row joined it", async () => {
    // The screen moved up one row, but the row that joined history is not the
    // row that left the client's top. A scroll would put "AAAA" where "ZZZZ"
    // belongs (review round 1).
    const joined: TerminalReplicaSnapshot = {
      ...after,
      history: [...before.history, row("ZZZZ")],
    };
    const { patch, hash, snapshot } = await run(
      [1, 109, 126],
      canonical(0, joined, {
        rows: joined.grid.map((line, index) => ({ index, row: line })),
        historyDelta: { trim: 0, append: [row("ZZZZ")] },
      }),
    );
    expect(patch.scroll).toBeUndefined();
    expect(
      snapshot?.history.map((line) => line.cells.map((cell) => cell.grapheme).join("")),
    ).toEqual(["0000", "ZZZZ"]);
    expect(hash).toBe(hashTerminalReplicaSnapshot(joined));
  });

  it("keeps the plain patch when a scroll would not send fewer rows", async () => {
    const rewritten: TerminalReplicaSnapshot = {
      ...after,
      grid: ["XXXX", "YYYY", "DDDD"].map(row),
    };
    const { patch, hash } = await run(
      [1, 109, 126],
      canonical(0, rewritten, {
        rows: rewritten.grid.map((line, index) => ({ index, row: line })),
        historyDelta: { trim: 0, append: [before.grid[0]!] },
      }),
    );
    expect(patch.scroll).toBeUndefined();
    expect(patch.rows).toHaveLength(3);
    expect(hash).toBe(hashTerminalReplicaSnapshot(rewritten));
  });
});
