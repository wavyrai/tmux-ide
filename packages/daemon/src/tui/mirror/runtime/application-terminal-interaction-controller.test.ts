import { describe, expect, it, vi } from "vitest";

import type { OpenTuiWorkspaceLayoutSnapshot } from "../open-tui-workspace-runtime-port.ts";
import { createApplicationTerminalInteractionController } from "./application-terminal-interaction-controller.ts";
import { installTuiPerformanceEventSink } from "../performance-events.ts";

function layout(currentIndex = 0): OpenTuiWorkspaceLayoutSnapshot {
  const windows = ["main", "logs"].map((name, index) => ({
    type: "layout" as const,
    semanticWindowId: `window.${name}`,
    windowName: name,
    currentWindow: index === currentIndex,
    cols: 20,
    rows: 8,
    zoomed: false,
    paneBorderStatus: "off" as const,
    panes: [
      {
        pane: `pane.${name}`,
        left: 0,
        top: 0,
        width: 20,
        height: 8,
        active: true,
      },
    ],
  }));
  return Object.freeze({ current: windows[currentIndex]!, windows: Object.freeze(windows) });
}

function splitLayout(): OpenTuiWorkspaceLayoutSnapshot {
  const current = {
    ...layout(0).current!,
    panes: [
      { pane: "pane.main", left: 0, top: 0, width: 10, height: 8, active: true },
      { pane: "pane.peer", left: 10, top: 0, width: 10, height: 8, active: false },
    ],
  };
  return Object.freeze({ current, windows: Object.freeze([current]) });
}

/** #764: a Home agent selection whose admission settles after the click. */
function admissionRig(refusals: { remaining: number; code: string } = { remaining: 0, code: "" }) {
  const peerActive = (): OpenTuiWorkspaceLayoutSnapshot => {
    const current = {
      ...splitLayout().current!,
      panes: splitLayout().current!.panes.map((pane) => ({
        ...pane,
        active: pane.pane === "pane.peer",
      })),
    };
    return Object.freeze({ current, windows: Object.freeze([current]) });
  };
  // The daemon publishes the new active pane, then the receipt.
  const dispatch = vi.fn(async (command: { operationId?: string; intent?: unknown }) => {
    const intent = command.intent as { verb?: string; semanticPaneId?: string } | undefined;
    if (intent?.verb === "workspace.pane.select" && refusals.remaining > 0) {
      refusals.remaining -= 1;
      // As the daemon's rejected ACK surfaces from the client.
      throw Object.assign(new Error("workspace unavailable"), { code: refusals.code });
    }
    if (intent?.verb === "workspace.pane.select" && intent.semanticPaneId === "pane.peer")
      controller.adoptLayout(peerActive());
    return receipt(command);
  });
  const receipt = (command: { operationId?: string; intent?: unknown }) => ({
    kind: "semantic-intent",
    operationId: command.operationId ?? "select-op",
    result: {
      verb: "workspace.pane.select",
      semanticPaneId: (command.intent as { semanticPaneId?: string } | undefined)?.semanticPaneId,
      workspaceName: "workspace.alpha",
      daemonInstanceId: "generation-a",
      operationId: command.operationId ?? "select-op",
      outcome: "applied",
    },
  });
  const sendInput = vi.fn(async () => ({ status: "sent" as const }));
  const generation = {
    status: "live",
    daemonGeneration: "generation-a",
    rendererEpoch: 7,
    connection: { workspaceName: "workspace.alpha" },
    client: {
      ownsRuntimeAuthority: () => true,
      requestAuthority: async () => ({}),
      dispatch,
      getSnapshot: () => ({ generation: 4 }),
    },
    fastLane: { lane: { sendInput } },
    adapter: {},
  };
  const focused: Array<string | null> = [];
  const controller = createApplicationTerminalInteractionController({
    generation: () => generation as never,
    layout: splitLayout,
    setFocusedPane: (pane) => void focused.push(pane as string | null),
    diagnosticsEnabled: false,
    diagnose: () => undefined,
    causalCellFixtureEnabled: () => false,
    selectionRetryDelaysMs: [1, 1, 1],
  });
  controller.adoptGeneration(generation as never);
  controller.adoptLayout(splitLayout());
  const selections = () =>
    dispatch.mock.calls
      .map(([command]) => command.intent as { verb?: string; semanticPaneId?: string })
      .filter((intent) => intent?.verb === "workspace.pane.select")
      .map((intent) => intent.semanticPaneId);
  const delivered = () =>
    sendInput.mock.calls.map((call) => {
      const [pane, input] = call as unknown as [string, { data: string }];
      return [pane, input.data];
    });
  const admission = () => {
    let settle!: (admitted: boolean) => void;
    const promise = new Promise<boolean>((resolve) => (settle = resolve));
    return { promise, settle };
  };
  const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
  return { controller, focused, selections, delivered, admission, flush };
}

describe("application terminal interaction controller", () => {
  it.each([
    "same",
    "replacement",
    "connection",
    "daemon",
    "client-generation",
    "cancel",
    "timeout",
    "count",
    "bytes",
    "refusal",
  ])(
    "retains pending-selection input only across the same control connection (%s)",
    async (scenario) => {
      const replacement = scenario === "replacement";
      let clientGeneration = 4;
      let settle!: (value: unknown) => void;
      const dispatch = vi.fn(
        () =>
          new Promise((resolve) => {
            settle = resolve;
          }),
      );
      const oldSend = vi.fn(async () => ({ status: "sent" }));
      const recoveredSend = vi.fn(async () => ({
        status: scenario === "refusal" ? "rejected" : "sent",
      }));
      const client = {
        ownsRuntimeAuthority: () => true,
        requestAuthority: async () => ({}),
        dispatch,
        getSnapshot: () => ({ generation: clientGeneration }),
      };
      let snapshot = layout(0);
      let generation = {
        status: "live",
        daemonGeneration: "generation-a",
        rendererEpoch: 7,
        connection: { workspaceName: "workspace.alpha" },
        client,
        fastLane: { lane: { sendInput: oldSend } },
        adapter: {},
      };
      const controller = createApplicationTerminalInteractionController({
        generation: () => generation as never,
        layout: () => snapshot,
        setFocusedPane: () => undefined,
        diagnosticsEnabled: false,
        diagnose: () => undefined,
        causalCellFixtureEnabled: () => false,
      });
      controller.adoptGeneration(generation as never);
      controller.adoptLayout(snapshot);
      controller.selectPane("pane.logs");
      const heldInputs = Array.from({ length: scenario === "count" ? 65 : 1 }, (_, index) =>
        scenario === "bytes"
          ? "a".repeat(1024 * 1024 + 1)
          : scenario === "count"
            ? `held-key-${index}`
            : "held-selection-key",
      );
      const typing = Promise.all(
        heldInputs.map((data) => controller.sendInput({ kind: "text", data })),
      );
      expect(oldSend).not.toHaveBeenCalled();
      if (scenario === "timeout") vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      generation = { ...generation, status: "rebinding" };
      controller.adoptGeneration(generation as never);
      settle({
        kind: "semantic-intent",
        operationId: "select-op",
        result: {
          verb: "workspace.pane.select",
          semanticPaneId: "pane.logs",
          workspaceName: "workspace.alpha",
          daemonInstanceId: "generation-a",
          operationId: "select-op",
          outcome: "applied",
        },
      });
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(oldSend).not.toHaveBeenCalled();
      if (scenario === "cancel") controller.cancelPendingInput();
      if (scenario === "timeout") {
        await vi.advanceTimersByTimeAsync(5001);
        vi.useRealTimers();
      }
      if (scenario === "client-generation") clientGeneration++;
      generation = {
        ...generation,
        status: "live",
        rendererEpoch: 8,
        client: replacement ? { ...client, getSnapshot: () => ({ generation: 5 }) } : client,
        connection:
          scenario === "connection" ? { ...generation.connection } : generation.connection,
        daemonGeneration: scenario === "daemon" ? "generation-b" : generation.daemonGeneration,
        fastLane: { lane: { sendInput: recoveredSend } },
        adapter: {},
      };
      snapshot = layout(1);
      controller.adoptGeneration(generation as never);
      controller.adoptLayout(snapshot);
      const fresh = controller.sendInput({ kind: "text", data: "fresh-key" });
      await typing;
      await fresh;
      expect(oldSend).not.toHaveBeenCalled();
      if (scenario === "count") {
        expect(
          recoveredSend.mock.calls.map(
            (call) => (call as unknown as [string, { data: string }])[1].data,
          ),
        ).toEqual([...heldInputs.slice(0, 64), "fresh-key"]);
      } else if (scenario !== "same" && scenario !== "refusal") {
        expect(recoveredSend).toHaveBeenCalledTimes(1);
        expect((recoveredSend.mock.calls[0] as unknown as [string, { data: string }])[1].data).toBe(
          "fresh-key",
        );
      } else {
        expect(
          recoveredSend.mock.calls.map(
            (call) => (call as unknown as [string, { data: string }])[1].data,
          ),
        ).toEqual(["held-selection-key", "fresh-key"]);
        expect(recoveredSend).toHaveBeenCalledWith(
          "pane.logs",
          { kind: "text", data: "held-selection-key" },
          undefined,
          undefined,
        );
      }
    },
  );

  it("selects and unlinks exact duplicate links without pane selection or stale retries", async () => {
    const backing = layout().windows[0]!;
    const ids = ["a", "b"].map((letter) => `window-link.${letter.repeat(32)}`);
    const topology = {
      liveSessionId: `live-session.${"a".repeat(20)}`,
      linkRevision: 4,
      activeLinkId: ids[0]!,
      links: ids.map((linkId, displayIndex) => ({
        linkId,
        displayIndex,
        semanticWindowId: backing.semanticWindowId,
      })),
    };
    let snapshot: OpenTuiWorkspaceLayoutSnapshot = {
      current: backing,
      windows: [backing],
      windowLinks: topology,
    };
    const dispatch = vi.fn(async () => ({ kind: "semantic-intent" }));
    const focus = vi.fn();
    const generation = {
      status: "live",
      daemonGeneration: "generation-a",
      connection: { workspaceName: "workspace.alpha" },
      client: { ownsRuntimeAuthority: () => true, requestAuthority: vi.fn(), dispatch },
    };
    const controller = createApplicationTerminalInteractionController({
      generation: () => generation as never,
      layout: () => snapshot,
      setFocusedPane: focus,
      diagnosticsEnabled: false,
      diagnose: () => undefined,
    });
    const target = {
      liveSessionId: topology.liveSessionId,
      linkRevision: 4,
      linkId: ids[1]!,
      expectedSemanticWindowId: backing.semanticWindowId,
    };
    await controller.selectWindowLink(target);
    expect(dispatch).toHaveBeenLastCalledWith({
      kind: "semantic-intent",
      intent: { verb: "workspace.window.link.select", workspaceName: "workspace.alpha", target },
    });
    expect(focus).not.toHaveBeenCalled();
    expect(await controller.unlinkWindowLink(target)).toBe("Window link removed");
    expect(dispatch).toHaveBeenLastCalledWith({
      kind: "semantic-intent",
      intent: { verb: "workspace.window.link.unlink", workspaceName: "workspace.alpha", target },
    });
    snapshot = { ...snapshot, windowLinks: { ...topology, linkRevision: 5 } };
    await controller.selectWindowLink(target);
    expect(await controller.unlinkWindowLink(target)).toContain("changed");
    expect(dispatch).toHaveBeenCalledTimes(2);
  });

  it.each(["applied", "stale"] as const)(
    "fences immediate input behind a held link selection (%s)",
    async (outcome) => {
      const windows = layout().windows;
      const ids = ["a", "b"].map((letter) => `window-link.${letter.repeat(32)}`);
      const topology = {
        liveSessionId: `live-session.${"a".repeat(20)}`,
        linkRevision: 1,
        activeLinkId: ids[0]!,
        links: windows.map((window, index) => ({
          linkId: ids[index]!,
          displayIndex: index,
          semanticWindowId: window.semanticWindowId,
        })),
      };
      let snapshot: OpenTuiWorkspaceLayoutSnapshot = { ...layout(), windowLinks: topology };
      let resolve!: (value: unknown) => void;
      let reject!: (error: Error) => void;
      const dispatch = vi.fn(
        () =>
          new Promise((done, fail) => {
            resolve = done;
            reject = fail;
          }),
      );
      const sendInput = vi.fn(async () => ({ status: "sent" }));
      const daemonGeneration = "11111111-1111-4111-8111-111111111111";
      const operationId = "22222222-2222-4222-8222-222222222222";
      const generation = {
        status: "live",
        daemonGeneration,
        connection: { workspaceName: "workspace.alpha" },
        client: { ownsRuntimeAuthority: () => true, requestAuthority: vi.fn(), dispatch },
        fastLane: { lane: { sendInput } },
      };
      const controller = createApplicationTerminalInteractionController({
        generation: () => generation as never,
        layout: () => snapshot,
        setFocusedPane: () => undefined,
        diagnosticsEnabled: false,
        diagnose: () => undefined,
      });
      controller.adoptLayout(snapshot);
      const target = {
        liveSessionId: topology.liveSessionId,
        linkRevision: 1,
        linkId: ids[1]!,
        expectedSemanticWindowId: "window.logs",
      };
      const selecting = controller.selectWindowLink(target);
      const typing = controller.sendInput({ kind: "text", data: "safe" });
      expect(sendInput).not.toHaveBeenCalled();
      if (outcome === "stale") reject(new Error("window_link_stale"));
      else {
        resolve({
          kind: "semantic-intent",
          operationId,
          result: {
            verb: "workspace.window.link.select",
            operationId,
            daemonInstanceId: daemonGeneration,
            workspaceName: "workspace.alpha",
            outcome: "applied",
            target,
          },
        });
        await Promise.resolve();
        await Promise.resolve();
        expect(sendInput).not.toHaveBeenCalled();
        snapshot = { ...layout(1), windowLinks: { ...topology, activeLinkId: ids[1]! } };
        controller.adoptLayout(snapshot);
      }
      await selecting;
      await typing;
      expect(sendInput).toHaveBeenCalledTimes(outcome === "applied" ? 1 : 0);
      if (outcome === "applied") expect(sendInput.mock.calls[0]?.[0]).toBe("pane.logs");
    },
  );

  it.each(["sent", "read-only", "disconnected"])(
    "reports the actual %s transport outcome for pane-targeted input",
    async (status) => {
      const sendInput = vi.fn(async () => ({ status }));
      const controller = createApplicationTerminalInteractionController({
        generation: () =>
          ({
            status: "live",
            fastLane: { lane: { sendInput } },
          }) as never,
        layout: () => layout(),
        setFocusedPane: () => undefined,
        diagnosticsEnabled: false,
        diagnose: () => undefined,
      });
      controller.adoptLayout(layout());
      await expect(
        controller.sendInputToPane("pane.main", { kind: "text", data: "wheel" }),
      ).resolves.toBe(status === "sent");
      expect(sendInput).toHaveBeenCalledOnce();
    },
  );

  describe("a pane just created (#922, #518 CI)", () => {
    it("selects it only once the layout lists it, then delivers the held input to it", async () => {
      const rig = admissionRig();
      // The split's pane is not published yet.
      rig.controller.adoptLayout(layout());
      const outcome = rig.controller.selectCreatedPane("pane.peer");
      const held = rig.controller.sendInput({ kind: "text", data: "a" });
      await rig.flush();
      expect(rig.selections()).toEqual([]);
      expect(rig.delivered()).toEqual([]);
      rig.controller.adoptLayout(splitLayout());
      await expect(outcome).resolves.toBe("selected");
      await held;
      await rig.flush();
      expect(rig.selections()).toEqual(["pane.peer"]);
      expect(rig.delivered()).toEqual([["pane.peer", "a"]]);
    });

    it("selects nothing when a later selection replaces it before the pane is listed", async () => {
      const rig = admissionRig();
      rig.controller.adoptLayout(layout());
      const outcome = rig.controller.selectCreatedPane("pane.peer");
      rig.controller.selectPane("pane.main");
      rig.controller.adoptLayout(splitLayout());
      await expect(outcome).resolves.not.toBe("selected");
      await rig.flush();
      expect(rig.selections()).not.toContain("pane.peer");
    });
  });

  describe("Home agent admission (#764)", () => {
    it("never selects a refused pane, drops the input held for it, and keeps the old focus", async () => {
      const rig = admissionRig();
      expect(rig.focused).toEqual(["pane.main"]);
      const admission = rig.admission();
      rig.controller.selectPane("pane.peer", admission.promise);
      const typed = [
        rig.controller.sendInput({ kind: "text", data: "a" }),
        rig.controller.sendInput({ kind: "text", data: "b" }),
      ];
      await rig.flush();
      // Nothing is selected, sent or presented while the admission is open.
      expect(rig.selections()).toEqual([]);
      expect(rig.delivered()).toEqual([]);
      expect(rig.focused).toEqual(["pane.main"]);

      admission.settle(false);
      await Promise.all(typed);
      await rig.flush();
      expect(rig.selections()).toEqual([]);
      expect(rig.delivered()).toEqual([]);
      expect(rig.focused).toEqual(["pane.main"]);
    });

    it("selects an admitted pane once, then delivers the held input to it once, in order", async () => {
      const rig = admissionRig();
      const admission = rig.admission();
      rig.controller.selectPane("pane.peer", admission.promise);
      const typed = [
        rig.controller.sendInput({ kind: "text", data: "a" }),
        rig.controller.sendInput({ kind: "text", data: "b" }),
      ];
      await rig.flush();
      expect(rig.selections()).toEqual([]);
      expect(rig.delivered()).toEqual([]);

      admission.settle(true);
      await Promise.all(typed);
      await rig.flush();
      expect(rig.selections()).toEqual(["pane.peer"]);
      expect(rig.delivered()).toEqual([
        ["pane.peer", "a"],
        ["pane.peer", "b"],
      ]);
    });

    it("sends nothing to the waiting pane once another pane is selected", async () => {
      const rig = admissionRig();
      const admission = rig.admission();
      rig.controller.selectPane("pane.peer", admission.promise);
      const held = rig.controller.sendInput({ kind: "text", data: "held" });
      rig.controller.selectPane("pane.main");
      const fresh = rig.controller.sendInput({ kind: "text", data: "fresh" });
      admission.settle(true);
      await Promise.all([held, fresh]);
      await rig.flush();
      // The stale admission selects nothing in the runtime (review finding 2:
      // it used to select the agent pane after the newer one).
      expect(rig.selections()).not.toContain("pane.peer");
      await rig.controller.sendInput({ kind: "text", data: "next" });
      expect(rig.delivered().filter(([pane]) => pane === "pane.peer")).toEqual([]);
      expect(rig.delivered().at(-1)).toEqual(["pane.main", "next"]);
    });
  });

  // Journey soak, card #764: the daemon refuses a selection, before any effect,
  // while its pane inventory has not caught up with a pane that was just
  // created. The selection was dropped without a trace; a second click worked.
  describe("a selection the daemon is not ready for (#764)", () => {
    it("is sent again until the daemon knows the pane, and reports that it was selected", async () => {
      const refusals = { remaining: 2, code: "pane_inventory_not_ready" };
      const rig = admissionRig(refusals);
      const admission = rig.admission();
      const outcome = rig.controller.selectPane("pane.peer", admission.promise);
      const typed = rig.controller.sendInput({ kind: "text", data: "a" });
      admission.settle(true);
      await expect(outcome).resolves.toBe("selected");
      await typed;
      expect(rig.selections()).toEqual(["pane.peer", "pane.peer", "pane.peer"]);
      expect(rig.delivered()).toEqual([["pane.peer", "a"]]);
    });

    it("gives up after the bound and says so", async () => {
      const rig = admissionRig({ remaining: 99, code: "pane_inventory_not_ready" });
      const admission = rig.admission();
      const outcome = rig.controller.selectPane("pane.peer", admission.promise);
      admission.settle(true);
      await expect(outcome).resolves.toBe("failed");
      // One try and one per delay: 4 in all.
      expect(rig.selections()).toHaveLength(4);
      expect(rig.focused.at(-1)).toBe("pane.main");
    });

    it("does not repeat a selection refused for another reason", async () => {
      const rig = admissionRig({ remaining: 99, code: "mutation_unverified" });
      const admission = rig.admission();
      const outcome = rig.controller.selectPane("pane.peer", admission.promise);
      admission.settle(true);
      await expect(outcome).resolves.toBe("failed");
      expect(rig.selections()).toHaveLength(1);
    });

    it("stops repeating once another pane is selected, and reports it as superseded", async () => {
      const refusals = { remaining: 1, code: "pane_inventory_not_ready" };
      const rig = admissionRig(refusals);
      const admission = rig.admission();
      const outcome = rig.controller.selectPane("pane.peer", admission.promise);
      admission.settle(true);
      await rig.flush();
      rig.controller.selectPane("pane.main");
      await expect(outcome).resolves.toBe("superseded");
      expect(rig.selections().filter((pane) => pane === "pane.peer")).toHaveLength(1);
    });

    it("reports a refused admission as not admitted", async () => {
      const rig = admissionRig();
      const admission = rig.admission();
      const outcome = rig.controller.selectPane("pane.peer", admission.promise);
      admission.settle(false);
      await expect(outcome).resolves.toBe("not-admitted");
      expect(rig.selections()).toEqual([]);
    });

    it("repeats an ordinary selection too", async () => {
      const rig = admissionRig({ remaining: 1, code: "pane_inventory_not_ready" });
      rig.controller.selectPane("pane.peer");
      await rig.controller.sendInput({ kind: "text", data: "a" });
      expect(rig.selections()).toEqual(["pane.peer", "pane.peer"]);
      expect(rig.delivered()).toEqual([["pane.peer", "a"]]);
    });
  });

  it("refuses pane-targeted input when its live generation disappears", async () => {
    const controller = createApplicationTerminalInteractionController({
      generation: () => null,
      layout: () => layout(),
      setFocusedPane: () => undefined,
      diagnosticsEnabled: false,
      diagnose: () => undefined,
    });
    controller.adoptLayout(layout());
    await expect(
      controller.sendInputToPane("pane.main", { kind: "text", data: "wheel" }),
    ).resolves.toBe(false);
  });

  it("uses exact native pane zoom state and rejects missing targets", async () => {
    const dispatch = vi.fn(async (_command: unknown) => ({
      kind: "owner-action",
      result: { zoomed: true },
    }));
    let current = splitLayout();
    const generation = {
      status: "live",
      connection: { workspaceName: "workspace.alpha" },
      client: { dispatch },
    };
    const controller = createApplicationTerminalInteractionController({
      generation: () => generation as never,
      layout: () => current,
      focusedPane: () => "pane.main",
      setFocusedPane: () => undefined,
      diagnosticsEnabled: false,
      diagnose: () => undefined,
      createOperationId: () => "zoom-test",
    });
    await expect(controller.zoomPane("pane.peer")).resolves.toBe("zoomed pane");
    expect(dispatch).toHaveBeenLastCalledWith({
      kind: "owner-action",
      name: "workspace.pane.zoom.toggle",
      input: { workspaceName: "workspace.alpha", semanticPaneId: "pane.peer", desired: "zoomed" },
      operationId: "zoom-test",
    });
    const zoomed = { ...current.current!, zoomed: true, panes: [current.current!.panes[1]!] };
    current = { current: zoomed, windows: [zoomed] };
    await expect(controller.zoomPane("pane.peer")).resolves.toBe("restored pane layout");
    expect(dispatch.mock.calls.at(-1)?.[0]).toMatchObject({ input: { desired: "unzoomed" } });
    await expect(controller.zoomPane("pane.missing")).resolves.toContain("unavailable");
    expect(dispatch).toHaveBeenCalledTimes(2);
  });

  it("routes Ctrl+O through canonical pane selection", async () => {
    const dispatch = vi.fn(async (command) => ({
      kind: "semantic-intent",
      operationId: command.operationId ?? "focus-next",
      result: {
        verb: "workspace.pane.select",
        semanticPaneId: "pane.peer",
        workspaceName: "workspace.alpha",
        daemonInstanceId: "generation-a",
        operationId: command.operationId ?? "focus-next",
        outcome: "applied",
      },
    }));
    const generation = {
      status: "live",
      daemonGeneration: "generation-a",
      connection: { workspaceName: "workspace.alpha" },
      client: {
        ownsRuntimeAuthority: () => true,
        requestAuthority: async () => ({}),
        dispatch,
      },
    };
    const controller = createApplicationTerminalInteractionController({
      generation: () => generation as never,
      layout: splitLayout,
      focusedPane: () => "pane.main",
      setFocusedPane: () => undefined,
      diagnosticsEnabled: false,
      diagnose: () => undefined,
      createOperationId: () => "focus-next",
    });

    expect(controller.routeWorkspaceKey({ name: "o", meta: false, ctrl: true, shift: false })).toBe(
      true,
    );
    await vi.waitFor(() => expect(dispatch).toHaveBeenCalledOnce());
    expect(dispatch.mock.calls[0]![0]).toMatchObject({
      kind: "semantic-intent",
      intent: { verb: "workspace.pane.select", semanticPaneId: "pane.peer" },
    });
  });

  it("dispatches create, split, rename, and confirmed close through the active generation owner", async () => {
    const dispatch = vi.fn(async (command) => ({
      kind: "owner-action",
      operationId: command.operationId ?? "operation-a",
      result: { applied: true },
    }));
    const generation = {
      status: "live",
      daemonGeneration: "generation-a",
      connection: { workspaceName: "workspace.alpha" },
      client: { dispatch },
    };
    const controller = createApplicationTerminalInteractionController({
      generation: () => generation as never,
      layout: splitLayout,
      focusedPane: () => "pane.main",
      setFocusedPane: () => undefined,
      diagnosticsEnabled: false,
      diagnose: () => undefined,
      createOperationId: () => "operation-a",
    });

    await expect(controller.newAgent("Architect", "claude")).resolves.toBe("Created Architect");
    expect(dispatch).toHaveBeenLastCalledWith({
      kind: "owner-action",
      name: "workspace.pane.create",
      operationId: "operation-a",
      input: {
        workspaceName: "workspace.alpha",
        kind: "agent",
        displayTitle: "Architect",
        harnessProfileId: "claude",
        role: "implementer",
        placement: { kind: "window" },
      },
    });
    dispatch.mockClear();
    await expect(controller.newWindow()).resolves.toBe("created terminal window");
    await expect(controller.splitPane("right")).resolves.toBe("split pane right");
    await expect(controller.renamePane("pane.main", "Monitor")).resolves.toBe(
      "renamed pane to Monitor",
    );
    await expect(controller.closePane()).resolves.toBe("closed pane");
    expect(dispatch.mock.calls.map(([command]) => command)).toEqual([
      {
        kind: "owner-action",
        name: "workspace.pane.create",
        input: {
          workspaceName: "workspace.alpha",
          kind: "terminal",
          placement: { kind: "window" },
        },
        operationId: "operation-a",
      },
      {
        kind: "owner-action",
        name: "workspace.window.split",
        input: {
          workspaceName: "workspace.alpha",
          semanticPaneId: "pane.main",
          direction: "right",
        },
        operationId: "operation-a",
      },
      {
        kind: "owner-action",
        name: "workspace.rename",
        input: {
          workspaceName: "workspace.alpha",
          scope: "pane",
          semanticPaneId: "pane.main",
          name: "Monitor",
        },
        operationId: "operation-a",
      },
      {
        kind: "owner-action",
        name: "workspace.pane.kill",
        input: { workspaceName: "workspace.alpha", semanticPaneId: "pane.main" },
        operationId: "operation-a",
      },
    ]);
  });

  it("does zero phase clock, trace-id, or diagnostic work when diagnostics are disabled", async () => {
    const nowMicros = vi.fn(() => {
      throw new Error("clock must stay cold");
    });
    const createTraceId = vi.fn(() => {
      throw new Error("trace id must stay cold");
    });
    const diagnose = vi.fn();
    const controller = createApplicationTerminalInteractionController({
      generation: () => null,
      layout: () => layout(0),
      setFocusedPane: () => undefined,
      diagnosticsEnabled: false,
      detailedWindowSwitchTiming: false,
      diagnose,
      nowMicros,
      createTraceId,
    });
    controller.cycleWindow();
    expect(
      controller.beginResizePointerIngress({ action: "drag", x: 10, y: 4, gestureId: null }),
    ).toBeNull();
    await Promise.resolve();
    expect(nowMicros).not.toHaveBeenCalled();
    expect(createTraceId).not.toHaveBeenCalled();
    expect(diagnose).not.toHaveBeenCalled();
  });

  it("keeps selection, layout, presentation, and frame publication fail-open when timing clocks throw", async () => {
    let snapshot = layout(0);
    let clockCalls = 0;
    const dispatch = vi.fn(async () => ({
      kind: "semantic-intent",
      operationId: "switch-trace",
      result: {
        verb: "workspace.pane.select",
        semanticPaneId: "pane.logs",
        workspaceName: "workspace.alpha",
        daemonInstanceId: "generation-a",
        operationId: "switch-trace",
        outcome: "applied",
      },
    }));
    const generation = {
      status: "live",
      daemonGeneration: "generation-a",
      rendererEpoch: 7,
      connection: { workspaceName: "workspace.alpha" },
      client: {
        ownsRuntimeAuthority: () => true,
        requestAuthority: async () => ({}),
        dispatch,
        getSnapshot: () => ({ generation: 4 }),
      },
      adapter: {
        paneCanonicalIdentity: () => ({
          sourceEpoch: 2,
          generation: "generation-a",
          incarnation: "incarnation-a",
          revision: 9,
          stateHash: "0123456789abcdef",
          cols: 20,
          rows: 8,
        }),
      },
    };
    const controller = createApplicationTerminalInteractionController({
      generation: () => generation as never,
      layout: () => snapshot,
      setFocusedPane: () => undefined,
      diagnosticsEnabled: true,
      detailedWindowSwitchTiming: true,
      diagnose: () => undefined,
      diagnoseCritical: () => true,
      createTraceId: () => "switch-trace",
      nowMicros: () => {
        clockCalls += 1;
        if (clockCalls > 1) throw new Error("diagnostic clock");
        return 100;
      },
    });
    controller.cycleWindow();
    await Promise.resolve();
    await Promise.resolve();
    snapshot = layout(1);
    expect(() => controller.adoptLayout(snapshot)).not.toThrow();
    expect(() => controller.observeWindowPresentation("window.logs", "pane.logs")).not.toThrow();
    expect(() => controller.observeDiagnosticWindowFrame()).not.toThrow();
    expect(() => controller.settleWindowSwitchFrame()).not.toThrow();
    expect(dispatch).toHaveBeenCalledOnce();
  });

  it("keeps product selection active when the initial diagnostic clock throws", async () => {
    const dispatch = vi.fn(async () => null);
    const generation = {
      status: "live",
      daemonGeneration: "generation-a",
      rendererEpoch: 7,
      connection: { workspaceName: "workspace.alpha" },
      client: {
        ownsRuntimeAuthority: () => true,
        requestAuthority: async () => ({}),
        dispatch,
        getSnapshot: () => ({ generation: 4 }),
      },
      adapter: { paneCanonicalIdentity: () => ({}) },
    };
    const controller = createApplicationTerminalInteractionController({
      generation: () => generation as never,
      layout: () => layout(0),
      setFocusedPane: () => undefined,
      diagnosticsEnabled: true,
      detailedWindowSwitchTiming: true,
      diagnose: () => undefined,
      nowMicros: () => {
        throw new Error("diagnostic clock");
      },
    });
    controller.cycleWindow();
    await vi.waitFor(() => expect(dispatch).toHaveBeenCalledOnce());
  });

  it("uses one canonical snapshot for parser origin and causal fixture preparation", async () => {
    const canonical = {
      semanticPaneId: "pane.main",
      generation: "generation-a",
      incarnation: "incarnation-a",
      revision: 3,
      hash: "hash-a",
      snapshot: {
        cols: 20,
        rows: 8,
        cursor: { x: 19, y: 0 },
        modes: { wraparound: false },
        grid: Array.from({ length: 8 }, () => ({
          cells: Array.from({ length: 20 }, () => ({ grapheme: " ", width: 1 })),
        })),
      },
    };
    const paneState = vi.fn(() => canonical);
    const sendInput = vi.fn(async () => ({ status: "sent" as const }));
    const origins: unknown[] = [];
    const uninstall = installTuiPerformanceEventSink({
      frame: () => undefined,
      terminalPaint: () => undefined,
      terminalDelivery: () => undefined,
      terminalInputOrigin: true,
      beginTerminalInput: (origin) => {
        origins.push(origin);
        return { traceId: "trace-a", finish: () => undefined, cancel: () => undefined };
      },
    });
    try {
      const controller = createApplicationTerminalInteractionController({
        generation: () =>
          ({
            status: "live",
            daemonGeneration: "generation-a",
            fastLane: {
              lane: { paneState, sendInput },
              causalCellLedger: { arm: () => true },
            },
          }) as never,
        layout: () => layout(),
        setFocusedPane: () => undefined,
        diagnosticsEnabled: false,
        diagnose: () => undefined,
        causalCellFixtureEnabled: () => true,
      });
      controller.adoptLayout(layout());
      await controller.sendInput(
        { kind: "text", data: "x" },
        { origin: "keyboard", payload: Buffer.from("x") },
      );
      expect(paneState).toHaveBeenCalledOnce();
      expect(origins).toEqual([
        {
          origin: "keyboard",
          payload: Buffer.from("x"),
          semanticPaneId: "pane.main",
          generation: "generation-a",
          incarnation: "incarnation-a",
          revision: 3,
          stateHash: "hash-a",
        },
      ]);
      expect(sendInput).toHaveBeenCalledOnce();
    } finally {
      uninstall();
    }
  });

  it("finishes input admission after the lane's synchronous enqueue boundary", async () => {
    const order: string[] = [];
    const canonical = {
      incarnation: "incarnation-a",
      revision: 1,
      hash: "hash-a",
      snapshot: { cols: 20, rows: 8, cursor: { x: 0, y: 0 }, modes: { wraparound: true } },
    };
    const uninstall = installTuiPerformanceEventSink({
      frame: () => undefined,
      terminalPaint: () => undefined,
      terminalDelivery: () => undefined,
      beginTerminalInput: () => {
        order.push("input-start");
        return {
          traceId: "trace-a",
          finish: () => order.push("input-end"),
          cancel: () => undefined,
        };
      },
    });
    try {
      const controller = createApplicationTerminalInteractionController({
        generation: () =>
          ({
            status: "live",
            daemonGeneration: "generation-a",
            fastLane: {
              lane: {
                paneState: () => canonical,
                sendInput: () => {
                  order.push("lane-enqueue-and-transport-start");
                  return Promise.resolve({ status: "sent" });
                },
              },
            },
          }) as never,
        layout: () => layout(),
        setFocusedPane: () => undefined,
        diagnosticsEnabled: false,
        diagnose: () => undefined,
        causalCellFixtureEnabled: () => false,
      });
      controller.adoptLayout(layout());
      await controller.sendInput({ kind: "text", data: "x" });
      expect(order).toEqual(["input-start", "lane-enqueue-and-transport-start", "input-end"]);
    } finally {
      uninstall();
    }
  });

  it("does not read canonical pane state when input diagnostics are absent", async () => {
    const paneState = vi.fn(() => {
      throw new Error("ordinary input must not inspect diagnostic state");
    });
    const sendInput = vi.fn(async () => ({ status: "sent" as const }));
    const controller = createApplicationTerminalInteractionController({
      generation: () =>
        ({
          status: "live",
          daemonGeneration: "generation-a",
          fastLane: { lane: { paneState, sendInput } },
        }) as never,
      layout: () => layout(),
      setFocusedPane: () => undefined,
      diagnosticsEnabled: false,
      diagnose: () => undefined,
      causalCellFixtureEnabled: () => {
        throw new Error("disabled path must not inspect fixture configuration");
      },
    });
    controller.adoptLayout(layout());
    await controller.sendInput({ kind: "text", data: "x" });
    expect(paneState).not.toHaveBeenCalled();
    expect(sendInput).toHaveBeenCalledOnce();
  });

  it("fails open when parser-origin diagnostics throw before or after dispatch", async () => {
    const canonical = { incarnation: "i", revision: 1, hash: "h", snapshot: null };
    for (const failure of ["pane-state", "begin", "finish"] as const) {
      const sendInput = vi.fn(async () => ({ status: "sent" as const }));
      const uninstall = installTuiPerformanceEventSink({
        frame: () => undefined,
        terminalPaint: () => undefined,
        terminalDelivery: () => undefined,
        beginTerminalInput: () => {
          if (failure === "begin") throw new Error("diagnostic begin");
          return {
            traceId: "trace-a",
            finish: () => {
              if (failure === "finish") throw new Error("diagnostic finish");
            },
            cancel: () => undefined,
          };
        },
      });
      try {
        const controller = createApplicationTerminalInteractionController({
          generation: () =>
            ({
              status: "live",
              daemonGeneration: "generation-a",
              fastLane: {
                lane: {
                  paneState: () => {
                    if (failure === "pane-state") throw new Error("diagnostic pane state");
                    return canonical;
                  },
                  sendInput,
                },
              },
            }) as never,
          layout: () => layout(),
          setFocusedPane: () => undefined,
          diagnosticsEnabled: false,
          diagnose: () => undefined,
          causalCellFixtureEnabled: () => false,
        });
        controller.adoptLayout(layout());
        await expect(
          controller.sendInput(
            { kind: "text", data: "x" },
            { origin: "keyboard", payload: Buffer.from("x") },
          ),
        ).resolves.toBeUndefined();
        expect(sendInput).toHaveBeenCalledOnce();
      } finally {
        uninstall();
      }
    }
  });

  it("fails open when causal ledger arm or failure diagnostics throw", async () => {
    const canonical = {
      incarnation: "incarnation-a",
      revision: 1,
      hash: "hash-a",
      snapshot: {
        cols: 20,
        rows: 8,
        cursor: { x: 19, y: 0 },
        modes: { wraparound: false },
        grid: Array.from({ length: 8 }, () => ({
          cells: Array.from({ length: 20 }, () => ({ grapheme: " ", width: 1 })),
        })),
      },
    };
    for (const failure of ["arm-throw", "arm-false", "fail"] as const) {
      const sendInput = vi.fn(async () =>
        failure === "fail"
          ? ({ status: "rejected", reason: "authority-lost" } as const)
          : ({ status: "sent" } as const),
      );
      const uninstall = installTuiPerformanceEventSink({
        frame: () => undefined,
        terminalPaint: () => undefined,
        terminalDelivery: () => undefined,
        beginTerminalInput: () => ({
          traceId: "00000000-0000-4000-8000-000000000001",
          finish: () => undefined,
          cancel: () => undefined,
        }),
      });
      try {
        const controller = createApplicationTerminalInteractionController({
          generation: () =>
            ({
              status: "live",
              daemonGeneration: "generation-a",
              fastLane: {
                lane: { paneState: () => canonical, sendInput },
                causalCellLedger: {
                  arm: () => {
                    if (failure === "arm-throw") throw new Error("diagnostic arm");
                    return failure !== "arm-false";
                  },
                  fail: () => {
                    if (failure === "fail") throw new Error("diagnostic fail");
                  },
                },
              },
            }) as never,
          layout: () => layout(),
          setFocusedPane: () => undefined,
          diagnosticsEnabled: false,
          diagnose: () => undefined,
          causalCellFixtureEnabled: () => true,
        });
        controller.adoptLayout(layout());
        await expect(controller.sendInput({ kind: "text", data: "x" })).resolves.toBeUndefined();
        expect(sendInput).toHaveBeenCalledOnce();
      } finally {
        uninstall();
      }
    }
  });

  it.each([false, true])(
    "owns the window-switch trace through the matching frame (links=%s)",
    async (links) => {
      const ids = ["a", "b"].map((letter) => `window-link.${letter.repeat(32)}`);
      const snapshotAt = (index: number): OpenTuiWorkspaceLayoutSnapshot => ({
        ...layout(index),
        ...(links
          ? {
              windowLinks: {
                liveSessionId: `live-session.${"a".repeat(20)}`,
                linkRevision: 1,
                activeLinkId: ids[index]!,
                links: layout().windows.map((window, n) => ({
                  linkId: ids[n]!,
                  displayIndex: n,
                  semanticWindowId: window.semanticWindowId,
                })),
              },
            }
          : {}),
      });
      let snapshot = snapshotAt(0);
      let micros = 100;
      let presentedFocusedPane: string | null = "pane.main";
      let rendererFocused = true;
      let shellPresentation: readonly (string | number | boolean | null)[] = ["project", "one"];
      const diagnostics: Array<{ phase: string; details?: Readonly<Record<string, unknown>> }> = [];
      const focused = vi.fn((paneId: string | null) => (presentedFocusedPane = paneId));
      const dispatch = vi.fn(async () => ({
        kind: "semantic-intent",
        operationId: "22222222-2222-4222-8222-222222222222",
        result: {
          ...(links
            ? {
                verb: "workspace.window.link.select",
                target: {
                  liveSessionId: `live-session.${"a".repeat(20)}`,
                  linkRevision: 1,
                  linkId: ids[1]!,
                  expectedSemanticWindowId: "window.logs",
                },
              }
            : { verb: "workspace.pane.select", semanticPaneId: "pane.logs" }),
          workspaceName: "workspace.alpha",
          daemonInstanceId: "11111111-1111-4111-8111-111111111111",
          operationId: "22222222-2222-4222-8222-222222222222",
          outcome: "applied",
        },
      }));
      const requestRender = vi.fn();
      const generation = {
        status: "live",
        daemonGeneration: "11111111-1111-4111-8111-111111111111",
        rendererEpoch: 7,
        connection: { workspaceName: "workspace.alpha" },
        client: {
          ownsRuntimeAuthority: () => true,
          requestAuthority: async () => ({}),
          dispatch,
          getSnapshot: () => ({ generation: 4 }),
        },
        adapter: {
          paneCanonicalIdentity: () => ({
            sourceEpoch: 2,
            generation: "11111111-1111-4111-8111-111111111111",
            incarnation: "incarnation-a",
            revision: 9,
            stateHash: "0123456789abcdef",
            cols: 20,
            rows: 8,
          }),
        },
      };
      const controller = createApplicationTerminalInteractionController({
        generation: () => generation as never,
        layout: () => snapshot,
        focusedPane: () => presentedFocusedPane,
        rendererFocused: () => rendererFocused,
        shellPresentation: () => shellPresentation,
        setFocusedPane: focused,
        diagnosticsEnabled: true,
        detailedWindowSwitchTiming: true,
        diagnose: (phase, details) => diagnostics.push({ phase, details }),
        createTraceId: () => "22222222-2222-4222-8222-222222222222",
        nowMicros: () => micros,
        requestRender,
      });

      expect(controller.observeDiagnosticWindowFrame()).toBeNull();
      controller.cycleWindow();
      expect(focused).not.toHaveBeenCalled();
      expect(diagnostics[0]).toMatchObject({
        phase: "window-switch-start",
        details: {
          traceId: "22222222-2222-4222-8222-222222222222",
          target: "window.logs",
          paneId: "pane.logs",
          daemonGeneration: "11111111-1111-4111-8111-111111111111",
          clientGeneration: 4,
          rendererEpoch: 7,
          generation: "11111111-1111-4111-8111-111111111111",
          incarnation: "incarnation-a",
          revision: 9,
          stateHash: "0123456789abcdef",
          cols: 20,
          rows: 8,
        },
      });
      await Promise.resolve();
      expect(dispatch).toHaveBeenCalledWith(
        expect.objectContaining({ operationId: "22222222-2222-4222-8222-222222222222" }),
      );
      controller.settleWindowSwitchFrame();
      expect(diagnostics.some(({ phase }) => phase === "window-switch-settled")).toBe(false);

      snapshot = snapshotAt(1);
      controller.adoptLayout(snapshot);
      expect(diagnostics).toContainEqual({
        phase: "window-switch-layout",
        details: expect.objectContaining({ phaseAtMicros: 100 }),
      });
      expect(focused).toHaveBeenCalledWith("pane.logs");
      micros = 175;
      controller.settleWindowSwitchFrame();
      expect(diagnostics.some(({ phase }) => phase === "window-switch-settled")).toBe(false);
      controller.observeWindowPresentation("window.logs", "pane.logs");
      expect(diagnostics).toContainEqual({
        phase: "window-switch-presentation",
        details: expect.objectContaining({ phaseAtMicros: 175 }),
      });
      await Promise.resolve();
      expect(requestRender).toHaveBeenCalledOnce();
      const settlingFrame = controller.observeDiagnosticWindowFrame();
      expect(settlingFrame).toMatchObject({
        kind: "window-switch",
        traceId: "22222222-2222-4222-8222-222222222222",
        targetVisible: true,
        presentationChanged: true,
        settledTargetFrame: true,
      });
      expect(settlingFrame).not.toHaveProperty("target");
      expect(settlingFrame).not.toHaveProperty("paneId");
      controller.settleWindowSwitchFrame();
      expect(diagnostics).toContainEqual({
        phase: "window-switch-settled",
        details: expect.objectContaining({
          traceId: "22222222-2222-4222-8222-222222222222",
          target: "window.logs",
          durationMicros: 75,
          phaseAtMicros: 175,
        }),
      });
      expect(controller.observeDiagnosticWindowFrame()).toMatchObject({
        traceId: "22222222-2222-4222-8222-222222222222",
        presentationDigest: settlingFrame?.presentationDigest,
        presentationChanged: false,
        settledTargetFrame: false,
      });
      shellPresentation = ["project", "two"];
      const shellFrame = controller.observeDiagnosticWindowFrame();
      expect(shellFrame).toMatchObject({ presentationChanged: true, settledTargetFrame: false });
      expect(shellFrame?.presentationDigest).not.toBe(settlingFrame?.presentationDigest);
      rendererFocused = false;
      const blurredFrame = controller.observeDiagnosticWindowFrame();
      expect(blurredFrame).toMatchObject({ presentationChanged: true, settledTargetFrame: false });
      expect(blurredFrame?.presentationDigest).not.toBe(shellFrame?.presentationDigest);
      expect(JSON.stringify(blurredFrame)).not.toContain("pane.logs");
      micros = 1_000_176;
      expect(controller.observeDiagnosticWindowFrame()).toBeNull();
      await Promise.resolve();
    },
  );

  it("requests one post-prerequisite frame when the applied receipt arrives last", async () => {
    let snapshot = layout(0);
    let resolveDispatch!: (value: unknown) => void;
    const dispatch = vi.fn(() => new Promise<unknown>((resolve) => (resolveDispatch = resolve)));
    const requestRender = vi.fn();
    const diagnostics = vi.fn();
    const generation = {
      status: "live",
      daemonGeneration: "generation-a",
      rendererEpoch: 7,
      connection: { workspaceName: "workspace.alpha" },
      client: {
        ownsRuntimeAuthority: () => true,
        requestAuthority: async () => ({}),
        dispatch,
        getSnapshot: () => ({ generation: 4 }),
      },
      adapter: {
        paneCanonicalIdentity: () => ({
          sourceEpoch: 2,
          generation: "generation-a",
          incarnation: "incarnation-a",
          revision: 9,
          stateHash: "0123456789abcdef",
          cols: 20,
          rows: 8,
        }),
      },
    };
    const controller = createApplicationTerminalInteractionController({
      generation: () => generation as never,
      layout: () => snapshot,
      setFocusedPane: () => undefined,
      diagnosticsEnabled: true,
      diagnose: diagnostics,
      createTraceId: () => "switch-trace",
      nowMicros: () => 100,
      requestRender,
    });

    controller.cycleWindow();
    snapshot = layout(1);
    controller.adoptLayout(snapshot);
    controller.observeWindowPresentation("window.logs", "pane.logs");
    controller.settleWindowSwitchFrame();
    expect(requestRender).not.toHaveBeenCalled();
    expect(diagnostics).not.toHaveBeenCalledWith("window-switch-settled", expect.anything());

    resolveDispatch({
      kind: "semantic-intent",
      operationId: "switch-trace",
      result: {
        verb: "workspace.pane.select",
        semanticPaneId: "pane.logs",
        workspaceName: "workspace.alpha",
        daemonInstanceId: "generation-a",
        operationId: "switch-trace",
        outcome: "applied",
      },
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(requestRender).toHaveBeenCalledOnce();
    controller.adoptLayout(snapshot);
    controller.observeWindowPresentation("window.logs", "pane.logs");
    expect(requestRender).toHaveBeenCalledOnce();
    controller.settleWindowSwitchFrame();
    expect(diagnostics).toHaveBeenCalledWith(
      "window-switch-settled",
      expect.objectContaining({ traceId: "switch-trace", cols: 20, rows: 8 }),
    );
    controller.settleWindowSwitchFrame();
    expect(requestRender).toHaveBeenCalledOnce();
  });

  it("retires a receipt-settled deferred routing target when the live runtime is replaced", async () => {
    let resolveDispatch!: (value: unknown) => void;
    const dispatch = vi.fn(() => new Promise<unknown>((resolve) => (resolveDispatch = resolve)));
    const oldLaneSend = vi.fn(async () => ({ status: "sent" as const }));
    const newLaneSend = vi.fn(async () => ({ status: "sent" as const }));
    const connection = { workspaceName: "workspace.alpha" };
    const adapter = {
      paneCanonicalIdentity: () => ({
        sourceEpoch: 2,
        generation: "generation-a",
        incarnation: "incarnation-a",
        revision: 9,
        stateHash: "0123456789abcdef",
        cols: 20,
        rows: 8,
      }),
    };
    const clientA = {
      ownsRuntimeAuthority: () => true,
      requestAuthority: async () => ({}),
      dispatch,
      getSnapshot: () => ({ generation: 4 }),
    };
    const clientB = {
      ownsRuntimeAuthority: () => true,
      requestAuthority: async () => ({}),
      dispatch: vi.fn(),
      getSnapshot: () => ({ generation: 5 }),
    };
    const fastLaneA = { lane: { sendInput: oldLaneSend } };
    const fastLaneB = { lane: { sendInput: newLaneSend } };
    let generation = {
      status: "live",
      daemonGeneration: "generation-a",
      rendererEpoch: 7,
      connection,
      client: clientA,
      fastLane: fastLaneA,
      adapter,
    };
    const focused: Array<string | null> = [];
    const controller = createApplicationTerminalInteractionController({
      generation: () => generation as never,
      layout: () => layout(0),
      setFocusedPane: (pane) => void focused.push(pane),
      diagnosticsEnabled: true,
      diagnose: () => undefined,
      createTraceId: () => "switch-trace",
      causalCellFixtureEnabled: () => false,
    });
    controller.adoptGeneration(generation as never);
    controller.adoptLayout(layout(0));
    controller.cycleWindow();
    resolveDispatch({
      kind: "semantic-intent",
      operationId: "switch-trace",
      result: {
        verb: "workspace.pane.select",
        semanticPaneId: "pane.logs",
        workspaceName: "workspace.alpha",
        daemonInstanceId: "generation-a",
        operationId: "switch-trace",
        outcome: "applied",
      },
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(focused).toEqual(["pane.main"]);

    controller.adoptGeneration({ ...generation, status: "rebinding" } as never);
    generation = {
      ...generation,
      rendererEpoch: 8,
      client: clientB,
      fastLane: fastLaneB,
      adapter: { ...adapter },
    };
    controller.adoptGeneration(generation as never);
    await controller.sendInput({ kind: "text", data: "after-rebind" });

    expect(oldLaneSend).not.toHaveBeenCalled();
    expect(newLaneSend).toHaveBeenCalledWith(
      "pane.main",
      { kind: "text", data: "after-rebind" },
      undefined,
      undefined,
    );
    expect(focused).toEqual(["pane.main"]);
  });

  it("rolls an optimistic receipt back to the canonical pane before replacement input", async () => {
    let resolveDispatch!: (value: unknown) => void;
    const dispatch = vi.fn(() => new Promise<unknown>((resolve) => (resolveDispatch = resolve)));
    const oldLaneSend = vi.fn(async () => ({ status: "sent" as const }));
    const newLaneSend = vi.fn(async () => ({ status: "sent" as const }));
    const connection = { workspaceName: "workspace.alpha" };
    const adapter = {};
    const clientA = {
      ownsRuntimeAuthority: () => true,
      requestAuthority: async () => ({}),
      dispatch,
      getSnapshot: () => ({ generation: 4 }),
    };
    const clientB = {
      ownsRuntimeAuthority: () => true,
      requestAuthority: async () => ({}),
      dispatch: vi.fn(),
      getSnapshot: () => ({ generation: 5 }),
    };
    let generation = {
      status: "live",
      daemonGeneration: "generation-a",
      rendererEpoch: 7,
      connection,
      client: clientA,
      fastLane: { lane: { sendInput: oldLaneSend } },
      adapter,
    };
    const focused: Array<string | null> = [];
    const controller = createApplicationTerminalInteractionController({
      generation: () => generation as never,
      layout: () => layout(0),
      setFocusedPane: (pane) => void focused.push(pane),
      diagnosticsEnabled: false,
      diagnose: () => undefined,
      causalCellFixtureEnabled: () => false,
    });
    controller.adoptGeneration(generation as never);
    controller.adoptLayout(layout(0));
    controller.selectPane("pane.logs");
    resolveDispatch({
      kind: "semantic-intent",
      operationId: "select-op",
      result: {
        verb: "workspace.pane.select",
        semanticPaneId: "pane.logs",
        workspaceName: "workspace.alpha",
        daemonInstanceId: "generation-a",
        operationId: "select-op",
        outcome: "applied",
      },
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(focused).toEqual(["pane.main", "pane.logs"]);

    controller.adoptGeneration({ ...generation, status: "rebinding" } as never);
    generation = {
      ...generation,
      rendererEpoch: 8,
      client: clientB,
      fastLane: { lane: { sendInput: newLaneSend } },
      adapter: {},
    };
    controller.adoptGeneration(generation as never);
    await controller.sendInput({ kind: "text", data: "replacement" });

    expect(oldLaneSend).not.toHaveBeenCalled();
    expect(newLaneSend).toHaveBeenCalledWith(
      "pane.main",
      { kind: "text", data: "replacement" },
      undefined,
      undefined,
    );
    expect(focused).toEqual(["pane.main", "pane.logs", "pane.main"]);
  });

  it("publishes one critical bounded switch failure when selection transport rejects", async () => {
    const diagnose = vi.fn();
    const diagnoseCritical = vi.fn(() => true);
    const generation = {
      status: "live",
      daemonGeneration: "generation-a",
      rendererEpoch: 7,
      connection: { workspaceName: "workspace.alpha" },
      client: {
        ownsRuntimeAuthority: () => true,
        requestAuthority: async () => ({}),
        dispatch: vi.fn(async () => {
          throw Object.assign(new Error("private backend detail"), {
            code: "pane_inventory_not_ready",
          });
        }),
        getSnapshot: () => ({ generation: 4 }),
      },
      adapter: {
        paneCanonicalIdentity: () => ({
          sourceEpoch: 2,
          generation: "generation-a",
          incarnation: "incarnation-a",
          revision: 9,
          stateHash: "0123456789abcdef",
          cols: 20,
          rows: 8,
        }),
      },
    };
    const controller = createApplicationTerminalInteractionController({
      generation: () => generation as never,
      layout: () => layout(0),
      setFocusedPane: () => undefined,
      diagnosticsEnabled: true,
      diagnose,
      diagnoseCritical,
      createTraceId: () => "switch-trace",
      nowMicros: () => 100,
    });

    controller.cycleWindow();
    await Promise.resolve();
    await Promise.resolve();

    expect(diagnose).toHaveBeenCalledWith(
      "window-switch-receipt",
      expect.objectContaining({
        selected: false,
        applied: false,
        failureStage: "dispatch",
        failureReason: "transport-rejected",
        failureBackendReason: "pane_inventory_not_ready",
      }),
    );
    expect(diagnoseCritical).toHaveBeenCalledOnce();
    expect(diagnoseCritical).toHaveBeenCalledWith(
      "window-switch:switch-trace:failed",
      "window-switch-failed",
      expect.objectContaining({
        stage: "dispatch",
        reason: "transport-rejected",
        backendReason: "pane_inventory_not_ready",
      }),
    );
  });

  it("fences an active window rename on its first matching actual frame without terminal work", () => {
    let snapshot = layout(0);
    const diagnose = vi.fn();
    const diagnoseCritical = vi.fn(() => true);
    const requestRender = vi.fn();
    const generation = {
      status: "live",
      daemonGeneration: "generation-a",
      rendererEpoch: 7,
      client: { getSnapshot: () => ({ generation: 4 }) },
      adapter: {
        paneCanonicalIdentity: () => ({
          sourceEpoch: 2,
          generation: "generation-a",
          incarnation: "incarnation-a",
          revision: 9,
          stateHash: "0123456789abcdef",
          cols: 20,
          rows: 8,
        }),
      },
    };
    const controller = createApplicationTerminalInteractionController({
      generation: () => generation as never,
      layout: () => snapshot,
      setFocusedPane: () => undefined,
      diagnosticsEnabled: true,
      diagnose,
      diagnoseCritical,
      diagnosticHealth: () => ({
        droppedRecords: 0,
        failed: false,
        pendingCriticalRecords: 0,
      }),
      createTraceId: () => "rename-trace",
      nowMicros: () => 100,
      requestRender,
    });
    controller.adoptLayout(snapshot);
    expect(controller.observeDiagnosticWindowFrame()).toBeNull();
    const renamed = { ...snapshot.current!, windowName: "renamed-main" };
    snapshot = Object.freeze({
      current: renamed,
      windows: Object.freeze([renamed, snapshot.windows[1]!]),
    });
    controller.adoptLayout(snapshot);
    controller.observeWindowPresentation("window.main", "pane.main", "renamed-main");
    expect(controller.observeDiagnosticWindowFrame()).toMatchObject({
      kind: "window-rename",
      traceId: "rename-trace",
      identityExact: true,
      targetVisible: true,
      presentationChanged: true,
      settledTargetFrame: true,
    });
    controller.settleWindowSwitchFrame();
    expect(requestRender).not.toHaveBeenCalled();
    expect(diagnose).toHaveBeenCalledWith(
      "window-rename-start",
      expect.objectContaining({ traceId: "rename-trace", previousName: "main" }),
    );
    expect(diagnoseCritical).toHaveBeenCalledWith(
      "window-rename:rename-trace:presented",
      "window-rename-presented",
      expect.objectContaining({ paneId: "pane.main", windowName: "renamed-main" }),
    );
    expect(diagnoseCritical).toHaveBeenCalledWith(
      "window-rename:rename-trace:fence",
      "window-rename-fence",
      expect.objectContaining({
        writerHealth: { droppedRecords: 0, failed: false, pendingCriticalRecords: 0 },
      }),
    );
    controller.settleWindowSwitchFrame();
    expect(diagnoseCritical).toHaveBeenCalledTimes(2);
  });

  it("cancels a switch when canonical geometry changes between presentation and frame", async () => {
    let snapshot = layout(0);
    let cols = 20;
    const diagnostics = vi.fn();
    const requestRender = vi.fn();
    const generation = {
      status: "live",
      daemonGeneration: "generation-a",
      rendererEpoch: 7,
      connection: { workspaceName: "workspace.alpha" },
      client: {
        ownsRuntimeAuthority: () => true,
        requestAuthority: async () => ({}),
        dispatch: async () => ({
          kind: "semantic-intent",
          operationId: "switch-trace",
          result: {
            verb: "workspace.pane.select",
            semanticPaneId: "pane.logs",
            workspaceName: "workspace.alpha",
            daemonInstanceId: "generation-a",
            operationId: "switch-trace",
            outcome: "applied",
          },
        }),
        getSnapshot: () => ({ generation: 4 }),
      },
      adapter: {
        paneCanonicalIdentity: () => ({
          sourceEpoch: 2,
          generation: "generation-a",
          incarnation: "incarnation-a",
          revision: 9,
          stateHash: "0123456789abcdef",
          cols,
          rows: 8,
        }),
      },
    };
    const controller = createApplicationTerminalInteractionController({
      generation: () => generation as never,
      layout: () => snapshot,
      setFocusedPane: () => undefined,
      diagnosticsEnabled: true,
      diagnose: diagnostics,
      createTraceId: () => "switch-trace",
      nowMicros: () => 100,
      requestRender,
    });
    controller.cycleWindow();
    await Promise.resolve();
    await Promise.resolve();
    snapshot = layout(1);
    controller.adoptLayout(snapshot);
    controller.observeWindowPresentation("window.logs", "pane.logs");
    expect(requestRender).toHaveBeenCalledOnce();
    cols = 21;
    expect(controller.observeDiagnosticWindowFrame()).toMatchObject({
      identityExact: false,
      targetVisible: true,
      settledTargetFrame: false,
    });
    controller.settleWindowSwitchFrame();
    expect(diagnostics).not.toHaveBeenCalledWith("window-switch-settled", expect.anything());
  });

  it.each(["off", "top", "bottom"] as const)(
    "coalesces resize previews with %s pane status and skips disabled timing",
    (paneBorderStatus) => {
      const base = layout();
      const window = {
        ...base.current!,
        paneBorderStatus,
        rows: paneBorderStatus === "off" ? 8 : 9,
        panes: base.current!.panes.map((pane) => ({
          ...pane,
          height: paneBorderStatus === "off" ? 8 : 9,
        })),
      };
      const resizeLayout = { current: window, windows: [window] };
      let micros = 10;
      const enabledDiagnostics = vi.fn();
      let canonicalCols = 20;
      let canonicalRevision = 9;
      let canonicalIncarnation = "incarnation-a";
      const resizeGeneration = {
        status: "live",
        daemonGeneration: "generation-a",
        rendererEpoch: 7,
        connection: { workspaceName: "workspace.alpha" },
        client: { getSnapshot: () => ({ generation: 4 }) },
        adapter: {
          paneCanonicalIdentity: () => ({
            sourceEpoch: 2,
            generation: "generation-a",
            incarnation: canonicalIncarnation,
            revision: canonicalRevision,
            stateHash: `hash-${canonicalRevision}`,
            cols: canonicalCols,
            rows: 8,
          }),
        },
      };
      const enabled = createApplicationTerminalInteractionController({
        generation: () => resizeGeneration as never,
        layout: () => resizeLayout,
        setFocusedPane: () => undefined,
        diagnosticsEnabled: true,
        diagnose: enabledDiagnostics,
        createTraceId: () => "resize-trace",
        nowMicros: () => micros,
      });
      const preview = {
        semanticPaneId: "pane.main",
        axis: "cols" as const,
        cells: 12,
        guide: { x: 12, y: 0, width: 1, height: 8 },
      };
      enabled.previewPaneResize(preview);
      enabled.previewPaneResize({
        ...preview,
        cells: 13,
        guide: { x: 13, y: 0, width: 1, height: 8 },
      });
      micros = 40;
      enabled.settleResizeGuideFrame();
      expect(enabledDiagnostics).toHaveBeenCalledTimes(4);
      expect(enabledDiagnostics).toHaveBeenCalledWith(
        "resize-guide-settled",
        expect.objectContaining({
          traceId: "resize-trace",
          semanticPaneId: "pane.main",
          axis: "cols",
          cells: 13,
          guide: { x: 13, y: 0, width: 1, height: 8 },
          guideDigest: expect.stringMatching(/^[0-9a-f]{64}$/u),
          presentationDigest: expect.stringMatching(/^[0-9a-f]{64}$/u),
          presentationChanged: true,
          identityExact: true,
          durationMicros: 30,
        }),
      );
      // Continuous dispatch can advance canonical cells before guide consumption.
      enabled.previewPaneResize(preview);
      canonicalCols = 18;
      canonicalRevision = 10;
      resizeLayout.current.panes[0]!.width = 18;
      enabled.settleResizeGuideFrame();
      expect(enabledDiagnostics).toHaveBeenLastCalledWith(
        "resize-guide-fence",
        expect.objectContaining({
          identityExact: true,
          canonicalAfter: expect.objectContaining({ cols: 18, revision: 10 }),
        }),
      );
      enabled.previewPaneResize(preview);
      canonicalCols = 17; // Canonical cells and consumed layout must still agree exactly.
      enabled.settleResizeGuideFrame();
      expect(enabledDiagnostics).toHaveBeenLastCalledWith(
        "resize-guide-fence",
        expect.objectContaining({ identityExact: false }),
      );
      canonicalCols = 18;
      enabled.previewPaneResize(preview);
      canonicalIncarnation = "replacement";
      enabled.settleResizeGuideFrame();
      expect(enabledDiagnostics).toHaveBeenLastCalledWith(
        "resize-guide-fence",
        expect.objectContaining({ identityExact: false }),
      );
      enabled.previewPaneResize(preview);
      resizeGeneration.rendererEpoch = 8;
      enabled.settleResizeGuideFrame();
      expect(enabledDiagnostics).toHaveBeenCalledWith(
        "resize-guide-settled",
        expect.objectContaining({ identityExact: false }),
      );

      const nowMicros = vi.fn(() => {
        throw new Error("disabled diagnostics must not read the clock");
      });
      const disabled = createApplicationTerminalInteractionController({
        generation: () => null,
        layout: () => layout(),
        setFocusedPane: () => undefined,
        diagnosticsEnabled: false,
        diagnose: vi.fn(),
        nowMicros,
      });
      disabled.previewPaneResize(preview);
      disabled.settleResizeGuideFrame();
      expect(disabled.observeDiagnosticWindowFrame()).toBeNull();
      expect(nowMicros).not.toHaveBeenCalled();
    },
  );

  it("does not credit a guide frame after pointer release removed the guide", async () => {
    const diagnostics = vi.fn();
    const critical = vi.fn();
    const client = {
      ownsRuntimeAuthority: () => true,
      requestAuthority: async () => ({}),
      dispatch: vi.fn(async () => {
        throw new Error("release refusal is irrelevant to the removed guide");
      }),
      getSnapshot: () => ({ generation: 4 }),
    };
    const controller = createApplicationTerminalInteractionController({
      generation: () =>
        ({
          status: "live",
          daemonGeneration: "generation-a",
          rendererEpoch: 7,
          connection: { workspaceName: "workspace.alpha" },
          client,
          adapter: {
            paneCanonicalIdentity: () => ({
              sourceEpoch: 2,
              generation: "generation-a",
              incarnation: "incarnation-a",
              revision: 9,
              stateHash: "0123456789abcdef",
              cols: 20,
              rows: 8,
            }),
          },
        }) as never,
      layout: () => layout(),
      setFocusedPane: () => undefined,
      diagnosticsEnabled: true,
      diagnose: diagnostics,
      diagnoseCritical: critical,
      createTraceId: () => "123e4567-e89b-42d3-a456-426614174000",
      createOperationId: () => "223e4567-e89b-42d3-a456-426614174000",
    });
    const preview = {
      semanticPaneId: "pane.main",
      axis: "cols" as const,
      cells: 19,
      guide: { x: 19, y: 0, width: 1, height: 8 },
    };
    controller.previewPaneResize(preview);
    controller.resizePane(preview);
    controller.settleResizeGuideFrame();
    expect(critical).not.toHaveBeenCalledWith(
      expect.stringContaining("resize-guide"),
      expect.anything(),
      expect.anything(),
    );
    await Promise.resolve();
  });

  it("routes exact Meta+Arrow through one resize transaction and fences receipt, layout, and frame", async () => {
    let snapshot = layout(0);
    const diagnostics = vi.fn();
    const critical = vi.fn(() => true);
    const requestRender = vi.fn();
    const dispatch = vi.fn(async (command) => ({
      kind: "semantic-intent",
      operationId: command.operationId,
      result: {
        operationId: command.operationId,
        verb: "workspace.pane.resize",
        daemonInstanceId: "generation-a",
        workspaceName: "workspace.alpha",
        semanticPaneId: "pane.main",
        axis: "cols",
        cells: 21,
        outcome: "applied",
      },
    }));
    let canonicalCols = 20;
    const generation = {
      status: "live",
      daemonGeneration: "generation-a",
      rendererEpoch: 7,
      connection: { workspaceName: "workspace.alpha" },
      client: {
        ownsRuntimeAuthority: () => true,
        requestAuthority: async () => ({}),
        dispatch,
        getSnapshot: () => ({ generation: 4 }),
      },
      adapter: {
        paneCanonicalIdentity: () => ({
          sourceEpoch: 2,
          generation: "generation-a",
          incarnation: "incarnation-a",
          revision: 9,
          stateHash: "0123456789abcdef",
          cols: canonicalCols,
          rows: 8,
        }),
      },
    };
    const controller = createApplicationTerminalInteractionController({
      generation: () => generation as never,
      layout: () => snapshot,
      focusedPane: () => "pane.main",
      setFocusedPane: () => undefined,
      diagnosticsEnabled: true,
      diagnose: diagnostics,
      diagnoseCritical: critical,
      diagnosticHealth: () => ({ droppedRecords: 0, failed: false, pendingCriticalRecords: 0 }),
      createTraceId: () => "123e4567-e89b-42d3-a456-426614174000",
      createOperationId: () => "123e4567-e89b-42d3-a456-426614174000",
      nowMicros: () => 100,
      requestRender,
    });
    expect(
      controller.routeWorkspaceKey({ name: "right", meta: true, ctrl: false, shift: false }),
    ).toBe(true);
    await vi.waitFor(() => expect(dispatch).toHaveBeenCalledOnce());
    snapshot = {
      ...snapshot,
      current: {
        ...snapshot.current!,
        panes: [{ ...snapshot.current!.panes[0]!, width: 21 }],
      },
      windows: snapshot.windows.map((window, index) =>
        index === 0 ? { ...window, panes: [{ ...window.panes[0]!, width: 21 }] } : window,
      ),
    };
    controller.adoptLayout(snapshot);
    await Promise.resolve();
    expect(requestRender).toHaveBeenCalledOnce();
    controller.settleResizeGuideFrame();
    expect(critical).not.toHaveBeenCalledWith(
      expect.anything(),
      "pane-resize-fence",
      expect.anything(),
    );
    expect(requestRender).toHaveBeenCalledOnce(); // No diagnostic polling loop.
    canonicalCols = 21;
    controller.settleResizeGuideFrame();

    expect(diagnostics).toHaveBeenCalledWith(
      "pane-resize-receipt",
      expect.objectContaining({ source: "keyboard", receiptCells: 21 }),
    );
    expect(critical).toHaveBeenCalledWith(
      "pane-resize:123e4567-e89b-42d3-a456-426614174000:fence",
      "pane-resize-fence",
      expect.objectContaining({ layoutCells: 21, receiptCells: 21 }),
    );
    controller.settleResizeGuideFrame();
    expect(critical.mock.calls.filter((call) => call[1] === "pane-resize-fence")).toHaveLength(1);
    expect(dispatch).toHaveBeenCalledOnce();
  });

  it("converts Meta+Down and a horizontal pointer release to exact native rows", async () => {
    const withTopStatus = (value: OpenTuiWorkspaceLayoutSnapshot) => {
      const windows = value.windows.map((window) => ({
        ...window,
        paneBorderStatus: "top" as const,
      }));
      return { current: windows.find(({ currentWindow }) => currentWindow)!, windows };
    };
    let snapshot = withTopStatus(layout(0));
    const diagnostics = vi.fn();
    const critical = vi.fn(() => true);
    const requestRender = vi.fn();
    const dispatch = vi.fn(
      async (command: { operationId: string; intent: { axis: string; cells: number } }) => ({
        kind: "semantic-intent",
        operationId: command.operationId,
        result: {
          operationId: command.operationId,
          verb: "workspace.pane.resize",
          daemonInstanceId: "generation-a",
          workspaceName: "workspace.alpha",
          semanticPaneId: "pane.main",
          axis: command.intent.axis,
          cells: command.intent.cells,
          outcome: "applied",
        },
      }),
    );
    const generation = {
      status: "live",
      daemonGeneration: "generation-a",
      rendererEpoch: 7,
      connection: { workspaceName: "workspace.alpha" },
      client: {
        ownsRuntimeAuthority: () => true,
        requestAuthority: async () => ({}),
        dispatch,
        getSnapshot: () => ({ generation: 4 }),
      },
      adapter: {
        paneCanonicalIdentity: () => ({
          sourceEpoch: 2,
          generation: "generation-a",
          incarnation: "incarnation-a",
          revision: 9,
          stateHash: "0123456789abcdef",
          cols: 20,
          rows: 8,
        }),
      },
    };
    const controller = createApplicationTerminalInteractionController({
      generation: () => generation as never,
      layout: () => snapshot,
      focusedPane: () => "pane.main",
      setFocusedPane: () => undefined,
      diagnosticsEnabled: true,
      diagnose: diagnostics,
      diagnoseCritical: critical,
      diagnosticHealth: () => ({ droppedRecords: 0, failed: false, pendingCriticalRecords: 0 }),
      createTraceId: () => "123e4567-e89b-42d3-a456-426614174000",
      createOperationId: () => "123e4567-e89b-42d3-a456-426614174000",
      nowMicros: () => 100,
      requestRender,
    });

    // The promoted top status row is included in visible layout, not pane_height.
    expect(
      controller.routeWorkspaceKey({ name: "down", meta: true, ctrl: false, shift: false }),
    ).toBe(true);
    await vi.waitFor(() =>
      expect(dispatch).toHaveBeenCalledWith(
        expect.objectContaining({ intent: expect.objectContaining({ axis: "rows", cells: 8 }) }),
      ),
    );
    snapshot = {
      ...snapshot,
      current: { ...snapshot.current!, panes: [{ ...snapshot.current!.panes[0]!, height: 9 }] },
      windows: snapshot.windows.map((window, index) =>
        index === 0 ? { ...window, panes: [{ ...window.panes[0]!, height: 9 }] } : window,
      ),
    };
    controller.adoptLayout(snapshot);
    await Promise.resolve();
    controller.settleResizeGuideFrame();
    expect(diagnostics).toHaveBeenCalledWith(
      "pane-resize-receipt",
      expect.objectContaining({ axis: "rows", requestedCells: 8, receiptCells: 8 }),
    );
    expect(critical).toHaveBeenCalledWith(
      expect.stringContaining(":fence"),
      "pane-resize-fence",
      expect.objectContaining({ axis: "rows", layoutCells: 8, receiptCells: 8 }),
    );

    // A real horizontal separator preview/release uses the same native row contract.
    snapshot = withTopStatus(layout(0));
    dispatch.mockClear();
    const ingress = controller.beginResizePointerIngress({
      action: "drag",
      x: 40,
      y: 10,
      gestureId: null,
    });
    const preview = {
      semanticPaneId: "pane.main",
      axis: "rows" as const,
      cells: 8,
      guide: { x: 0, y: 8, width: 20, height: 1 },
      globalGuide: { x: 28, y: 10, width: 20, height: 1 },
      ...(ingress ? { pointerIngress: ingress } : {}),
    };
    controller.previewPaneResize(preview);
    const releaseIngress = controller.beginResizePointerIngress({
      action: "up",
      x: 40,
      y: 10,
      gestureId: ingress?.gestureId ?? null,
    });
    controller.resizePane({
      ...preview,
      ...(releaseIngress ? { pointerIngress: releaseIngress } : {}),
    });
    await vi.waitFor(() =>
      expect(dispatch).toHaveBeenCalledWith(
        expect.objectContaining({ intent: expect.objectContaining({ axis: "rows", cells: 8 }) }),
      ),
    );
    snapshot = {
      ...snapshot,
      current: { ...snapshot.current!, panes: [{ ...snapshot.current!.panes[0]!, height: 9 }] },
      windows: snapshot.windows.map((window, index) =>
        index === 0 ? { ...window, panes: [{ ...window.panes[0]!, height: 9 }] } : window,
      ),
    };
    controller.adoptLayout(snapshot);
    await Promise.resolve();
    controller.settleResizeGuideFrame();
    expect(critical).toHaveBeenCalledWith(
      expect.stringContaining(":fence"),
      "pane-resize-fence",
      expect.objectContaining({
        source: "pointer",
        axis: "rows",
        layoutCells: 8,
        receiptCells: 8,
        pointerIngress: expect.objectContaining({
          action: "drag",
          gestureId: ingress?.gestureId,
          x: 40,
          y: 10,
        }),
      }),
    );

    diagnostics.mockClear();
    dispatch.mockClear();
    expect(
      controller.routeWorkspaceKey({ name: "right", meta: true, ctrl: false, shift: false }),
    ).toBe(true);
    await vi.waitFor(() => expect(dispatch).toHaveBeenCalledOnce());
    await vi.waitFor(() =>
      expect(diagnostics).toHaveBeenCalledWith(
        "pane-resize-receipt",
        expect.objectContaining({ source: "keyboard", pointerIngress: null }),
      ),
    );
  });

  it.each(["receipt-first", "layout-first"])(
    "drains live drag A→B→A with %s settlement",
    async (order) => {
      let snapshot = layout(0);
      const completions: Array<() => void> = [];
      const dispatch = vi.fn(
        (command) =>
          new Promise((resolve) => {
            completions.push(() =>
              resolve({
                kind: "semantic-intent",
                operationId: command.operationId,
                result: {
                  ...command.intent,
                  operationId: command.operationId,
                  daemonInstanceId: "generation-a",
                  outcome: "applied",
                },
              }),
            );
          }),
      );
      let incarnation = "incarnation-a";
      const generation = {
        status: "live",
        daemonGeneration: "generation-a",
        rendererEpoch: 7,
        connection: { workspaceName: "workspace.alpha" },
        client: {
          ownsRuntimeAuthority: () => true,
          dispatch,
          getSnapshot: () => ({ generation: 4 }),
        },
        adapter: {
          paneCanonicalIdentity: () => ({
            sourceEpoch: 2,
            generation: "generation-a",
            incarnation,
            revision: 9,
            stateHash: "0123456789abcdef",
            cols: 20,
            rows: 8,
          }),
        },
      };
      let id = 0;
      const controller = createApplicationTerminalInteractionController({
        generation: () => generation as never,
        layout: () => snapshot,
        setFocusedPane: () => undefined,
        diagnosticsEnabled: false,
        diagnose: () => undefined,
        createOperationId: () => `operation-${++id}`,
      });
      const preview = (cells: number) => ({
        semanticPaneId: "pane.main",
        axis: "cols" as const,
        cells,
        guide: { x: cells, y: 0, width: 1, height: 8 },
      });
      const observe = (cells: number) => {
        snapshot = {
          ...snapshot,
          current: {
            ...snapshot.current!,
            panes: [{ ...snapshot.current!.panes[0]!, width: cells }],
          },
          windows: snapshot.windows.map((window, index) =>
            index === 0 ? { ...window, panes: [{ ...window.panes[0]!, width: cells }] } : window,
          ),
        };
        controller.adoptLayout(snapshot);
      };
      controller.previewPaneResize(preview(20));
      controller.previewPaneResize(preview(25));
      expect(dispatch).toHaveBeenCalledTimes(1); // before mouse-up
      for (let i = 0; i < 1000; i++) controller.previewPaneResize(preview(30 + i));
      controller.resizePane(preview(20));
      controller.resizePane(preview(20));
      expect(dispatch).toHaveBeenCalledTimes(1);
      if (order === "receipt-first") {
        completions[0]!();
        await Promise.resolve();
        await Promise.resolve();
        expect(dispatch).toHaveBeenCalledTimes(1);
        observe(25);
      } else {
        observe(25);
        completions[0]!();
      }
      await vi.waitFor(() => expect(dispatch).toHaveBeenCalledTimes(2));
      expect(dispatch.mock.calls.map(([command]) => command.intent.cells)).toEqual([25, 20]);
      observe(20);
      completions[1]!();
      await Promise.resolve();
      await Promise.resolve();
      controller.resizePane(preview(20));
      expect(dispatch).toHaveBeenCalledTimes(2);

      // Replacement of the pane under the same semantic id cannot drain stale motion.
      controller.previewPaneResize(preview(25));
      controller.previewPaneResize(preview(30));
      incarnation = "incarnation-replaced";
      observe(25);
      completions[2]!();
      await Promise.resolve();
      await Promise.resolve();
      controller.resizePane(preview(30));
      expect(dispatch).toHaveBeenCalledTimes(3);
    },
  );

  it("stops a rejected drag until release instead of retrying every move", async () => {
    const snapshot = layout(0);
    const dispatch = vi.fn(async () => {
      throw new Error("rejected");
    });
    const generation = {
      status: "live",
      daemonGeneration: "generation-a",
      rendererEpoch: 7,
      connection: { workspaceName: "workspace.alpha" },
      client: {
        ownsRuntimeAuthority: () => true,
        dispatch,
        getSnapshot: () => ({ generation: 4 }),
      },
      adapter: { paneCanonicalIdentity: () => ({ sourceEpoch: 2, incarnation: "a" }) },
    };
    const controller = createApplicationTerminalInteractionController({
      generation: () => generation as never,
      layout: () => snapshot,
      setFocusedPane: () => undefined,
      diagnosticsEnabled: false,
      diagnose: () => undefined,
    });
    const preview = (cells: number) => ({
      semanticPaneId: "pane.main",
      axis: "cols" as const,
      cells,
      guide: { x: cells, y: 0, width: 1, height: 8 },
    });
    controller.previewPaneResize(preview(25));
    await Promise.resolve();
    await Promise.resolve();
    for (let i = 0; i < 1000; i++) controller.previewPaneResize(preview(30 + i));
    controller.resizePane(preview(20));
    expect(dispatch).toHaveBeenCalledOnce();
  });

  it("does not route Ctrl/Shift arrows or Meta non-arrows as pane resize", () => {
    const controller = createApplicationTerminalInteractionController({
      generation: () => null,
      layout: () => layout(0),
      focusedPane: () => "pane.main",
      setFocusedPane: () => undefined,
      diagnosticsEnabled: false,
      diagnose: vi.fn(),
    });
    expect(
      controller.routeWorkspaceKey({ name: "right", meta: false, ctrl: true, shift: true }),
    ).toBe(false);
    expect(controller.routeWorkspaceKey({ name: "x", meta: true, ctrl: false, shift: false })).toBe(
      false,
    );
  });
});
