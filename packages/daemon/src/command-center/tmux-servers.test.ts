import { WindowSplitLayoutUnavailable } from "../terminal/mirror/window-split-authority.ts";
import * as shellProjection from "./resources/application-shell.ts";
import { PANE_STREAM_PROTOCOL_VERSION, tmuxServerPaneStreamPath } from "@tmux-ide/contracts";
import { randomUUID } from "node:crypto";
import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import { TmuxServerOwners } from "../lib/tmux-server-owners.ts";
import type { NativeTmuxServerOwner } from "../lib/tmux-server-owner.ts";
import {
  projectTerminalRuntimeInventory,
  REFUSAL_HEADER,
} from "./resources/terminal-runtime-inventory.ts";
import { mountTmuxServerRoutes } from "./tmux-servers.ts";
import { standInRequest } from "../../test-support/stand-in-request.ts";
import { logger } from "../lib/log.ts";
import { WorkspacePromotionError } from "../lib/workspace-promotion-inventory.ts";

const base = "/api/v1/tmux-servers";
const token = "private-owner-token";
async function fixture() {
  const ownersCreated: {
    surfaceContext: ReturnType<typeof vi.fn>;
    nativeBrowser: ReturnType<typeof vi.fn>;
    splitRead: ReturnType<typeof vi.fn>;
    catalog: ReturnType<typeof vi.fn>;
    discover: ReturnType<typeof vi.fn>;
    discoverShell: ReturnType<typeof vi.fn>;
    mutate: ReturnType<typeof vi.fn>;
    dispose: ReturnType<typeof vi.fn>;
    issue: ReturnType<typeof vi.fn>;
    openSession: ReturnType<typeof vi.fn>;
    registryGet: ReturnType<typeof vi.fn>;
    subscribeLayout: ReturnType<typeof vi.fn>;
  }[] = [];
  const manager = new TmuxServerOwners<NativeTmuxServerOwner>({
    probe: async (selector) =>
      selector.kind === "name" && selector.name === "gone"
        ? null
        : {
            fingerprint: JSON.stringify(selector),
            authority: { executablePath: "/private/tmux", socketSelector: selector },
            valid: () => true,
          },
    create: async (_registration, scope) => {
      const catalog = vi.fn(async () => [
        { sessionName: "same", liveSessionId: `live-session.${"a".repeat(20)}`, paneCount: 1 },
      ]);
      const mutate = vi.fn(async (request) => ({
        operationId: request.operationId,
        daemonInstanceId: scope.generation,
        workspaceName: "same",
        verb: "workspace.pane.select",
        outcome: "applied",
        semanticPaneId: "pane.same",
      }));
      const dispose = vi.fn(async () => {});
      const issue = vi.fn(async (request, context) => ({
        protocolVersion: PANE_STREAM_PROTOCOL_VERSION,
        webSocketUrl: `ws://127.0.0.1:4000${tmuxServerPaneStreamPath(scope)}`,
        redemptionTicket: `ps2_${"a".repeat(43)}`,
        daemonInstanceId: scope.generation,
        requestId: context.requestId,
        expiresAt: Date.now() + 15000,
        panes: request.panes,
        effectiveViewerMode: request.viewerMode,
      }));
      const splitRead = vi.fn(async (_workspace, window) => ({
        version: 1,
        window,
        layoutId: randomUUID(),
        cols: 80,
        rows: 24,
        panes: [{ semanticPaneId: "pane.same", left: 0, top: 0, width: 80, height: 24 }],
        splits: [],
      }));
      const discover = vi.fn(async () => null);
      const discoverShell = vi.fn(async () => null);
      const surfaceContext = vi.fn(async () => ({
        generation: scope.generation,
        workspaceName: "workspace.alias",
        liveSessionId: `live-session.${"a".repeat(20)}`,
        pane: "pane.same",
      }));
      const nativeBrowser = vi.fn(async () => null);
      const registryGet = vi.fn((_name: string) => ({
        name: "same",
        sessionName: "same",
        projectDir: "/private/project",
      }));
      const openSession = vi.fn(async (liveSessionId: string) => ({
        workspaceName: "same",
        liveSessionId,
      }));
      const describeSessionAuthority = vi.fn(async () => ({
        runtimeSessionId: "$1",
        description: {
          session: "same",
          panes: [
            { semanticPaneId: "pane.same" },
            { semanticPaneId: "pane.float", floating: true },
          ],
          diagnostics: [],
          degraded: false,
        },
      }));
      const subscribeLayout = vi.fn(async () => ({ session: "same", close: async () => {} }));
      ownersCreated.push({
        subscribeLayout,
        nativeBrowser,
        surfaceContext,
        splitRead,
        catalog,
        mutate,
        dispose,
        issue,
        discover,
        discoverShell,
        openSession,
        registryGet,
      });
      return {
        nativeBrowser,
        resolveNativeSurfaceContext: surfaceContext,
        readWindowSplitLayout: splitRead,
        catalog,
        openSession,
        terminalInventoryRuntime: {
          discoverTerminalRuntimeSession: discover,
          discoverApplicationShellSession: discoverShell,
        },
        multiplexerBackend: { mutate },
        dispose,
        workspaceRegistry: {
          list: () => [{ name: "workspace.alias", sessionName: "same" }],
          get: registryGet,
        },
        paneStreamRuntime: { coordinator: { issue } },
        sessionRuntimeRegistry: { describeSessionAuthority, subscribeLayout },
      } as unknown as NativeTmuxServerOwner;
    },
  });
  const app = new Hono();
  mountTmuxServerRoutes(app, { owners: manager, ownerToken: token });
  const request = (path: string, method = "GET", body?: unknown, auth: string | null = token) =>
    app.request(base + path, {
      method,
      headers: {
        ...(auth ? { Authorization: `Bearer ${auth}` } : {}),
        "Content-Type": "application/json",
      },
      ...(body !== undefined
        ? { body: typeof body === "string" ? body : JSON.stringify(body) }
        : {}),
    });
  const a = await manager.register({ label: "A", selector: { kind: "name", name: "a" } });
  const b = await manager.register({ label: "B", selector: { kind: "name", name: "b" } });
  const scope = (server: typeof a) => `/${server.serverId}/${server.generation}`;
  const mutation = (generation: string) => ({
    operationId: randomUUID(),
    expectedDaemonInstanceId: generation,
    intent: { verb: "workspace.pane.select", workspaceName: "same", semanticPaneId: "pane.same" },
  });
  return { app, manager, request, a, b, scope, mutation, ownersCreated };
}
describe("owner-only scoped tmux server routes", () => {
  it("resolves launch context only for the authenticated current owner", async () => {
    const f = await fixture();
    const target = {
      socketPath: "/tmp/t.sock",
      serverPid: "123",
      sessionId: "$1",
      runtimePaneId: "%2",
    };
    const path = f.scope(f.a) + "/native-surface-context";
    expect((await f.request(path, "POST", target, null)).status).toBe(401);
    expect(
      (await f.request(path, "POST", { ...target, runtimePaneId: "%2; kill-server" })).status,
    ).toBe(400);
    expect(
      (await f.request(`/${f.a.serverId}/${randomUUID()}/native-surface-context`, "POST", target))
        .status,
    ).toBe(409);
    expect(f.ownersCreated[0]!.surfaceContext).not.toHaveBeenCalled();
    const result = await f.request(path, "POST", target);
    expect(result.status).toBe(200);
    expect(result.headers.get("cache-control")).toBe("no-store");
    expect(await result.json()).toMatchObject({
      version: 1,
      server: { serverId: f.a.serverId, generation: f.a.generation },
      context: { generation: f.a.generation, pane: "pane.same" },
    });
    expect(f.ownersCreated[0]!.surfaceContext).toHaveBeenCalledWith(
      target,
      expect.any(AbortSignal),
    );
    expect(f.ownersCreated[1]!.surfaceContext).not.toHaveBeenCalled();
    f.ownersCreated[0]!.surfaceContext.mockRejectedValue(new Error("private socket or credential"));
    const failed = await f.request(path, "POST", target);
    expect(failed.status).toBe(503);
    expect(await failed.text()).not.toContain("private");
  });

  it("requires owner bearer before registering or removing, even with no ordinary auth middleware", async () => {
    const f = await fixture();
    for (const auth of [null, "wrong"]) {
      expect(
        (await f.request("", "POST", { label: "C", selector: { kind: "name", name: "c" } }, auth))
          .status,
      ).toBe(401);
      expect((await f.request(`/${f.a.serverId}`, "DELETE", undefined, auth)).status).toBe(401);
      expect(
        (await f.request(f.scope(f.a) + "/mutations", "POST", f.mutation(f.a.generation!), auth))
          .status,
      ).toBe(401);
    }
    expect(f.manager.list()).toHaveLength(2);
    expect(f.ownersCreated.every((owner) => owner.mutate.mock.calls.length === 0)).toBe(true);
  });
  it("returns no socket selectors or native paths in the catalog", async () => {
    const f = await fixture();
    const response = await f.request("");
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const text = await response.text();
    expect(text).not.toMatch(/selector|private\/tmux|fingerprint/);
    expect(JSON.parse(text).servers).toHaveLength(2);
  });
  // #840: a read route must not be able to close a stream.
  it("lists servers without probing, retiring or rebuilding an online owner", async () => {
    const probe = vi.fn(
      async (selector: { kind: "path"; path: string } | { kind: "name"; name: string }) => ({
        fingerprint: JSON.stringify(selector),
        authority: { executablePath: "/private/tmux", socketSelector: selector },
        valid: () => true,
      }),
    );
    const dispose = vi.fn(async () => {});
    const create = vi.fn(async () => ({ dispose }) as unknown as NativeTmuxServerOwner);
    const manager = new TmuxServerOwners<NativeTmuxServerOwner>({ probe, create });
    const app = new Hono();
    mountTmuxServerRoutes(app, { owners: manager, ownerToken: token });
    const online = await manager.register({ label: "A", selector: { kind: "name", name: "a" } });
    expect(probe).toHaveBeenCalledTimes(1);
    // From here on tmux would answer nothing at all.
    probe.mockImplementation(async () => {
      throw new Error("a read route probed tmux");
    });
    for (let i = 0; i < 25; i += 1) {
      const response = await app.request(base, { headers: { Authorization: `Bearer ${token}` } });
      expect(response.status).toBe(200);
      expect((await response.json()).servers).toEqual([online]);
    }
    expect(probe).toHaveBeenCalledTimes(1);
    expect(create).toHaveBeenCalledTimes(1);
    expect(dispose).not.toHaveBeenCalled();
    await manager.dispose();
  });
  it("returns an authoritative workspace alias with the live session", async () => {
    const f = await fixture();
    const response = await f.request(f.scope(f.a) + "/sessions");
    expect(await response.json()).toMatchObject({
      sessions: [{ sessionName: "same", workspaceName: "workspace.alias" }],
    });
  });
  it("routes duplicate workspace names to independent owner backends", async () => {
    const f = await fixture();
    for (const server of [f.a, f.b])
      expect(
        (await f.request(f.scope(server) + "/mutations", "POST", f.mutation(server.generation!)))
          .status,
      ).toBe(200);
    for (const owner of f.ownersCreated) {
      expect(owner.mutate).toHaveBeenCalledTimes(1);
      expect(owner.mutate.mock.calls[0]?.slice(1)).toEqual([undefined, undefined, true]);
    }
  });
  it("rejects stale scope and mismatched request generation before invoking a backend", async () => {
    const f = await fixture();
    expect(
      (
        await f.request(
          `/${f.a.serverId}/${randomUUID()}/mutations`,
          "POST",
          f.mutation(f.a.generation!),
        )
      ).status,
    ).toBe(409);
    expect(
      (await f.request(f.scope(f.a) + "/mutations", "POST", f.mutation(f.b.generation!))).status,
    ).toBe(409);
    expect(f.ownersCreated[0]!.mutate).not.toHaveBeenCalled();
  });
  it("rejects malformed, oversized and arbitrary-command request bodies", async () => {
    const f = await fixture();
    for (const body of [
      "{",
      "x".repeat(65537),
      { ...f.mutation(f.a.generation!), command: "kill-server" },
    ])
      expect((await f.request(f.scope(f.a) + "/mutations", "POST", body)).status).toBe(400);
    expect(
      (
        await f.request("", "POST", {
          label: "C",
          selector: { kind: "name", name: "c" },
          serverId: f.a.serverId,
        })
      ).status,
    ).toBe(400);
    expect(f.ownersCreated[0]!.mutate).not.toHaveBeenCalled();
  });
  it("removes only its application owner", async () => {
    const f = await fixture();
    expect((await f.request(`/${f.a.serverId}`, "DELETE")).status).toBe(200);
    expect(f.ownersCreated[0]!.dispose).toHaveBeenCalledTimes(1);
    expect(f.ownersCreated[1]!.dispose).not.toHaveBeenCalled();
    expect((await f.request(f.scope(f.a) + "/sessions")).status).toBe(404);
  });
  it("fences a late successful backend reply after owner removal", async () => {
    const f = await fixture();
    let finish!: () => void;
    f.ownersCreated[0]!.catalog.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = () => resolve([]);
        }),
    );
    const reply = f.request(f.scope(f.a) + "/sessions");
    await vi.waitFor(() => expect(finish).toBeTypeOf("function"));
    await f.manager.remove(f.a.serverId);
    finish();
    expect((await reply).status).toBe(404);
  });
  it.each([
    ["", ""],
    [" of one live session", `?liveSessionId=live-session.${"a".repeat(20)}`],
  ])(
    "delegates scoped stream admission%s with exact host and renderer metadata",
    async (_, query) => {
      const f = await fixture();
      const requestId = randomUUID();
      const response = await f.app.request(
        standInRequest(`http://127.0.0.1${base}${f.scope(f.a)}/pane-streams/issue${query}`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
            Origin: "tmux-ide://opentui",
            "X-Tmux-Ide-Request-Id": requestId,
            "X-Tmux-Ide-Expected-Daemon-Instance-Id": f.a.generation!,
            "X-Tmux-Ide-Host-Client-Id": "host.a",
          },
          body: JSON.stringify({
            requestId,
            expectedDaemonInstanceId: f.a.generation,
            stream: {
              protocolVersion: PANE_STREAM_PROTOCOL_VERSION,
              workspaceName: "same",
              panes: ["pane.same"],
              viewerMode: "read-only",
            },
          }),
        }),
      );
      expect(await response.json()).toMatchObject({
        status: "issued",
        descriptor: { daemonInstanceId: f.a.generation },
      });
      expect(f.ownersCreated[0]!.issue).toHaveBeenCalledExactlyOnceWith(expect.anything(), {
        requestId,
        projectIdentity: "same",
        sessionName: "same",
        rendererOrigin: "tmux-ide://opentui",
        hostClientId: "host.a",
      });
      expect(f.ownersCreated[1]!.issue).not.toHaveBeenCalled();
    },
  );
  it("does not open stale inventory or stream admission", async () => {
    const f = await fixture();
    const stale = `/${f.a.serverId}/${randomUUID()}`;
    expect((await f.request(stale + "/inventory/same")).status).toBe(409);
    expect((await f.request(stale + "/pane-streams/issue", "POST", {})).status).toBe(409);
    expect(f.ownersCreated[0]!.catalog).not.toHaveBeenCalled();
  });
});

it("rejects a session replaced during scoped agent-shell discovery before projecting its data", async () => {
  const f = await fixture();
  const owner = f.ownersCreated[0]!;
  const project = vi
    .spyOn(shellProjection, "projectApplicationShellResource")
    .mockReturnValue({ replacement: true } as never);
  owner.discoverShell.mockImplementationOnce(async () => {
    owner.catalog.mockResolvedValue([
      { sessionName: "same", liveSessionId: `live-session.${"b".repeat(20)}`, paneCount: 1 },
    ]);
    return {};
  });
  try {
    const response = await f.request(
      f.scope(f.a) + `/application-shell/same?liveSessionId=live-session.${"a".repeat(20)}`,
    );
    expect(response.status).toBe(409);
    expect(project).not.toHaveBeenCalled();
    expect(owner.catalog).toHaveBeenCalledTimes(2);
  } finally {
    project.mockRestore();
    await f.manager.dispose();
  }
});

it("uses enriched agent discovery for scoped shells so fleet statuses match pane headers", async () => {
  const f = await fixture();
  const owner = f.ownersCreated[0]!;
  const now = Math.floor(Date.now() / 1000);
  const session = {
    name: "same",
    runtimeSessionId: "$4",
    catalogIssue: "missing-semantic-stamp" as const,
    dir: "/private/project",
    panes: ["done", "blocked", "idle", "working"].map((state, index) => ({
      runtimePaneId: `%${index}`,
      semanticPaneId: `pane.agent${index}`,
      index,
      title: `Agent ${index}`,
      currentCommand: "claude",
      active: index === 0,
      windowPaneCount: 4,
      role: "agent",
      name: `Agent ${index}`,
      type: "agent",
      agentStateRaw: `${state}:${now}`,
      agentScrapeState: null,
    })),
  };
  owner.discoverShell.mockResolvedValue(session);
  // Raw terminal inventory deliberately has no agent status enrichment.
  owner.discover.mockResolvedValue({
    ...session,
    panes: session.panes.map(
      ({ agentStateRaw: _state, agentScrapeState: _scrape, ...pane }) => pane,
    ),
  });
  try {
    const response = await f.request(
      f.scope(f.a) + `/application-shell/same?liveSessionId=live-session.${"a".repeat(20)}`,
    );
    const body = await response.json();
    expect(response.status, JSON.stringify(body)).toBe(200);
    expect(
      body.resource.workspace.sidebar.agents.map((agent: { activity: string }) => agent.activity),
    ).toEqual(["complete", "waiting", "idle", "running"]);
    expect(owner.discoverShell).toHaveBeenCalledExactlyOnceWith("same");
    expect(owner.discover).not.toHaveBeenCalled();
    expect(f.ownersCreated[1]!.discoverShell).not.toHaveBeenCalled();
  } finally {
    await f.manager.dispose();
  }
});

it("says why a server is offline only to a client that asks with reasons=1 (#1257)", async () => {
  const f = await fixture();
  const [known, own] = f.manager.list();
  await f.manager.remove(own!.serverId);
  const gone = await f.manager.register({
    label: "Gone",
    selector: { kind: "name", name: "gone" },
  });
  const offlineReasons = vi.fn(async () => new Map([[gone.serverId, "not-answering" as const]]));
  const app = new Hono();
  mountTmuxServerRoutes(app, { ownerToken: "owner", owners: f.manager, offlineReasons });
  const read = async (query: string) => {
    const response = await app.request(`/api/v1/tmux-servers${query}`, {
      headers: { Authorization: "Bearer owner" },
    });
    expect(response.status).toBe(200);
    return ((await response.json()) as { servers: object[] }).servers;
  };
  try {
    for (const query of ["", "?reasons=0", "?reasons=true"])
      expect(await read(query)).toEqual([known, gone]);
    expect(offlineReasons).not.toHaveBeenCalled();
    expect(await read("?reasons=1")).toEqual([known, { ...gone, reason: "not-answering" }]);
  } finally {
    await f.manager.dispose();
  }
});

it("sends a chat agent's chat field only to a client that asks with chats=1 (#896)", async () => {
  const f = await fixture();
  const owner = f.ownersCreated[0]!;
  const now = Math.floor(Date.now() / 1000);
  owner.discoverShell.mockResolvedValue({
    name: "same",
    runtimeSessionId: "$4",
    catalogIssue: "missing-semantic-stamp" as const,
    dir: "/private/project",
    panes: [
      {
        runtimePaneId: "%0",
        semanticPaneId: "pane.chat",
        index: 0,
        title: "host",
        currentCommand: "node",
        active: true,
        windowPaneCount: 1,
        role: null,
        name: null,
        type: null,
        chatHarness: "claude-code",
        agentStateRaw: `blocked:${now}`,
        agentDisplayNameRaw: "Fix the flaky test",
        agentStatusTextRaw: "Run rm -rf build",
        agentScrapeState: null,
      },
    ],
  });
  const path =
    f.scope(f.a) + `/application-shell/same?liveSessionId=live-session.${"a".repeat(20)}`;
  try {
    const asked = await (await f.request(`${path}&chats=1`)).json();
    expect(asked.resource.workspace.sidebar.agents).toEqual([
      expect.objectContaining({
        name: "Fix the flaky test",
        harness: "claude-code",
        attention: true,
        chat: { statusText: "Run rm -rf build" },
      }),
    ]);
    for (const query of ["", "&chats=0", "&chats=true"]) {
      const plain = await (await f.request(`${path}${query}`)).json();
      expect(plain.resource.workspace.sidebar.agents[0], query).not.toHaveProperty("chat");
    }
  } finally {
    await f.manager.dispose();
  }
});

it("serves inventory version 2 with windows only when asked (#806)", async () => {
  const f = await fixture();
  const owner = f.ownersCreated[0]!;
  const pane = (windowId: string, id: string, stamp: string, count: number, active: boolean) => ({
    windowId,
    runtimePaneId: `%${id.length}${windowId.slice(1)}`,
    windowPaneCount: count,
    semanticPaneId: id,
    windowStamp: stamp,
    index: 0,
    title: "t",
    currentCommand: "zsh",
    active,
    role: null,
    name: null,
    type: null,
    missionStamp: null,
  });
  owner.discover.mockResolvedValue({
    workspaceName: "same",
    name: "same",
    runtimeSessionId: "$4",
    catalogIssue: null,
    dir: "/private/project",
    panes: [
      pane("@1", "pane.a", "window.one", 2, false),
      pane("@1", "pane.bb", "window.one", 2, false),
      pane("@2", "pane.ccc", "window.two", 1, true),
    ],
  });
  try {
    // Every other query answers version 1, byte for byte as before #806.
    const snapshot = await owner.discover.getMockImplementation()!();
    const expectedV1 = JSON.stringify({
      version: 1,
      server: { serverId: f.a.serverId, generation: f.a.generation },
      resource: projectTerminalRuntimeInventory(snapshot, 0),
    });
    for (const query of ["", "?version=1", "?version=3", "?version=2x"]) {
      const text = await (await f.request(f.scope(f.a) + "/inventory/same" + query)).text();
      expect(text).toBe(expectedV1);
    }
    expect(Object.keys(JSON.parse(expectedV1).resource)).toEqual([
      "workspaceName",
      "workspaceId",
      "sessionId",
      "resourceRevision",
      "semanticPaneIds",
    ]);
    const v2 = await (await f.request(f.scope(f.a) + "/inventory/same?version=2")).json();
    expect(v2.version).toBe(2);
    expect(v2.resource.semanticPaneIds).toEqual(["pane.a", "pane.bb", "pane.ccc"]);
    expect(v2.resource.windows).toEqual([
      { semanticWindowId: "window.one", active: false, semanticPaneIds: ["pane.a", "pane.bb"] },
      { semanticWindowId: "window.two", active: true, semanticPaneIds: ["pane.ccc"] },
    ]);
  } finally {
    await f.manager.dispose();
  }
});

it("fences session events on the tiled panes, leaving a floating pane out (#882)", async () => {
  const f = await fixture();
  const controller = new AbortController();
  const response = await f.app.request(
    `${base}${f.scope(f.a)}/session-events/same?liveSessionId=live-session.${"a".repeat(20)}`,
    { headers: { Authorization: `Bearer ${token}` }, signal: controller.signal },
  );
  expect(response.status).toBe(200);
  const subscribeLayout = f.ownersCreated[0]!.subscribeLayout;
  await vi.waitFor(() => expect(subscribeLayout).toHaveBeenCalledOnce());
  expect(subscribeLayout.mock.calls[0]![2]).toMatchObject({
    expectedRuntimeSessionId: "$1",
    expectedSemanticPaneIds: ["pane.same"],
  });
  controller.abort();
  await response.body?.cancel().catch(() => undefined);
});

describe("split layout reads", () => {
  const target = {
    liveSessionId: `live-session.${"a".repeat(20)}`,
    linkId: `window-link.${"b".repeat(32)}`,
    expectedSemanticWindowId: "window.same",
    linkRevision: 0,
  };
  it("requires owner auth and exact generation before reading", async () => {
    const f = await fixture();
    const path = f.scope(f.a) + "/split-layout/same";
    expect((await f.request(path, "POST", target, null)).status).toBe(401);
    expect(
      (await f.request(`/${f.a.serverId}/${randomUUID()}/split-layout/same`, "POST", target))
        .status,
    ).toBe(409);
    expect(f.ownersCreated.every((owner) => owner.splitRead.mock.calls.length === 0)).toBe(true);
  });
  it("rejects native addresses and exposes a no-store semantic resource", async () => {
    const f = await fixture();
    const path = f.scope(f.a) + "/split-layout/same";
    expect((await f.request(path, "POST", { ...target, nativeWindowId: "@1" })).status).toBe(400);
    const response = await f.request(path, "POST", target);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toMatchObject({
      version: 1,
      server: { serverId: f.a.serverId, generation: f.a.generation },
      resource: { window: target, panes: [{ semanticPaneId: "pane.same" }] },
    });
    expect(f.ownersCreated[0]!.splitRead).toHaveBeenCalledExactlyOnceWith("same", target);
    expect(f.ownersCreated[1]!.splitRead).not.toHaveBeenCalled();
  });
  it("reports retired layouts without leaking internal diagnostics", async () => {
    const f = await fixture();
    f.ownersCreated[0]!.splitRead.mockRejectedValueOnce(new WindowSplitLayoutUnavailable());
    const response = await f.request(f.scope(f.a) + "/split-layout/same", "POST", target);
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: { code: "split-layout-stale" } });
  });
});

it("native browser operations require owner auth and current scope before dispatch", async () => {
  const f = await fixture();
  const body = {
    target: {
      generation: f.a.generation,
      workspaceName: "same",
      liveSessionId: `live-session.${"a".repeat(20)}`,
      semanticPaneId: "pane.same",
    },
    command: null,
  };
  const path = f.scope(f.a) + "/native-browser";
  for (const auth of [null, "wrong"]) {
    expect((await f.request(path, "POST", body, auth)).status).toBe(401);
  }
  expect(
    (await f.request(`/${f.a.serverId}/${randomUUID()}/native-browser`, "POST", body)).status,
  ).toBe(409);
  expect((await f.request(path, "POST", "x".repeat(25 * 1024))).status).toBe(400);
  expect(f.ownersCreated[0]!.nativeBrowser).not.toHaveBeenCalled();
  const result = await f.request(path, "POST", body);
  expect(result.status).toBe(200);
  expect(result.headers.get("cache-control")).toBe("no-store");
  expect(await result.json()).toEqual({ version: 1, state: null });
  expect(f.ownersCreated[0]!.nativeBrowser).toHaveBeenCalledWith(body, expect.any(AbortSignal));
  expect(f.ownersCreated[1]!.nativeBrowser).not.toHaveBeenCalled();
  f.ownersCreated[0]!.nativeBrowser.mockRejectedValue(new Error("private credential"));
  const failed = await f.request(path, "POST", body);
  expect(failed.status).toBe(503);
  expect(await failed.text()).not.toContain("private credential");
});

// A client that gets 503 retries blindly; the cause existed only in the thrown
// error and was dropped. The daemon's own log now names the route and the error.
it("logs why a scoped route answered server-unavailable, and nothing for an expected refusal", async () => {
  const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
  try {
    const f = await fixture();
    const body = {
      target: {
        generation: f.a.generation,
        workspaceName: "same",
        liveSessionId: `live-session.${"a".repeat(20)}`,
        semanticPaneId: "pane.same",
      },
      command: null,
    };
    // 409 for a retired scope: the client is told the cause, no log line.
    expect(
      (await f.request(`/${f.a.serverId}/${randomUUID()}/native-browser`, "POST", body)).status,
    ).toBe(409);
    expect(warn).not.toHaveBeenCalled();
    const cause = Object.assign(new RangeError(`inventory stale ${"x".repeat(400)}`), {
      code: "inventory-stale",
    });
    f.ownersCreated[0]!.nativeBrowser.mockRejectedValue(cause);
    expect((await f.request(f.scope(f.a) + "/native-browser", "POST", body)).status).toBe(503);
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      "tmux-server-routes",
      "request failed as server-unavailable",
      {
        method: "POST",
        route: expect.stringMatching(/\/:serverId\/:generation\/native-browser$/u),
        errorName: "RangeError",
        errorCode: "inventory-stale",
        error: expect.stringMatching(/^inventory stale x{180,286}$/u),
      },
    );
    // Many refusals of an opening share one code: only the reason tells them apart.
    warn.mockClear();
    f.ownersCreated[0]!.nativeBrowser.mockRejectedValue(
      new WorkspacePromotionError("promotion_verification_failed", {
        operationId: "not-logged",
        reason: "inventory_changed_during_proof",
      }),
    );
    expect((await f.request(f.scope(f.a) + "/native-browser", "POST", body)).status).toBe(503);
    expect(warn).toHaveBeenCalledOnce();
    expect(warn.mock.calls[0]![2]).toEqual({
      method: "POST",
      route: expect.any(String),
      errorName: "WorkspacePromotionError",
      errorCode: "promotion_verification_failed",
      error: "The promoted session did not pass admission verification.",
      reason: "inventory_changed_during_proof",
    });
  } finally {
    warn.mockRestore();
  }
});

describe("attach: open, inventory and issue in one request (attach-rtt)", () => {
  const live = `live-session.${"a".repeat(20)}`;
  const pane = (windowId: string, id: string, stamp: string, count: number, active: boolean) => ({
    windowId,
    runtimePaneId: `%${id.length}${windowId.slice(1)}`,
    windowPaneCount: count,
    semanticPaneId: id,
    windowStamp: stamp,
    index: 0,
    title: "t",
    currentCommand: "zsh",
    active,
    role: null,
    name: null,
    type: null,
    missionStamp: null,
  });
  const snapshot = {
    workspaceName: "same",
    name: "same",
    runtimeSessionId: "$4",
    catalogIssue: null,
    dir: "/private/project",
    panes: [
      pane("@1", "pane.a", "window.one", 2, true),
      pane("@1", "pane.bb", "window.one", 2, true),
      pane("@2", "pane.ccc", "window.two", 1, false),
    ],
  };
  async function attach(
    f: Awaited<ReturnType<typeof fixture>>,
    body: Record<string, unknown>,
    path = f.scope(f.a),
    auth: string | null = token,
    stream: Record<string, unknown> = {},
  ) {
    const requestId = randomUUID();
    const response = await f.app.request(`${base}${path}/sessions/${live}/attach`, {
      method: "POST",
      headers: {
        ...(auth ? { Authorization: `Bearer ${auth}` } : {}),
        "Content-Type": "application/json",
        Origin: "tmux-ide://app",
        "X-Tmux-Ide-Request-Id": requestId,
        "X-Tmux-Ide-Expected-Daemon-Instance-Id": f.a.generation!,
        "X-Tmux-Ide-Host-Client-Id": "host.a",
      },
      body: JSON.stringify({
        version: 1,
        preferredPane: null,
        maxPanes: 24,
        issue: {
          requestId,
          expectedDaemonInstanceId: f.a.generation,
          stream: {
            protocolVersion: PANE_STREAM_PROTOCOL_VERSION,
            viewerMode: "interactive",
            ...stream,
          },
        },
        ...body,
      }),
    });
    return { response, requestId };
  }

  it("answers the opened workspace, its inventory, the selection and the issued stream", async () => {
    const f = await fixture();
    const owner = f.ownersCreated[0]!;
    owner.discover.mockResolvedValue(snapshot);
    // A window the client names is not its to choose: the whole session fits.
    const { response, requestId } = await attach(f, {}, f.scope(f.a), token, {
      semanticWindowId: "window.one",
    });
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toMatchObject({
      version: 1,
      server: { serverId: f.a.serverId, generation: f.a.generation },
      workspaceName: "same",
      liveSessionId: live,
      inventory: {
        semanticPaneIds: ["pane.a", "pane.bb", "pane.ccc"],
        windows: [
          { semanticWindowId: "window.one", active: true },
          { semanticWindowId: "window.two", active: false },
        ],
      },
      selection: {
        semanticWindowId: null,
        panes: ["pane.a", "pane.bb", "pane.ccc"],
        selectedPane: "pane.a",
      },
      issue: {
        status: "issued",
        descriptor: { requestId, panes: ["pane.a", "pane.bb", "pane.ccc"] },
      },
    });
    expect(owner.openSession).toHaveBeenCalledExactlyOnceWith(live);
    expect(owner.issue).toHaveBeenCalledOnce();
    expect(owner.issue.mock.calls[0]![0].semanticWindowId).toBeUndefined();
    expect(owner.issue.mock.calls[0]![1]).toEqual({
      requestId,
      projectIdentity: "same",
      sessionName: "same",
      rendererOrigin: "tmux-ide://app",
      hostClientId: "host.a",
    });
    // The open already read the catalog: attach reads it no second time.
    expect(owner.catalog).not.toHaveBeenCalled();
  });

  it("issues one window when the session does not fit, ignoring a window the client named", async () => {
    const f = await fixture();
    const owner = f.ownersCreated[0]!;
    owner.discover.mockResolvedValue(snapshot);
    const { response } = await attach(
      f,
      { preferredPane: "pane.ccc", maxPanes: 2 },
      f.scope(f.a),
      token,
      { workspaceName: "other", panes: ["pane.a"], semanticWindowId: "window.one" },
    );
    const body = await response.json();
    expect(body.selection).toEqual({
      semanticWindowId: "window.two",
      panes: ["pane.ccc"],
      selectedPane: "pane.ccc",
    });
    const [request] = owner.issue.mock.calls[0]!;
    expect(request).toMatchObject({ panes: ["pane.ccc"], semanticWindowId: "window.two" });
    // The stream is bound to the session that was opened, never one the client names.
    expect(request.workspaceName).toBe("same");
    expect(owner.registryGet.mock.calls.map(([name]) => name)).not.toContain("other");
  });

  it("opens the selected pane's window visible on a 126 stream, whatever tmux shows (#975)", async () => {
    const f = await fixture();
    const owner = f.ownersCreated[0]!;
    owner.discover.mockResolvedValue(snapshot);
    const manyPane = (preferredPane: string, stream: Record<string, unknown>) =>
      attach(f, { preferredPane }, f.scope(f.a), token, {
        terminalDelivery: {
          protocolVersions: [1, 126],
          encodings: ["semantic-compact-v1"],
          richPlacements: false,
        },
        ...stream,
      });
    // tmux shows window.one; the app is on pane.ccc, in window.two.
    expect(
      (await manyPane("pane.ccc", { manyPane: { warm: ["pane.ccc", "pane.a"] } })).response.status,
    ).toBe(200);
    expect(owner.issue.mock.calls[0]![0].manyPane).toEqual({
      visible: ["pane.ccc"],
      warm: ["pane.a"],
    });
    // A visible list the client names is not its to choose.
    await manyPane("pane.bb", { manyPane: { visible: ["pane.ccc"], warm: [] } });
    expect(owner.issue.mock.calls[1]![0].manyPane).toEqual({
      visible: ["pane.bb", "pane.a"],
      warm: [],
    });
    // No manyPane asked for: none added.
    await manyPane("pane.ccc", {});
    expect(owner.issue.mock.calls[2]![0].manyPane).toBeUndefined();
  });

  it("issues nothing when no window fits, and leaves the choice to the app", async () => {
    const f = await fixture();
    const owner = f.ownersCreated[0]!;
    owner.discover.mockResolvedValue({
      ...snapshot,
      panes: [...snapshot.panes, pane("@2", "pane.dddd", "window.two", 2, false)],
    });
    const body = await (await attach(f, { maxPanes: 1, preferredPane: "pane.a" })).response.json();
    expect(body.selection).toBeNull();
    expect(body.issue).toBeNull();
    expect(body.inventory.semanticPaneIds).toHaveLength(4);
    expect(owner.issue).not.toHaveBeenCalled();
  });

  it("refuses a stale generation, a missing owner bearer and a malformed body before opening", async () => {
    const f = await fixture();
    const owner = f.ownersCreated[0]!;
    owner.discover.mockResolvedValue(snapshot);
    const stale = `/${f.a.serverId}/${randomUUID()}`;
    expect((await attach(f, {}, stale)).response.status).toBe(409);
    expect((await attach(f, {}, f.scope(f.a), null)).response.status).toBe(401);
    expect((await attach(f, { maxPanes: 0 })).response.status).toBe(400);
    expect((await attach(f, { extra: true })).response.status).toBe(400);
    expect(owner.openSession).not.toHaveBeenCalled();
    expect(owner.issue).not.toHaveBeenCalled();
  });

  it("refuses an open that answers another session or a workspace it does not know", async () => {
    for (const fault of ["live", "registry"] as const) {
      const f = await fixture();
      const owner = f.ownersCreated[0]!;
      owner.discover.mockResolvedValue(snapshot);
      if (fault === "live")
        owner.openSession.mockResolvedValue({
          workspaceName: "same",
          liveSessionId: `live-session.${"b".repeat(20)}`,
        });
      else owner.registryGet.mockReturnValue(undefined);
      const { response } = await attach(f, {});
      expect(response.status, fault).toBe(409);
      expect(await response.json()).toEqual({ error: { code: "stale-generation" } });
      expect(owner.discover).not.toHaveBeenCalled();
      expect(owner.issue).not.toHaveBeenCalled();
    }
  });

  it("refuses another generation in the body or the header before opening anything", async () => {
    const f = await fixture();
    const owner = f.ownersCreated[0]!;
    owner.discover.mockResolvedValue(snapshot);
    const other = randomUUID();
    const requestId = randomUUID();
    const send = (bodyGeneration: string, headerGeneration: string) =>
      f.app.request(`${base}${f.scope(f.a)}/sessions/${live}/attach`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
          Origin: "tmux-ide://app",
          "X-Tmux-Ide-Request-Id": requestId,
          "X-Tmux-Ide-Expected-Daemon-Instance-Id": headerGeneration,
          "X-Tmux-Ide-Host-Client-Id": "host.a",
        },
        body: JSON.stringify({
          version: 1,
          preferredPane: null,
          maxPanes: 24,
          issue: {
            requestId,
            expectedDaemonInstanceId: bodyGeneration,
            stream: { protocolVersion: PANE_STREAM_PROTOCOL_VERSION, viewerMode: "interactive" },
          },
        }),
      });
    for (const [body, header] of [
      [other, f.a.generation!],
      [f.a.generation!, other],
    ]) {
      const response = await send(body!, header!);
      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({ error: { code: "stale-generation" } });
    }
    expect(owner.openSession).not.toHaveBeenCalled();
    expect(owner.issue).not.toHaveBeenCalled();
  });

  const inventoryPath = (f: Awaited<ReturnType<typeof fixture>>) =>
    `${f.scope(f.a)}/inventory/same?version=2`;
  const single = (count: number) =>
    Array.from({ length: count }, (_, i) => ({
      ...pane(`@${i}`, `pane.p${i}`, `window.w${i}`, 1, i === 0),
      runtimePaneId: `%${i}`,
    }));

  it("opens 256 panes and answers too-many-panes for 257, with the count and the limit", async () => {
    const f = await fixture();
    const owner = f.ownersCreated[0]!;
    owner.discover.mockResolvedValue({ ...snapshot, panes: single(256) });
    expect((await attach(f, {})).response.status).toBe(200);
    expect((await f.request(inventoryPath(f))).status).toBe(200);
    owner.issue.mockClear();
    // Whatever else is wrong with the catalog, the count is what the user can act on.
    for (const catalogIssue of [null, "missing-semantic-stamp"]) {
      owner.discover.mockResolvedValue({ ...snapshot, catalogIssue, panes: single(257) });
      for (const response of [
        (await attach(f, {})).response,
        await f.request(inventoryPath(f)),
        await f.request(`${f.scope(f.a)}/inventory/same`),
      ]) {
        expect(response.status).toBe(413);
        expect(await response.json()).toEqual({
          error: { code: "too-many-panes", count: 257, limit: 256 },
        });
      }
    }
    expect(owner.issue).not.toHaveBeenCalled();
  });

  it("does not count floating panes, which an inventory leaves out (#882)", async () => {
    const f = await fixture();
    const panes = single(257).map((entry, i) => (i === 256 ? { ...entry, floating: true } : entry));
    f.ownersCreated[0]!.discover.mockResolvedValue({ ...snapshot, panes });
    expect((await attach(f, {})).response.status).toBe(200);
  });

  it("never answers an empty success for a session whose panes are all unavailable", async () => {
    const f = await fixture();
    const owner = f.ownersCreated[0]!;
    owner.discover.mockResolvedValue({ ...snapshot, catalogIssue: "missing-semantic-stamp" });
    for (const response of [(await attach(f, {})).response, await f.request(inventoryPath(f))]) {
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({
        error: { code: "panes-unavailable", reason: "missing-semantic-stamp" },
      });
    }
    expect(owner.issue).not.toHaveBeenCalled();
  });

  it("answers not-verified, which can pass, with 503 and that reason", async () => {
    const f = await fixture();
    const owner = f.ownersCreated[0]!;
    owner.discover.mockResolvedValue({
      ...snapshot,
      catalogIssue: "missing-semantic-stamp",
      refusal: "not-verified",
    });
    for (const response of [(await attach(f, {})).response, await f.request(inventoryPath(f))]) {
      expect(response.status).toBe(503);
      expect(response.headers.get(REFUSAL_HEADER)).toBeNull();
      expect(await response.json()).toEqual({
        error: { code: "panes-unavailable", reason: "not-verified" },
      });
    }
    expect(owner.issue).not.toHaveBeenCalled();
  });

  // Apps up to 2.9.32 stop on an empty list and ask again after an error, and
  // refuse a field they don't know: the reason can only be in a header.
  it("answers a session that shares windows as 2.9.32 did, with the reason in a header", async () => {
    const f = await fixture();
    const owner = f.ownersCreated[0]!;
    owner.discover.mockResolvedValue({
      ...snapshot,
      catalogIssue: "duplicate-runtime-pane-binding",
      refusal: "shares-windows",
    });
    const attached = (await attach(f, {})).response;
    const listed = await f.request(inventoryPath(f));
    const listedV1 = await f.request(`${f.scope(f.a)}/inventory/same`);
    for (const response of [attached, listed, listedV1]) {
      expect(response.status).toBe(200);
      // The Mac app reads this name, so it is spelled out here.
      expect(response.headers.get("x-tmux-ide-refusal")).toBe("shares-windows");
    }
    const body = await attached.json();
    expect(Object.keys(body).sort()).toEqual([
      "inventory",
      "issue",
      "liveSessionId",
      "selection",
      "server",
      "version",
      "workspaceName",
    ]);
    expect(body).toMatchObject({
      version: 1,
      inventory: { semanticPaneIds: [], windows: [] },
      selection: null,
      issue: null,
    });
    const { resource } = await listed.json();
    expect(resource).toMatchObject({ semanticPaneIds: [], windows: [] });
    const v1 = await listedV1.json();
    expect(v1.resource).toMatchObject({ semanticPaneIds: [] });
    expect(v1.resource).not.toHaveProperty("windows");
    expect(owner.issue).not.toHaveBeenCalled();
  });

  it("opens a session without the header, and one with no pane in its layout as empty", async () => {
    const f = await fixture();
    const owner = f.ownersCreated[0]!;
    expect((await attach(f, {})).response.headers.get(REFUSAL_HEADER)).toBeNull();
    const floating = { ...single(1)[0]!, floating: true };
    for (const panes of [[], [floating]]) {
      // Nothing is unavailable: there is nothing to list.
      owner.discover.mockResolvedValue({
        ...snapshot,
        catalogIssue: "missing-semantic-stamp",
        panes,
      });
      for (const response of [(await attach(f, {})).response, await f.request(inventoryPath(f))]) {
        expect(response.status).toBe(200);
        expect(response.headers.get(REFUSAL_HEADER)).toBeNull();
      }
    }
  });

  it("gives the reason of a pane in the layout, not of a floating one", async () => {
    const f = await fixture();
    const [first, second] = single(2);
    const floating = { ...first!, floating: true };
    const unstamped = { ...second!, semanticPaneId: null };
    const discover = f.ownersCreated[0]!.discover;
    // An available floating pane does not make the session one that opens.
    discover.mockResolvedValue({ ...snapshot, panes: [floating, unstamped] });
    const alone = (await attach(f, {})).response;
    expect(alone.status).toBe(503);
    const { error } = await alone.json();
    // Nor does the reason of an unavailable one stand for the session.
    discover.mockResolvedValue({
      ...snapshot,
      panes: [{ ...floating, semanticPaneId: "not a pane id" }, unstamped],
    });
    expect(await (await attach(f, {})).response.json()).toEqual({ error });
  });

  it("answers workspace-not-found when the opened session has no inventory", async () => {
    const f = await fixture();
    const owner = f.ownersCreated[0]!;
    owner.discover.mockResolvedValue(null);
    const { response } = await attach(f, {});
    expect(response.status).toBe(404);
    expect(owner.issue).not.toHaveBeenCalled();
  });
});
