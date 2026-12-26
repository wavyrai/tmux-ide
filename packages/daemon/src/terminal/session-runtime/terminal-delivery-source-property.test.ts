import { describe, expect, it } from "vitest";
import type { CanonicalTerminalReplicaUpdate, TerminalDeliveryOffer } from "@tmux-ide/contracts";
import {
  blankTerminalReplicaSnapshot,
  hashTerminalReplicaSnapshot,
  hashTerminalReplicaTombstone,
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

/**
 * Two panes, clients that come and go (one may have both), and sources that
 * start slowly, fail, restart or overflow their budget, in random order. The
 * rule: a pane with a visible client has a source or is getting one, and a
 * pane without one has none. Each subscription counts its own revisions.
 */
const generation = "00000000-0000-4000-8000-000000000001";
const MANY_PANE: TerminalDeliveryOffer = {
  protocolVersions: [1, 126],
  encodings: ["semantic-v1"],
  richPlacements: false,
};
const incarnation = `${generation}:0` as const;
const common = {
  workspaceName: "workspace",
  generation,
  incarnation,
  cols: 2,
  rows: 1,
  hashAlgorithm: "fnv1a64-v1",
} as const;
const PANES = ["pane-a", "pane-b"] as const;
const RUNS = Number(process.env.TMUX_IDE_DELIVERY_SOURCE_RUNS ?? 300);
const snapshot = blankTerminalReplicaSnapshot(2, 1);

interface Subscription {
  readonly emit: (update: CanonicalTerminalReplicaUpdate) => void;
  readonly settle: (error?: Error) => void;
  revision: number;
  state: "starting" | "open" | "ended" | "closed" | "failed";
}

/** The pane's owner: each subscription starts, fails or ends when the test says so. */
class Owner implements TerminalDeliverySourceOwner {
  readonly subscriptions: Subscription[] = [];
  readonly #pane: string;
  constructor(pane: string = "pane-a") {
    this.#pane = pane;
  }
  subscribeSource(listener: (update: CanonicalTerminalReplicaUpdate, trace: null) => void) {
    return new Promise<{ generation: string; semanticPaneId: string; close(): Promise<void> }>(
      (resolve, reject) => {
        const subscription: Subscription = {
          state: "starting",
          revision: 1,
          emit: (update) => listener(update, null),
          settle: (error) => {
            subscription.state = error ? "failed" : "open";
            if (error) return reject(error);
            resolve({
              generation,
              semanticPaneId: this.#pane,
              close: async () => {
                subscription.state = "closed";
              },
            });
            subscription.emit({
              ...common,
              semanticPaneId: this.#pane,
              type: "terminal.seed",
              revision: subscription.revision,
              stateHash: hashTerminalReplicaSnapshot(snapshot),
              snapshot,
            });
          },
        };
        this.subscriptions.push(subscription);
      },
    );
  }
  in(...states: Subscription["state"][]): Subscription[] {
    return this.subscriptions.filter(({ state }) => states.includes(state));
  }
  /** An update over the hub's budget: it faults every client of the pane. */
  overflow(subscription: Subscription): void {
    subscription.emit({
      ...common,
      semanticPaneId: this.#pane,
      cols: Number.NaN,
      type: "terminal.seed",
      revision: subscription.revision,
      stateHash: hashTerminalReplicaSnapshot(snapshot),
      snapshot: { ...snapshot, cols: Number.NaN },
    });
  }
  restart(subscription: Subscription): void {
    subscription.state = "ended";
    subscription.emit({
      ...common,
      semanticPaneId: this.#pane,
      type: "terminal.tombstone",
      baseRevision: subscription.revision,
      revision: ++subscription.revision,
      stateHash: hashTerminalReplicaTombstone("session-restarted"),
      tombstone: { reason: "session-restarted" },
    });
  }
}

interface Client {
  readonly id: string;
  readonly pane: string;
  visible: boolean;
  /** Told to reopen, closed, or refused: the hub owes it nothing more. */
  gone: boolean;
  connection: TerminalDeliveryConnection | null;
}

const turn = () => new Promise((resolve) => setImmediate(resolve));

/** Runs one random history; returns what broke the rule and the steps so far. */
async function run(seed: number, steps: number): Promise<string | null> {
  let state = seed;
  const random = (below: number) => {
    state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0;
    return (state >>> 8) % below;
  };
  const timers: (() => void)[] = [];
  const scheduler: SessionRuntimeScheduler = {
    ...SYSTEM_SESSION_RUNTIME_SCHEDULER,
    timer: (task, delayMs) => {
      let cancelled = false;
      if (delayMs === 0) timers.push(() => void (cancelled || task()));
      return { cancel: () => (cancelled = true) };
    },
  };
  const owners = new Map(PANES.map((pane) => [pane as string, new Owner(pane)]));
  const hub = new SessionRuntimeTerminalDeliveryHub(
    generation,
    "workspace",
    (pane) => owners.get(pane)!,
    { scheduler },
  );
  const clients: Client[] = [];
  const history: string[] = [];
  const pick = <T>(items: readonly T[]): T | undefined => items[random(items.length || 1)];
  const present = () => clients.filter(({ gone }) => !gone);
  const connected = () => present().filter(({ connection }) => connection !== null);

  const open = (visible: boolean, from?: Client) => {
    const pane = from?.pane ?? PANES[random(PANES.length)]!;
    // A client may have the other pane open as well.
    const other = pick(present());
    const id =
      other && !clients.some((client) => client.id === other.id && client.pane === pane)
        ? other.id
        : `c${clients.length}`;
    const client: Client = { id, pane, visible, gone: false, connection: null };
    clients.push(client);
    const nonce = from?.connection?.negotiation.accepted
      ? from.connection.negotiation.negotiated.deliveryNonce
      : null;
    // The hub retires the delivery that the cursor names once this one is in.
    const opened = hub.open(
      client.id,
      pane,
      MANY_PANE,
      (message) => {
        if (message.type === "terminal.delivery.fault") client.gone = true;
      },
      undefined,
      undefined,
      {
        manyPane: true,
        initialVisibility: visible ? "visible" : "hidden",
        ...(nonce
          ? {
              resume: {
                deliveryNonce: nonce,
                incarnation,
                revision: 1,
                hash: hashTerminalReplicaSnapshot(snapshot),
              },
            }
          : {}),
      },
    );
    void opened.then(
      (connection) => {
        client.connection = connection;
        void connection.closed.then(() => (client.gone = true));
      },
      () => (client.gone = true),
    );
  };
  const step = () => {
    const client = pick(connected());
    const owner = owners.get(PANES[random(PANES.length)]!)!;
    const starting = pick(owner.in("starting"));
    const running = pick(owner.in("open"));
    switch (random(11)) {
      case 0:
      case 1:
        if (present().length >= 8) return;
        open(random(3) > 0);
        return void history.push(`open ${clients.at(-1)!.id}/${clients.at(-1)!.pane}`);
      case 2:
        if (!client) return;
        history.push(`reopen ${client.id}`);
        return open(random(2) > 0, client);
      case 3:
        if (!client) return;
        history.push(`close ${client.id}`);
        client.gone = true;
        return void client.connection!.close();
      case 4:
      case 5:
      case 6:
        if (!client) return;
        client.visible = !client.visible;
        history.push(`${client.visible ? "show" : "hide"} ${client.id}`);
        return client.connection!.setVisibility(client.visible ? "visible" : "hidden");
      case 7:
        if (!starting) return;
        history.push("started");
        return starting.settle();
      case 8:
        if (!starting || random(3) > 0) return;
        history.push("start failed");
        return starting.settle(new Error("no source"));
      case 9:
        if (!running || random(2) > 0) return;
        history.push("overflow");
        return owner.overflow(running);
      default:
        if (!running) return;
        history.push("restart");
        return owner.restart(running);
    }
  };
  const settle = async () => {
    for (let round = 0; round < 6; round++) {
      await turn();
      for (const timer of timers.splice(0)) timer();
    }
  };
  /** Starting subscriptions stay starting here: that is "getting one". */
  const brokenPane = ([pane, owner]: [string, Owner]) => {
    const visible = present().some((client) => client.pane === pane && client.visible);
    const live = owner.in("open").length;
    const starting = owner.in("starting").length;
    if (owner.in("ended").length > 0) return "an ended source was never closed";
    if (visible && live + starting === 0) return "a visible client has no source";
    if (!visible && live > 0) return "a source is open for no visible client";
    if (live > 1) return "two sources are open";
    return null;
  };
  const broken = () => [...owners].map(brokenPane).find((problem) => problem !== null) ?? null;
  const all = (...states: Subscription["state"][]) =>
    [...owners.values()].flatMap((owner) => owner.in(...states));

  try {
    for (let index = 0; index < steps; index++) {
      step();
      const pause = random(4);
      if (pause === 1) await Promise.resolve();
      else if (pause === 2) await turn();
      else if (pause === 3) {
        // As in the event loop: no timer runs before the microtasks are done.
        await turn();
        for (const timer of timers.splice(0)) timer();
      }
      if (random(5) > 0) continue;
      await settle();
      history.push("|");
      const problem = broken();
      if (problem) return `seed ${seed}: ${problem} after ${history.join(", ")}`;
    }
    // Every start now succeeds: nothing may stay without its source.
    for (let round = 0; round < 5; round++) {
      for (const subscription of all("starting")) subscription.settle();
      await settle();
    }
    const problem = broken() ?? (all("starting").length > 0 ? "a start came late" : null);
    if (problem) return `seed ${seed}: ${problem} at the end of ${history.join(", ")}`;
    for (const client of connected()) await client.connection!.close();
    await settle();
    if (all("open", "ended").length > 0) return `seed ${seed}: a source outlived its clients`;
    if (hub.convergenceSnapshot().panes.length > 0)
      return `seed ${seed}: a pane outlived its clients`;
    return null;
  } finally {
    await hub.close();
  }
}

describe("a pane's source follows its visible clients", () => {
  it("in random histories of open, reopen, close, hide, show and source restart", async () => {
    const problems: string[] = [];
    for (let seed = 1; seed <= RUNS; seed++) {
      const problem = await run(seed, 40);
      if (problem) problems.push(problem);
    }
    problems.sort((a, b) => a.length - b.length);
    expect(problems.slice(0, 3)).toEqual([]);
  }, 60_000);

  it("and an open gives up on a pane that ends each time it has started", async () => {
    const owner = new Owner();
    const hub = new SessionRuntimeTerminalDeliveryHub(generation, "workspace", () => owner);
    const opening = hub.open("alpha", "pane-a", MANY_PANE, () => {}, undefined, undefined, {
      manyPane: true,
    });
    const outcome = opening.then(
      () => "opened",
      (error: Error) => error.message,
    );
    for (let start = 0; start < 10; start++) {
      await turn();
      const starting = owner.in("starting")[0];
      if (!starting) break;
      starting.settle();
      // The source is in; the open that waits for it has not gone on yet.
      await Promise.resolve();
      owner.overflow(starting);
    }
    expect(await outcome).toBe("Terminal pane kept ending while it was opened");
    expect(owner.subscriptions.map(({ state }) => state)).toEqual(["closed", "closed", "closed"]);
    expect(hub.convergenceSnapshot().panes).toEqual([]);
    // Nothing is left behind: the same client can open the pane again.
    const again = hub.open("alpha", "pane-a", MANY_PANE, () => {}, undefined, undefined, {
      manyPane: true,
    });
    await turn();
    owner.in("starting")[0]!.settle();
    await (await again).close();
    await hub.close();
  });

  it("and closes when a client that was still opening fails", async () => {
    const owner = new Owner();
    const hub = new SessionRuntimeTerminalDeliveryHub(generation, "workspace", () => owner);
    const open = (id: string) =>
      hub.open(id, "pane-a", MANY_PANE, () => {}, undefined, undefined, { manyPane: true });
    const failing = open("failing").catch((error: unknown) => error);
    await turn();
    // Its pane ends before its source has started, so the next one gets another.
    owner.overflow(owner.subscriptions[0]!);
    const other = open("other");
    await turn();
    owner.subscriptions[1]!.settle();
    await (await other).close();
    owner.subscriptions[0]!.settle();
    expect(await failing).toBeInstanceOf(Error);
    await turn();
    expect(owner.subscriptions.map(({ state }) => state)).toEqual(["closed", "closed"]);
    await hub.close();
  });
});
