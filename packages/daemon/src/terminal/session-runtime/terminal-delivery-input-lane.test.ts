import { describe, expect, it, vi } from "vitest";
import type {
  CanonicalTerminalReplicaUpdate,
  TerminalDeliveryEnvelope,
  TerminalDeliveryServerMessage,
} from "@tmux-ide/contracts";
import type { TerminalDeliveryClientState } from "@tmux-ide/core";
import {
  blankTerminalReplicaSnapshot,
  hashTerminalReplicaSnapshot,
  TerminalDeliveryAssembler,
  createTerminalDeliveryClientState,
  admitTerminalDeliveryEnvelope,
  admitTerminalDeliveryChunk,
  completeTerminalDelivery,
  commitTerminalDelivery,
} from "@tmux-ide/core";
import {
  SessionRuntimeTerminalDeliveryHub,
  type TerminalDeliverySourceOwner,
} from "./terminal-delivery-hub.ts";
import {
  SYSTEM_SESSION_RUNTIME_SCHEDULER,
  type SessionRuntimeScheduler,
} from "./runtime-scheduler.ts";
import { createDeliveryTurn, DELIVERY_TURN_BUDGET_MS } from "./delivery-turn.ts";

const generation = "00000000-0000-4000-8000-000000000001";

class Owner implements TerminalDeliverySourceOwner {
  listener: ((update: CanonicalTerminalReplicaUpdate) => void) | undefined;
  constructor(readonly pane: string) {}
  async subscribeSource(listener: (update: CanonicalTerminalReplicaUpdate) => void) {
    this.listener = listener;
    return { generation, semanticPaneId: this.pane, close: async () => {} };
  }
  emit(revision: number, mark: string) {
    const snapshot = structuredClone(blankTerminalReplicaSnapshot(20, 4));
    for (const cell of snapshot.grid[0]!.cells) cell.grapheme = mark;
    this.listener!({
      type: "terminal.seed",
      workspaceName: "w",
      semanticPaneId: this.pane,
      generation,
      incarnation: `${generation}:0`,
      revision,
      cols: snapshot.cols,
      rows: snapshot.rows,
      snapshot,
      stateHash: hashTerminalReplicaSnapshot(snapshot),
      hashAlgorithm: "fnv1a64-v1",
    });
  }
}

const settle = async () => {
  for (let i = 0; i < 6; i++) await new Promise<void>((r) => setImmediate(r));
};
/** Lets every queued microtask run without leaving the event-loop turn. */
const microtasks = async () => {
  for (let i = 0; i < 50; i++) await Promise.resolve();
};

/** Acknowledges a pane's latest delivery as the app would, keeping its state. */
function acker(
  connection: Awaited<ReturnType<SessionRuntimeTerminalDeliveryHub["open"]>>,
  pane: string,
) {
  let state: TerminalDeliveryClientState = createTerminalDeliveryClientState(
    connection.negotiation.negotiated,
    "w",
    pane,
  );
  return (messages: TerminalDeliveryServerMessage[]) => {
    const envelope = messages.findLast(
      (m): m is TerminalDeliveryEnvelope =>
        m.type === "terminal.delivery" && m.semanticPaneId === pane,
    )!;
    let admitted = admitTerminalDeliveryEnvelope(state, envelope);
    const assembler = new TerminalDeliveryAssembler(envelope);
    for (const m of messages)
      if (m.type === "terminal.delivery.chunk" && m.transactionId === envelope.transactionId) {
        admitted = admitTerminalDeliveryChunk(admitted, m);
        assembler.write(m);
      }
    const committed = commitTerminalDelivery(
      admitted,
      completeTerminalDelivery(admitted, assembler),
    );
    state = committed.state;
    connection.ack(committed.ack);
  };
}

const deliveredPanes = (messages: TerminalDeliveryServerMessage[]) =>
  messages
    .filter((m): m is TerminalDeliveryEnvelope => m.type === "terminal.delivery")
    .map((m) => m.semanticPaneId);

/** A real scheduler on a clock the test moves. */
function steppedScheduler() {
  const clock = { now: 0 };
  const scheduler: SessionRuntimeScheduler = {
    ...SYSTEM_SESSION_RUNTIME_SCHEDULER,
    nowMs: () => clock.now,
  };
  return { clock, scheduler };
}

describe("delivery turn (#977)", () => {
  it("runs within the turn's budget, then waits for the next turn", async () => {
    const { clock, scheduler } = steppedScheduler();
    const turn = createDeliveryTurn(scheduler);
    const ran: string[] = [];
    turn.run({}, false, () => ran.push("first"));
    clock.now += DELIVERY_TURN_BUDGET_MS;
    turn.run({}, false, () => ran.push("late"));
    turn.run({}, true, () => ran.push("priority"));
    await microtasks();
    expect(ran).toEqual(["first", "priority"]);
    await settle();
    expect(ran).toEqual(["first", "priority", "late"]);
    // A new turn has a fresh budget.
    turn.run({}, false, () => ran.push("next"));
    await microtasks();
    expect(ran.at(-1)).toBe("next");
  });

  it("runs a pane marked for its echo at once, once", async () => {
    const { clock, scheduler } = steppedScheduler();
    const turn = createDeliveryTurn(scheduler);
    const pane = {};
    const ran: string[] = [];
    turn.run({}, false, () => ran.push("first"));
    clock.now += DELIVERY_TURN_BUDGET_MS;
    turn.markEcho(pane);
    turn.run(pane, false, () => ran.push("echo"));
    turn.run(pane, false, () => ran.push("after"));
    await microtasks();
    expect(ran).toEqual(["first", "echo"]);
    await settle();
    expect(ran).toEqual(["first", "echo", "after"]);
  });
});

describe("an input's echo on the daemon's one thread (#977)", () => {
  /** Three seeded and acknowledged panes; each delivery costs 10 ms on the clock. */
  async function setup() {
    const { clock, scheduler } = steppedScheduler();
    const panes = ["pane-a", "pane-b", "pane-c"];
    const owners = new Map(panes.map((pane) => [pane, new Owner(pane)]));
    const hub = new SessionRuntimeTerminalDeliveryHub(
      generation,
      "w",
      (pane) => owners.get(pane)!,
      { scheduler },
    );
    const messages: TerminalDeliveryServerMessage[] = [];
    const offer = { protocolVersions: [1], encodings: ["semantic-v1"], richPlacements: false };
    const sink = (m: TerminalDeliveryServerMessage) => {
      messages.push(m);
      if (m.type === "terminal.delivery") clock.now += 10;
    };
    const connections = new Map<string, Awaited<ReturnType<typeof hub.open>>>();
    for (const pane of panes) connections.set(pane, await hub.open("client", pane, offer, sink));
    const ackers = new Map(panes.map((pane) => [pane, acker(connections.get(pane)!, pane)]));
    const acknowledge = async () => {
      for (const pane of panes) ackers.get(pane)!(messages);
      await settle();
      messages.length = 0;
    };
    for (const pane of panes) owners.get(pane)!.emit(0, "0");
    await settle();
    await vi.waitFor(() => expect(deliveredPanes(messages).sort()).toEqual(panes));
    await acknowledge();
    /**
     * One turn: pane-a's output spends the budget, then `then` (pane-c's
     * output and the echo) arrives. Returns the panes delivered within that
     * turn, then all of them.
     */
    const turn = async (revision: number, then: string[]) => {
      messages.length = 0;
      owners.get("pane-a")!.emit(revision, `a${revision}`);
      await microtasks();
      expect(deliveredPanes(messages)).toEqual(["pane-a"]);
      for (const pane of then) owners.get(pane)!.emit(revision, `${pane}${revision}`);
      await microtasks();
      const within = deliveredPanes(messages);
      await settle();
      return { within, all: deliveredPanes(messages) };
    };
    const close = async () => {
      for (const connection of connections.values()) await connection.close();
      await hub.close();
    };
    return { connections, turn, acknowledge, close };
  }

  it("is delivered before other panes' deliveries queued in a turn past its budget", async () => {
    const { connections, turn, close } = await setup();
    try {
      connections.get("pane-b")!.prioritize!();
      const { within, all } = await turn(1, ["pane-c", "pane-b"]);
      expect(within).toEqual(["pane-a", "pane-b"]);
      expect(all).toEqual(["pane-a", "pane-b", "pane-c"]);
    } finally {
      await close();
    }
  });

  it("keeps the typed-into pane first for its later output too", async () => {
    const { connections, turn, acknowledge, close } = await setup();
    try {
      connections.get("pane-b")!.prioritize!();
      await turn(1, ["pane-c", "pane-b"]);
      await acknowledge();
      const { within } = await turn(2, ["pane-c", "pane-b"]);
      expect(within).toEqual(["pane-a", "pane-b"]);
    } finally {
      await close();
    }
  });

  it("delivers an earlier pane's echo at once after typing moved to another pane", async () => {
    const { connections, turn, close } = await setup();
    try {
      connections.get("pane-b")!.prioritize!();
      connections.get("pane-c")!.prioritize!();
      const { within } = await turn(1, ["pane-b"]);
      expect(within).toEqual(["pane-a", "pane-b"]);
    } finally {
      await close();
    }
  });
});
