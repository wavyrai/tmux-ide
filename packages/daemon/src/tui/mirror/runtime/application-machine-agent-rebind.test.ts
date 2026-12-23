import { afterEach, describe, expect, it, vi } from "vitest";

import { createApplicationGenerationStarter } from "./application-generation-starter.ts";
import type { HomeAgentNavigationTarget } from "./application-home-agent-navigation.ts";
import { createApplicationMachineAgentNavigator } from "./application-machine-agent-navigation.ts";
import type { OpenTuiGenerationHostSnapshot } from "./open-tui-generation-host.ts";
import type { OpenTuiSessionOwner } from "./open-tui-session-owner.ts";

const target: HomeAgentNavigationTarget = {
  key: "row",
  daemonInstanceId: "daemon",
  liveSessionId: "live",
  sessionName: "shared",
  agentId: "agent",
  paneId: "pane.agent",
};

/** The sidebar's navigator with the real session starter below it. */
function harness() {
  const state = {
    status: "live" as OpenTuiGenerationHostSnapshot["status"],
    rendererEpoch: 1,
    clientGeneration: 1,
    listed: true,
    rosterCurrent: true,
    note: null as string | null,
  };
  const listeners = new Set<() => void>();
  const rosterSettled = new Set<(current: boolean) => void>();
  const client = {
    getSnapshot: () => ({
      generation: state.clientGeneration,
      semantic: {
        sidebar: { agents: state.listed ? [{ id: "agent", paneId: "pane.agent" }] : [] },
      },
    }),
    subscribe: (_scope: string, listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  const snapshot = () =>
    ({
      status: state.status,
      daemonGeneration: "daemon",
      rendererEpoch: state.rendererEpoch,
      connection: { liveSessionId: "live", workspaceName: "shared" },
      client,
    }) as unknown as OpenTuiGenerationHostSnapshot;
  const duringOpen: (() => void)[] = [];
  const sessionOwner = {
    sessionName: () => "shared",
    snapshot,
    open: async () => {
      state.status = "live";
      state.rendererEpoch += 1;
      for (const step of duringOpen) step();
      return true;
    },
  } as unknown as OpenTuiSessionOwner;
  const setNote = (note: string | null) => {
    state.note = note;
  };
  const startGeneration = createApplicationGenerationStarter({
    // The shell binding's own order: open, then ask again whether the open is wanted.
    binding: {
      openSession: async (name, _source, open, isCurrent = () => true) => {
        if (!isCurrent()) return { opened: false, activated: false };
        const opened = await open(name);
        return { opened: opened && isCurrent(), activated: false };
      },
    },
    sessionOwner: () => sessionOwner,
    focusOwner: () => null,
    setNote,
    setSurface: () => undefined,
  });
  const selected: { pane: string; admitted: boolean }[] = [];
  const navigator = createApplicationMachineAgentNavigator({
    selectedMachineId: () => "local",
    generationMachineId: () => "local",
    isCurrentTarget: () => state.rosterCurrent,
    waitForCurrentTarget: () => new Promise((resolve) => rosterSettled.add(resolve)),
    generation: snapshot,
    sessionName: () => "shared",
    startGeneration,
    selectPane: (pane, admission) => {
      if (!admission) {
        selected.push({ pane, admitted: true });
        return;
      }
      return admission.then((admitted) => {
        selected.push({ pane, admitted });
        return admitted ? ("selected" as const) : ("not-admitted" as const);
      });
    },
    showTerminals: () => undefined,
    setNote,
  });
  return {
    state,
    duringOpen,
    selected,
    navigator,
    publish: () => {
      for (const listener of [...listeners]) listener();
    },
    settleRoster: (current: boolean) => {
      state.rosterCurrent = current;
      for (const resolve of [...rosterSettled]) resolve(current);
      rosterSettled.clear();
    },
  };
}

const settle = async () => {
  for (let turn = 0; turn < 20; turn += 1) await Promise.resolve();
};

afterEach(() => {
  vi.useRealTimers();
});

describe("a click on an agent while its session rebinds (#1034)", () => {
  it("opens the agent when the roster re-reads while the session opens", async () => {
    const h = harness();
    h.state.status = "unavailable";
    h.duringOpen.push(() => {
      h.state.rosterCurrent = false;
    });
    const result = h.navigator.open("local", target);
    await settle();
    h.settleRoster(true);
    expect(await result).toEqual({ opened: true });
    expect(h.selected).toEqual([{ pane: "pane.agent", admitted: true }]);
    expect(h.state.note).toBeNull();
  });

  it("says so when the roster settles without the agent", async () => {
    const h = harness();
    h.state.status = "unavailable";
    h.duringOpen.push(() => {
      h.state.rosterCurrent = false;
    });
    const result = h.navigator.open("local", target);
    await settle();
    h.settleRoster(false);
    expect(await result).toEqual({ opened: false, failure: "stale-target" });
    expect(h.selected).toEqual([]);
    expect(h.state.note).toContain("changed or disappeared");
  });

  it("opens the agent when the renderer is replaced while the session lists it", async () => {
    const h = harness();
    h.state.listed = false;
    const result = h.navigator.open("local", target);
    await settle();
    h.state.status = "rebinding";
    h.publish();
    await settle();
    h.state.status = "live";
    h.state.rendererEpoch += 1;
    h.state.listed = true;
    h.publish();
    expect(await result).toEqual({ opened: true });
    expect(h.selected).toEqual([{ pane: "pane.agent", admitted: true }]);
    expect(h.state.note).toBeNull();
  });

  it("still refuses when the session's client is replaced during the wait", async () => {
    const h = harness();
    h.state.listed = false;
    const result = h.navigator.open("local", target);
    await settle();
    h.state.clientGeneration += 1;
    h.state.listed = true;
    h.publish();
    expect(await result).toEqual({ opened: false, failure: "generation-changed" });
    expect(h.selected).toEqual([{ pane: "pane.agent", admitted: false }]);
  });
});
