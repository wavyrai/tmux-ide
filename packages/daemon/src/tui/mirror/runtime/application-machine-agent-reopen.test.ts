import { describe, expect, it } from "vitest";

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
    machine: "local",
    rosterCurrent: true,
    note: null as string | null,
  };
  const rosterSettled = new Set<(current: boolean) => void>();
  const client = {
    getSnapshot: () => ({
      generation: 1,
      semantic: {
        sidebar: {
          agents: [
            { id: "agent", paneId: "pane.agent" },
            { id: "other", paneId: "pane.other" },
          ],
        },
      },
    }),
    subscribe: () => () => undefined,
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
  const surfaces: string[] = [];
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
    setSurface: (surface) => void surfaces.push(surface),
  });
  const selected: string[] = [];
  const navigator = createApplicationMachineAgentNavigator({
    selectedMachineId: () => state.machine,
    generationMachineId: () => "local",
    isCurrentTarget: () => state.rosterCurrent,
    waitForCurrentTarget: () => new Promise((resolve) => rosterSettled.add(resolve)),
    generation: snapshot,
    sessionName: () => "shared",
    startGeneration,
    selectPane: (pane) => void selected.push(pane),
    showTerminals: () => undefined,
    setNote,
  });
  return {
    state,
    duringOpen,
    selected,
    surfaces,
    navigator,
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

describe("a click on an agent while its session opens again (#1034)", () => {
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
    expect(h.selected).toEqual(["pane.agent"]);
    expect(h.state.note).toBeNull();
  });

  it("refuses an agent that is gone once the roster settles, and selects nothing", async () => {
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

  it("cancels the open when another machine is chosen meanwhile", async () => {
    const h = harness();
    h.state.status = "unavailable";
    h.duringOpen.push(() => {
      h.state.machine = "other";
    });
    expect(await h.navigator.open("local", target)).toEqual({
      opened: false,
      failure: "superseded",
    });
    expect(h.selected).toEqual([]);
  });

  it("leaves the screen as it is when the open is cancelled meanwhile", async () => {
    const h = harness();
    h.state.status = "unavailable";
    h.duringOpen.push(() => h.navigator.cancel());
    expect((await h.navigator.open("local", target)).opened).toBe(false);
    expect(h.selected).toEqual([]);
    expect(h.surfaces).toEqual([]);
  });

  it("cancels the open when another agent is chosen meanwhile", async () => {
    const h = harness();
    h.state.status = "unavailable";
    const other = { ...target, key: "other", agentId: "other", paneId: "pane.other" };
    let second: ReturnType<typeof h.navigator.open> | null = null;
    h.duringOpen.push(() => {
      second ??= h.navigator.open("local", other);
    });
    expect(await h.navigator.open("local", target)).toEqual({
      opened: false,
      failure: "superseded",
    });
    expect(await second).toEqual({ opened: true });
    expect(h.selected).toEqual(["pane.other"]);
  });
});
