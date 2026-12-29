/**
 * MirrorService refcount/dispose tests over simulated channels.
 */
import { OwnedSnapshotChannel } from "./__tests__/owned-snapshot-channel.ts";
import { describe, expect, it, vi } from "vitest";
import {
  SimulatedChannel,
  fixtureAutoReply,
  fixtureState,
  FIXTURE,
} from "./__tests__/simulated-channel.ts";
import { SessionChannel } from "./session-channel.ts";
import { MirrorService, type MirrorServiceOptions } from "./mirror-service.ts";

function rig(options: MirrorServiceOptions = {}): {
  service: MirrorService;
  sims: Map<string, SimulatedChannel[]>;
} {
  const sims = new Map<string, SimulatedChannel[]>();
  const windowOffsets = new Map<string, number>();
  const service = new MirrorService({
    createIo: (session, handlers) => {
      if (!windowOffsets.has(session)) windowOffsets.set(session, windowOffsets.size * 100);
      const offset = windowOffsets.get(session)!;
      const sim = new OwnedSnapshotChannel(
        handlers,
        (cmd) => {
          const auto = fixtureAutoReply(fixtureState())(cmd);
          // Independent sessions may reuse semantic IDs, but their physical
          // window IDs must differ on the same tmux server.
          if (auto)
            return auto.map((row) => row.replace(/@(\d+)/g, (_, id) => `@${Number(id) + offset}`));
          // Service tests use fixed probe data; the owned-hook fixture queues replies.
          if (cmd.startsWith("capture-pane")) return ["seed"];
          if (cmd.startsWith("display-message")) return ["0 0 100 50"];
          return [];
        },
        () => ["seed"],
        () => "0 0 100 50",
      );
      const list = sims.get(session) ?? [];
      list.push(sim);
      sims.set(session, list);
      return sim;
    },
    generatePaneId: () => "pane.mirror.gen1",
    ...options,
  });
  return { service, sims };
}

async function subscribed(service: MirrorService, session: string, pane: string) {
  return await service.subscribe({ session, semanticPaneId: pane, onEvent: () => {} });
}

function stampDetachedFixture(state: ReturnType<typeof fixtureState>): void {
  state.descriptorRows[2] = state.descriptorRows[2]!.replace("%3\t\t", "%3\tpane.gamma\t").replace(
    "\t\tzz-sim\t1\t2",
    "\twindow.test.two\tzz-sim\t1\t2",
  );
}

describe("MirrorService refcounting", () => {
  it("shares concurrent missing-pane refresh and rejects a reused native session identity", async () => {
    const state = fixtureState();
    stampDetachedFixture(state);
    const service = new MirrorService({
      createIo: (_session, handlers) => new SimulatedChannel(handlers, fixtureAutoReply(state)),
    });
    const retention = await service.retainSession(FIXTURE.session);
    const original = SessionChannel.prototype.describeTrustedInventory;
    const flights: Promise<unknown>[] = [];
    const spy = vi
      .spyOn(SessionChannel.prototype, "describeTrustedInventory")
      .mockImplementation(function (...args) {
        const flight = original.apply(this, args);
        flights.push(flight);
        return flight;
      });
    try {
      const results = await Promise.all([
        service.describeSessionAuthority(FIXTURE.session, ["pane.absent"]),
        service.describeSessionAuthority(FIXTURE.session, ["pane.absent"]),
      ]);
      expect(flights).toHaveLength(2);
      expect(flights[0]).toBe(flights[1]);
      expect(
        results.every(
          (result) => !result.description.panes.some((p) => p.semanticPaneId === "pane.absent"),
        ),
      ).toBe(true);
      state.descriptorRows = state.descriptorRows.map((row) => {
        const fields = row.split("\t");
        fields[10] = "$99";
        return fields.join("\t");
      });
      await expect(
        service.describeSessionAuthority(FIXTURE.session, ["pane.absent"]),
      ).rejects.toThrow();
    } finally {
      spy.mockRestore();
      await retention.close();
      await service.dispose();
    }
  });
  it("rejects authority if its retained channel retires while the inventory result is pending", async () => {
    const { service } = rig();
    const retention = await service.retainSession(FIXTURE.session);
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const spy = vi
      .spyOn(SessionChannel.prototype, "describeTrustedInventory")
      .mockImplementation(async () => {
        entered();
        await held;
        return {} as never;
      });
    try {
      const pending = service.describeSessionAuthority(FIXTURE.session, ["pane.absent"]);
      const rejected = expect(pending).rejects.toThrow(/retired/);
      await started;
      await service.dispose();
      release();
      await rejected;
    } finally {
      release();
      spy.mockRestore();
      await retention.close();
      await service.dispose();
    }
  });
  it("does not let an older stamp completion overwrite a newer admission identity join", async () => {
    const state = fixtureState();
    stampDetachedFixture(state);
    let sim!: SimulatedChannel;
    let hold = false;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const service = new MirrorService({
      generatePaneId: () => "pane.old-stamp",
      createIo: (_session, handlers) => {
        sim = new SimulatedChannel(handlers, fixtureAutoReply(state));
        const request = sim.request.bind(sim);
        sim.request = async (command) => {
          const reply = await request(command);
          if (hold && command.startsWith("set-option -p -t %3")) {
            hold = false;
            entered();
            await gate;
          }
          return reply;
        };
        return sim;
      },
    });
    const retention = await service.retainSession(FIXTURE.session);
    try {
      hold = true;
      state.descriptorRows[2] = state.descriptorRows[2]!.replace("%3\tpane.gamma\t", "%3\t\t");
      sim.feedLines("%window-add @2");
      await started;
      state.descriptorRows[2] = state.descriptorRows[2]!.replace(
        /^%3\t[^\t]*\t/,
        "%3\tpane.new-stamp\t",
      );
      const fresh = await service.describeSessionAuthority(FIXTURE.session, ["pane.new-stamp"]);
      expect(fresh.description.panes.some((p) => p.semanticPaneId === "pane.new-stamp")).toBe(true);
      release();
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      const after = await service.describeSessionAuthority(FIXTURE.session);
      expect(after.description.panes.some((p) => p.semanticPaneId === "pane.new-stamp")).toBe(true);
      expect(after.description.panes.some((p) => p.semanticPaneId === "pane.old-stamp")).toBe(
        false,
      );
    } finally {
      release();
      await retention.close();
      await service.dispose();
    }
  });
  it("joins a newly catalogued pane before authority admission without refreshing known panes", async () => {
    const full = fixtureState();
    stampDetachedFixture(full);
    const state = fixtureState();
    state.truthRows = full.truthRows.slice(0, 2);
    state.windowRows = full.windowRows.slice(0, 1);
    state.descriptorRows = full.descriptorRows.slice(0, 2).map((row) => {
      const fields = row.split("\t");
      fields[19] = "1";
      return fields.join("\t");
    });
    let sim!: SimulatedChannel;
    const service = new MirrorService({
      createIo: (_session, handlers) => {
        sim = new SimulatedChannel(handlers, fixtureAutoReply(state));
        return sim;
      },
    });
    const retention = await service.retainSession(FIXTURE.session);
    try {
      const before = sim.written.length;
      expect(
        (
          await service.describeSessionAuthority(FIXTURE.session, ["pane.alpha"])
        ).description.panes.some((p) => p.semanticPaneId === "pane.alpha"),
      ).toBe(true);
      expect(sim.written.length).toBe(before);
      Object.assign(state, full);
      // The ordinary inventory retains its no-join contract. An admission
      // arriving during that flight must wait for settlement, including failure,
      // then perform its own qualified join instead of inheriting stale absence.
      const ordinary = service.describeTrustedInventory(FIXTURE.session, "$1");
      const ordinaryRejected = expect(ordinary).rejects.toThrow(/verified identity/);
      const admission = service.describeSessionAuthority(FIXTURE.session, ["pane.gamma"]);
      await ordinaryRejected;
      expect(
        (await admission).description.panes.some((p) => p.semanticPaneId === "pane.gamma"),
      ).toBe(true);
      expect(
        (
          await service.describeSessionAuthority(FIXTURE.session, ["pane.gamma"])
        ).description.panes.some((p) => p.semanticPaneId === "pane.gamma"),
      ).toBe(true);
      expect(
        (
          await service.describeSessionAuthority(FIXTURE.session, ["pane.absent"])
        ).description.panes.some((p) => p.semanticPaneId === "pane.absent"),
      ).toBe(false);
    } finally {
      await retention.close();
      await service.dispose();
    }
  });

  it.each(["unlinked-window-add @99", "session-renamed $2 renamed", "sessions-changed"])(
    "rechecks registered ownership after server notification %s",
    async (notification) => {
      const { service, sims } = rig();
      const subscription = await subscribed(service, FIXTURE.session, "pane.alpha");
      let rows = [{ session: FIXTURE.session, window: "@1" }];
      try {
        service.setRegisteredWindowReader(async () => rows);
        await service.verifyRegisteredWindows();
        expect(service.hasSharedWindowConflict(FIXTURE.session)).toBe(false);
        rows = [...rows, { session: "unopened", window: "@1" }];
        sims.get(FIXTURE.session)![0]!.feedLines(`%${notification}`);
        expect(service.windowOwnershipMessage(FIXTURE.session)).toMatch(/being verified/);
        await service.verifyRegisteredWindows();
        expect(() => subscription.sendText("blocked")).toThrow(/Linked windows/);
      } finally {
        await subscription.close();
        await service.dispose();
      }
    },
  );
  it("tells which session was renamed by tmux's id, not by its name (#1170)", async () => {
    const { service, sims } = rig();
    const subscription = await subscribed(service, FIXTURE.session, "pane.alpha");
    const renamed = vi.fn();
    try {
      service.onSessionRenamed(renamed);
      const { runtimeSessionId: id } = (await service.retainedSessionIdentity(FIXTURE.session))!;
      const sim = sims.get(FIXTURE.session)![0]!;
      // Another session, one whose id only starts the same, and a name that is not new.
      sim.feedLines(`%session-renamed $987 ${FIXTURE.session}`);
      sim.feedLines(`%session-renamed ${id}0 other`);
      sim.feedLines(`%session-renamed ${id} ${FIXTURE.session}`);
      expect(renamed).not.toHaveBeenCalled();
      sim.feedLines(`%session-renamed ${id} a new name`);
      expect(renamed).toHaveBeenCalledExactlyOnceWith(FIXTURE.session);
      // Whoever asks for the old name now must not get the renamed session.
      expect(service.hasRetainedSession(FIXTURE.session)).toBe(false);
      const next = await subscribed(service, FIXTURE.session, "pane.alpha");
      expect(sims.get(FIXTURE.session)).toHaveLength(2);
      await next.close();
    } finally {
      await subscription.close();
      await service.dispose();
    }
  });
  it("verifies registered ownership again by itself when a session comes or goes", async () => {
    // A session created and killed elsewhere left every stream's input refused
    // ("being verified") until some later issue request verified again.
    const { service } = rig();
    const subscription = await subscribed(service, FIXTURE.session, "pane.alpha");
    let reads = 0;
    try {
      // What the native runtime does on workspace.added and workspace.removed.
      const guard = service.setRegisteredWindowReader(async () => {
        reads += 1;
        return [{ session: FIXTURE.session, window: "@1" }];
      });
      await service.verifyRegisteredWindows();
      const before = reads;
      guard.invalidate();
      expect(service.windowOwnershipPending()).toBe(true);
      await vi.waitFor(() => expect(service.windowOwnershipPending()).toBe(false));
      expect(reads).toBe(before + 1);
      expect(service.windowOwnershipMessage(FIXTURE.session)).toBeNull();
      expect(() => subscription.sendText("ok")).not.toThrow();
    } finally {
      await subscription.close();
      await service.dispose();
    }
  });
  it("rejects retained input and geometry handles before writing when registered windows overlap", async () => {
    const { service, sims } = rig();
    const subscription = await subscribed(service, FIXTURE.session, "pane.alpha");
    const resize = service.paneResizeTransport(FIXTURE.session);
    try {
      service.setRegisteredWindowReader(async () => [
        { session: FIXTURE.session, window: "@1" },
        { session: "unopened", window: "@1" },
      ]);
      expect(() => subscription.sendText("pending")).toThrow(/ownership is being verified/);
      await service.verifyRegisteredWindows();
      const io = sims.get(FIXTURE.session)![0]!;
      const writes = io.written.length;
      expect(() => subscription.sendText("blocked")).toThrow(/Linked windows/);
      expect(() => subscription.sendKey("Enter")).toThrow(/Linked windows/);
      expect(() => service.sendText(FIXTURE.session, "pane.alpha", "blocked")).toThrow(
        /Linked windows/,
      );
      expect(() => service.sendBytes(FIXTURE.session, "pane.alpha", new Uint8Array([65]))).toThrow(
        /Linked windows/,
      );
      expect(() => service.sendKey(FIXTURE.session, "pane.alpha", "Enter")).toThrow(
        /Linked windows/,
      );
      expect(() => service.fitViewport(FIXTURE.session, 120, 40)).toThrow(/Linked windows/);
      expect(() => resize(["resize-pane", "-t", "%1", "-x", "120"])).toThrow(/Linked windows/);
      await expect(
        service.executeWindowLinkAction(FIXTURE.session, { action: "select" }),
      ).rejects.toThrow(/Linked windows/);
      expect(io.written.length).toBe(writes);
    } finally {
      await subscription.close();
      await service.dispose();
    }
  });
  it("rejects a descriptor pane-set splice before authoritative replay", async () => {
    const state = fixtureState();
    stampDetachedFixture(state);
    const layouts: unknown[] = [];
    let sim!: SimulatedChannel;
    const service = new MirrorService({
      createIo: (_session, handlers) => {
        sim = new SimulatedChannel(handlers, fixtureAutoReply(state));
        return sim;
      },
      generatePaneId: () => "pane.mirror.gen1",
    });

    await expect(
      service.subscribeLayout(FIXTURE.session, (layout) => layouts.push(layout), {
        expectedSemanticPaneIds: ["pane.alpha", "pane.beta"],
        expectedRuntimeSessionId: "$1",
      }),
    ).rejects.toMatchObject({ name: "MirrorTopologyChangedError" });
    expect(layouts).toHaveLength(0);
    await vi.waitFor(() => expect(sim.disposed).toBe(true));
  });

  it("refreshes and replays every detached window before activating a global layout subscriber", async () => {
    const state = fixtureState();
    state.descriptorRows[2] = state.descriptorRows[2]!.replace(
      "%3\t\t",
      "%3\tpane.gamma\t",
    ).replace("\t\tzz-sim\t1\t2", "\twindow.test.two\tzz-sim\t1\t2");
    let sim!: SimulatedChannel;
    const service = new MirrorService({
      createIo: (_session, handlers) => {
        sim = new SimulatedChannel(handlers, fixtureAutoReply(state));
        return sim;
      },
    });
    const layouts: Array<{ semanticWindowId: string | null; panes: readonly unknown[] }> = [];

    const subscription = await service.subscribeLayout(
      FIXTURE.session,
      (layout) => layouts.push({ semanticWindowId: layout.semanticWindowId, panes: layout.panes }),
      {
        expectedSemanticPaneIds: ["pane.alpha", "pane.beta", "pane.gamma"],
        expectedRuntimeSessionId: "$1",
      },
    );

    expect(layouts.map(({ semanticWindowId }) => semanticWindowId)).toEqual([
      "window.test.one",
      "window.test.two",
    ]);
    expect(layouts.map(({ panes }) => panes.length)).toEqual([2, 1]);
    expect(sim.written.filter((command) => command.startsWith("list-windows"))).toHaveLength(3);
    await subscription.close();
    expect(sim.disposed).toBe(true);
  });

  it("fails a global layout subscription when fresh truth omits a detached window", async () => {
    const state = fixtureState();
    state.descriptorRows[2] = state.descriptorRows[2]!.replace(
      "%3\t\t",
      "%3\tpane.gamma\t",
    ).replace("\t\tzz-sim\t1\t2", "\twindow.test.two\tzz-sim\t1\t2");
    state.windowRows = state.windowRows.slice(0, 1);
    let sim!: SimulatedChannel;
    const service = new MirrorService({
      createIo: (_session, handlers) => {
        sim = new SimulatedChannel(handlers, fixtureAutoReply(state));
        return sim;
      },
    });

    await expect(service.subscribeLayout(FIXTURE.session, () => undefined)).rejects.toThrow(
      /trusted inventory.*(?:degraded|verified identity)|incomplete windows/u,
    );
    await vi.waitFor(() => expect(sim.disposed).toBe(true));
  });

  it("prunes a stale detached window before authoritative layout replay", async () => {
    const state = fixtureState();
    state.descriptorRows[2] = state.descriptorRows[2]!.replace(
      "%3\t\t",
      "%3\tpane.gamma\t",
    ).replace("\t\tzz-sim\t1\t2", "\twindow.test.two\tzz-sim\t1\t2");
    const service = new MirrorService({
      createIo: (_session, handlers) => new SimulatedChannel(handlers, fixtureAutoReply(state)),
    });
    const retention = await service.retainSession(FIXTURE.session);
    state.truthRows = state.truthRows.slice(0, 2);
    state.windowRows = state.windowRows.slice(0, 1);
    state.descriptorRows = state.descriptorRows.slice(0, 2).map((row) => {
      const fields = row.split("\t");
      // session_windows precedes the optional native pane birth field.
      fields[19] = "1";
      return fields.join("\t");
    });
    const layouts: string[] = [];

    const subscription = await service.subscribeLayout(FIXTURE.session, (layout) => {
      if (layout.semanticWindowId) layouts.push(layout.semanticWindowId);
    });

    expect(layouts).toEqual(["window.test.one"]);
    await subscription.close();
    await retention.close();
  });

  it("rejects malformed fresh geometry atomically without replaying or partially swapping stale layout", async () => {
    const state = fixtureState();
    stampDetachedFixture(state);
    const service = new MirrorService({
      createIo: (_session, handlers) => new SimulatedChannel(handlers, fixtureAutoReply(state)),
    });
    const incumbent: Array<{ window: string | null; cols: number }> = [];
    const first = await service.subscribeLayout(FIXTURE.session, (layout) => {
      incumbent.push({ window: layout.semanticWindowId, cols: layout.cols });
    });
    incumbent.length = 0;
    state.windowRows = FIXTURE.windowRows("cccc,180x40,0,0{90x40,0,0,1,89x40,91,0,2}", "bad");

    await expect(service.subscribeLayout(FIXTURE.session, () => undefined)).rejects.toThrow(
      /window layout truth.*malformed/u,
    );
    expect(incumbent).toEqual([]);

    state.windowRows = FIXTURE.windowRows(FIXTURE.layoutW1, FIXTURE.layoutW2);
    const replay: Array<{ window: string | null; cols: number }> = [];
    const second = await service.subscribeLayout(FIXTURE.session, (layout) => {
      replay.push({ window: layout.semanticWindowId, cols: layout.cols });
    });
    expect(replay).toEqual([
      { window: "window.test.one", cols: 200 },
      { window: "window.test.two", cols: 200 },
    ]);
    await second.close();
    await first.close();
  });

  it.each([
    [
      "duplicate",
      (state: ReturnType<typeof fixtureState>) => [state.windowRows[0]!, state.windowRows[0]!],
    ],
    ["missing", (_state: ReturnType<typeof fixtureState>) => []],
  ])("rejects %s authoritative window layout truth", async (_name, mutate) => {
    const state = fixtureState();
    stampDetachedFixture(state);
    const service = new MirrorService({
      createIo: (_session, handlers) => new SimulatedChannel(handlers, fixtureAutoReply(state)),
    });
    const retention = await service.retainSession(FIXTURE.session);
    state.windowRows = mutate(state);
    await expect(service.subscribeLayout(FIXTURE.session, () => undefined)).rejects.toThrow(
      /window layout truth.*(?:malformed|missing|inconsistent active window)/u,
    );
    await retention.close();
  });

  it("publishes detached geometry-only refresh to an incumbent before replaying current truth to a new subscriber", async () => {
    const state = fixtureState();
    stampDetachedFixture(state);
    const service = new MirrorService({
      createIo: (_session, handlers) => new SimulatedChannel(handlers, fixtureAutoReply(state)),
    });
    const incumbent: Array<{ window: string | null; cols: number; rows: number }> = [];
    const first = await service.subscribeLayout(FIXTURE.session, (layout) => {
      incumbent.push({ window: layout.semanticWindowId, cols: layout.cols, rows: layout.rows });
    });
    incumbent.length = 0;
    state.windowRows = FIXTURE.windowRows(FIXTURE.layoutW1, "cccc,180x40,0,0,3");
    const newcomer: Array<{ window: string | null; cols: number; rows: number }> = [];

    const second = await service.subscribeLayout(FIXTURE.session, (layout) => {
      newcomer.push({ window: layout.semanticWindowId, cols: layout.cols, rows: layout.rows });
    });

    expect(incumbent).toEqual([{ window: "window.test.two", cols: 180, rows: 40 }]);
    expect(newcomer).toEqual([
      { window: "window.test.one", cols: 200, rows: 50 },
      { window: "window.test.two", cols: 180, rows: 40 },
    ]);
    await second.close();
    await first.close();
  });

  it.each([
    ["missing leaf", "aaaa,200x50,0,0,1", FIXTURE.layoutW2],
    ["duplicate leaf", "aaaa,200x50,0,0{100x50,0,0,1,99x50,101,0,1}", FIXTURE.layoutW2],
    ["extra leaf", "aaaa,200x50,0,0{100x50,0,0,1,99x50,101,0,9}", FIXTURE.layoutW2],
    ["cross-window leaf", "aaaa,200x50,0,0{100x50,0,0,1,99x50,101,0,3}", "bbbb,200x50,0,0,2"],
  ])("rejects stable %s geometry without mutating incumbent truth", async (_name, w1, w2) => {
    const state = fixtureState();
    stampDetachedFixture(state);
    const service = new MirrorService({
      createIo: (_session, handlers) => new SimulatedChannel(handlers, fixtureAutoReply(state)),
    });
    const incumbent: string[] = [];
    const first = await service.subscribeLayout(FIXTURE.session, (layout) => {
      if (layout.semanticWindowId) incumbent.push(layout.semanticWindowId);
    });
    incumbent.length = 0;
    state.windowRows = FIXTURE.windowRows(w1, w2);
    const newcomer = vi.fn();

    await expect(service.subscribeLayout(FIXTURE.session, newcomer)).rejects.toThrow(
      /trusted inventory.*verified identity/u,
    );
    expect(incumbent).toEqual([]);
    expect(newcomer).not.toHaveBeenCalled();
    await first.close();
  });

  it("publishes both surviving windows when only current-window authority changes", async () => {
    const state = fixtureState();
    stampDetachedFixture(state);
    const service = new MirrorService({
      createIo: (_session, handlers) => new SimulatedChannel(handlers, fixtureAutoReply(state)),
    });
    const incumbent: Array<{ window: string | null; current: boolean }> = [];
    const first = await service.subscribeLayout(FIXTURE.session, (layout) => {
      incumbent.push({ window: layout.semanticWindowId, current: layout.currentWindow });
    });
    incumbent.length = 0;
    state.windowRows = state.windowRows.map((row, index) => {
      const fields = row.split("\t");
      fields[3] = index === 1 ? "1" : "0";
      return fields.join("\t");
    });
    state.descriptorRows = state.descriptorRows.map((row, index) => {
      const fields = row.split("\t");
      fields[14] = index === 2 ? "1" : index === 0 ? "1" : "0";
      fields[15] = index === 2 ? "1" : "0";
      return fields.join("\t");
    });
    const newcomer: Array<{ window: string | null; current: boolean }> = [];

    const second = await service.subscribeLayout(FIXTURE.session, (layout) => {
      newcomer.push({ window: layout.semanticWindowId, current: layout.currentWindow });
    });

    expect(incumbent).toEqual([
      { window: "window.test.one", current: false },
      { window: "window.test.two", current: true },
    ]);
    expect(newcomer).toEqual(incumbent);
    await second.close();
    await first.close();
  });

  it("publishes only the final stable transaction after pane truth churns between reads", async () => {
    const state = fixtureState();
    stampDetachedFixture(state);
    let transactional = false;
    let descriptorReads = 0;
    let windowReads = 0;
    const changedDescriptors = state.descriptorRows.map((row, index) =>
      index === 0 ? row.replace("Alpha IDE", "Alpha stable") : row,
    );
    const intermediateWindows = FIXTURE.windowRows(FIXTURE.layoutW1, "cccc,180x40,0,0,3");
    const finalWindows = FIXTURE.windowRows(FIXTURE.layoutW1, "dddd,170x35,0,0,3");
    const service = new MirrorService({
      createIo: (_session, handlers) =>
        new SimulatedChannel(handlers, (command) => {
          if (transactional && command.includes("qa:@tmux_ide_pane_id")) {
            descriptorReads += 1;
            return descriptorReads === 1 ? state.descriptorRows : changedDescriptors;
          }
          if (transactional && command.startsWith("list-windows")) {
            windowReads += 1;
            return fixtureAutoReply({
              ...state,
              windowRows: windowReads === 1 ? intermediateWindows : finalWindows,
            })(command);
          }
          return fixtureAutoReply(state)(command);
        }),
    });
    const incumbent: Array<{ window: string | null; cols: number }> = [];
    const first = await service.subscribeLayout(FIXTURE.session, (layout) => {
      incumbent.push({ window: layout.semanticWindowId, cols: layout.cols });
    });
    incumbent.length = 0;
    transactional = true;
    const newcomer: Array<{ window: string | null; cols: number }> = [];

    const second = await service.subscribeLayout(FIXTURE.session, (layout) => {
      newcomer.push({ window: layout.semanticWindowId, cols: layout.cols });
    });

    expect(descriptorReads).toBe(4);
    expect(windowReads).toBe(4);
    expect(incumbent).toEqual([{ window: "window.test.two", cols: 170 }]);
    expect(newcomer).toEqual([
      { window: "window.test.one", cols: 200 },
      { window: "window.test.two", cols: 170 },
    ]);
    expect(incumbent).not.toContainEqual({ window: "window.test.two", cols: 180 });
    await second.close();
    await first.close();
  });

  it("accepts continuous geometry changes without exhausting the identity inventory fence", async () => {
    const state = fixtureState();
    stampDetachedFixture(state);
    let transactional = false;
    let windowReads = 0;
    const service = new MirrorService({
      createIo: (_session, handlers) =>
        new SimulatedChannel(handlers, (command) => {
          if (transactional && command.startsWith("list-windows")) {
            windowReads += 1;
            return fixtureAutoReply({
              ...state,
              windowRows: FIXTURE.windowRows(
                FIXTURE.layoutW1,
                windowReads % 2 === 1 ? "cccc,180x40,0,0,3" : "dddd,170x35,0,0,3",
              ),
            })(command);
          }
          return fixtureAutoReply(state)(command);
        }),
    });
    const incumbent: Array<{ window: string | null; cols: number }> = [];
    const first = await service.subscribeLayout(FIXTURE.session, (layout) => {
      incumbent.push({ window: layout.semanticWindowId, cols: layout.cols });
    });
    incumbent.length = 0;
    transactional = true;

    const second = await service.subscribeLayout(FIXTURE.session, () => undefined);
    expect(windowReads).toBe(2);
    expect(incumbent).toEqual([{ window: "window.test.two", cols: 170 }]);
    expect(await service.describeTrustedInventory(FIXTURE.session, "$1")).toMatchObject({
      runtimeSessionId: "$1",
      panes: expect.arrayContaining([
        expect.objectContaining({ runtimePaneId: "%3", semanticPaneId: "pane.gamma" }),
      ]),
    });
    await second.close();
    await first.close();
  });

  it("exhausts a transaction with churning pane membership without mutating or publishing incumbent state", async () => {
    const state = fixtureState();
    stampDetachedFixture(state);
    let transactional = false;
    let windowReads = 0;
    const service = new MirrorService({
      createIo: (_session, handlers) =>
        new SimulatedChannel(handlers, (command) => {
          if (transactional && command.startsWith("list-windows")) {
            windowReads += 1;
            return fixtureAutoReply({
              ...state,
              windowRows: FIXTURE.windowRows(
                FIXTURE.layoutW1,
                windowReads % 2 === 1 ? "cccc,180x40,0,0,3" : "dddd,170x35,0,0,4",
              ),
            })(command);
          }
          return fixtureAutoReply(state)(command);
        }),
    });
    const incumbent: Array<{ window: string | null; cols: number }> = [];
    const first = await service.subscribeLayout(FIXTURE.session, (layout) => {
      incumbent.push({ window: layout.semanticWindowId, cols: layout.cols });
    });
    incumbent.length = 0;
    transactional = true;

    await expect(service.subscribeLayout(FIXTURE.session, () => undefined)).rejects.toThrow(
      /trusted inventory.*did not settle/u,
    );
    expect(incumbent).toEqual([]);
    await first.close();
  });

  it.each([
    ["zero-active", ["0", "0"]],
    ["multiple-active", ["1", "1"]],
    ["descriptor-mismatch", ["0", "1"]],
  ])("rejects %s fresh window authority without publishing", async (_name, activeTokens) => {
    const state = fixtureState();
    stampDetachedFixture(state);
    const service = new MirrorService({
      createIo: (_session, handlers) => new SimulatedChannel(handlers, fixtureAutoReply(state)),
    });
    const incumbent: string[] = [];
    const first = await service.subscribeLayout(FIXTURE.session, (layout) => {
      if (layout.semanticWindowId) incumbent.push(layout.semanticWindowId);
    });
    incumbent.length = 0;
    state.windowRows = state.windowRows.map((row, index) => {
      const fields = row.split("\t");
      fields[3] = activeTokens[index]!;
      return fields.join("\t");
    });

    await expect(service.subscribeLayout(FIXTURE.session, () => undefined)).rejects.toThrow(
      /inconsistent active window|lacks verified identity/u,
    );
    expect(incumbent).toEqual([]);
    await first.close();
  });

  it("yields geometry only from event-driven proof of a non-control tmux client", async () => {
    const onNativeClientActivity = vi.fn();
    let sim!: SimulatedChannel;
    const service = new MirrorService({
      createIo: (_session, handlers) => {
        sim = new SimulatedChannel(handlers, (cmd) => {
          const auto = fixtureAutoReply(fixtureState())(cmd);
          if (auto) return auto;
          if (cmd.startsWith("list-clients")) return ["0\t123456", "1\t123455"];
          if (cmd.startsWith("capture-pane")) return ["seed"];
          if (cmd.startsWith("display-message")) return ["0 0 100 50"];
          return [];
        });
        return sim;
      },
      generatePaneId: () => "pane.mirror.gen1",
      onNativeClientActivity,
    });
    const retention = await service.retainSession(FIXTURE.session);

    sim.feedLines("%client-resized /dev/ttys001", "%client-resized /dev/ttys001");
    await vi.waitFor(() => expect(onNativeClientActivity).toHaveBeenCalledWith(FIXTURE.session));
    expect(sim.written.filter((command) => command.startsWith("list-clients"))).toHaveLength(1);
    await retention.close();
  });

  it("never returns a channel that exited between start settlement and acquire continuation", async () => {
    const sims: SimulatedChannel[] = [];
    let creation = 0;
    const service = new MirrorService({
      createIo: (_session, handlers) => {
        creation += 1;
        const sim = new SimulatedChannel(handlers, (cmd) => {
          const auto = fixtureAutoReply(fixtureState())(cmd);
          if (auto) return auto;
          if (cmd.startsWith("capture-pane")) return ["seed"];
          if (cmd.startsWith("display-message")) return ["0 0 100 50"];
          return [];
        });
        sims.push(sim);
        const exitDuringStart = creation === 1;
        return {
          start: async () => {
            await sim.start();
            if (exitDuringStart) handlers.onExit("exited during start handoff");
          },
          request: (command) => sim.request(command),
          commandInline: (command, onReply) => sim.commandInline(command, onReply),
          commandListInline: (command, replyCount, resultIndex, onReply) =>
            sim.commandListInline(command, replyCount, resultIndex, onReply),
          send: (command) => sim.send(command),
          dispose: () => sim.dispose(),
        };
      },
      generatePaneId: () => "pane.mirror.gen1",
    });

    const retention = await service.retainSession(FIXTURE.session);

    expect(sims).toHaveLength(2);
    expect(sims[0]!.disposed).toBe(true);
    expect(sims[1]!.disposed).toBe(false);
    expect(service.activeChannelCount()).toBe(1);
    await retention.close();
  });

  it("rejects a second control-mode owner for the same server session", async () => {
    const first = rig();
    const second = rig();
    const subscription = await subscribed(first.service, FIXTURE.session, "pane.alpha");
    await expect(subscribed(second.service, FIXTURE.session, "pane.alpha")).rejects.toThrow(
      /control-mode authority already exists/,
    );
    await subscription.close();
    const successor = await subscribed(second.service, FIXTURE.session, "pane.alpha");
    await successor.close();
  });

  it("shares one channel per session across subscriptions and disposes with the last one", async () => {
    const { service, sims } = rig();
    const first = await subscribed(service, FIXTURE.session, "pane.alpha");
    const second = await subscribed(service, FIXTURE.session, "pane.beta");
    expect(sims.get(FIXTURE.session)).toHaveLength(1);
    expect(service.activeChannelCount()).toBe(1);

    await first.close();
    expect(sims.get(FIXTURE.session)![0]!.disposed).toBe(false);
    await second.close();
    expect(sims.get(FIXTURE.session)![0]!.disposed).toBe(true);
    expect(service.activeChannelCount()).toBe(0);
  });

  it("spins up a fresh channel after the last subscription released the old one", async () => {
    const { service, sims } = rig();
    const first = await subscribed(service, FIXTURE.session, "pane.alpha");
    await first.close();
    const second = await subscribed(service, FIXTURE.session, "pane.alpha");
    expect(sims.get(FIXTURE.session)).toHaveLength(2);
    await second.close();
    expect(sims.get(FIXTURE.session)![1]!.disposed).toBe(true);
  });

  it("keeps sessions isolated: one channel each", async () => {
    const { service, sims } = rig();
    const a = await subscribed(service, "zz-one", "pane.alpha");
    const b = await subscribed(service, "zz-two", "pane.alpha");
    expect(sims.get("zz-one")).toHaveLength(1);
    expect(sims.get("zz-two")).toHaveLength(1);
    expect(service.activeChannelCount()).toBe(2);
    await a.close();
    await b.close();
    expect(service.activeChannelCount()).toBe(0);
  });

  it("describeSession does not retain the channel", async () => {
    const { service, sims } = rig();
    const description = await service.describeSession(FIXTURE.session);
    expect(description.panes.length).toBeGreaterThan(0);
    expect(description.session).toBe(FIXTURE.session);
    await vi.waitFor(() => {
      expect(sims.get(FIXTURE.session)![0]!.disposed).toBe(true);
    });
    expect(service.activeChannelCount()).toBe(0);
  });

  it("releases the ref when subscribing to an unknown semantic pane", async () => {
    const { service, sims } = rig();
    await expect(
      service.subscribe({
        session: FIXTURE.session,
        semanticPaneId: "pane.nope",
        onEvent: () => {},
      }),
    ).rejects.toThrow(/unknown semantic pane/);
    await vi.waitFor(() => {
      expect(sims.get(FIXTURE.session)![0]!.disposed).toBe(true);
    });
  });

  it("dispose tears down every active channel", async () => {
    const { service, sims } = rig();
    await subscribed(service, "zz-one", "pane.alpha");
    await subscribed(service, "zz-two", "pane.beta");
    await service.dispose();
    expect(sims.get("zz-one")![0]!.disposed).toBe(true);
    expect(sims.get("zz-two")![0]!.disposed).toBe(true);
    await expect(subscribed(service, "zz-one", "pane.alpha")).rejects.toThrow(/disposed/);
  });
});

it("does not create production viewer grants for injected fake IO", async () => {
  const createOwnedViewerAdapter = vi.fn();
  const service = new MirrorService({
    createOwnedViewerAdapter,
    createIo: () => {
      throw new Error("fake construction");
    },
  });
  await expect(service.describeSession("viewer-fake-construction")).rejects.toThrow(
    "fake construction",
  );
  expect(createOwnedViewerAdapter).not.toHaveBeenCalled();
  await service.dispose();
});
it("retires the adapter when channel construction fails", async () => {
  const dispose = vi.fn();
  const service = new MirrorService({
    createOwnedViewerAdapter: () =>
      ({ dispose }) as unknown as import("./owned-viewer-adapter.ts").OwnedViewerAdapter,
    resolveSocketPath: () => {
      throw new Error("retired socket");
    },
  });
  await expect(service.describeSession("viewer-real-construction")).rejects.toThrow(
    "retired socket",
  );
  expect(dispose).toHaveBeenCalledOnce();
  await service.dispose();
});

describe("a held pane (#872)", () => {
  type HoldRecord = { failedRecoveries: number; recoveryHoldUntilMs: number };
  /** The channel's own pane record: the hold lives there. */
  const recordOf = (service: MirrorService, session: string, pane: string): HoldRecord =>
    (
      service as unknown as {
        channels: Map<string, { channel: { panesBySemantic: Map<string, HoldRecord> } }>;
      }
    ).channels
      .get(session)!
      .channel.panesBySemantic.get(pane)!;

  it("lifts the holds a person's retry names, on that session's channel only", async () => {
    const { service } = rig();
    const subscription = await subscribed(service, FIXTURE.session, "pane.alpha");
    try {
      const alpha = recordOf(service, FIXTURE.session, "pane.alpha");
      const beta = recordOf(service, FIXTURE.session, "pane.beta");
      alpha.recoveryHoldUntilMs = beta.recoveryHoldUntilMs = Number.MAX_SAFE_INTEGER;
      alpha.failedRecoveries = 3;
      service.liftRecoveryHolds("another-session", ["pane.alpha"]);
      expect(alpha.recoveryHoldUntilMs).toBe(Number.MAX_SAFE_INTEGER);
      service.liftRecoveryHolds(FIXTURE.session, ["pane.alpha", "pane.unknown"]);
      expect(alpha.recoveryHoldUntilMs).toBe(0);
      // The count stays: a failure after the retry holds for the next, longer time.
      expect(alpha.failedRecoveries).toBe(3);
      expect(beta.recoveryHoldUntilMs).toBe(Number.MAX_SAFE_INTEGER);
    } finally {
      await subscription.close();
    }
  });

  it("starts a new channel, as for a new tmux server, with no hold", async () => {
    const { service } = rig();
    const first = await subscribed(service, FIXTURE.session, "pane.alpha");
    const held = recordOf(service, FIXTURE.session, "pane.alpha");
    held.failedRecoveries = 6;
    held.recoveryHoldUntilMs = Number.MAX_SAFE_INTEGER;
    await first.close();
    await vi.waitFor(() => expect(service.activeChannelCount()).toBe(0));
    const faults: unknown[] = [];
    const second = await service.subscribe({
      session: FIXTURE.session,
      semanticPaneId: "pane.alpha",
      onEvent: (event) => {
        if (event.type === "fault") faults.push(event);
      },
    });
    try {
      const fresh = recordOf(service, FIXTURE.session, "pane.alpha");
      expect(fresh).not.toBe(held);
      expect(fresh).toMatchObject({ failedRecoveries: 0, recoveryHoldUntilMs: 0 });
      expect(faults).toEqual([]);
    } finally {
      await second.close();
    }
  });
});
