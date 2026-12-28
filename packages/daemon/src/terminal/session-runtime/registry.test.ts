import { testSessionKeys } from "../../../test-support/session-key.ts";
import { OwnedSnapshotChannel } from "../mirror/__tests__/owned-snapshot-channel.ts";
import { testInteractionContext } from "../../../test-support/interaction-evidence.ts";
import { describe, expect, it, vi } from "vitest";
import type {
  CanonicalTerminalReplicaUpdate,
  SessionRuntimeSemanticIntent,
  TerminalDeliveryOffer,
  TerminalDeliveryServerMessage,
} from "@tmux-ide/contracts";
import { MirrorService, type MirrorServiceOptions } from "../mirror/mirror-service.ts";
import { ControlModeOwnershipRegistry } from "../mirror/control-mode-ownership.ts";
import {
  FIXTURE,
  SimulatedChannel,
  fixtureAutoReply,
  fixtureState,
} from "../mirror/__tests__/simulated-channel.ts";
import { SessionRuntimeInputLifetimeEndedError, SessionRuntimeRegistry } from "./registry.ts";
import { PARK_AFTER_MS } from "./terminal-replica-owner.ts";
import { KittyImageStore } from "../graphics/kitty-graphics.ts";
import {
  SYSTEM_SESSION_RUNTIME_SCHEDULER,
  type SessionRuntimeScheduler,
} from "./runtime-scheduler.ts";
import { applyTerminalReplicaUpdate } from "@tmux-ide/core";
import { createSessionRuntimeObservability } from "./runtime-observability.ts";

const GENERATION_A = "11111111-1111-4111-8111-111111111111";
const GENERATION_B = "22222222-2222-4222-8222-222222222222";
const TOKEN_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const TOKEN_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const TOKEN_C = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const OP_A = "00000000-0000-4000-8000-000000000001";
const OP_B = "00000000-0000-4000-8000-000000000002";
const OP_C = "00000000-0000-4000-8000-000000000003";

function resize(workspaceName = "alpha") {
  return {
    verb: "workspace.pane.resize" as const,
    workspaceName,
    semanticPaneId: "pane.alpha",
    axis: "cols" as const,
    cells: 80,
  };
}

function send(workspaceName = "alpha") {
  return {
    verb: "workspace.pane.send" as const,
    workspaceName,
    semanticPaneId: "pane.alpha",
    text: "hello",
    submit: true,
    origin: "gui" as const,
  };
}

function resultFor(operationId: string, intent: SessionRuntimeSemanticIntent) {
  const base = {
    operationId,
    daemonInstanceId: GENERATION_A,
    workspaceName: intent.workspaceName,
    outcome: "applied" as const,
  };
  if (intent.verb === "workspace.pane.send") {
    return {
      ...base,
      verb: intent.verb,
      sourceSemanticPaneId: intent.sourceSemanticPaneId ?? null,
      semanticPaneId: intent.semanticPaneId,
      origin: intent.origin,
      characterCount: 5,
      byteCount: 5,
      submitted: intent.submit,
    };
  }
  if (intent.verb === "workspace.pane.resize") {
    return {
      ...base,
      verb: intent.verb,
      semanticPaneId: intent.semanticPaneId,
      axis: intent.axis,
      cells: intent.cells,
    };
  }
  throw new Error(`unhandled test intent ${intent.verb}`);
}

function controllerRig(generation = GENERATION_A) {
  const base = rig(generation);
  const executed: string[] = [];
  const tokens = [TOKEN_A, TOKEN_B, TOKEN_C];
  let tokenIndex = 0;
  let sequence = 0;
  const registry = new SessionRuntimeRegistry({
    generation,
    mirror: base.mirror,
    createControllerToken: () => tokens[tokenIndex++]!,
    semanticMutations: {
      captureInteractionContext: testInteractionContext,
      ...testSessionKeys,
      resolveSession: (workspaceName) => `${workspaceName}-session`,
      execute: (operationId, intent) => {
        executed.push(intent.verb);
        return resultFor(operationId, intent);
      },
      publishReceipt: (receipt) => ({
        type: "interaction.receipt",
        sequence: (sequence += 1),
        ...receipt,
      }),
    },
  });
  return { registry, executed, sims: base.sims };
}

function rig(
  generation = GENERATION_A,
  stock = false,
): {
  registry: SessionRuntimeRegistry;
  sims: SimulatedChannel[];
  mirror: MirrorServiceOptions;
} {
  const sims: SimulatedChannel[] = [];
  const mirror: MirrorServiceOptions = {
    createIo: (_session, handlers) => {
      const sim = new OwnedSnapshotChannel(
        handlers,
        (command) => {
          const reply = fixtureAutoReply(fixtureState())(command);
          if (reply) return reply;
          if (stock && command.includes("capture-pane") && command.includes("-R -S"))
            return ["command capture-pane: unknown flag -V"];
          if (command.includes("capture-pane")) return ["seed"];
          if (command.startsWith("display-message")) return ["0 0 100 50"];
          return [];
        },
        () => ["seed"],
        () => "0 0 100 50",
      );
      if (stock) {
        const reply = sim.reply.bind(sim);
        sim.reply = (lines, ok = true) =>
          reply(lines, lines[0] === "command capture-pane: unknown flag -V" ? false : ok);
      }
      sims.push(sim);
      return sim;
    },
    generatePaneId: () => "pane.mirror.generated",
    controlModeOwnershipRegistry: new ControlModeOwnershipRegistry(),
  };
  return { registry: new SessionRuntimeRegistry({ generation, mirror }), sims, mirror };
}

function delayedStartRig(): {
  registry: SessionRuntimeRegistry;
  sims: SimulatedChannel[];
  releaseStart: () => void;
} {
  const sims: SimulatedChannel[] = [];
  let releaseStart!: () => void;
  const startBarrier = new Promise<void>((resolve) => (releaseStart = resolve));
  const registry = new SessionRuntimeRegistry({
    generation: GENERATION_A,
    mirror: {
      createIo: (_session, handlers) => {
        const sim = new SimulatedChannel(handlers, fixtureAutoReply(fixtureState()));
        const start = sim.start.bind(sim);
        sim.start = async () => {
          await startBarrier;
          return start();
        };
        sims.push(sim);
        return sim;
      },
      generatePaneId: () => "pane.mirror.generated",
      controlModeOwnershipRegistry: new ControlModeOwnershipRegistry(),
    },
  });
  return { registry, sims, releaseStart };
}

async function finishSeed(sim: SimulatedChannel): Promise<void> {
  if (sim instanceof OwnedSnapshotChannel) {
    await new Promise<void>((resolve) => setImmediate(resolve));
    return;
  }
  sim.reply(["seed"]);
  sim.reply(["0 0 100 50"]);
}

describe("SessionRuntimeRegistry", () => {
  it("keeps a fenced key away from a pane whose lifetime was replaced or is of another generation", async () => {
    // #397 drops such a key instead of closing the stream, so this fence must hold:
    // a reused pane id must never receive input fenced to its predecessor.
    const { registry, sims } = rig();
    const editor = registry.connect("alpha-session", "terminal-attachment", "client:editor");
    const subscribing = editor.subscribe("pane.alpha", () => {});
    await vi.waitFor(() => expect(sims).toHaveLength(1));
    await finishSeed(sims[0]!);
    await subscribing;
    const lease = editor.acquireController();
    // An unfenced key creates the pane's owner, as the pane's current lifetime.
    editor.sendInput(lease, "pane.alpha", { kind: "text", data: "a" });
    for (const fence of [
      { generation: GENERATION_A, incarnation: `${GENERATION_A}:5` },
      { generation: "22222222-2222-4222-8222-222222222222", incarnation: `${GENERATION_A}:0` },
    ])
      expect(() =>
        editor.sendInput(
          lease,
          "pane.alpha",
          { kind: "text", data: "x" },
          undefined,
          undefined,
          undefined,
          fence,
        ),
      ).toThrow(SessionRuntimeInputLifetimeEndedError);
    await editor.close();
    await registry.dispose();
  });

  it("names input fenced to a pane lifetime that has no owner as an ended lifetime", async () => {
    const { registry, sims } = rig();
    const editor = registry.connect("alpha-session", "terminal-attachment", "client:editor");
    const subscribing = editor.subscribe("pane.alpha", () => {});
    await vi.waitFor(() => expect(sims).toHaveLength(1));
    await finishSeed(sims[0]!);
    await subscribing;
    const lease = editor.acquireController();
    // A pane with no replica owner, as after the control client exited.
    expect(() =>
      editor.sendInput(
        lease,
        "pane.beta",
        { kind: "text", data: "x" },
        undefined,
        undefined,
        undefined,
        {
          generation: GENERATION_A,
          incarnation: `${GENERATION_A}:0`,
        },
      ),
    ).toThrow(SessionRuntimeInputLifetimeEndedError);
    await editor.close();
    await registry.dispose();
  });

  it("publishes a passive client connection to existing consumers without stealing authority", async () => {
    const { registry } = rig();
    try {
      const tui = registry.connect("alpha-session", "opentui", "opentui:1");
      tui.updatePresence("foreground");
      for (const authority of ["input", "focus", "geometry"] as const)
        tui.acquireAuthority(authority);
      const before = tui.authoritySnapshot();
      const observed = vi.fn();
      const stop = tui.onAuthoritySnapshot(observed);
      observed.mockClear();
      registry.connect("other-session", "web", "web:other");
      expect(observed).not.toHaveBeenCalled();
      registry.connect("alpha-session", "web", "web:2");
      expect(observed).toHaveBeenCalledTimes(1);
      const connected = observed.mock.calls[0]![0];
      expect(connected.revision).toBeGreaterThan(before.revision);
      expect(connected.owners).toEqual(before.owners);
      expect(
        connected.clients.map(({ clientId }: { clientId: string }) => clientId).sort(),
      ).toEqual(["opentui:1", "web:2"]);
      expect(tui.authoritySnapshot()).toEqual(connected);
      stop();
    } finally {
      await registry.dispose();
    }
  });

  it("exposes exact retained session and full-layout authority to PaneStream", async () => {
    const state = fixtureState();
    state.descriptorRows[2] = state.descriptorRows[2]!.replace(
      "%3\t\t",
      "%3\tpane.gamma\t",
    ).replace("\t\tzz-sim\t1\t2", "\twindow.test.two\tzz-sim\t1\t2");
    const sims: SimulatedChannel[] = [];
    const registry = new SessionRuntimeRegistry({
      generation: GENERATION_A,
      mirror: {
        createIo: (_session, handlers) => {
          const sim = new SimulatedChannel(handlers, fixtureAutoReply(state));
          sims.push(sim);
          return sim;
        },
        controlModeOwnershipRegistry: new ControlModeOwnershipRegistry(),
      },
    });
    const authority = await registry.describeSessionAuthority(FIXTURE.session);
    expect(authority.runtimeSessionId).toBe("$1");
    const panes = authority.description.panes.map(({ semanticPaneId }) => semanticPaneId).sort();
    const layouts: unknown[] = [];
    const snapshots: unknown[] = [];
    const subscription = await registry.subscribeLayout(
      FIXTURE.session,
      (layout) => layouts.push(layout),
      {
        expectedSemanticPaneIds: panes,
        expectedRuntimeSessionId: authority.runtimeSessionId,
        onAuthority: (snapshot) => snapshots.push(snapshot),
      },
    );
    expect(sims).toHaveLength(1);
    expect(snapshots).toHaveLength(1);
    expect(snapshots[0]).toMatchObject({ runtimeSessionId: "$1" });
    expect(layouts.length).toBeGreaterThan(0);
    await subscription.close();
    await registry.retireSession(FIXTURE.session);
    await registry.dispose();
  });

  it("rejects stale runtime layout authority without publishing staged layouts", async () => {
    const state = fixtureState();
    state.descriptorRows[2] = state.descriptorRows[2]!.replace(
      "%3\t\t",
      "%3\tpane.gamma\t",
    ).replace("\t\tzz-sim\t1\t2", "\twindow.test.two\tzz-sim\t1\t2");
    const registry = new SessionRuntimeRegistry({
      generation: GENERATION_A,
      mirror: {
        createIo: (_session, handlers) => new SimulatedChannel(handlers, fixtureAutoReply(state)),
        controlModeOwnershipRegistry: new ControlModeOwnershipRegistry(),
      },
    });
    const authority = await registry.describeSessionAuthority(FIXTURE.session);
    const layouts: unknown[] = [];
    await expect(
      registry.subscribeLayout(FIXTURE.session, (layout) => layouts.push(layout), {
        expectedSemanticPaneIds: authority.description.panes.map(
          ({ semanticPaneId }) => semanticPaneId,
        ),
        expectedRuntimeSessionId: "$999",
      }),
    ).rejects.toMatchObject({ name: "MirrorTopologyChangedError" });
    expect(layouts).toEqual([]);
    await registry.dispose();
  });

  it("fences late authoritative layout callbacks after exact runtime retirement", async () => {
    const state = fixtureState();
    state.descriptorRows[2] = state.descriptorRows[2]!.replace(
      "%3\t\t",
      "%3\tpane.gamma\t",
    ).replace("\t\tzz-sim\t1\t2", "\twindow.test.two\tzz-sim\t1\t2");
    const sims: SimulatedChannel[] = [];
    const registry = new SessionRuntimeRegistry({
      generation: GENERATION_A,
      mirror: {
        createIo: (_session, handlers) => {
          const sim = new SimulatedChannel(handlers, fixtureAutoReply(state));
          sims.push(sim);
          return sim;
        },
        controlModeOwnershipRegistry: new ControlModeOwnershipRegistry(),
      },
    });
    const authority = await registry.describeSessionAuthority(FIXTURE.session);
    const layouts: unknown[] = [];
    const snapshots: unknown[] = [];
    const subscription = await registry.subscribeLayout(
      FIXTURE.session,
      (layout) => layouts.push(layout),
      {
        expectedSemanticPaneIds: authority.description.panes.map(
          ({ semanticPaneId }) => semanticPaneId,
        ),
        expectedRuntimeSessionId: authority.runtimeSessionId,
        onAuthority: (snapshot) => snapshots.push(snapshot),
      },
    );
    const publishedLayouts = layouts.length;
    const publishedSnapshots = snapshots.length;
    await registry.retireSession(FIXTURE.session);
    sims[0]!.feedLines(`%layout-change @1 ${FIXTURE.layoutW1} ${FIXTURE.layoutW1} 0`);
    await Promise.resolve();
    expect(layouts).toHaveLength(publishedLayouts);
    expect(snapshots).toHaveLength(publishedSnapshots);
    await subscription.close();
    await subscription.close();
    await registry.dispose();
  });

  it("prewarms and reuses the authoritative runtime for later admission", async () => {
    const { registry, sims } = rig();
    const warming = registry.prewarmSession(FIXTURE.session);
    await vi.waitFor(() => expect(sims).toHaveLength(1));
    await finishSeed(sims[0]!);
    await warming;

    await expect(registry.describeSession(FIXTURE.session)).resolves.toMatchObject({
      session: FIXTURE.session,
    });
    expect(sims).toHaveLength(1);
    expect(registry.activeControlChannelCount()).toBe(1);

    await registry.retireSession(FIXTURE.session);
    expect(registry.sessionCount()).toBe(0);
    expect(registry.activeControlChannelCount()).toBe(0);
    expect(sims[0]!.disposed).toBe(true);
    await registry.dispose();
  });

  it("does not grant trusted inventory to ordinary prewarm and binds native proof to $session_id", async () => {
    const state = fixtureState();
    const sims: SimulatedChannel[] = [];
    const operations: string[] = [];
    const observability = createSessionRuntimeObservability({
      nowMicros: (() => {
        let now = 0;
        return () => (now += 10);
      })(),
      onSpan: (span) => {
        operations.push(span.operation);
        if (span.operation.startsWith("terminal-")) {
          throw new Error("diagnostic sink failed");
        }
      },
    });
    const registry = new SessionRuntimeRegistry({
      generation: GENERATION_A,
      observability,
      mirror: {
        createIo: (_session, handlers) => {
          const sim = new SimulatedChannel(handlers, fixtureAutoReply(state));
          sims.push(sim);
          return sim;
        },
        generatePaneId: () => "pane.mirror.generated",
        controlModeOwnershipRegistry: new ControlModeOwnershipRegistry(),
      },
    });
    await registry.prewarmSession(FIXTURE.session);
    expect(registry.hasProofQualifiedInventory(FIXTURE.session)).toBe(false);
    await expect(registry.describeTrustedSessionInventory(FIXTURE.session)).rejects.toThrow(
      "no proof-qualified",
    );

    state.descriptorRows[2] = state.descriptorRows[2]!.replace(
      "%3\t\t",
      "%3\tpane.mirror.generated\t",
    ).replace("\t\tzz-sim", "\twindow.test.two\tzz-sim");
    await registry.prewarmProofQualifiedSession(FIXTURE.session, "$1");
    await expect(registry.describeTrustedSessionInventory(FIXTURE.session)).resolves.toMatchObject({
      runtimeSessionId: "$1",
      panes: expect.any(Array),
    });
    expect(operations).toEqual([
      "terminal-prewarm-readiness",
      "terminal-attached-identity",
      "terminal-trusted-inventory-attempt",
    ]);
    expect(sims).toHaveLength(1);

    await registry.retireSession(FIXTURE.session);
    expect(registry.hasProofQualifiedInventory(FIXTURE.session)).toBe(false);
    await registry.dispose();
  });

  it("announces a qualification once per transition, not on every prewarm (perf F13)", async () => {
    const state = fixtureState();
    state.descriptorRows[2] = state.descriptorRows[2]!.replace(
      "%3\t\t",
      "%3\tpane.mirror.generated\t",
    ).replace("\t\tzz-sim", "\twindow.test.two\tzz-sim");
    const qualified: string[] = [];
    const registry = new SessionRuntimeRegistry({
      generation: GENERATION_A,
      onInventoryRecovered: (session) => qualified.push(session),
      mirror: {
        createIo: (_session, handlers) => new SimulatedChannel(handlers, fixtureAutoReply(state)),
        generatePaneId: () => "pane.mirror.generated",
        controlModeOwnershipRegistry: new ControlModeOwnershipRegistry(),
      },
    });
    await registry.prewarmSession(FIXTURE.session);
    expect(qualified).toEqual([]);
    await registry.prewarmProofQualifiedSession(FIXTURE.session, "$1");
    expect(qualified).toEqual([FIXTURE.session]);
    // Already qualified: a repeat prewarm publishes nothing.
    await registry.prewarmProofQualifiedSession(FIXTURE.session, "$1");
    expect(qualified).toEqual([FIXTURE.session]);
    // Retired, then qualified again: a new transition, a new announcement.
    await registry.retireSession(FIXTURE.session);
    await registry.prewarmProofQualifiedSession(FIXTURE.session, "$1");
    expect(qualified).toEqual([FIXTURE.session, FIXTURE.session]);
    await registry.dispose();
  });

  it("announces once when a registered-window conflict clears, with no read in between (perf F13)", async () => {
    const announced: string[] = [];
    const sims: SimulatedChannel[] = [];
    const registry = new SessionRuntimeRegistry({
      generation: GENERATION_A,
      onInventoryRecovered: (session) => announced.push(session),
      mirror: {
        createIo: (_session, handlers) => {
          const sim = new SimulatedChannel(handlers, fixtureAutoReply(fixtureState()));
          sims.push(sim);
          return sim;
        },
        generatePaneId: () => "pane.mirror.generated",
        controlModeOwnershipRegistry: new ControlModeOwnershipRegistry(),
      },
    });
    try {
      await registry.prewarmSession(FIXTURE.session);
      let rows = [
        { session: FIXTURE.session, window: "@1" },
        { session: "unopened", window: "@1" },
      ];
      registry.setRegisteredWindowReader(async () => rows);
      await registry.verifyWindowOwnership();
      expect(registry.hasProofQualifiedInventory(FIXTURE.session)).toBe(false);
      expect(announced).toEqual([]);
      rows = [{ session: FIXTURE.session, window: "@1" }];
      // tmux announces the unlink; the guard re-reads on the next verification.
      sims[0]!.feedLines("%sessions-changed");
      await registry.verifyWindowOwnership();
      expect(announced).toEqual([FIXTURE.session]);
      // Still clear: nothing more.
      sims[0]!.feedLines("%sessions-changed");
      await registry.verifyWindowOwnership();
      expect(announced).toEqual([FIXTURE.session]);
    } finally {
      await registry.dispose();
    }
  });

  it("retires old authority before qualifying a same-name replacement session", async () => {
    const states = [fixtureState(), fixtureState()];
    for (const state of states) {
      state.descriptorRows[2] = state.descriptorRows[2]!.replace(
        "%3\t\t",
        "%3\tpane.mirror.generated\t",
      ).replace("\t\tzz-sim", "\twindow.test.two\tzz-sim");
    }
    states[1]!.descriptorRows = states[1]!.descriptorRows.map((row) =>
      row.replace("\t$1\t", "\t$2\t"),
    );
    const sims: SimulatedChannel[] = [];
    const registry = new SessionRuntimeRegistry({
      generation: GENERATION_A,
      mirror: {
        createIo: (_session, handlers) => {
          const index = sims.length;
          const state = states[index]!;
          const baseReply = fixtureAutoReply(state);
          const sim = new SimulatedChannel(handlers, (command) =>
            command.startsWith('display-message -p "#{qa:session_name}')
              ? [`zz-sim\t$${index + 1}\t999\t1700000000`]
              : baseReply(command),
          );
          sims.push(sim);
          return sim;
        },
        generatePaneId: () => "pane.mirror.generated",
        controlModeOwnershipRegistry: new ControlModeOwnershipRegistry(),
      },
    });
    await registry.prewarmProofQualifiedSession(FIXTURE.session, "$1");
    const oldCandidate = await registry.describeTrustedSessionInventoryCandidate(FIXTURE.session);
    expect(
      registry.isTrustedSessionInventoryCandidateCurrent(FIXTURE.session, oldCandidate.token),
    ).toBe(true);
    const oldWrites = sims[0]!.written.length;

    await registry.prewarmProofQualifiedSession(FIXTURE.session, "$2");

    expect(sims).toHaveLength(2);
    expect(sims[0]!.disposed).toBe(true);
    expect(sims[0]!.written).toHaveLength(oldWrites);
    expect(
      registry.isTrustedSessionInventoryCandidateCurrent(FIXTURE.session, oldCandidate.token),
    ).toBe(false);
    const currentCandidate = await registry.describeTrustedSessionInventoryCandidate(
      FIXTURE.session,
    );
    expect(
      registry.isTrustedSessionInventoryCandidateCurrent(FIXTURE.session, currentCandidate.token),
    ).toBe(true);
    await expect(registry.describeTrustedSessionInventory(FIXTURE.session)).resolves.toMatchObject({
      runtimeSessionId: "$2",
    });
    await registry.dispose();
  });

  it("retires an in-flight prewarm without leaking its control channel", async () => {
    const { registry, sims } = rig();
    const warming = registry.prewarmSession(FIXTURE.session);
    await vi.waitFor(() => expect(sims).toHaveLength(1));
    const retirement = registry.retireSession(FIXTURE.session);
    await finishSeed(sims[0]!);

    await Promise.allSettled([warming, retirement]);
    expect(registry.sessionCount()).toBe(0);
    expect(registry.activeControlChannelCount()).toBe(0);
    expect(sims[0]!.disposed).toBe(true);
    await registry.dispose();
  });

  it("retires only a proof-prewarm-owned runtime when abort wins delayed readiness", async () => {
    const { registry, sims, releaseStart } = delayedStartRig();
    const abort = new AbortController();
    const warming = registry.prewarmProofQualifiedSession(FIXTURE.session, "$1", abort.signal);
    await vi.waitFor(() => expect(sims).toHaveLength(1));
    abort.abort();
    await expect(warming).rejects.toMatchObject({ name: "AbortError" });

    releaseStart();
    await vi.waitFor(() => expect(sims[0]!.disposed).toBe(true));
    expect(registry.sessionCount()).toBe(0);
    expect(registry.activeControlChannelCount()).toBe(0);
    expect(registry.hasProofQualifiedInventory(FIXTURE.session)).toBe(false);
    await registry.dispose();
  });

  it("preserves a pre-existing shared runtime when proof prewarm is aborted", async () => {
    const { registry, sims, releaseStart } = delayedStartRig();
    const sharedPrewarm = registry.prewarmSession(FIXTURE.session);
    await vi.waitFor(() => expect(sims).toHaveLength(1));
    const abort = new AbortController();
    const proofPrewarm = registry.prewarmProofQualifiedSession(FIXTURE.session, "$1", abort.signal);
    abort.abort();
    await expect(proofPrewarm).rejects.toMatchObject({ name: "AbortError" });

    releaseStart();
    await sharedPrewarm;
    expect(registry.sessionCount()).toBe(1);
    expect(registry.activeControlChannelCount()).toBe(1);
    expect(sims[0]!.disposed).toBe(false);
    expect(registry.hasProofQualifiedInventory(FIXTURE.session)).toBe(false);
    await registry.retireSession(FIXTURE.session);
    await registry.dispose();
  });

  it("attributes a headless pane-credential send without borrowing a GUI controller", async () => {
    const base = rig();
    const executed: Array<{ sourceSemanticPaneId?: string }> = [];
    const receipts: Array<{ phase: string; sourceSemanticPaneId: string | null }> = [];
    let sequence = 0;
    const registry = new SessionRuntimeRegistry({
      generation: GENERATION_A,
      mirror: base.mirror,
      semanticMutations: {
        captureInteractionContext: testInteractionContext,
        ...testSessionKeys,
        resolveSession: () => "alpha-session",
        execute: (operationId, intent) => {
          if (intent.verb === "workspace.pane.send") executed.push(intent);
          return resultFor(operationId, intent);
        },
        publishReceipt: (receipt) => {
          receipts.push(receipt);
          return { type: "interaction.receipt", sequence: (sequence += 1), ...receipt };
        },
      },
    });
    const completion = registry.submitPaneCredentialIntent(
      "alpha-session",
      OP_A,
      { ...send(), sourceSemanticPaneId: "pane.editor" },
      "pane.editor",
      undefined,
      {
        endpoint: testInteractionContext({ ...send(), semanticPaneId: "pane.editor" }).destination,
        bindingId: OP_B,
      },
    );
    await vi.waitFor(() => expect(executed).toHaveLength(1));
    expect(registry.activeControllerLeaseCount()).toBe(0);
    registry.observeTmuxInteraction({
      operationId: OP_A,
      workspaceName: "alpha",
      semanticPaneId: "pane.alpha",
      operationKind: "workspace.pane.send",
    });
    await completion;
    expect(receipts).toMatchObject([
      { phase: "accepted", sourceSemanticPaneId: null },
      { phase: "observed", sourceSemanticPaneId: "pane.editor" },
    ]);
    await expect(
      registry.submitPaneCredentialIntent("alpha-session", OP_B, resize(), "pane.editor"),
    ).rejects.toThrow("authorize pane sends only");
    await registry.dispose();
  });

  it("rejects an authenticated host queued behind prior work after its controller closes", async () => {
    const base = rig();
    const executed: string[] = [];
    const receipts: Array<{ operationId: string; phase: string }> = [];
    let sequence = 0;
    const registry = new SessionRuntimeRegistry({
      generation: GENERATION_A,
      mirror: base.mirror,
      createControllerToken: () => TOKEN_A,
      semanticMutations: {
        captureInteractionContext: testInteractionContext,
        ...testSessionKeys,
        resolveSession: () => "alpha-session",
        execute: (operationId, intent) => {
          executed.push(operationId);
          return resultFor(operationId, intent);
        },
        publishReceipt: (receipt) => {
          receipts.push(receipt);
          return { type: "interaction.receipt", sequence: (sequence += 1), ...receipt };
        },
      },
    });
    const editor = registry.connect("alpha-session", "terminal-attachment", "client:editor");
    const subscribing = editor.subscribe("pane.alpha", () => {});
    await vi.waitFor(() => expect(base.sims).toHaveLength(1));
    await finishSeed(base.sims[0]!);
    const subscription = await subscribing;
    let releaseSubscriptionClose!: () => void;
    const subscriptionCloseGate = new Promise<void>((resolve) => {
      releaseSubscriptionClose = resolve;
    });
    Object.assign(subscription, {
      close: async () => {
        await subscriptionCloseGate;
      },
    });
    const lease = editor.acquireController();
    const baseHandle = registry.createExecutionHandle(editor, lease, ["pane.editor"]);
    const source = registry.bindExecutionSource(baseHandle, "pane.editor");
    const first = registry.submitAuthenticatedIntent(source, OP_A, send());
    const stale = registry.submitAuthenticatedIntent(source, OP_B, send());
    await vi.waitFor(() => expect(executed).toEqual([OP_A]));
    const closing = editor.close();
    expect(registry.activeControllerLeaseCount()).toBe(0);
    registry.observeTmuxInteraction({
      operationId: OP_A,
      workspaceName: "alpha",
      semanticPaneId: "pane.alpha",
      operationKind: "workspace.pane.send",
    });
    await first;
    await expect(stale).rejects.toMatchObject({ outcome: "rejected" });
    expect(executed).toEqual([OP_A]);
    expect(receipts).toContainEqual(
      expect.objectContaining({ operationId: OP_B, phase: "rejected" }),
    );
    releaseSubscriptionClose();
    await closing;
    await registry.dispose();
  });

  it("rejects a queued pane credential when reconciliation revokes it before effect", async () => {
    const base = rig();
    const executed: string[] = [];
    let sequence = 0;
    const registry = new SessionRuntimeRegistry({
      generation: GENERATION_A,
      mirror: base.mirror,
      semanticMutations: {
        captureInteractionContext: testInteractionContext,
        ...testSessionKeys,
        resolveSession: () => "alpha-session",
        execute: (operationId, intent) => {
          executed.push(operationId);
          return resultFor(operationId, intent);
        },
        publishReceipt: (receipt) => ({
          type: "interaction.receipt",
          sequence: (sequence += 1),
          ...receipt,
        }),
      },
    });
    let credentialLive = true;
    const authorize = () => {
      if (!credentialLive) throw new Error("credential was rotated");
    };
    const first = registry.submitPaneCredentialIntent(
      "alpha-session",
      OP_A,
      send(),
      "pane.editor",
      authorize,
    );
    const stale = registry.submitPaneCredentialIntent(
      "alpha-session",
      OP_B,
      send(),
      "pane.editor",
      authorize,
    );
    await vi.waitFor(() => expect(executed).toEqual([OP_A]));
    credentialLive = false;
    registry.observeTmuxInteraction({
      operationId: OP_A,
      workspaceName: "alpha",
      semanticPaneId: "pane.alpha",
      operationKind: "workspace.pane.send",
    });
    await first;
    await expect(stale).rejects.toMatchObject({ outcome: "rejected" });
    expect(executed).toEqual([OP_A]);
    await registry.dispose();
  });

  it("does not turn a legacy semantic source hint into a lifetime-bound actor", async () => {
    const base = rig();
    const executed: Array<{ sourceSemanticPaneId?: string }> = [];
    const receipts: Array<{ phase: string; sourceSemanticPaneId: string | null }> = [];
    let sequence = 0;
    const registry = new SessionRuntimeRegistry({
      generation: GENERATION_A,
      mirror: base.mirror,
      createControllerToken: () => TOKEN_A,
      semanticMutations: {
        captureInteractionContext: testInteractionContext,
        ...testSessionKeys,
        resolveSession: () => "alpha-session",
        execute: (operationId, intent) => {
          if (intent.verb === "workspace.pane.send") executed.push(intent);
          return resultFor(operationId, intent);
        },
        publishReceipt: (receipt) => {
          receipts.push(receipt);
          return { type: "interaction.receipt", sequence: (sequence += 1), ...receipt };
        },
      },
    });
    const editor = registry.connect("alpha-session", "terminal-attachment", "client:editor");
    const lease = editor.acquireController();
    const handle = registry.createExecutionHandle(editor, lease, ["pane.editor"]);
    const source = registry.bindExecutionSource(handle, "pane.editor");
    const completion = registry.submitAuthenticatedIntent(source, OP_A, {
      ...send(),
      sourceSemanticPaneId: "pane.editor",
    });
    await vi.waitFor(() => expect(executed).toHaveLength(1));
    registry.observeTmuxInteraction({
      operationId: OP_A,
      workspaceName: "alpha",
      semanticPaneId: "pane.alpha",
      operationKind: "workspace.pane.send",
    });
    await completion;

    expect(executed[0]!.sourceSemanticPaneId).toBe("pane.editor");
    expect(receipts).toMatchObject([
      { phase: "accepted", sourceSemanticPaneId: null },
      {
        phase: "observed",
        sourceSemanticPaneId: null,
        evidence: { actor: { kind: "unknown" }, endpoints: { source: null } },
      },
    ]);
    await registry.dispose();
  });

  it("publishes authenticated GUI origin for a structural intent with no caller origin field", async () => {
    const base = rig();
    const receipts: Array<{ phase: string; origin: string; operationKind: string }> = [];
    let sequence = 0;
    const registry = new SessionRuntimeRegistry({
      generation: GENERATION_A,
      mirror: base.mirror,
      createControllerToken: () => TOKEN_A,
      semanticMutations: {
        captureInteractionContext: testInteractionContext,
        ...testSessionKeys,
        resolveSession: () => "alpha-session",
        execute: (operationId, intent) => resultFor(operationId, intent),
        publishReceipt: (receipt) => {
          receipts.push(receipt);
          return { type: "interaction.receipt", sequence: (sequence += 1), ...receipt };
        },
      },
    });
    const gui = registry.connect("alpha-session", "terminal-attachment", "client:gui");
    const lease = gui.acquireController();
    const handle = registry.createExecutionHandle(gui, lease, []);
    await registry.submitAuthenticatedIntent(handle, OP_A, resize());
    expect(receipts).toMatchObject([
      { phase: "accepted", origin: "gui", operationKind: "workspace.pane.resize" },
      { phase: "observed", origin: "gui", operationKind: "workspace.pane.resize" },
    ]);
    await gui.close();
    await registry.dispose();
  });

  it("strips naked source claims and rejects cross-client or stale source capabilities", async () => {
    const base = rig();
    const executed: Array<{ sourceSemanticPaneId?: string }> = [];
    let sequence = 0;
    const registry = new SessionRuntimeRegistry({
      generation: GENERATION_A,
      mirror: base.mirror,
      createControllerToken: () => TOKEN_A,
      semanticMutations: {
        captureInteractionContext: testInteractionContext,
        ...testSessionKeys,
        resolveSession: () => "alpha-session",
        execute: (operationId, intent) => {
          if (intent.verb === "workspace.pane.send") executed.push(intent);
          return resultFor(operationId, intent);
        },
        publishReceipt: (receipt) => ({
          type: "interaction.receipt",
          sequence: (sequence += 1),
          ...receipt,
        }),
      },
    });
    const editor = registry.connect("alpha-session", "terminal-attachment", "client:editor");
    const viewer = registry.connect("alpha-session", "pane-stream", "client:viewer");
    const lease = editor.acquireController();
    expect(() => registry.createExecutionHandle(viewer, lease, ["pane.editor"])).toThrowError(
      expect.objectContaining({ code: "stale-controller-lease" }),
    );
    const handle = registry.createExecutionHandle(editor, lease, ["pane.editor"]);
    const source = registry.bindExecutionSource(handle, "pane.editor");
    await expect(
      Promise.resolve().then(() => registry.bindExecutionSource(handle, "pane.tests")),
    ).rejects.toMatchObject({ code: "invalid-source-pane-binding" });
    expect(executed).toEqual([]);

    const naked = editor.submitIntent(lease, OP_C, {
      ...send(),
      sourceSemanticPaneId: "pane.editor",
    });
    await vi.waitFor(() => expect(executed).toHaveLength(1));
    registry.observeTmuxInteraction({
      operationId: OP_C,
      workspaceName: "alpha",
      semanticPaneId: "pane.alpha",
      operationKind: "workspace.pane.send",
    });
    await naked;
    expect(executed[0]).not.toHaveProperty("sourceSemanticPaneId");

    const replacement = new SessionRuntimeRegistry({
      generation: GENERATION_B,
      mirror: base.mirror,
    });
    await expect(replacement.submitAuthenticatedIntent(source, OP_A, send())).rejects.toMatchObject(
      { code: "invalid-client-capability" },
    );
    await Promise.all([registry.dispose(), replacement.dispose()]);
  });

  it("shares one long-lived control authority across three independent consumer handles", async () => {
    const { registry, sims } = rig();
    const tui = registry.connect(FIXTURE.session, "opentui", "client:tui");
    const webOne = registry.connect(FIXTURE.session, "web:one", "client:web:one");
    const webTwo = registry.connect(FIXTURE.session, "web:two", "client:web:two");

    const subscriptions = await Promise.all([
      tui.subscribe("pane.alpha", () => {}),
      webOne.subscribe("pane.alpha", () => {}),
      webTwo.subscribe("pane.beta", () => {}),
    ]);

    expect(sims).toHaveLength(1);
    expect(registry.sessionCount()).toBe(1);
    expect(registry.activeControlChannelCount()).toBe(1);
    expect(registry.qualificationSnapshot()).toMatchObject({
      generation: GENERATION_A,
      controlChannels: 1,
      sessions: [{ session: FIXTURE.session, consumers: 3, retained: true }],
    });
    expect([tui.generation, webOne.generation, webTwo.generation]).toEqual([
      GENERATION_A,
      GENERATION_A,
      GENERATION_A,
    ]);

    await Promise.all(subscriptions.map((subscription) => subscription.close()));
    await Promise.all([tui.close(), webOne.close(), webTwo.close()]);

    // Consumer churn does not churn the session's daemon-owned control lane.
    expect(registry.activeControlChannelCount()).toBe(1);
    expect(sims[0]!.disposed).toBe(false);
    expect(registry.qualificationSnapshot().sessions[0]?.consumers).toBe(0);

    await registry.dispose();
    expect(registry.activeControlChannelCount()).toBe(0);
    expect(sims[0]!.disposed).toBe(true);
  });

  // Group H: image placements without c/r use the renderer's cell size, in
  // every pane of the session, including panes opened after it was reported.
  it("gives the renderer's cell pixels to every pane's images, now and later", async () => {
    // The pane's own image store, reached through the session and the pane's
    // real replica owner and interpreter.
    const spy = vi.spyOn(KittyImageStore.prototype, "setCellPixels");
    const { registry } = rig(GENERATION_A, true);
    try {
      const consumer = registry.connect(FIXTURE.session, "opentui", "cells");
      consumer.setCellPixels(16, 32, { width: 16_250, height: 32_500 });
      expect(spy).not.toHaveBeenCalled();
      await consumer.subscribeReplica("pane.alpha", () => {});
      expect(spy).toHaveBeenLastCalledWith(16, 32, { width: 16_250, height: 32_500 });
      consumer.setCellPixels(20, 40);
      expect(spy).toHaveBeenLastCalledWith(20, 40, undefined);
      expect(spy).toHaveBeenCalledTimes(2);
      // A size the mirror refuses never reaches the images.
      expect(() => consumer.setCellPixels(0, 40)).toThrow(RangeError);
      expect(spy).toHaveBeenCalledTimes(2);
    } finally {
      spy.mockRestore();
      await registry.dispose();
    }
  });

  it.each(["replica", "mirror"] as const)(
    "retains %s close failure evidence after the session map is cleared",
    async (kind) => {
      const original = MirrorService.prototype.subscribe;
      const spy = vi
        .spyOn(MirrorService.prototype, "subscribe")
        .mockImplementation(async function (options) {
          const subscription = await original.call(this, options);
          return {
            ...subscription,
            close: async () => {
              await subscription.close();
              throw new Error("injected upstream close rejection");
            },
          };
        });
      const { registry } = rig(GENERATION_A, true);
      try {
        const consumer = registry.connect(FIXTURE.session, "opentui", "failed-close");
        if (kind === "replica") await consumer.subscribeReplica("pane.alpha", () => {});
        else await consumer.subscribe("pane.alpha", () => {});
        await registry.dispose();
        const snapshot = registry.qualificationSnapshot();
        expect(snapshot.sessions).toEqual([]);
        expect(snapshot.listenerDisposal).toMatchObject({
          owners: kind === "replica" ? 1 : 0,
          failures: 1,
          upstream: kind === "replica" ? 1 : 0,
        });
      } finally {
        spy.mockRestore();
        await registry.dispose();
      }
    },
  );

  it("counts internal listener churn and retains scalar disposal proof after sessions disappear", async () => {
    const { registry } = rig(GENERATION_A, true);
    const first = registry.connect(FIXTURE.session, "opentui", "count:first");
    const unsubscribe = first.onAuthoritySnapshot(() => {});
    const replica = await first.subscribe("pane.alpha", () => {});
    const sample = () => registry.qualificationSnapshot();
    expect(sample().sessions[0]?.listeners).toEqual({
      authority: 1,
      mirrorSubscriptions: 1,
      replicaSubscriptions: 0,
      deliveryConnections: 0,
    });
    const baseline = sample().mirrorListeners.active;
    for (let index = 0; index < 3; index++) {
      const observer = registry.connect(FIXTURE.session, "web", `count:${index}`);
      const off = observer.onAuthoritySnapshot(() => {});
      await observer.subscribe("pane.alpha", () => {});

      off();
      await observer.close();
      expect(sample().sessions[0]?.listeners.authority).toBe(1);

      expect(sample().mirrorListeners.active).toEqual(baseline);
    }
    // Keep an actual canonical owner and consumer alive into registry disposal.
    await first.subscribeReplica("pane.alpha", () => {});
    expect(sample().sessions[0]?.replicas["pane.alpha"]?.listeners).toEqual({
      canonical: 1,
      raw: 0,
      upstream: 1,
    });
    await registry.dispose();
    unsubscribe();
    await replica.close();
    await first.close();
    const disposed = sample();
    expect(disposed.sessions).toEqual([]);
    expect(disposed.listenerDisposal).toEqual({
      sessions: 1,
      owners: 1,
      failures: 0,
      canonical: 0,
      raw: 0,
      upstream: 0,
      authority: 0,
      consumerHandles: 0,
      deliveryConnections: 0,
      deliverySources: 0,
      pendingDeliverySources: 0,
      pendingSourceCloses: 0,
      pendingDeliveryClients: 0,
    });
    expect(disposed.mirrorListeners).toMatchObject({
      active: { pane: 0, layout: 0, layoutAuthority: 0 },
      retired: { channels: 1, failures: 0, pane: 0, layout: 0, layoutAuthority: 0 },
      pendingDisposals: 0,
      sessionExit: 0,
    });
    await registry.dispose();
    expect(sample().listenerDisposal).toEqual(disposed.listenerDisposal);
  });

  it("isolates a frozen or disconnected consumer from live ingestion", async () => {
    const { registry, sims } = rig();
    const slow = registry.connect(FIXTURE.session, "web:slow", "client:web:slow");
    const live = registry.connect(FIXTURE.session, "web:live", "client:web:live");
    const slowEvents: string[] = [];
    const liveEvents: string[] = [];
    const slowSubscription = await slow.subscribe("pane.alpha", (event) => {
      slowEvents.push(event.type);
    });
    await finishSeed(sims[0]!);
    await live.subscribe("pane.alpha", (event) => liveEvents.push(event.type));
    await finishSeed(sims[0]!);

    slowEvents.length = 0;
    liveEvents.length = 0;
    slowSubscription.freeze();
    sims[0]!.output("%1", "first");
    expect(slowEvents).toEqual(["flow"]);
    expect(liveEvents).toEqual(["delta"]);

    await slow.close();
    sims[0]!.output("%1", "second");
    expect(liveEvents).toEqual(["delta", "delta"]);
    expect(registry.activeControlChannelCount()).toBe(1);

    await live.close();
    await registry.dispose();
  });

  it("rebuilds one channel on demand after exit under the same generation owner", async () => {
    const { registry, sims } = rig();
    const tui = registry.connect(FIXTURE.session, "opentui", "client:tui");
    const closed: string[] = [];
    await tui.subscribe("pane.alpha", (event) => {
      if (event.type === "closed") closed.push(event.type);
    });

    sims[0]!.feedLines("%exit detached");
    expect(closed).toEqual(["closed"]);
    expect(registry.activeControlChannelCount()).toBe(0);

    const webOne = registry.connect(
      FIXTURE.session,
      "web:replacement:one",
      "client:web:replacement:one",
    );
    const webTwo = registry.connect(
      FIXTURE.session,
      "web:replacement:two",
      "client:web:replacement:two",
    );
    await Promise.all([
      webOne.subscribe("pane.alpha", () => {}),
      webTwo.subscribe("pane.beta", () => {}),
    ]);
    expect(sims).toHaveLength(2);
    expect(registry.activeControlChannelCount()).toBe(1);
    expect(webOne.generation).toBe(GENERATION_A);
    expect(webTwo.generation).toBe(GENERATION_A);
    await vi.waitFor(() => expect(sims[0]!.disposed).toBe(true));

    await Promise.all([tui.close(), webOne.close(), webTwo.close()]);
    await registry.dispose();
  });

  it("rebuilds deterministically for a new daemon generation without tmux process ownership", async () => {
    const first = rig(GENERATION_A);
    const firstClient = first.registry.connect(
      FIXTURE.session,
      "web:first-generation",
      "client:web:first-generation",
    );
    await firstClient.subscribe("pane.alpha", () => {});
    await first.registry.dispose();

    const second = new SessionRuntimeRegistry({ generation: GENERATION_B, mirror: first.mirror });
    const secondClient = second.connect(
      FIXTURE.session,
      "web:second-generation",
      "client:web:second-generation",
    );
    await secondClient.subscribe("pane.alpha", () => {});

    expect(first.sims).toHaveLength(2);
    expect(first.sims[0]!.disposed).toBe(true);
    expect(secondClient.generation).toBe(GENERATION_B);
    expect(second.activeControlChannelCount()).toBe(1);

    await second.dispose();
    expect(first.sims[1]!.disposed).toBe(true);
  });

  it("grants exactly one controller while every other connected client is a viewer", async () => {
    const { registry } = controllerRig();
    const tui = registry.connect("alpha-session", "opentui", "client:tui");
    const webOne = registry.connect("alpha-session", "web", "client:web:one");
    const webTwo = registry.connect("alpha-session", "web", "client:web:two");

    const lease = tui.acquireController();
    expect(tui.acquireController()).toEqual(lease);
    expect([tui.controllerRole(), webOne.controllerRole(), webTwo.controllerRole()]).toEqual([
      "controller",
      "viewer",
      "viewer",
    ]);
    expect(registry.activeControllerLeaseCount()).toBe(1);
    expect(registry.authoritySnapshot("alpha-session").owners).toEqual({
      input: "client:tui",
      focus: null,
      geometry: null,
    });
    expect(() => webOne.acquireController()).toThrowError(
      expect.objectContaining({ code: "controller-conflict" }),
    );
    await registry.dispose();
  });

  it("rejects viewer input and geometry before either tmux executor can run", async () => {
    const { registry, executed } = controllerRig();
    const controller = registry.connect("alpha-session", "web", "client:controller");
    const viewer = registry.connect("alpha-session", "web", "client:viewer");
    const lease = controller.acquireController();

    await expect(viewer.submitIntent(lease, OP_A, send())).rejects.toMatchObject({
      code: "stale-controller-lease",
    });
    await expect(viewer.submitIntent(lease, OP_B, resize())).rejects.toMatchObject({
      code: "stale-controller-lease",
    });
    expect(executed).toEqual([]);
    await registry.dispose();
  });

  it("hands controller authority over without creating another control connection", async () => {
    const { registry, sims } = controllerRig();
    const first = registry.connect("alpha-session", "opentui", "client:first");
    const second = registry.connect("alpha-session", "web", "client:second");
    await Promise.all([
      first.subscribe("pane.alpha", () => {}),
      second.subscribe("pane.beta", () => {}),
    ]);
    const firstLease = first.acquireController();
    const secondLease = first.handoffController(firstLease, second.clientId);
    expect(first.handoffController(firstLease, second.clientId)).toEqual(secondLease);

    expect(first.controllerRole()).toBe("viewer");
    expect(second.controllerRole()).toBe("controller");
    expect(registry.authoritySnapshot("alpha-session").owners.input).toBe("client:second");
    expect(secondLease.revision).toBeGreaterThan(firstLease.revision);
    expect(sims).toHaveLength(1);
    expect(registry.activeControlChannelCount()).toBe(1);
    await expect(first.submitIntent(firstLease, OP_A, resize())).rejects.toMatchObject({
      code: "stale-controller-lease",
    });
    await second.submitIntent(secondLease, OP_B, resize());
    second.releaseController(secondLease);
    expect(() => second.releaseController(secondLease)).not.toThrow();
    await registry.dispose();
  });

  it("retires v1 geometry on controller handoff before the target fits", async () => {
    const { registry, sims } = controllerRig();
    const first = registry.connect("alpha-session", "web", "client:first");
    const second = registry.connect("alpha-session", "opentui", "client:second");
    await first.subscribe("pane.alpha", () => {});
    const firstLease = first.acquireController();
    first.fitViewport(firstLease, 120, 40);

    const secondLease = first.handoffController(firstLease, second.clientId);
    expect(registry.authoritySnapshot("alpha-session").owners.geometry).toBeNull();
    second.fitViewport(secondLease, 132, 44);

    expect(registry.authoritySnapshot("alpha-session").owners).toEqual({
      input: "client:second",
      focus: null,
      geometry: "client:second",
    });
    expect(
      sims[0]!.written.filter(
        (command) =>
          command.startsWith("refresh-client -f") || command.startsWith("refresh-client -C"),
      ),
    ).toEqual([
      "refresh-client -f !ignore-size",
      "refresh-client -C 120x40",
      "refresh-client -f ignore-size",
      "refresh-client -f !ignore-size",
      "refresh-client -C 132x44",
    ]);
    expect(
      sims[0]!.written.filter(
        (command) => command === "refresh-client -B 'tmux-ide-native-clients::#{session_attached}'",
      ),
    ).toHaveLength(1);
    await registry.dispose();
  });

  it("retains window overrides until a fresh global fit and rejects the retired controller", async () => {
    const { registry, sims } = controllerRig();
    const first = registry.connect("alpha-session", "web", "client:first");
    const second = registry.connect("alpha-session", "opentui", "client:second");
    await first.subscribe("pane.alpha", () => {});
    const firstLease = first.acquireController();
    first.fitViewport(firstLease, 120, 40, "window.test.one");

    const secondLease = first.handoffController(firstLease, second.clientId);
    expect(registry.authoritySnapshot("alpha-session").owners.geometry).toBeNull();
    expect(() => first.fitViewport(firstLease, 121, 41, "window.test.one")).toThrow();
    second.fitViewport(secondLease, 132, 44);

    expect(registry.authoritySnapshot("alpha-session").owners).toEqual({
      input: "client:second",
      focus: null,
      geometry: "client:second",
    });
    expect(
      sims[0]!.written.filter(
        (command) =>
          command.startsWith("refresh-client -f") || command.startsWith("refresh-client -C"),
      ),
    ).toEqual([
      "refresh-client -f !ignore-size",
      "refresh-client -C @1:120x40",
      "refresh-client -f ignore-size",
      "refresh-client -f !ignore-size",
      "refresh-client -C @1:",
      "refresh-client -C 132x44",
    ]);
    expect(
      sims[0]!.written.filter(
        (command) => command === "refresh-client -B 'tmux-ide-native-clients::#{session_attached}'",
      ),
    ).toHaveLength(1);
    await registry.dispose();
  });

  it("fits with an exact geometry lease without creating or moving input authority", async () => {
    const { registry, sims } = controllerRig();
    const consumer = registry.connect("alpha-session", "web", "client:geometry-only");
    await consumer.subscribe("pane.alpha", () => {});
    consumer.updatePresence("foreground");
    const lease = consumer.acquireAuthority("geometry");
    expect(lease).not.toBeNull();
    consumer.fitViewportWithAuthority(lease!, 140, 46);
    expect(registry.authoritySnapshot("alpha-session").owners).toEqual({
      input: null,
      focus: null,
      geometry: "client:geometry-only",
    });
    expect(sims[0]!.written).toContain("refresh-client -C 140x46");

    consumer.releaseAuthority("geometry");
    expect(() => consumer.fitViewportWithAuthority(lease!, 141, 47)).toThrow(
      expect.objectContaining({ code: "stale-controller-lease" }),
    );
    await registry.dispose();
  });

  it("types native yield and same-client lease revision replacement as stale geometry", async () => {
    const { registry } = controllerRig();
    const consumer = registry.connect("alpha-session", "web", "client:geometry-fenced");
    await consumer.subscribe("pane.alpha", () => {});
    consumer.updatePresence("foreground");
    const original = consumer.acquireAuthority("geometry")!;
    consumer.releaseAuthority("geometry");
    const replacement = consumer.acquireAuthority("geometry")!;
    expect(replacement.revision).not.toBe(original.revision);
    expect(() => consumer.fitViewportWithAuthority(original, 141, 47)).toThrow(
      expect.objectContaining({ code: "stale-controller-lease" }),
    );
    registry.noteNativeGeometryActivity("alpha-session");
    expect(() => consumer.fitViewportWithAuthority(replacement, 140, 46)).toThrow(
      expect.objectContaining({ code: "stale-controller-lease" }),
    );
    await registry.dispose();
  });

  it("refuses an old handoff replay after controller authority advances again", async () => {
    const { registry } = controllerRig();
    const first = registry.connect("alpha-session", "opentui", "client:first");
    const second = registry.connect("alpha-session", "web", "client:second");
    const firstLease = first.acquireController();
    const secondLease = first.handoffController(firstLease, second.clientId);
    const current = second.handoffController(secondLease, first.clientId);

    expect(first.controllerRole()).toBe("controller");
    expect(current.revision).toBeGreaterThan(secondLease.revision);
    expect(() => first.handoffController(firstLease, second.clientId)).toThrowError(
      expect.objectContaining({ code: "stale-controller-lease" }),
    );
    await registry.dispose();
  });

  it("refuses an old handoff replay after its target disconnects", async () => {
    const { registry } = controllerRig();
    const first = registry.connect("alpha-session", "opentui", "client:first");
    const second = registry.connect("alpha-session", "web", "client:second");
    const firstLease = first.acquireController();
    first.handoffController(firstLease, second.clientId);
    await second.close();

    expect(registry.activeControllerLeaseCount()).toBe(0);
    expect(() => first.handoffController(firstLease, second.clientId)).toThrowError(
      expect.objectContaining({ code: "stale-controller-lease" }),
    );
    await registry.dispose();
  });

  it("advances authority on disconnect and refuses stale tokens after reconnect", async () => {
    const { registry } = controllerRig();
    const first = registry.connect("alpha-session", "web", "client:stable");
    const stale = first.acquireController();
    await first.close();
    expect(registry.activeControllerLeaseCount()).toBe(0);

    const reconnected = registry.connect("alpha-session", "web", "client:stable");
    const current = reconnected.acquireController();
    expect(current.revision).toBeGreaterThan(stale.revision);
    expect(current.token).not.toBe(stale.token);
    await expect(reconnected.submitIntent(stale, OP_A, resize())).rejects.toMatchObject({
      code: "stale-controller-lease",
    });
    await registry.dispose();
  });

  it("keeps controller leases independent between sessions", async () => {
    const { registry } = controllerRig();
    const alpha = registry.connect("alpha-session", "web", "client:shared");
    const beta = registry.connect("beta-session", "web", "client:shared");
    const alphaLease = alpha.acquireController();
    const betaLease = beta.acquireController();

    expect(registry.activeControllerLeaseCount()).toBe(2);
    expect(alphaLease.session).toBe("alpha-session");
    expect(betaLease.session).toBe("beta-session");
    await expect(alpha.submitIntent(alphaLease, OP_A, resize("beta"))).rejects.toMatchObject({
      code: "intent-session-mismatch",
    });
    await registry.dispose();
  });

  it("decides controller authority synchronously while a viewer stream is frozen", async () => {
    const { registry, sims } = controllerRig();
    const slow = registry.connect("alpha-session", "web", "client:slow");
    const controller = registry.connect("alpha-session", "opentui", "client:controller");
    const subscription = await slow.subscribe("pane.alpha", () => {});
    await finishSeed(sims[0]!);
    subscription.freeze();

    const lease = controller.acquireController();
    expect(lease.clientId).toBe("client:controller");
    expect(controller.controllerRole()).toBe("controller");
    await registry.dispose();
  });

  it("clears leases on registry disposal without acquiring tmux process ownership", async () => {
    const { registry, sims } = controllerRig();
    const controller = registry.connect("alpha-session", "web", "client:controller");
    controller.acquireController();
    expect(registry.activeControllerLeaseCount()).toBe(1);
    expect(sims).toHaveLength(0);

    await registry.dispose();
    expect(registry.activeControllerLeaseCount()).toBe(0);
    expect(sims).toHaveLength(0);
  });
});

describe("parking through the real owner and channel (perf F2)", () => {
  function parkRegistry(observability?: ReturnType<typeof createSessionRuntimeObservability>) {
    const sims: SimulatedChannel[] = [];
    const parks: Array<{ task: () => void; cancelled: boolean }> = [];
    const scheduler: SessionRuntimeScheduler = {
      ...SYSTEM_SESSION_RUNTIME_SCHEDULER,
      timer: (task, delayMs) => {
        if (delayMs !== PARK_AFTER_MS) return SYSTEM_SESSION_RUNTIME_SCHEDULER.timer(task, delayMs);
        const timer = { task, cancelled: false };
        parks.push(timer);
        return { cancel: () => (timer.cancelled = true) };
      },
    };
    const registry = new SessionRuntimeRegistry({
      generation: GENERATION_A,
      scheduler,
      ...(observability ? { observability } : {}),
      mirror: {
        createIo: (_session, handlers) => {
          const sim = new OwnedSnapshotChannel(
            handlers,
            (command) => {
              const reply = fixtureAutoReply(fixtureState())(command);
              if (reply) return reply;
              // Stock capture path, as `rig(…, true)` does.
              if (command.includes("capture-pane") && command.includes("-R -S"))
                return ["command capture-pane: unknown flag -V"];
              if (command.includes("capture-pane")) return ["seed"];
              if (command.startsWith("display-message")) return ["0 0 100 50"];
              return [];
            },
            () => ["seed"],
            () => "0 0 100 50",
          );
          const reply = sim.reply.bind(sim);
          sim.reply = (lines, ok = true) =>
            reply(lines, lines[0] === "command capture-pane: unknown flag -V" ? false : ok);
          sims.push(sim);
          return sim;
        },
        generatePaneId: () => "pane.mirror.generated",
        controlModeOwnershipRegistry: new ControlModeOwnershipRegistry(),
      },
    });
    const fire = () => {
      for (const timer of parks.splice(0)) if (!timer.cancelled) timer.task();
    };
    return { registry, sims, fire };
  }
  const pauses = (sim: SimulatedChannel) =>
    // A parked pane alone: the channel's start pauses all its panes in one command.
    sim.written.filter((line) => line === "refresh-client -A '%1:pause'").length;
  const text = (updates: CanonicalTerminalReplicaUpdate[]) => {
    type State = Parameters<typeof applyTerminalReplicaUpdate>[0];
    let state: State = null;
    for (const update of updates) {
      const result = applyTerminalReplicaUpdate(
        update.type === "terminal.seed" ? null : state,
        update,
      );
      if (result.state) state = result.state;
    }
    const snapshot = state?.snapshot;
    return snapshot
      ? [...snapshot.history, ...snapshot.grid]
          .map((row) => row.cells.map((cell) => cell.grapheme || " ").join(""))
          .join("\n")
      : "";
  };

  it("each terminal-mirror-flow span names why its recovery captures the pane (#990)", async () => {
    const observability = createSessionRuntimeObservability();
    const { registry, fire } = parkRegistry(observability);
    const flows = () =>
      observability
        .snapshot()
        .spans.filter((span) => span.operation.startsWith("terminal-mirror-flow-"))
        .map((span) => [span.operation, span.terminalDelivery?.mirrorReseedReason]);
    try {
      const consumer = registry.connect(FIXTURE.session, "web", "reason-client");
      const first = await consumer.subscribeReplica("pane.alpha", () => {});
      await vi.waitFor(() =>
        expect(flows()).toContainEqual(["terminal-mirror-flow-converged", "open"]),
      );
      await first.close();
      fire();
      await consumer.subscribeReplica("pane.alpha", () => {});
      await vi.waitFor(() =>
        expect(flows()).toContainEqual(["terminal-mirror-flow-converged", "resume"]),
      );
      expect(flows().every(([, reason]) => reason === "open" || reason === "resume")).toBe(true);
    } finally {
      await registry.dispose();
    }
  });

  it.each(["frozen, no %pause seen yet", "paused"] as const)(
    "a client arriving while %s gets the retained frame, then one reseed, and no second freeze",
    async (moment) => {
      const { registry, sims, fire } = parkRegistry();
      try {
        const consumer = registry.connect(FIXTURE.session, "web", "park-client");
        const before: CanonicalTerminalReplicaUpdate[] = [];
        const first = await consumer.subscribeReplica("pane.alpha", (u) => before.push(u));
        await vi.waitFor(() => expect(before.length).toBeGreaterThan(0));
        const sim = sims[0]!;
        sim.output("%1", "BEFORE");
        await vi.waitFor(() => expect(text(before)).toContain("BEFORE"));
        const retained = before.filter((u) => u.type === "terminal.seed").at(-1)!;
        const retainedRevision = before.at(-1)!.revision;
        await first.close();
        fire();
        expect(pauses(sim)).toBe(1);
        if (moment === "paused") sim.feedLines("%pause %1");
        const back: CanonicalTerminalReplicaUpdate[] = [];
        await consumer.subscribeReplica("pane.alpha", (u) => back.push(u));
        // The retained frame first, at its own revision.
        expect(back[0]).toMatchObject({ type: "terminal.seed", revision: retainedRevision });
        void retained;
        // Then exactly one reseed from the requested-pause recovery.
        await vi.waitFor(() =>
          expect(back.filter((u) => u.type === "terminal.seed")).toHaveLength(2),
        );
        expect(pauses(sim)).toBe(1);
        // The recovery resumed the pane: output after the return arrives once,
        // on top of the reseed.
        sim.output("%1", "AFTER");
        await vi.waitFor(() => expect(text(back)).toContain("AFTER"));
        expect(text(back).split("AFTER").length - 1).toBe(1);
        expect(back.filter((u) => u.type === "terminal.seed")).toHaveLength(2);
      } finally {
        await registry.dispose();
      }
    },
  );

  it.each([
    { offer: [1, 126], parks: 1, label: "a 126 client: no delivery bytes, and the owner parks" },
    { offer: [1], parks: 0, label: "today's client: the source stays, no park" },
  ])("a hidden chatty pane, $label (#975)", async ({ offer, parks }) => {
    const { registry, sims, fire } = parkRegistry();
    try {
      const consumer = registry.connect(FIXTURE.session, "web", "park-client");
      const messages: TerminalDeliveryServerMessage[] = [];
      const terminalOffer: TerminalDeliveryOffer = {
        protocolVersions: offer,
        encodings: ["semantic-v1"],
        richPlacements: false,
      };
      const delivery = await consumer.openTerminalDelivery(
        "stream",
        "request",
        "pane.alpha",
        terminalOffer,
        (message) => {
          messages.push(message);
        },
        undefined,
        // The pane stream sets this for a stream with a many-pane selection.
        { manyPane: offer.includes(126) },
      );
      await vi.waitFor(() =>
        expect(messages.some((message) => message.type === "terminal.delivery")).toBe(true),
      );
      // The seed's chunks follow its envelope.
      await new Promise((resolve) => setTimeout(resolve, 50));
      const sim = sims[0]!;
      delivery.setVisibility("hidden");
      const sent = messages.length;
      for (let line = 0; line < 50; line++) sim.output("%1", `chatty line ${line}\r\n`);
      await new Promise((resolve) => setTimeout(resolve, 50));
      fire();
      expect(pauses(sim)).toBe(parks);
      expect(messages.slice(sent)).toEqual([]);
      await delivery.close();
    } finally {
      await registry.dispose();
    }
  });

  it("a 126 status pane gets no seed until it is made visible, then exactly one seed (#975)", async () => {
    const { registry, sims } = parkRegistry();
    try {
      const consumer = registry.connect(FIXTURE.session, "web", "park-client");
      const messages: TerminalDeliveryServerMessage[] = [];
      const seeds = () =>
        messages.filter(
          (message) => message.type === "terminal.delivery" && message.frame === "seed",
        ).length;
      const delivery = await consumer.openTerminalDelivery(
        "stream",
        "request",
        "pane.alpha",
        { protocolVersions: [1, 126], encodings: ["semantic-v1"], richPlacements: false },
        (message) => {
          messages.push(message);
        },
        undefined,
        { manyPane: true, initialVisibility: "hidden" },
      );
      await new Promise((resolve) => setTimeout(resolve, 50));
      // A status pane: negotiated, never seeded.
      expect(delivery.negotiation.accepted).toBe(true);
      expect(seeds()).toBe(0);
      delivery.setVisibility("visible");
      await vi.waitFor(() => expect(seeds()).toBe(1));
      sims[0]!.output("%1", "after it is shown\r\n");
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(seeds()).toBe(1);
      expect(messages.filter((message) => message.type === "terminal.delivery.fault")).toEqual([]);
      await delivery.close();
    } finally {
      await registry.dispose();
    }
  });

  it("a consumer's reopened 126 delivery resumes from its cursor and says resumed (#978)", async () => {
    const { registry } = parkRegistry();
    try {
      const consumer = registry.connect(FIXTURE.session, "web", "park-client");
      const offer: TerminalDeliveryOffer = {
        protocolVersions: [1, 126],
        encodings: ["semantic-v1"],
        richPlacements: false,
      };
      const open = (messages: TerminalDeliveryServerMessage[], resume?: object) =>
        consumer.openTerminalDelivery(
          "stream",
          "request",
          "pane.alpha",
          offer,
          (message) => {
            messages.push(message);
          },
          undefined,
          { manyPane: true, ...(resume ? { resume } : {}) },
        );
      const before: TerminalDeliveryServerMessage[] = [];
      const first = await open(before);
      await vi.waitFor(() =>
        expect(before.some((message) => message.type === "terminal.delivery")).toBe(true),
      );
      // The seed's chunks follow its envelope.
      await new Promise((resolve) => setTimeout(resolve, 50));
      const seed = before.find((message) => message.type === "terminal.delivery")!;
      if (seed.type !== "terminal.delivery") throw new Error("expected a delivery");
      first.ack({
        type: "terminal.delivery.ack",
        workspaceName: seed.workspaceName,
        semanticPaneId: seed.semanticPaneId,
        generation: seed.generation,
        incarnation: seed.incarnation,
        deliveryNonce: seed.deliveryNonce,
        transactionId: seed.transactionId,
        canonicalRevision: seed.canonicalRevision,
        canonicalStateHash: seed.canonicalStateHash,
        representationHash: seed.representationHash,
      });
      await first.close();
      const after: TerminalDeliveryServerMessage[] = [];
      const second = await open(after, {
        deliveryNonce: seed.deliveryNonce,
        incarnation: seed.incarnation,
        revision: seed.canonicalRevision,
        hash: seed.canonicalStateHash,
      });
      expect(second.resumed).toEqual({
        revision: seed.canonicalRevision,
        hash: seed.canonicalStateHash,
      });
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(
        after.filter((message) => message.type === "terminal.delivery" && message.frame === "seed"),
      ).toEqual([]);
      await second.close();
    } finally {
      await registry.dispose();
    }
  });

  it("an owner created by input with no listener parks (#849)", async () => {
    const { registry, sims, fire } = parkRegistry();
    try {
      const consumer = registry.connect(FIXTURE.session, "web", "park-client");
      // Another pane's viewer keeps the session's channel open.
      const alpha: CanonicalTerminalReplicaUpdate[] = [];
      await consumer.subscribeReplica("pane.alpha", (u) => alpha.push(u));
      await vi.waitFor(() => expect(alpha.length).toBeGreaterThan(0));
      const sim = sims[0]!;
      const lease = consumer.acquireController();
      // An unfenced key creates pane.beta's owner; nobody ever subscribes to it.
      consumer.sendInput(lease, "pane.beta", { kind: "text", data: "a" });
      await new Promise((resolve) => setTimeout(resolve, 50));
      fire();
      expect(
        sim.written.filter((line) => line.includes("refresh-client -A '%2:pause'")),
      ).toHaveLength(1);
      expect(pauses(sim)).toBe(0);
    } finally {
      await registry.dispose();
    }
  });

  it("a runtime retired while a pane is parked leaves no park behind", async () => {
    // What a retired tmux server owner does to its session runtimes (#840).
    const { registry, sims, fire } = parkRegistry();
    const consumer = registry.connect(FIXTURE.session, "web", "park-client");
    const before: CanonicalTerminalReplicaUpdate[] = [];
    const first = await consumer.subscribeReplica("pane.alpha", (u) => before.push(u));
    await vi.waitFor(() => expect(before.length).toBeGreaterThan(0));
    const sim = sims[0]!;
    await first.close();
    fire();
    expect(pauses(sim)).toBe(1);
    await registry.dispose();
    const written = sim.written.length;
    fire();
    await new Promise((resolve) => setTimeout(resolve, 50));
    // No thaw, recovery or second pause is sent for a pane whose runtime is gone,
    // and the retired runtime serves no retained frame.
    expect(sim.written.length).toBe(written);
    const late: CanonicalTerminalReplicaUpdate[] = [];
    await expect(consumer.subscribeReplica("pane.alpha", (u) => late.push(u))).rejects.toThrow();
    expect(late).toEqual([]);
  });
});
