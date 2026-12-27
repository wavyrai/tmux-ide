import { describe, expect, it, vi } from "vitest";
import { PARK_AFTER_MS } from "../session-runtime/terminal-replica-owner.ts";
import {
  FIXTURE,
  SimulatedChannel,
  fixtureAutoReply,
  fixtureState,
} from "./__tests__/simulated-channel.ts";
import { SessionChannel } from "./session-channel.ts";
import { LeftPanes, UNVIEWED_PAUSE_AFTER_MS, pausePanesCommand } from "./unviewed-panes.ts";

const pauses = (written: readonly string[]) =>
  written.filter((command) => /^refresh-client -A .*:pause'/u.test(command));

/** A tmux that answers a pause with an error and keeps sending output. */
class RefusingChannel extends SimulatedChannel {
  override send(...[cmd, onReply]: Parameters<SimulatedChannel["send"]>): void {
    if (pauses([cmd]).length === 0) return super.send(cmd, onReply);
    this.core.push({ kind: "discard", ...(onReply ? { onReply } : {}) });
    this.written.push(cmd);
    this.reply(["bad argument"], false);
  }
}

async function rig(Channel = SimulatedChannel) {
  const state = fixtureState();
  const answer = fixtureAutoReply(state);
  // A capture gets an empty answer: it fails, but later replies stay in step.
  const answerAll = (command: string) => answer(command) ?? [];
  const timers: { run: () => void; delayMs: number; cancelled: boolean }[] = [];
  const syncs: (() => void)[] = [];
  let sim!: SimulatedChannel;
  const channel = new SessionChannel({
    session: FIXTURE.session,
    createIo: (handlers) => (sim = new Channel(handlers, answerAll)),
    scheduleSync: (callback) => {
      syncs.push(callback);
      return () => {};
    },
    scheduleUnviewedPause: (run, delayMs) => {
      const timer = { run, delayMs, cancelled: false };
      timers.push(timer);
      return () => (timer.cancelled = true);
    },
  });
  await channel.start();
  const elapse = () => {
    for (const timer of timers.splice(0)) if (!timer.cancelled) timer.run();
  };
  /** Runs a sync that a notification asked for, to its end. */
  const sync = async () => {
    sim.feedLines("%subscription-changed tmux-ide-pane-name $1 @1 0 %2 : new title zsh");
    const lists = () => sim.written.filter((command) => command.startsWith("list-panes -s"));
    const listed = lists().length;
    expect(syncs.length).toBeGreaterThan(0);
    syncs.splice(0).forEach((run) => run());
    await vi.waitFor(() => expect(lists().length).toBeGreaterThan(listed));
    await new Promise((resolve) => setImmediate(resolve));
  };
  return { channel, sim, state, timers, syncs, sync, elapse };
}

describe("panes nobody views (#1062)", () => {
  it("pauses every pane of a new session with one command", async () => {
    const { channel, sim } = await rig();
    const sent = pauses(sim.written);
    expect(sent).toHaveLength(1);
    const paneCount = channel.describe().panes.length;
    expect(paneCount).toBeGreaterThan(1);
    expect(sent[0]!.match(/:pause'/gu)).toHaveLength(paneCount);
    expect(channel.flowSnapshot().requested).toHaveLength(paneCount);
    await channel.dispose();
  });

  it("never turns a pane off, which would stop its program", () => {
    expect(pausePanesCommand(["%1", "%2"])).toBe("refresh-client -A '%1:pause' -A '%2:pause'");
  });

  it("works on when tmux refuses the pause, without asking again and again", async () => {
    const { channel, sim, sync, elapse } = await rig(RefusingChannel);
    // %1 only: the fixture forgets %3's stamp, so %3 is a new pane at every sync.
    const asked = () => pauses(sim.written).filter((command) => command.includes("%1:pause"));
    expect(asked()).toHaveLength(1);
    await sync();
    expect(asked()).toHaveLength(1);
    sim.output("%1", "unviewed");
    const from = sim.written.length;
    const viewer = channel.subscribePane("pane.alpha", () => {});
    // The full open against a real tmux is in unviewed-panes-live.test.ts.
    expect(sim.written.slice(from).some((c) => c.includes("snapshot-admission"))).toBe(true);
    expect(channel.flowSnapshot().requested).not.toContain("pane.alpha");
    viewer.close();
    elapse();
    expect(asked()).toHaveLength(2);
    expect(channel.describe().panes.length).toBeGreaterThan(1);
    await channel.dispose();
  });

  it("waits as long as a parked replica", () => {
    expect(UNVIEWED_PAUSE_AFTER_MS).toBe(PARK_AFTER_MS);
  });

  it("pauses a left pane after the wait, unless a viewer remains or returns", async () => {
    const { channel, sim, timers, elapse } = await rig();
    const first = channel.subscribePane("pane.alpha", () => {});
    const second = channel.subscribePane("pane.alpha", () => {});
    const from = sim.written.length;
    const sent = () =>
      pauses(sim.written.slice(from)).filter((c) => c === pausePanesCommand(["%1"]));
    const before = sent().length;
    first.close();
    expect(timers).toHaveLength(0);
    second.close();
    expect(timers.map((timer) => timer.delayMs)).toEqual([UNVIEWED_PAUSE_AFTER_MS]);
    const back = channel.subscribePane("pane.alpha", () => {});
    expect(timers[0]!.cancelled).toBe(true);
    elapse();
    const whileViewed = sent().length;
    back.close();
    elapse();
    expect(sent().length).toBe(whileViewed + 1);
    expect(before).toBeLessThanOrEqual(whileViewed);
    await channel.dispose();
  });

  it("keeps a viewed pane and one in its wait running through a sync", async () => {
    const { channel, sim, sync, elapse } = await rig();
    channel.subscribePane("pane.alpha", () => {});
    const beta = channel.subscribePane("pane.beta", () => {});
    beta.close();
    const from = sim.written.length;
    const asked = (pane: string) =>
      pauses(sim.written.slice(from)).filter((command) => command.includes(`'${pane}:pause'`));
    await sync();
    // The sync did pause what was due: %3 is a new pane at every sync.
    expect(asked("%3")).toHaveLength(1);
    expect(asked("%1")).toEqual([]);
    expect(asked("%2")).toEqual([]);
    elapse();
    expect(asked("%1")).toEqual([]);
    expect(asked("%2")).toHaveLength(1);
    await channel.dispose();
  });

  it("asks nothing for a pane that closed during its wait", async () => {
    const { channel, sim, state, sync, elapse } = await rig();
    channel.subscribePane("pane.beta", () => {}).close();
    state.truthRows = state.truthRows.filter((row) => !row.startsWith("%2"));
    state.descriptorRows = state.descriptorRows.filter((row) => !row.startsWith("%2"));
    await sync();
    expect(channel.describe().panes.map((pane) => pane.semanticPaneId)).not.toContain("pane.beta");
    const from = sim.written.length;
    elapse();
    expect(sim.written.slice(from).join()).not.toContain("%2:pause");
    await channel.dispose();
  });

  it("drops the waits when the session goes", async () => {
    const { channel, timers } = await rig();
    channel.subscribePane("pane.alpha", () => {}).close();
    expect(timers.map((timer) => timer.cancelled)).toEqual([false]);
    await channel.dispose();
    expect(timers.map((timer) => timer.cancelled)).toEqual([true]);
  });

  it("ends a pause of ours when a frozen viewer thaws, before its capture", async () => {
    const { channel } = await rig();
    const viewer = channel.subscribePane("pane.alpha", () => {});
    viewer.freeze();
    expect(channel.flowSnapshot().requested).toContain("pane.alpha");
    viewer.thaw();
    expect(channel.flowSnapshot().requested).not.toContain("pane.alpha");
    await channel.dispose();
  });

  it("reads names again when any pane's name changes", async () => {
    const { channel, sim, syncs } = await rig();
    const change = (pane: string) =>
      sim.feedLines(`%subscription-changed tmux-ide-pane-name $1 @1 0 ${pane} : new title zsh`);
    syncs.splice(0).forEach((run) => run());
    await vi.waitFor(() => expect(syncs).toHaveLength(0));
    channel.subscribePane("pane.alpha", () => {});
    for (const pane of ["%1", "%2"]) {
      change(pane);
      expect(syncs).toHaveLength(1);
      syncs.splice(0).forEach((run) => run());
    }
    await channel.dispose();
  });

  it("pauses panes left in one turn together and later ones after their own wait", async () => {
    const timers: { run: () => void; cancelled: boolean }[] = [];
    const paused: string[][] = [];
    const left = new LeftPanes<string>(
      (panes) => paused.push(panes),
      (run) => {
        const timer = { run, cancelled: false };
        timers.push(timer);
        return () => (timer.cancelled = true);
      },
    );
    left.left("a");
    left.left("b");
    left.left("c");
    left.returned("b");
    await Promise.resolve();
    left.left("d");
    expect(timers).toHaveLength(2);
    timers[0]!.run();
    expect(paused).toEqual([["a", "c"]]);
    expect(left.isWaiting("d")).toBe(true);
    left.returned("d");
    expect(timers[1]!.cancelled).toBe(true);
    left.dispose();
  });
});
