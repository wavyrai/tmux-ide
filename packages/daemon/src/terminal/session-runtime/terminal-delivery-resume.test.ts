import { describe, expect, it } from "vitest";
import type {
  CanonicalTerminalReplicaUpdate,
  TerminalDeliveryAck,
  TerminalDeliveryEnvelope,
  TerminalDeliveryOffer,
  TerminalDeliveryServerMessage,
} from "@tmux-ide/contracts";
import { blankTerminalReplicaSnapshot, hashTerminalReplicaSnapshot } from "@tmux-ide/core";
import {
  SessionRuntimeTerminalDeliveryHub,
  TERMINAL_DELIVERY_MAX_RESUME_BYTES,
  TERMINAL_DELIVERY_RESUME_HOLD_MS,
  type TerminalDeliveryOpenOptions,
  type TerminalDeliverySourceOwner,
} from "./terminal-delivery-hub.ts";
import {
  SYSTEM_SESSION_RUNTIME_SCHEDULER,
  type SessionRuntimeScheduler,
} from "./runtime-scheduler.ts";
import type { SessionRuntimeTraceContext } from "./runtime-observability.ts";
import { DAEMON_HISTORY_ROW_CAP } from "./terminal-interpreter-backend.ts";

const generation = "00000000-0000-4000-8000-000000000001";
const incarnation = `${generation}:0`;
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
        this.listener = null;
      },
    };
  }
  emit(update: CanonicalTerminalReplicaUpdate): void {
    this.listener?.(update, null);
  }
}

/** A 2x1 pane whose cursor sits at `x`: equal `x`, equal state and hash. */
function seed(
  pane: string,
  revision: number,
  x = 0,
  owner = incarnation,
): CanonicalTerminalReplicaUpdate {
  const blank = blankTerminalReplicaSnapshot(2, 1);
  const snapshot = { ...blank, cursor: { ...blank.cursor, x } };
  return {
    type: "terminal.seed",
    workspaceName: "workspace",
    semanticPaneId: pane,
    generation,
    incarnation: owner,
    revision,
    cols: 2,
    rows: 1,
    stateHash: hashTerminalReplicaSnapshot(snapshot),
    hashAlgorithm: "fnv1a64-v1",
    snapshot,
  };
}

/** A character typed into the first cell of seed(pane, 2, 0), as the owner's patch. */
function typed(pane: string, revision: number, char: string): CanonicalTerminalReplicaUpdate {
  const blank = blankTerminalReplicaSnapshot(2, 1);
  const row = {
    ...blank.grid[0]!,
    cells: [{ ...blank.grid[0]!.cells[0]!, grapheme: char }, blank.grid[0]!.cells[1]!],
  };
  const snapshot = { ...blank, grid: [row] };
  return {
    type: "terminal.patch",
    workspaceName: "workspace",
    semanticPaneId: pane,
    generation,
    incarnation,
    baseRevision: revision - 1,
    revision,
    cols: 2,
    rows: 1,
    patch: { rows: [{ index: 0, row }] },
    stateHash: hashTerminalReplicaSnapshot(snapshot),
    hashAlgorithm: "fnv1a64-v1",
  } as CanonicalTerminalReplicaUpdate;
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
      let owner = owners.get(pane);
      if (!owner) owners.set(pane, (owner = new Owner(pane)));
      return owner;
    },
    { scheduler },
  );
  const open = async (
    pane: string,
    options: TerminalDeliveryOpenOptions & { offer?: TerminalDeliveryOffer; client?: string } = {},
  ) => {
    const { offer = MANY_PANE, client = "stream", ...rest } = options;
    const messages: TerminalDeliveryServerMessage[] = [];
    const connection = await hub.open(
      client,
      pane,
      offer,
      (message) => {
        messages.push(message);
      },
      undefined,
      undefined,
      { manyPane: true, ...rest },
    );
    const envelopes = () =>
      messages.filter(
        (message): message is TerminalDeliveryEnvelope => message.type === "terminal.delivery",
      );
    return { connection, envelopes, messages };
  };
  const fire = (delayMs: number) => {
    for (const timer of timers.splice(0))
      if (timer.cancelled) continue;
      else if (timer.delayMs === delayMs) timer.task();
      else timers.push(timer);
  };
  const pending = (delayMs: number) =>
    timers.filter((timer) => !timer.cancelled && timer.delayMs === delayMs).length;
  const owner = (pane: string) => owners.get(pane)!;
  return { hub, open, fire, pending, owner };
}

type Rig = ReturnType<typeof rig>;
const frames = (envelopes: () => TerminalDeliveryEnvelope[]) =>
  envelopes().map((envelope) => [
    envelope.frame,
    envelope.baseRevision,
    envelope.canonicalRevision,
  ]);

/**
 * A 126 stream that saw pane-a at revision 2 (cursor at 1), acknowledged it,
 * and closed. Returns the cursor its client holds.
 */
async function acknowledgedThenClosed(
  { open, owner }: Rig,
  offer: TerminalDeliveryOffer = MANY_PANE,
  selection = true,
) {
  const { connection, envelopes } = await open("pane-a", { offer, manyPane: selection });
  owner("pane-a").emit(seed("pane-a", 2, 1));
  await settle();
  const delivered = envelopes()[0]!;
  connection.ack(ack(delivered));
  await connection.close();
  return {
    deliveryNonce: delivered.deliveryNonce,
    incarnation: delivered.incarnation,
    revision: delivered.canonicalRevision,
    hash: delivered.canonicalStateHash,
  };
}

describe("#978: a 126 pane hidden and shown again on the same socket", () => {
  it("gets nothing when unchanged and a patch from its acknowledged base when changed, never a seed", async () => {
    const { open, owner } = rig();
    const { connection, envelopes } = await open("pane-a");
    owner("pane-a").emit(seed("pane-a", 2, 1));
    await settle();
    connection.ack(ack(envelopes()[0]!));
    connection.setVisibility("hidden");
    await settle();
    expect(owner("pane-a").closes).toBe(1);

    // Back: the source's first frame is the state the client already holds.
    connection.setVisibility("visible");
    await settle();
    expect(owner("pane-a").subscriptions).toBe(2);
    owner("pane-a").emit(seed("pane-a", 2, 1));
    await settle();
    expect(frames(envelopes)).toEqual([["seed", null, 2]]);

    // The owner's return reseed with new content: a patch from revision 2.
    owner("pane-a").emit(seed("pane-a", 3, 0));
    await settle();
    expect(frames(envelopes)).toEqual([
      ["seed", null, 2],
      ["patch", 2, 3],
    ]);
  });
});

describe("#978: the resume cursor on a new socket", () => {
  it("resumes from the held base: nothing while unchanged, then a patch, and says resumed", async () => {
    const test = rig();
    const cursor = await acknowledgedThenClosed(test);
    const held = test.hub.metrics().resumeBases;
    const { connection, envelopes } = await test.open("pane-a", { resume: cursor });
    test.owner("pane-a").emit(seed("pane-a", 2, 1));
    await settle();
    expect(frames(envelopes)).toEqual([]);
    test.owner("pane-a").emit(seed("pane-a", 3, 0));
    await settle();
    expect(frames(envelopes)).toEqual([["patch", 2, 3]]);
    expect(connection.resumed).toEqual({ revision: 2, hash: cursor.hash });
    expect([held, test.hub.metrics().resumeBases]).toEqual([1, 0]);
  });

  it("sends a patch first when the pane moved on while the client was away", async () => {
    const test = rig();
    const cursor = await acknowledgedThenClosed(test);
    const { connection, envelopes } = await test.open("pane-a", { resume: cursor });
    test.owner("pane-a").emit(seed("pane-a", 5, 0));
    await settle();
    expect(frames(envelopes)).toEqual([["patch", 2, 5]]);
    expect(connection.resumed).toEqual({ revision: 2, hash: cursor.hash });
  });

  it("resumes a pane that reopens as a status pane once it is shown", async () => {
    const test = rig();
    const cursor = await acknowledgedThenClosed(test);
    const { connection, envelopes } = await test.open("pane-a", {
      resume: cursor,
      initialVisibility: "hidden",
    });
    connection.setVisibility("visible");
    await settle();
    test.owner("pane-a").emit(seed("pane-a", 4, 0));
    await settle();
    expect(frames(envelopes)).toEqual([["patch", 2, 4]]);
    expect(connection.resumed).toEqual({ revision: 2, hash: cursor.hash });
  });

  it.each([
    ["a wrong hash", { hash: "ffffffffffffffff" }],
    ["a wrong incarnation", { incarnation: `${generation}:9` }],
    ["a wrong revision", { revision: 1 }],
    ["an unknown delivery nonce", { deliveryNonce: "00000000-0000-4000-8000-0000000000ff" }],
  ])("seeds a cursor with %s", async (_name, change) => {
    const test = rig();
    const cursor = await acknowledgedThenClosed(test);
    const { connection, envelopes } = await test.open("pane-a", {
      resume: { ...cursor, ...change },
    });
    expect(connection.resumed).toBeUndefined();
    test.owner("pane-a").emit(seed("pane-a", 2, 1));
    await settle();
    expect(frames(envelopes)).toEqual([["seed", null, 2]]);
  });

  it("seeds another pane that names this pane's cursor", async () => {
    const test = rig();
    const cursor = await acknowledgedThenClosed(test);
    const { connection, envelopes } = await test.open("pane-b", { resume: cursor });
    expect(connection.resumed).toBeUndefined();
    test.owner("pane-b").emit(seed("pane-b", 2, 1));
    await settle();
    expect(frames(envelopes)).toEqual([["seed", null, 2]]);
  });

  it("seeds when the pane's owner was recreated under a new incarnation", async () => {
    const test = rig();
    const cursor = await acknowledgedThenClosed(test);
    // Another client keeps the pane, now in a new incarnation, before the resume.
    // Revisions carry on across incarnations (the registry's clock), so this is 5.
    const other = await test.open("pane-a", { client: "other" });
    test.owner("pane-a").emit(seed("pane-a", 5, 1, `${generation}:1`));
    await settle();
    expect(frames(other.envelopes)).toEqual([["seed", null, 5]]);
    const { connection, envelopes } = await test.open("pane-a", { resume: cursor });
    expect(connection.resumed).toBeUndefined();
    await settle();
    expect(frames(envelopes)).toEqual([["seed", null, 5]]);
  });

  it("seeds a cursor whose stream negotiates another encoding", async () => {
    const test = rig();
    const cursor = await acknowledgedThenClosed(test);
    const { connection } = await test.open("pane-a", {
      resume: cursor,
      offer: { ...MANY_PANE, encodings: ["semantic-compact-v1"] },
    });
    expect(connection.resumed).toBeUndefined();
  });

  it("seeds a cursor past the 60 s hold, and the hold's timer drops the base", async () => {
    const test = rig();
    const cursor = await acknowledgedThenClosed(test);
    expect(TERMINAL_DELIVERY_RESUME_HOLD_MS).toBe(60_000);
    expect(test.pending(60_000)).toBe(1);
    test.fire(60_000);
    expect(test.hub.metrics()).toMatchObject({ resumeBases: 0, resumeBaseBytes: 0 });
    const { connection, envelopes } = await test.open("pane-a", { resume: cursor });
    expect(connection.resumed).toBeUndefined();
    test.owner("pane-a").emit(seed("pane-a", 2, 1));
    await settle();
    expect(frames(envelopes)).toEqual([["seed", null, 2]]);
  });

  it("uses a cursor once: the second open with it gets a seed", async () => {
    const test = rig();
    const cursor = await acknowledgedThenClosed(test);
    const first = await test.open("pane-a", { resume: cursor });
    const second = await test.open("pane-a", { resume: cursor, client: "second" });
    test.owner("pane-a").emit(seed("pane-a", 2, 1));
    await settle();
    expect(frames(first.envelopes)).toEqual([]);
    expect(frames(second.envelopes)).toEqual([["seed", null, 2]]);
    expect(first.connection.resumed).toEqual({ revision: 2, hash: cursor.hash });
    expect(second.connection.resumed).toBeUndefined();
    expect(test.pending(60_000)).toBe(0);
  });

  it("holds nothing for a client without 126 and ignores its cursor (today's path)", async () => {
    for (const [offer, selection] of [
      [TODAY, true],
      [MANY_PANE, false],
    ] as const) {
      const test = rig();
      await acknowledgedThenClosed(test, offer, selection);
      expect(test.hub.metrics().resumeBases).toBe(0);
      expect(test.pending(60_000)).toBe(0);
      // Even a base a 126 client left behind is not resumed without 126.
      const kept = await acknowledgedThenClosed(test);
      const { connection, envelopes } = await test.open("pane-a", {
        offer,
        manyPane: selection,
        resume: kept,
      });
      expect(connection.resumed).toBeUndefined();
      test.owner("pane-a").emit(seed("pane-a", 2, 1));
      await settle();
      expect(frames(envelopes)).toEqual([["seed", null, 2]]);
      expect(test.hub.metrics().resumeBases).toBe(1);
    }
  });

  it("holds nothing for a client whose last word was a NACK (a reseed is required)", async () => {
    const { hub, open, owner } = rig();
    const { connection, envelopes } = await open("pane-a");
    // Another client keeps revision 2 as its base, so the hub keeps its record.
    const other = await open("pane-a", { client: "other" });
    owner("pane-a").emit(seed("pane-a", 2, 1));
    await settle();
    connection.ack(ack(envelopes()[0]!));
    other.connection.ack(ack(other.envelopes()[0]!));
    owner("pane-a").emit(seed("pane-a", 3, 0));
    await settle();
    const patch = envelopes()[1]!;
    connection.nack({
      type: "terminal.delivery.nack",
      workspaceName: patch.workspaceName,
      semanticPaneId: patch.semanticPaneId,
      generation: patch.generation,
      incarnation: patch.incarnation,
      deliveryNonce: patch.deliveryNonce,
      transactionId: patch.transactionId,
      reason: "hash-mismatch",
      appliedRevision: 2,
    });
    await connection.close();
    expect(hub.metrics().resumeBases).toBe(0);
  });

  it("refuses a second resume into a pane that already holds another incarnation's base", async () => {
    const test = rig();
    const old = await acknowledgedThenClosed(test);
    // The owner was recreated: a client acknowledges revision 2 of incarnation 1.
    const { connection, envelopes } = await test.open("pane-a");
    test.owner("pane-a").emit(seed("pane-a", 2, 0, `${generation}:1`));
    await settle();
    connection.ack(ack(envelopes()[0]!));
    const fresh = {
      deliveryNonce: envelopes()[0]!.deliveryNonce,
      incarnation: `${generation}:1`,
      revision: 2,
      hash: envelopes()[0]!.canonicalStateHash,
    };
    await connection.close();
    // Both reopen as status panes, before the pane has any state.
    const first = await test.open("pane-a", { resume: old, initialVisibility: "hidden" });
    const second = await test.open("pane-a", {
      resume: fresh,
      initialVisibility: "hidden",
      client: "second",
    });
    expect(first.connection.resumed).toEqual({ revision: 2, hash: old.hash });
    expect(second.connection.resumed).toBeUndefined();
  });

  it("seeds when the pane is behind the held base", async () => {
    const test = rig();
    const cursor = await acknowledgedThenClosed(test);
    const other = await test.open("pane-a", { client: "other" });
    test.owner("pane-a").emit(seed("pane-a", 1, 0));
    await settle();
    expect(frames(other.envelopes)).toEqual([["seed", null, 1]]);
    const { connection, envelopes } = await test.open("pane-a", { resume: cursor });
    await settle();
    expect(frames(envelopes)).toEqual([["seed", null, 1]]);
    expect(connection.resumed).toBeUndefined();
  });

  it("holds nothing for a client the hub faulted", async () => {
    const { hub, open, owner } = rig();
    const { connection, envelopes } = await open("pane-a");
    owner("pane-a").emit(seed("pane-a", 2, 1));
    await settle();
    const delivered = envelopes()[0]!;
    connection.ack(ack(delivered));
    // An ACK with nothing in flight is a protocol violation: the hub retires the delivery.
    connection.ack(ack({ ...delivered, transactionId: "00000000-0000-4000-8000-0000000000aa" }));
    await settle();
    expect(await connection.closed).toBe("closed");
    expect(hub.metrics().resumeBases).toBe(0);
  });

  it("seeds a cursor opened under another delivery workspace name", async () => {
    const test = rig();
    const cursor = await acknowledgedThenClosed(test);
    const connection = await test.hub.open(
      "stream",
      "pane-a",
      MANY_PANE,
      () => undefined,
      undefined,
      "workspace.other",
      { manyPane: true, resume: cursor },
    );
    expect(connection.resumed).toBeUndefined();
  });

  it("keeps at most 64 bases: a newer one replaces the oldest", async () => {
    const test = rig();
    const cursors = [];
    for (let index = 0; index < 65; index++) cursors.push(await acknowledgedThenClosed(test));
    expect(test.hub.metrics().resumeBases).toBe(64);
    expect(test.pending(60_000)).toBe(64);
    const oldest = await test.open("pane-a", { resume: cursors[0]! });
    const newest = await test.open("pane-a", { resume: cursors[64]!, client: "newest" });
    expect(oldest.connection.resumed).toBeUndefined();
    expect(newest.connection.resumed).toEqual({ revision: 2, hash: cursors[64]!.hash });
  });

  it("holds nothing for a client that was sent no delivery", async () => {
    const { hub, open } = rig();
    const { connection } = await open("pane-a");
    await settle();
    await connection.close();
    expect(hub.metrics().resumeBases).toBe(0);
  });

  it("counts held bases and their estimated bytes, and drops them all when the hub closes", async () => {
    const test = rig();
    await acknowledgedThenClosed(test);
    // 2 columns x 1 row at 80 estimated bytes a cell.
    expect(test.hub.metrics()).toMatchObject({ resumeBases: 1, resumeBaseBytes: 160 });
    await test.hub.close();
    expect(test.hub.metrics()).toMatchObject({ resumeBases: 0, resumeBaseBytes: 0 });
    expect(test.pending(60_000)).toBe(0);
  });
});

describe("#978: a cursor at a delivery still in flight when the stream dropped", () => {
  const PIPELINING: TerminalDeliveryOffer = { ...MANY_PANE, protocolVersions: [1, 124, 126] };
  const cursorOf = (envelope: TerminalDeliveryEnvelope) => ({
    deliveryNonce: envelope.deliveryNonce,
    incarnation: envelope.incarnation,
    revision: envelope.canonicalRevision,
    hash: envelope.canonicalStateHash,
  });

  it("resumes from a patch the client committed but whose ACK never arrived", async () => {
    const { open, owner } = rig();
    const old = await open("pane-a");
    owner("pane-a").emit(seed("pane-a", 2, 1));
    await settle();
    old.connection.ack(ack(old.envelopes()[0]!));
    owner("pane-a").emit(seed("pane-a", 3, 0));
    await settle();
    const unacknowledged = old.envelopes()[1]!;
    expect(unacknowledged.frame).toBe("patch");
    await old.connection.close();
    const { connection, envelopes } = await open("pane-a", {
      resume: cursorOf(unacknowledged),
      client: "new",
    });
    expect(connection.resumed).toEqual({ revision: 3, hash: unacknowledged.canonicalStateHash });
    await settle();
    owner("pane-a").emit(seed("pane-a", 4, 1));
    await settle();
    expect(frames(envelopes)).toEqual([["patch", 3, 4]]);
  });

  it("still resumes from the acknowledged base when the client did not commit the delivery", async () => {
    const { open, owner } = rig();
    const old = await open("pane-a");
    owner("pane-a").emit(seed("pane-a", 2, 1));
    await settle();
    const acknowledged = old.envelopes()[0]!;
    old.connection.ack(ack(acknowledged));
    owner("pane-a").emit(seed("pane-a", 3, 0));
    await settle();
    await old.connection.close();
    const { connection, envelopes } = await open("pane-a", {
      resume: cursorOf(acknowledged),
      client: "new",
    });
    expect(connection.resumed).toEqual({ revision: 2, hash: acknowledged.canonicalStateHash });
    // The owner serves its current state to the new subscription.
    owner("pane-a").emit(seed("pane-a", 3, 0));
    await settle();
    expect(frames(envelopes)).toEqual([["patch", 2, 3]]);
  });

  it("resumes from a seed sent in full that was never acknowledged", async () => {
    const { open, owner } = rig();
    const old = await open("pane-a");
    owner("pane-a").emit(seed("pane-a", 2, 1));
    await settle();
    const sent = old.envelopes()[0]!;
    await old.connection.close();
    const { connection, envelopes } = await open("pane-a", {
      resume: cursorOf(sent),
      client: "new",
    });
    expect(connection.resumed).toEqual({ revision: 2, hash: sent.canonicalStateHash });
    await settle();
    expect(frames(envelopes)).toEqual([]);
  });

  it("resumes from the last of several pipelined patches (capability 124)", async () => {
    const { open, owner } = rig();
    const old = await open("pane-a", { offer: PIPELINING });
    owner("pane-a").emit(seed("pane-a", 2, 0));
    await settle();
    old.connection.ack(ack(old.envelopes()[0]!));
    owner("pane-a").emit(typed("pane-a", 3, "a"));
    await settle();
    owner("pane-a").emit(typed("pane-a", 4, "b"));
    await settle();
    expect(frames(old.envelopes)).toEqual([
      ["seed", null, 2],
      ["patch", 2, 3],
      ["patch", 3, 4],
    ]);
    await old.connection.close();
    const last = old.envelopes()[2]!;
    const { connection } = await open("pane-a", {
      offer: PIPELINING,
      resume: cursorOf(last),
      client: "new",
    });
    expect(connection.resumed).toEqual({ revision: 4, hash: last.canonicalStateHash });
  });

  it("does not resume from a delivery whose chunks were not all sent", async () => {
    const { hub, owner } = rig();
    const messages: TerminalDeliveryServerMessage[] = [];
    // The sink takes the envelope and then never finishes the first chunk.
    const old = await hub.open(
      "old",
      "pane-a",
      MANY_PANE,
      (message) => {
        messages.push(message);
        return message.type === "terminal.delivery.chunk" ? new Promise<void>(() => {}) : undefined;
      },
      undefined,
      undefined,
      { manyPane: true },
    );
    // Over 256 KiB of semantic-v1: more than one chunk.
    owner("pane-a").emit(wideSeed("pane-a", 2, 9));
    await settle();
    const envelope = messages.find(
      (message): message is TerminalDeliveryEnvelope => message.type === "terminal.delivery",
    )!;
    expect(envelope.chunkCount).toBeGreaterThan(1);
    void old.close();
    await settle();
    expect(hub.metrics().resumeBases).toBe(0);
  });
});

describe("#978: a projection is not a state the client holds", () => {
  it("holds nothing for a client sent only a projection (capability 111)", async () => {
    const { hub, open, owner } = rig();
    const offer: TerminalDeliveryOffer = {
      protocolVersions: [1, 111, 126],
      encodings: ["semantic-compact-v1"],
      richPlacements: true,
    };
    const old = await open("pane-a", { offer });
    const blank = blankTerminalReplicaSnapshot(2, 1);
    const snapshot = {
      ...blank,
      modes: { ...blank.modes, alternateScreen: true },
      history: Array.from({ length: 50 }, () => blank.grid[0]!),
    };
    owner("pane-a").emit({
      ...seed("pane-a", 2),
      stateHash: hashTerminalReplicaSnapshot(snapshot),
      snapshot,
    });
    await settle();
    expect(old.messages.map((message) => message.type)).toContain("terminal.projection");
    await old.connection.close();
    expect(hub.metrics().resumeBases).toBe(0);
  });
});

describe("#978: a cursor whose delivery is still open on another socket", () => {
  it("takes that delivery's acknowledged base and retires it", async () => {
    const { hub, open, owner } = rig();
    const old = await open("pane-a", { client: "old" });
    owner("pane-a").emit(seed("pane-a", 2, 1));
    await settle();
    const acknowledged = old.envelopes()[0]!;
    old.connection.ack(ack(acknowledged));
    let oldClosed = false;
    void old.connection.closed.then(() => (oldClosed = true));
    const { connection, envelopes } = await open("pane-a", {
      client: "new",
      resume: {
        deliveryNonce: acknowledged.deliveryNonce,
        incarnation: acknowledged.incarnation,
        revision: 2,
        hash: acknowledged.canonicalStateHash,
      },
    });
    expect(connection.resumed).toEqual({ revision: 2, hash: acknowledged.canonicalStateHash });
    await settle();
    expect(oldClosed).toBe(true);
    // Its states went to the new delivery; nothing is held for the old one.
    expect(hub.metrics().resumeBases).toBe(0);
    owner("pane-a").emit(seed("pane-a", 3, 0));
    await settle();
    expect(frames(envelopes)).toEqual([["patch", 2, 3]]);
    expect(frames(old.envelopes)).toEqual([["seed", null, 2]]);
  });

  it("leaves a delivery open on another pane alone", async () => {
    const { open, owner } = rig();
    const old = await open("pane-b", { client: "old" });
    owner("pane-b").emit(seed("pane-b", 2, 1));
    await settle();
    const acknowledged = old.envelopes()[0]!;
    old.connection.ack(ack(acknowledged));
    let oldClosed = false;
    void old.connection.closed.then(() => (oldClosed = true));
    const { connection } = await open("pane-a", {
      client: "new",
      resume: {
        deliveryNonce: acknowledged.deliveryNonce,
        incarnation: acknowledged.incarnation,
        revision: 2,
        hash: acknowledged.canonicalStateHash,
      },
    });
    await settle();
    expect(connection.resumed).toBeUndefined();
    expect(oldClosed).toBe(false);
  });

  it("retires the old delivery even when the cursor names a state it never held", async () => {
    const { open, owner } = rig();
    const old = await open("pane-a", { client: "old" });
    owner("pane-a").emit(seed("pane-a", 2, 1));
    await settle();
    const acknowledged = old.envelopes()[0]!;
    old.connection.ack(ack(acknowledged));
    let oldClosed = false;
    void old.connection.closed.then(() => (oldClosed = true));
    const { connection, envelopes } = await open("pane-a", {
      client: "new",
      resume: {
        deliveryNonce: acknowledged.deliveryNonce,
        incarnation: acknowledged.incarnation,
        revision: 2,
        hash: "0000000000000000",
      },
    });
    await settle();
    expect(connection.resumed).toBeUndefined();
    expect(oldClosed).toBe(true);
    expect(frames(envelopes)).toEqual([["seed", null, 2]]);
  });
});

/** A pane `cols` columns wide, one screen row and `history` rows of history. */
function wideSeed(
  pane: string,
  revision: number,
  history: number,
  cols = 1_000,
): CanonicalTerminalReplicaUpdate {
  const blank = blankTerminalReplicaSnapshot(cols, 1);
  const snapshot = { ...blank, history: Array.from({ length: history }, () => blank.grid[0]!) };
  return {
    ...seed(pane, revision),
    cols,
    stateHash: hashTerminalReplicaSnapshot(snapshot),
    snapshot,
  };
}

describe("#978: the byte bound on held bases", () => {
  // Blank rows encode as one run each in the compact encoding. With 122 the
  // client holds the 200-row tail, so a pane may be far past the 1,000,000
  // cells one compact seed can carry; the hub still holds all its history.
  const COMPACT: TerminalDeliveryOffer = {
    protocolVersions: [1, 109, 122, 126],
    encodings: ["semantic-compact-v1"],
    richPlacements: false,
  };
  const closeAcknowledged = async (
    { open, owner }: Rig,
    pane: string,
    history: number,
    cols?: number,
  ) => {
    const { connection, envelopes } = await open(pane, { client: pane, offer: COMPACT });
    owner(pane).emit(wideSeed(pane, 2, history, cols));
    // A large seed encodes cooperatively, over many turns.
    for (let turn = 0; turn < 1_000 && envelopes().length === 0; turn++) await settle();
    const delivered = envelopes()[0]!;
    connection.ack(ack(delivered));
    await connection.close();
    return {
      deliveryNonce: delivered.deliveryNonce,
      incarnation: delivered.incarnation,
      revision: 2,
      hash: delivered.canonicalStateHash,
    };
  };

  it("drops the oldest base when a new one would pass 256 MB", async () => {
    const test = rig();
    expect(TERMINAL_DELIVERY_MAX_RESUME_BYTES).toBe(256 * 1024 * 1024);
    // 1,000 x 1,300 cells at 80 bytes: 104 MB each.
    const first = await closeAcknowledged(test, "pane-a", 1_299);
    const second = await closeAcknowledged(test, "pane-b", 1_299);
    expect(test.hub.metrics()).toMatchObject({ resumeBases: 2, resumeBaseBytes: 208_000_000 });
    const third = await closeAcknowledged(test, "pane-c", 1_299);
    expect(test.hub.metrics()).toMatchObject({ resumeBases: 2, resumeBaseBytes: 208_000_000 });
    const resumed = async (pane: string, cursor: typeof first) =>
      (await test.open(pane, { resume: cursor, client: `again-${pane}`, offer: COMPACT }))
        .connection.resumed;
    expect(await resumed("pane-a", first)).toBeUndefined();
    expect(await resumed("pane-b", second)).toEqual({ revision: 2, hash: second.hash });
    expect(await resumed("pane-c", third)).toEqual({ revision: 2, hash: third.hash });
  });

  // A pane at the daemon history cap, 200 columns wide: 160 MB at 80 bytes a
  // cell. A held base is the only holder of its rows once the pane has no
  // client, so it is counted whole.
  it("holds a pane at the daemon history cap, 200 columns wide, for a resume", async () => {
    const test = rig();
    const cursor = await closeAcknowledged(test, "pane-a", DAEMON_HISTORY_ROW_CAP, 200);
    expect(test.hub.metrics()).toMatchObject({ resumeBases: 1 });
    expect(
      (await test.open("pane-a", { resume: cursor, client: "again-a", offer: COMPACT })).connection
        .resumed,
    ).toEqual({ revision: 2, hash: cursor.hash });
  }, 30_000);

  it("holds no base estimated past 256 MB alone, and keeps the others", async () => {
    const test = rig();
    const small = await closeAcknowledged(test, "pane-a", 0);
    // 1,000 x 3,400 cells at 80 bytes: 272 MB.
    const huge = await closeAcknowledged(test, "pane-b", 3_399);
    expect(test.hub.metrics()).toMatchObject({ resumeBases: 1, resumeBaseBytes: 80_000 });
    expect(
      (await test.open("pane-b", { resume: huge, client: "again-b", offer: COMPACT })).connection
        .resumed,
    ).toBeUndefined();
    expect(
      (await test.open("pane-a", { resume: small, client: "again-a", offer: COMPACT })).connection
        .resumed,
    ).toEqual({ revision: 2, hash: small.hash });
  });
});

describe("#978: subscribe before snapshot", () => {
  it("never sends a client a delta at or below its seed's revision", async () => {
    const { open, owner } = rig();
    const { connection, envelopes } = await open("pane-a");
    owner("pane-a").emit(seed("pane-a", 5, 1));
    // Late frames from before the seed, and a replay of the seed's revision.
    owner("pane-a").emit(seed("pane-a", 4, 0));
    owner("pane-a").emit(seed("pane-a", 5, 0));
    await settle();
    expect(frames(envelopes)).toEqual([["seed", null, 5]]);
    connection.ack(ack(envelopes()[0]!));
    owner("pane-a").emit(seed("pane-a", 3, 0));
    owner("pane-a").emit(seed("pane-a", 6, 0));
    await settle();
    expect(frames(envelopes)).toEqual([
      ["seed", null, 5],
      ["patch", 5, 6],
    ]);
  });
});
