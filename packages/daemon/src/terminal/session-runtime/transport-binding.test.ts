import { testSessionKeys } from "../../../test-support/session-key.ts";
import { testInteractionContext } from "../../../test-support/interaction-evidence.ts";
import { describe, expect, it, vi } from "vitest";
import type { CausalCellProbeV1 } from "@tmux-ide/contracts";
import type { SessionRuntimeConsumer } from "./registry.ts";
import { SessionRuntimeControllerLeaseError, SessionRuntimeRegistry } from "./registry.ts";
import { SessionRuntimeTransportBinder } from "./transport-binding.ts";

const GENERATION = "11111111-1111-4111-8111-111111111111";
const OFFER = {
  protocolVersions: [1],
  encodings: ["semantic-v1" as const],
  richPlacements: false,
};
const LEASE = {
  generation: GENERATION,
  session: "alpha",
  clientId: "electron:renderer-a",
  token: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
  revision: 1,
} as const;
const OP_A = "00000000-0000-4000-8000-000000000011";
const OP_B = "00000000-0000-4000-8000-000000000012";
const OP_C = "00000000-0000-4000-8000-000000000013";
const GEOMETRY_LEASE = {
  generation: GENERATION,
  session: "alpha",
  clientId: "electron:renderer-a",
  authority: "geometry",
  token: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
  revision: 2,
} as const;

function sendIntent() {
  return {
    verb: "workspace.pane.send" as const,
    workspaceName: "alpha",
    semanticPaneId: "pane.tests",
    text: "run tests",
    submit: true,
    origin: "gui" as const,
  };
}

function sendResult(operationId: string, intent: ReturnType<typeof sendIntent>) {
  return {
    operationId,
    daemonInstanceId: GENERATION,
    workspaceName: intent.workspaceName,
    verb: intent.verb,
    outcome: "applied" as const,
    sourceSemanticPaneId: null,
    semanticPaneId: intent.semanticPaneId,
    origin: intent.origin,
    characterCount: 9,
    byteCount: 9,
    submitted: intent.submit,
  };
}

describe("SessionRuntimeTransportBinder", () => {
  describe("giving back a controller the session took away (#1170)", () => {
    const setup = (failure: Error) => {
      const consumer = {
        generation: GENERATION,
        session: "alpha",
        surface: "pane-stream",
        clientId: "electron:renderer-a",
        acquireController: vi.fn(() => LEASE),
        controllerSnapshot: vi.fn(() => ({ controllerClientId: null, revision: 0 })),
        acquireAuthority: vi.fn(() => null),
        releaseAuthority: vi.fn(),
        authoritySnapshot: vi.fn(() => ({ revision: 3 })),
        releaseController: vi.fn(() => {
          throw failure;
        }),
        close: vi.fn(async () => undefined),
      };
      const binding = new SessionRuntimeTransportBinder({
        generation: GENERATION,
        connect: vi.fn(() => consumer as unknown as SessionRuntimeConsumer),
        createExecutionHandle: vi.fn(),
        bindExecutionSource: vi.fn(),
        assertExecutionHandle: vi.fn(),
        submitAuthenticatedIntent: vi.fn(),
      }).bind({
        transport: "pane-stream",
        transportLeaseId: "00000000-0000-4000-8000-000000000081",
        session: "alpha",
        hostClientId: "electron:renderer-a",
        allowedSourcePaneIds: ["pane.a"],
        interactive: true,
        explicitAuthority: true,
      });
      binding.requestAuthority("input");
      return { consumer, binding };
    };
    const stale = new SessionRuntimeControllerLeaseError("stale-controller-lease", "gone");

    it("counts as given back, also when the transport closes", async () => {
      const released = setup(stale);
      expect(released.binding.releaseAuthority("input")).toEqual({ revision: 3 });
      expect(released.consumer.releaseController).toHaveBeenCalledExactlyOnceWith(LEASE);
      expect(released.consumer.releaseAuthority).toHaveBeenCalledWith("input");
      await released.binding.close();
      expect(released.consumer.releaseController).toHaveBeenCalledTimes(1);

      const closed = setup(stale);
      await closed.binding.close();
      expect(closed.consumer.releaseController).toHaveBeenCalledExactlyOnceWith(LEASE);
      expect(closed.consumer.close).toHaveBeenCalledTimes(1);
    });

    it("still reports any other failure, and closes the client all the same", async () => {
      const { binding, consumer } = setup(new Error("closed"));
      await expect(binding.close()).rejects.toThrow("closed");
      expect(consumer.close).toHaveBeenCalledTimes(1);
    });
  });

  it("fits with exact geometry authority before input and promotes only the requesting same-host transport", async () => {
    const consumer = {
      generation: GENERATION,
      session: "alpha",
      surface: "pane-stream",
      clientId: "electron:renderer-a",
      acquireAuthority: vi.fn(() => GEOMETRY_LEASE),
      releaseAuthority: vi.fn(),
      authoritySnapshot: vi.fn(() => ({
        generation: GENERATION,
        session: "alpha",
        revision: 1,
        owners: { input: null, focus: null, geometry: "electron:renderer-a" },
        clients: [],
      })),
      acquireController: vi.fn(),
      fitViewport: vi.fn(),
      fitViewportWithAuthority: vi.fn(),
      close: vi.fn(async () => undefined),
    } as unknown as SessionRuntimeConsumer;
    const registry = {
      generation: GENERATION,
      connect: vi.fn(() => consumer),
      createExecutionHandle: vi.fn(),
      bindExecutionSource: vi.fn(),
      assertExecutionHandle: vi.fn(),
      submitAuthenticatedIntent: vi.fn(),
    };
    const binder = new SessionRuntimeTransportBinder(registry);
    const first = binder.bind({
      transport: "pane-stream",
      transportLeaseId: "00000000-0000-4000-8000-000000000081",
      session: "alpha",
      hostClientId: "electron:renderer-a",
      allowedSourcePaneIds: ["pane.a"],
      interactive: true,
      ownsGeometry: true,
      explicitAuthority: true,
    });
    const replacement = binder.bind({
      transport: "pane-stream",
      transportLeaseId: "00000000-0000-4000-8000-000000000082",
      session: "alpha",
      hostClientId: "electron:renderer-a",
      allowedSourcePaneIds: ["pane.a"],
      interactive: true,
      ownsGeometry: true,
      explicitAuthority: true,
    });

    expect(first.requestAuthority("geometry")).toEqual(GEOMETRY_LEASE);
    first.fitViewport(GEOMETRY_LEASE, 100, 30);
    expect(consumer.fitViewportWithAuthority).toHaveBeenLastCalledWith(GEOMETRY_LEASE, 100, 30);
    expect(consumer.acquireController).not.toHaveBeenCalled();
    expect(replacement.requestAuthority("geometry")).toEqual(GEOMETRY_LEASE);
    expect(() => first.fitViewport(GEOMETRY_LEASE, 101, 31, "window.one")).toThrowError(
      expect.objectContaining({ code: "invalid-client-capability" }),
    );
    replacement.fitViewport(GEOMETRY_LEASE, 102, 32, "window.one");
    expect(consumer.fitViewportWithAuthority).toHaveBeenLastCalledWith(
      GEOMETRY_LEASE,
      102,
      32,
      "window.one",
    );
    await first.close();
    expect(consumer.releaseAuthority).not.toHaveBeenCalled();
    replacement.fitViewport(GEOMETRY_LEASE, 103, 33);
    await replacement.close();
    expect(consumer.releaseAuthority).toHaveBeenCalledExactlyOnceWith("geometry");
  });

  it("restores a prior same-host geometry requester when the current transport revokes", async () => {
    const consumer = {
      generation: GENERATION,
      session: "alpha",
      surface: "pane-stream",
      clientId: "electron:renderer-a",
      acquireAuthority: vi.fn(() => GEOMETRY_LEASE),
      releaseAuthority: vi.fn(),
      authoritySnapshot: vi.fn(() => ({
        generation: GENERATION,
        session: "alpha",
        revision: 2,
        owners: { input: null, focus: null, geometry: "electron:renderer-a" },
        clients: [],
      })),
      acquireController: vi.fn(),
      fitViewportWithAuthority: vi.fn(),
      close: vi.fn(async () => undefined),
    } as unknown as SessionRuntimeConsumer;
    const binder = new SessionRuntimeTransportBinder({
      generation: GENERATION,
      connect: vi.fn(() => consumer),
    } as unknown as SessionRuntimeRegistry);
    const bind = (transportLeaseId: string) =>
      binder.bind({
        transport: "pane-stream",
        transportLeaseId,
        session: "alpha",
        hostClientId: "electron:renderer-a",
        allowedSourcePaneIds: ["pane.a"],
        interactive: true,
        ownsGeometry: true,
        explicitAuthority: true,
      });
    const first = bind("00000000-0000-4000-8000-000000000091");
    const second = bind("00000000-0000-4000-8000-000000000092");
    first.requestAuthority("geometry");
    second.requestAuthority("geometry");
    second.releaseAuthority("geometry");
    expect(() => second.fitViewport(GEOMETRY_LEASE, 119, 39)).toThrowError(
      expect.objectContaining({ code: "invalid-client-capability" }),
    );
    first.fitViewport(GEOMETRY_LEASE, 120, 40);
    expect(consumer.fitViewportWithAuthority).toHaveBeenCalledWith(GEOMETRY_LEASE, 120, 40);
    expect(consumer.releaseAuthority).not.toHaveBeenCalled();
    await second.close();
    await first.close();
    expect(consumer.releaseAuthority).toHaveBeenCalledExactlyOnceWith("geometry");
  });
  it("attributes an authenticated OpenTUI host principal to the opentui surface", async () => {
    const registry = new SessionRuntimeRegistry({
      generation: GENERATION,
      createControllerToken: () => "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    });
    const binding = new SessionRuntimeTransportBinder(registry).bind({
      transport: "pane-stream",
      transportLeaseId: "00000000-0000-4000-8000-000000000070",
      session: "alpha",
      hostClientId: "opentui:42",
      allowedSourcePaneIds: ["pane.a"],
      interactive: true,
      explicitAuthority: true,
    });
    expect(binding.authoritySnapshot().clients).toContainEqual(
      expect.objectContaining({ clientId: "opentui:42", surface: "opentui" }),
    );
    await binding.close();
    await registry.dispose();
  });

  it.each([
    "web:12345678-1234-4123-8123-123456789abc",
    "dev-web:12345678-1234-4123-8123-123456789abc",
  ])("attributes server-minted Web principal %s on both transports", async (hostClientId) => {
    const registry = new SessionRuntimeRegistry({
      generation: GENERATION,
      createControllerToken: () => "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    });
    const binder = new SessionRuntimeTransportBinder(registry);
    const attachment = binder.bind({
      transport: "terminal-attachment",
      transportLeaseId: "00000000-0000-4000-8000-000000000073",
      session: "alpha",
      hostClientId,
      allowedSourcePaneIds: ["pane.a"],
      interactive: true,
      explicitAuthority: true,
    });
    const paneStream = binder.bind({
      transport: "pane-stream",
      transportLeaseId: "00000000-0000-4000-8000-000000000075",
      session: "alpha",
      hostClientId,
      allowedSourcePaneIds: ["pane.a"],
      interactive: true,
      explicitAuthority: true,
    });
    expect(paneStream.authoritySnapshot().clients).toContainEqual(
      expect.objectContaining({
        clientId: hostClientId,
        surface: "web",
      }),
    );
    await Promise.all([paneStream.close(), attachment.close()]);
    await registry.dispose();
  });

  it.each([
    "12345678-1234-4123-8123-123456789abc",
    "dev-web:not-a-minted-uuid",
    "dev-web:12345678-1234-1123-8123-123456789abc",
    "dev-web:12345678-1234-4123-7123-123456789abc",
    "dev-web:12345678-1234-4123-8123-123456789ABC",
    "dev-web-direct:12345678-1234-4123-8123-123456789abc",
  ])("does not infer Web authority from untrusted principal %s", async (hostClientId) => {
    const registry = new SessionRuntimeRegistry({
      generation: GENERATION,
      createControllerToken: () => "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    });
    const binding = new SessionRuntimeTransportBinder(registry).bind({
      transport: "pane-stream",
      transportLeaseId: "00000000-0000-4000-8000-000000000074",
      session: "alpha",
      hostClientId,
      allowedSourcePaneIds: ["pane.a"],
      interactive: true,
      explicitAuthority: true,
    });
    expect(binding.authoritySnapshot().clients).toContainEqual(
      expect.objectContaining({ clientId: hostClientId, surface: "unknown" }),
    );
    await binding.close();
    await registry.dispose();
  });

  it("keeps a same-host pane authorized when its sibling pane stream closes", async () => {
    const registry = new SessionRuntimeRegistry({
      generation: GENERATION,
      createControllerToken: () => "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    });
    const binder = new SessionRuntimeTransportBinder(registry);
    const paneA = binder.bind({
      transport: "pane-stream",
      transportLeaseId: "00000000-0000-4000-8000-000000000071",
      session: "alpha",
      hostClientId: "web:document-a",
      allowedSourcePaneIds: ["pane.a"],
      interactive: true,
      ownsGeometry: true,
      explicitAuthority: true,
    });
    const paneB = binder.bind({
      transport: "pane-stream",
      transportLeaseId: "00000000-0000-4000-8000-000000000072",
      session: "alpha",
      hostClientId: "web:document-a",
      allowedSourcePaneIds: ["pane.b"],
      interactive: true,
      ownsGeometry: true,
      explicitAuthority: true,
    });

    expect(paneB.requestAuthority("input")?.clientId).toBe("web:document-a");
    expect(paneB.requestAuthority("geometry")?.clientId).toBe("web:document-a");
    await paneA.close();

    expect(paneB.authoritySnapshot().owners).toMatchObject({
      input: "web:document-a",
      geometry: "web:document-a",
    });
    paneB.assertController("pane.b");
    expect(paneB.requestAuthority("geometry")?.clientId).toBe("web:document-a");
    await paneB.close();
    await registry.dispose();
  });

  it("lets explicit multi-client authority hand off independently without admission conflicts", async () => {
    const tokens = [
      "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
      "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
    ];
    const registry = new SessionRuntimeRegistry({
      generation: GENERATION,
      createControllerToken: () => tokens.shift()!,
    });
    const binder = new SessionRuntimeTransportBinder(registry);
    const first = binder.bind({
      transport: "pane-stream",
      transportLeaseId: "00000000-0000-4000-8000-000000000081",
      session: "alpha",
      hostClientId: "web:first",
      allowedSourcePaneIds: ["pane.editor"],
      interactive: true,
      ownsGeometry: true,
      explicitAuthority: true,
    });
    const second = binder.bind({
      transport: "pane-stream",
      transportLeaseId: "00000000-0000-4000-8000-000000000082",
      session: "alpha",
      hostClientId: "opentui:second",
      allowedSourcePaneIds: ["pane.editor"],
      interactive: true,
      ownsGeometry: true,
      explicitAuthority: true,
    });
    const publishedOwners: Array<string | null> = [];
    const stopSnapshots = first.onAuthoritySnapshot((snapshot) => {
      publishedOwners.push(snapshot.owners.input);
      if (snapshot.owners.input === "web:first") first.assertController("pane.editor");
      if (snapshot.owners.input === "opentui:second") second.assertController("pane.editor");
    });

    second.updatePresence("foreground");
    expect(second.requestAuthority("input")?.clientId).toBe("opentui:second");
    first.updatePresence("foreground");
    expect(first.requestAuthority("input")?.clientId).toBe("web:first");
    expect(first.requestAuthority("geometry")?.clientId).toBe("web:first");

    // Both clients retain claims, but ambient presence/activity is not allowed
    // to move executable input authority behind the controller seam's back.
    second.updatePresence("background");
    second.updatePresence("foreground");
    second.noteActivity("input");
    expect(first.authoritySnapshot().owners.input).toBe("web:first");
    first.assertController("pane.editor");

    // An explicit acquire performs the controller handoff before publishing
    // B as owner; from this point A's old execution proof is stale.
    expect(second.requestAuthority("input")?.clientId).toBe("opentui:second");
    expect(second.authoritySnapshot().owners).toMatchObject({ input: "opentui:second" });
    expect(() => first.assertController("pane.editor")).toThrowError(
      expect.objectContaining({ code: "stale-controller-lease" }),
    );
    second.assertController("pane.editor");

    await second.close();
    expect(first.requestAuthority("input")?.clientId).toBe("web:first");
    first.assertController("pane.editor");
    expect(publishedOwners).toContain("web:first");
    expect(publishedOwners).toContain("opentui:second");
    stopSnapshots();
    await first.close();
    await registry.dispose();
  });

  it("replays and publishes one current authority topology to every late explicit binding", async () => {
    const tokens = [
      "10000000-0000-4000-8000-000000000001",
      "10000000-0000-4000-8000-000000000002",
      "10000000-0000-4000-8000-000000000003",
      "10000000-0000-4000-8000-000000000004",
    ];
    const registry = new SessionRuntimeRegistry({
      generation: GENERATION,
      createControllerToken: () => tokens.shift()!,
    });
    const binder = new SessionRuntimeTransportBinder(registry);
    const bind = (clientId: string, lease: string) =>
      binder.bind({
        transport: "pane-stream",
        transportLeaseId: lease,
        session: "alpha",
        hostClientId: clientId,
        allowedSourcePaneIds: ["pane.editor"],
        interactive: true,
        ownsGeometry: true,
        explicitAuthority: true,
      });
    const webA = bind("web:a", "20000000-0000-4000-8000-000000000001");
    const snapshotsA: ReturnType<typeof webA.authoritySnapshot>[] = [];
    webA.onAuthoritySnapshot((snapshot) => snapshotsA.push(snapshot));
    expect(snapshotsA).toHaveLength(1);
    webA.updatePresence("foreground");
    expect(webA.requestAuthority("focus")?.clientId).toBe("web:a");

    const webB = bind("web:b", "20000000-0000-4000-8000-000000000002");
    const snapshotsB: ReturnType<typeof webB.authoritySnapshot>[] = [];
    webB.onAuthoritySnapshot((snapshot) => snapshotsB.push(snapshot));
    expect(
      snapshotsB
        .at(-1)
        ?.clients.map(({ clientId }) => clientId)
        .sort(),
    ).toEqual(["web:a", "web:b"]);
    webB.updatePresence("foreground");
    expect(webB.requestAuthority("geometry")?.clientId).toBe("web:b");

    const tui = bind("opentui:tui", "20000000-0000-4000-8000-000000000003");
    const snapshotsTui: ReturnType<typeof tui.authoritySnapshot>[] = [];
    tui.onAuthoritySnapshot((snapshot) => snapshotsTui.push(snapshot));
    expect(snapshotsTui.at(-1)?.clients).toHaveLength(3);
    tui.updatePresence("foreground");
    expect(tui.requestAuthority("input")?.clientId).toBe("opentui:tui");
    expect(tui.requestAuthority("focus")?.clientId).toBe("opentui:tui");
    webB.noteActivity("geometry");

    const current = registry.authoritySnapshot("alpha");
    expect(current.owners).toEqual({
      input: "opentui:tui",
      focus: "opentui:tui",
      geometry: "web:b",
    });
    for (const snapshots of [snapshotsA, snapshotsB, snapshotsTui]) {
      expect(snapshots.at(-1)).toEqual(current);
      expect(snapshots.at(-1)?.revision).toBe(current.revision);
      expect(snapshots.at(-1)?.clients).toHaveLength(3);
      expect(
        snapshots.every(
          (snapshot, index) => index === 0 || snapshot.revision > snapshots[index - 1]!.revision,
        ),
      ).toBe(true);
    }

    await tui.close();
    await webB.close();
    await webA.close();
    await registry.dispose();
  });

  it("a read-only stream takes no focus, no size and nothing its client holds elsewhere", async () => {
    const registry = new SessionRuntimeRegistry({
      generation: GENERATION,
      createControllerToken: () => "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    });
    const connect = vi.spyOn(registry, "connect");
    const binder = new SessionRuntimeTransportBinder(registry);
    const bind = (hostClientId: string, lease: string, interactive: boolean) =>
      binder.bind({
        transport: "pane-stream",
        transportLeaseId: `00000000-0000-4000-8000-00000000000${lease}`,
        session: "alpha",
        hostClientId,
        allowedSourcePaneIds: ["pane.a"],
        interactive,
        explicitAuthority: true,
      });
    const typing = bind("host:shared", "1", true);
    const watching = bind("host:shared", "2", false);
    const stranger = bind("host:other", "3", false);
    typing.updatePresence("foreground");
    typing.requestAuthority("focus");
    typing.requestAuthority("geometry");
    const owners = registry.authoritySnapshot("alpha").owners;
    expect(owners).toMatchObject({ focus: "host:shared", geometry: "host:shared" });

    for (const stream of [watching, stranger]) {
      stream.updatePresence("foreground");
      for (const authority of ["input", "focus", "geometry"] as const) {
        expect(stream.requestAuthority(authority)).toBeNull();
        stream.releaseAuthority(authority);
      }
      stream.noteActivity("focus");
      stream.noteActivity("geometry");
      expect(registry.authoritySnapshot("alpha").owners).toEqual(owners);
    }

    const cells = connect.mock.results.map(({ value }) => vi.spyOn(value, "setCellPixels"));
    watching.setCellPixels(8, 16);
    stranger.setCellPixels(8, 16);
    for (const cell of cells) expect(cell).not.toHaveBeenCalled();
    typing.setCellPixels(9, 18);
    expect(cells.flatMap((cell) => cell.mock.calls)).toEqual([[9, 18, undefined]]);
    await Promise.all([watching.close(), stranger.close(), typing.close()]);
  });

  it("never promotes a passive cross-transport pane into an authorship grant", async () => {
    const registry = new SessionRuntimeRegistry({
      generation: GENERATION,
      createControllerToken: () => "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    });
    const binder = new SessionRuntimeTransportBinder(registry);
    const interactive = binder.bind({
      transport: "terminal-attachment",
      transportLeaseId: "00000000-0000-4000-8000-000000000001",
      session: "alpha",
      hostClientId: "host:shared",
      allowedSourcePaneIds: ["pane.a"],
      interactive: true,
    });
    const passive = binder.bind({
      transport: "pane-stream",
      transportLeaseId: "00000000-0000-4000-8000-000000000002",
      session: "alpha",
      hostClientId: "host:shared",
      allowedSourcePaneIds: ["pane.b"],
      interactive: false,
    });
    expect(binder.resolveExecutionHandle("alpha", "host:shared", "pane.a")).toBeTruthy();
    expect(binder.resolveExecutionHandle("alpha", "host:shared", "pane.b")).toBeUndefined();
    expect(() => interactive.handoffController(passive)).toThrow(
      "Cannot hand controller authority to a passive transport",
    );
    interactive.assertController("pane.a");
    // A pane the passive stream gains in place (#723) is no authorship either.
    passive.amendPaneGrant({ added: ["pane.c"], removed: [] });
    expect(binder.resolveExecutionHandle("alpha", "host:shared", "pane.c")).toBeUndefined();
    await Promise.all([passive.close(), interactive.close()]);
    await registry.dispose();
  });

  it("serializes distinct trusted hosts at controller admission and enforces exact pane grants", async () => {
    const tokens = ["aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"];
    const registry = new SessionRuntimeRegistry({
      generation: GENERATION,
      createControllerToken: () => tokens.shift()!,
    });
    const binder = new SessionRuntimeTransportBinder(registry);
    const first = binder.bind({
      transport: "terminal-attachment",
      transportLeaseId: "00000000-0000-4000-8000-000000000001",
      session: "alpha",
      hostClientId: "electron:renderer-a",
      allowedSourcePaneIds: ["pane.editor"],
      interactive: true,
    });

    expect(() => first.assertController("pane.tests")).toThrowError(
      expect.objectContaining({ code: "invalid-source-pane-binding" }),
    );
    expect(() =>
      binder.bind({
        transport: "pane-stream",
        transportLeaseId: "00000000-0000-4000-8000-000000000002",
        session: "alpha",
        hostClientId: "electron:renderer-b",
        allowedSourcePaneIds: ["pane.editor", "pane.tests"],
        interactive: true,
      }),
    ).toThrowError(expect.objectContaining({ code: "controller-conflict" }));

    await first.close();
    const second = binder.bind({
      transport: "pane-stream",
      transportLeaseId: "00000000-0000-4000-8000-000000000003",
      session: "alpha",
      hostClientId: "electron:renderer-b",
      allowedSourcePaneIds: ["pane.tests"],
      interactive: true,
    });
    second.assertController("pane.tests");
    await second.close();
    await registry.dispose();
  });

  // #723: the daemon follows its session's pane set on a live stream. The
  // amendment comes from the daemon's own inventory, never from a client.
  it("amends a live binding's exact pane grant, for input and for delivery", async () => {
    const registry = new SessionRuntimeRegistry({
      generation: GENERATION,
      createControllerToken: () => "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    });
    const binder = new SessionRuntimeTransportBinder(registry);
    const binding = binder.bind({
      transport: "pane-stream",
      transportLeaseId: "00000000-0000-4000-8000-000000000001",
      session: "alpha",
      hostClientId: "electron:renderer-a",
      allowedSourcePaneIds: ["pane.editor", "pane.old"],
      interactive: true,
    });
    const outside = expect.objectContaining({ code: "invalid-source-pane-binding" });
    binding.assertController("pane.editor");
    expect(() => binding.assertController("pane.new")).toThrowError(outside);
    expect(() => binding.openTerminalDelivery("pane.new", OFFER, () => undefined)).toThrowError(
      outside,
    );

    const hostHolds = (pane: string) =>
      binder.resolveExecutionHandle("alpha", "electron:renderer-a", pane) !== undefined;
    expect([hostHolds("pane.old"), hostHolds("pane.new")]).toEqual([true, false]);

    binding.amendPaneGrant({ added: ["pane.new"], removed: ["pane.old"] });
    // The host's shared authorship follows the binding's grant.
    expect([hostHolds("pane.old"), hostHolds("pane.new")]).toEqual([false, true]);
    // The new pane is inside the grant now: input authority covers it, and a
    // delivery for it gets past the grant (the session itself is not attached here).
    binding.assertController("pane.new");
    binding.assertController("pane.editor");
    expect(() => binding.assertController("pane.old")).toThrowError(outside);
    expect(() => binding.openTerminalDelivery("pane.old", OFFER, () => undefined)).toThrowError(
      outside,
    );
    let refusal: unknown = null;
    try {
      await binding.openTerminalDelivery("pane.new", OFFER, () => undefined);
    } catch (error) {
      refusal = error;
    }
    expect(refusal).not.toEqual(outside);

    // Amending twice changes nothing, and an invalid pane id changes nothing at all.
    binding.amendPaneGrant({ added: ["pane.new"], removed: ["pane.old"] });
    expect(() => binding.amendPaneGrant({ added: ["%7"], removed: ["pane.editor"] })).toThrow();
    expect(() => binding.amendPaneGrant({ added: ["pane.later"], removed: ["%7"] })).toThrow();
    binding.assertController("pane.editor");
    expect(() => binding.assertController("pane.later")).toThrowError(outside);
    expect(hostHolds("pane.new")).toBe(true);

    // A sibling stream of the same host keeps its own grant: the amendment is per binding.
    const sibling = binder.bind({
      transport: "pane-stream",
      transportLeaseId: "00000000-0000-4000-8000-000000000002",
      session: "alpha",
      hostClientId: "electron:renderer-a",
      allowedSourcePaneIds: ["pane.old"],
      interactive: true,
    });
    sibling.assertController("pane.old");
    expect(() => sibling.assertController("pane.new")).toThrowError(outside);
    expect(hostHolds("pane.old")).toBe(true);
    await sibling.close();
    expect(hostHolds("pane.old")).toBe(false);
    // After the sibling is gone nobody of this host holds pane.old.
    expect(() => binding.assertController("pane.old")).toThrowError(outside);

    await binding.close();
    expect(() => binding.amendPaneGrant({ added: ["pane.x"], removed: [] })).toThrow();
    await registry.dispose();
  });

  it("shares stable host authority across transports and keeps proof opaque", async () => {
    const close = vi.fn(async () => undefined);
    const consumer = {
      generation: GENERATION,
      session: "alpha",
      surface: "pane-stream",
      clientId: "electron:renderer-a",
      acquireController: vi.fn(() => LEASE),
      releaseController: vi.fn(),
      fitViewport: vi.fn(),
      close,
    } as unknown as SessionRuntimeConsumer;
    const baseHandle = Object.freeze(Object.create(null)) as object;
    const sourceHandle = Object.freeze(Object.create(null)) as object;
    const registry = {
      generation: GENERATION,
      connect: vi.fn(() => consumer),
      createExecutionHandle: vi.fn(() => baseHandle),
      bindExecutionSource: vi.fn(() => sourceHandle),
      assertExecutionHandle: vi.fn(),
    };
    const binder = new SessionRuntimeTransportBinder(registry);
    const first = binder.bind({
      transport: "pane-stream",
      transportLeaseId: "00000000-0000-4000-8000-000000000001",
      session: "alpha",
      hostClientId: "electron:renderer-a",
      allowedSourcePaneIds: ["pane.editor"],
      interactive: true,
      ownsGeometry: true,
    });
    const sibling = binder.bind({
      transport: "terminal-attachment",
      transportLeaseId: "00000000-0000-4000-8000-000000000002",
      session: "alpha",
      hostClientId: "electron:renderer-a",
      allowedSourcePaneIds: ["pane.editor"],
      interactive: true,
      ownsGeometry: true,
    });

    expect(registry.connect).toHaveBeenCalledOnce();
    expect(consumer.acquireController).toHaveBeenCalledOnce();
    first.assertController("pane.editor");
    expect(first.executionHandleForSource("pane.editor")).toBe(sourceHandle);
    expect(Object.keys(baseHandle)).toEqual([]);
    expect(JSON.stringify(first)).not.toContain(LEASE.token);
    await first.close();
    expect(close).not.toHaveBeenCalled();
    await sibling.close();
    expect(close).toHaveBeenCalledOnce();
  });

  it("keeps overlapping same-host reconnect delivery lifecycles independent", async () => {
    const deliveryCloses = new Map<string, ReturnType<typeof vi.fn>>();
    const consumer = {
      generation: GENERATION,
      session: "alpha",
      surface: "pane-stream",
      clientId: "web:document-a",
      acquireController: vi.fn(() => LEASE),
      releaseController: vi.fn(),
      fitViewport: vi.fn(),
      close: vi.fn(async () => undefined),
      openTerminalDelivery: vi.fn(
        async (subscriberId: string, _paneId: string, _offer: unknown, _accept: unknown) => {
          const close = vi.fn(async () => undefined);
          deliveryCloses.set(subscriberId, close);
          return {
            negotiation: {
              accepted: true,
              negotiated: {
                protocolVersion: 1,
                encoding: "semantic-v1",
                richPlacements: false,
                generation: GENERATION,
                deliveryNonce: "00000000-0000-4000-8000-000000000099",
              },
            },
            ack: vi.fn(),
            nack: vi.fn(),
            setVisibility: vi.fn(),
            close,
          };
        },
      ),
    } as unknown as SessionRuntimeConsumer;
    const handle = Object.freeze(Object.create(null)) as object;
    const registry = {
      generation: GENERATION,
      connect: vi.fn(() => consumer),
      createExecutionHandle: vi.fn(() => handle),
      bindExecutionSource: vi.fn(() => handle),
      assertExecutionHandle: vi.fn(),
      submitAuthenticatedIntent: vi.fn(),
    };
    const binder = new SessionRuntimeTransportBinder(registry);
    const firstLeaseId = "00000000-0000-4000-8000-000000000001";
    const secondLeaseId = "00000000-0000-4000-8000-000000000002";
    const first = binder.bind({
      transport: "pane-stream",
      transportLeaseId: firstLeaseId,
      session: "alpha",
      hostClientId: "web:document-a",
      allowedSourcePaneIds: ["pane.editor"],
      interactive: true,
      ownsGeometry: true,
    });
    const replacement = binder.bind({
      transport: "pane-stream",
      transportLeaseId: secondLeaseId,
      session: "alpha",
      hostClientId: "web:document-a",
      allowedSourcePaneIds: ["pane.editor"],
      interactive: true,
      ownsGeometry: true,
    });
    const offer = {
      protocolVersions: [1],
      encodings: ["semantic-v1"],
      richPlacements: false,
    } as const;
    const oldDelivery = await first.openTerminalDelivery("pane.editor", offer, vi.fn());
    const newDelivery = await replacement.openTerminalDelivery("pane.editor", offer, vi.fn());

    const subscriberIds = consumer.openTerminalDelivery.mock.calls.map((call) => call[0]);
    expect(subscriberIds).toEqual([
      `web:document-a:${firstLeaseId}`,
      `web:document-a:${secondLeaseId}`,
    ]);
    await oldDelivery.close();
    expect(() => first.fitViewport(GEOMETRY_LEASE, 120, 40)).toThrowError(
      expect.objectContaining({ code: "invalid-client-capability" }),
    );
    replacement.fitViewport(GEOMETRY_LEASE, 132, 44);
    expect(consumer.fitViewport).toHaveBeenCalledWith(LEASE, 132, 44);
    await first.close();
    expect(deliveryCloses.get(subscriberIds[0]!)).toHaveBeenCalledOnce();
    expect(deliveryCloses.get(subscriberIds[1]!)).not.toHaveBeenCalled();
    replacement.assertController("pane.editor");

    await newDelivery.close();
    await replacement.close();
    expect(deliveryCloses.get(subscriberIds[1]!)).toHaveBeenCalledOnce();
  });

  it("fails only the closing transport binding's active causal probe immediately", async () => {
    const failCausalCellProbe = vi.fn();
    const consumer = {
      generation: GENERATION,
      session: "alpha",
      surface: "pane-stream",
      clientId: "web:document-a",
      acquireController: vi.fn(() => LEASE),
      releaseController: vi.fn(),
      sendInput: vi.fn(),
      failCausalCellProbe,
      close: vi.fn(async () => undefined),
    } as unknown as SessionRuntimeConsumer;
    const handle = Object.freeze(Object.create(null)) as object;
    const registry = {
      generation: GENERATION,
      connect: vi.fn(() => consumer),
      createExecutionHandle: vi.fn(() => handle),
      bindExecutionSource: vi.fn(() => handle),
      assertExecutionHandle: vi.fn(),
      submitAuthenticatedIntent: vi.fn(),
    };
    const binder = new SessionRuntimeTransportBinder(registry);
    const owner = binder.bind({
      transport: "pane-stream",
      transportLeaseId: "00000000-0000-4000-8000-000000000001",
      session: "alpha",
      hostClientId: "web:document-a",
      allowedSourcePaneIds: ["pane.editor"],
      interactive: true,
    });
    const sibling = binder.bind({
      transport: "pane-stream",
      transportLeaseId: "00000000-0000-4000-8000-000000000002",
      session: "alpha",
      hostClientId: "web:document-a",
      allowedSourcePaneIds: ["pane.editor"],
      interactive: true,
    });
    const probe = { traceId: OP_A } as unknown as CausalCellProbeV1;
    owner.sendInput("pane.editor", { kind: "text", data: "x" }, OP_A, probe, vi.fn());

    await sibling.close();
    expect(failCausalCellProbe).not.toHaveBeenCalled();
    await owner.close();
    expect(failCausalCellProbe).toHaveBeenCalledOnce();
    expect(failCausalCellProbe).toHaveBeenCalledWith("pane.editor", OP_A, "transport-closed");
  });

  it("restores geometry authority to an older live same-host transport when its replacement closes", async () => {
    const consumer = {
      generation: GENERATION,
      session: "alpha",
      surface: "pane-stream",
      clientId: "web:document-a",
      acquireController: vi.fn(() => LEASE),
      releaseController: vi.fn(),
      fitViewport: vi.fn(),
      close: vi.fn(async () => undefined),
    } as unknown as SessionRuntimeConsumer;
    const handle = Object.freeze(Object.create(null)) as object;
    const registry = {
      generation: GENERATION,
      connect: vi.fn(() => consumer),
      createExecutionHandle: vi.fn(() => handle),
      bindExecutionSource: vi.fn(() => handle),
      assertExecutionHandle: vi.fn(),
      submitAuthenticatedIntent: vi.fn(),
    };
    const binder = new SessionRuntimeTransportBinder(registry);
    const first = binder.bind({
      transport: "pane-stream",
      transportLeaseId: "00000000-0000-4000-8000-000000000001",
      session: "alpha",
      hostClientId: "web:document-a",
      allowedSourcePaneIds: ["pane.editor"],
      interactive: true,
      ownsGeometry: true,
    });
    const replacement = binder.bind({
      transport: "pane-stream",
      transportLeaseId: "00000000-0000-4000-8000-000000000002",
      session: "alpha",
      hostClientId: "web:document-a",
      allowedSourcePaneIds: ["pane.editor"],
      interactive: true,
      ownsGeometry: true,
    });

    expect(() => first.fitViewport(GEOMETRY_LEASE, 120, 40)).toThrowError(
      expect.objectContaining({ code: "invalid-client-capability" }),
    );
    replacement.fitViewport(GEOMETRY_LEASE, 132, 44);
    await replacement.close();
    first.fitViewport(GEOMETRY_LEASE, 120, 40);
    expect(consumer.fitViewport).toHaveBeenLastCalledWith(LEASE, 120, 40);

    await first.close();
  });

  it("retains session authority but no source grant across an interactive retarget", async () => {
    const executed: string[] = [];
    const registry = new SessionRuntimeRegistry({
      generation: GENERATION,
      createControllerToken: vi
        .fn()
        .mockReturnValueOnce("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")
        .mockReturnValueOnce("cccccccc-cccc-4ccc-8ccc-cccccccccccc"),
      semanticMutations: {
        captureInteractionContext: testInteractionContext,
        ...testSessionKeys,
        resolveSession: (workspaceName) => `${workspaceName}-session`,
        execute: (operationId, intent) => {
          if (intent.verb !== "workspace.pane.send") throw new Error("unexpected intent");
          executed.push(operationId);
          return sendResult(operationId, intent);
        },
        publishReceipt: (receipt) => ({ type: "interaction.receipt", sequence: 1, ...receipt }),
      },
    });
    const binder = new SessionRuntimeTransportBinder(registry);
    const interactive = binder.bind({
      transport: "terminal-attachment",
      transportLeaseId: "00000000-0000-4000-8000-000000000001",
      session: "alpha-session",
      hostClientId: "web:document-a",
      allowedSourcePaneIds: ["pane.editor"],
      interactive: true,
    });
    const passive = binder.bind({
      transport: "pane-stream",
      transportLeaseId: "00000000-0000-4000-8000-000000000002",
      session: "alpha-session",
      hostClientId: "web:document-a",
      allowedSourcePaneIds: ["pane.tests"],
      interactive: false,
    });
    const source = interactive.executionHandleForSource("pane.editor");
    const first = registry.submitAuthenticatedIntent(source, OP_A, sendIntent());
    const queued = registry.submitAuthenticatedIntent(source, OP_B, sendIntent());
    await vi.waitFor(() => expect(executed).toEqual([OP_A]));

    await interactive.close();
    expect(registry.activeControllerLeaseCount()).toBe(1);
    const sessionHandle = binder.resolveExecutionHandle("alpha-session", "web:document-a");
    expect(sessionHandle).toBeTruthy();
    expect(() => registry.assertExecutionHandle(sessionHandle!)).not.toThrow();
    expect(
      binder.resolveExecutionHandle("alpha-session", "web:document-a", "pane.editor"),
    ).toBeUndefined();
    expect(
      binder.resolveExecutionHandle("alpha-session", "web:document-a", "pane.tests"),
    ).toBeUndefined();
    expect(passive.toJSON()).toMatchObject({ interactive: false, clientId: "web:document-a" });
    expect(() => passive.assertController()).toThrow("Passive transport has no input authority");
    expect(() => registry.assertExecutionHandle(source)).toThrowError(
      expect.objectContaining({ code: "invalid-source-pane-binding" }),
    );

    registry.observeTmuxInteraction({
      operationId: OP_A,
      workspaceName: "alpha",
      semanticPaneId: "pane.tests",
      operationKind: "workspace.pane.send",
    });
    await first;
    await expect(queued).rejects.toMatchObject({ outcome: "rejected" });
    expect(executed).toEqual([OP_A]);

    const replacement = binder.bind({
      transport: "terminal-attachment",
      transportLeaseId: "00000000-0000-4000-8000-000000000003",
      session: "alpha-session",
      hostClientId: "web:document-a",
      allowedSourcePaneIds: ["pane.editor"],
      interactive: true,
    });
    replacement.assertController("pane.editor");
    expect(registry.activeControllerLeaseCount()).toBe(1);
    await replacement.close();
    expect(registry.activeControllerLeaseCount()).toBe(1);
    await passive.close();
    expect(registry.activeControllerLeaseCount()).toBe(0);
    await registry.dispose();
  });

  it("never grants a controller principal to a passive-only host", async () => {
    const registry = new SessionRuntimeRegistry({
      generation: GENERATION,
      createControllerToken: () => "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    });
    const binder = new SessionRuntimeTransportBinder(registry);
    const passive = binder.bind({
      transport: "pane-stream",
      transportLeaseId: "00000000-0000-4000-8000-000000000002",
      session: "alpha",
      hostClientId: "web:passive-only",
      allowedSourcePaneIds: ["pane.tests"],
      interactive: false,
    });
    expect(binder.resolveExecutionHandle("alpha", "web:passive-only")).toBeUndefined();
    expect(registry.activeControllerLeaseCount()).toBe(0);
    await passive.close();
    await registry.dispose();
  });

  it("rejects queued source work when that pane grant closes but a sibling remains interactive", async () => {
    const executed: string[] = [];
    const registry = new SessionRuntimeRegistry({
      generation: GENERATION,
      createControllerToken: () => "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      semanticMutations: {
        captureInteractionContext: testInteractionContext,
        ...testSessionKeys,
        resolveSession: (workspaceName) => `${workspaceName}-session`,
        execute: (operationId, intent) => {
          if (intent.verb !== "workspace.pane.send") throw new Error("unexpected intent");
          executed.push(operationId);
          return sendResult(operationId, intent);
        },
        publishReceipt: (receipt) => ({ type: "interaction.receipt", sequence: 1, ...receipt }),
      },
    });
    const binder = new SessionRuntimeTransportBinder(registry);
    const paneA = binder.bind({
      transport: "terminal-attachment",
      transportLeaseId: "00000000-0000-4000-8000-000000000001",
      session: "alpha-session",
      hostClientId: "web:document-a",
      allowedSourcePaneIds: ["pane.a"],
      interactive: true,
    });
    const paneB = binder.bind({
      transport: "terminal-attachment",
      transportLeaseId: "00000000-0000-4000-8000-000000000002",
      session: "alpha-session",
      hostClientId: "web:document-a",
      allowedSourcePaneIds: ["pane.b"],
      interactive: true,
    });
    const sourceA = paneA.executionHandleForSource("pane.a");
    const sourceB = paneB.executionHandleForSource("pane.b");
    const first = registry.submitAuthenticatedIntent(sourceA, OP_A, sendIntent());
    const staleA = registry.submitAuthenticatedIntent(sourceA, OP_B, sendIntent());
    await vi.waitFor(() => expect(executed).toEqual([OP_A]));

    await paneA.close();
    expect(registry.activeControllerLeaseCount()).toBe(1);
    expect(() => registry.assertExecutionHandle(sourceA, "pane.a")).toThrowError(
      expect.objectContaining({ code: "invalid-source-pane-binding" }),
    );
    paneB.assertController("pane.b");

    registry.observeTmuxInteraction({
      operationId: OP_A,
      workspaceName: "alpha",
      semanticPaneId: "pane.tests",
      operationKind: "workspace.pane.send",
    });
    await first;
    await expect(staleA).rejects.toMatchObject({ outcome: "rejected" });
    expect(executed).toEqual([OP_A]);

    const currentB = registry.submitAuthenticatedIntent(sourceB, OP_C, sendIntent());
    await vi.waitFor(() => expect(executed).toEqual([OP_A, OP_C]));
    registry.observeTmuxInteraction({
      operationId: OP_C,
      workspaceName: "alpha",
      semanticPaneId: "pane.tests",
      operationKind: "workspace.pane.send",
    });
    await currentB;
    await paneB.close();
    await registry.dispose();
  });
});
