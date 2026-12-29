import { describe, expect, it } from "vitest";

import cases from "./capability-request.cases.json" with { type: "json" };
import { createApp } from "./server.ts";

const OWNER = "capability-owner";

describe("daemon capability negotiation", () => {
  // The Mac app's SSH route check sends the first case. Its Rust tests hold their
  // fake daemon to this same file (tmux_ssh/fake_daemon.rs, #1012).
  it.each(cases)("answers $name with $status", async ({ method, bearer, body, status }) => {
    const app = createApp({ remoteAccess: { ownerToken: OWNER } });
    const token = bearer === "owner" ? OWNER : bearer;
    const response = await app.request("http://localhost/api/v2/capabilities", {
      method,
      headers: {
        "Content-Type": "application/json",
        ...(token === null ? {} : { Authorization: `Bearer ${token}` }),
      },
      body,
    });
    expect(response.status).toBe(status);
  });

  it("requires private owner authority", async () => {
    const app = createApp({ remoteAccess: { ownerToken: OWNER } });
    const response = await app.request("http://localhost/api/v2/capabilities", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    expect(response.status).toBe(401);
  });

  it("stamps actual backend availability with daemon identity", async () => {
    const daemonIdentity = {
      productVersion: "test",
      instanceId: "20000000-0000-4000-8000-000000000002",
      startedAt: "2026-07-22T00:00:00.000Z",
    };
    for (const available of [false, true]) {
      const app = createApp({
        remoteAccess: { ownerToken: OWNER },
        daemonIdentity,
        appWindowMutationBackend: available ? { mutate: async () => Promise.reject() } : undefined,
      });
      const response = await app.request("http://localhost/api/v2/capabilities", {
        method: "POST",
        headers: { Authorization: `Bearer ${OWNER}`, "Content-Type": "application/json" },
        body: "{}",
      });
      expect(await response.json()).toMatchObject({
        status: "ok",
        daemon: { instanceId: daemonIdentity.instanceId },
        capabilities: { appWindowMutation: { available } },
      });
    }
  });
  it("only includes window viewport capability when explicitly requested", async () => {
    const app = createApp({ remoteAccess: { ownerToken: OWNER } });
    const read = async (query: string) =>
      (
        await app.request(`http://localhost/api/v2/capabilities${query}`, {
          method: "POST",
          headers: { Authorization: `Bearer ${OWNER}`, "Content-Type": "application/json" },
          body: "{}",
        })
      ).json();
    expect((await read("")).capabilities).not.toHaveProperty("semanticWindowViewport");
    expect((await read("?windowViewport=1")).capabilities.semanticWindowViewport).toEqual({
      available: false,
      reason: "This daemon has no pane-stream backend.",
    });
  });
  it("withholds scoped fitting until cross-window sizing is qualified", async () => {
    const app = createApp({
      remoteAccess: { ownerToken: OWNER },
      paneStreamIssueBackend: {
        issue: async () => {
          throw new Error("not called");
        },
      },
    });
    const response = await app.request("http://localhost/api/v2/capabilities?windowViewport=1", {
      method: "POST",
      headers: { Authorization: `Bearer ${OWNER}`, "Content-Type": "application/json" },
      body: "{}",
    });
    expect((await response.json()).capabilities.semanticWindowViewport).toEqual({
      available: false,
      reason: "Window fitting is awaiting isolated sizing qualification.",
    });
  });
  it("advertises native surfaces only on opt-in and while the current provider is available", async () => {
    let available = false;
    const app = createApp({
      remoteAccess: { ownerToken: OWNER },
      paneStreamIssueBackend: {
        issue: async () => {
          throw new Error("not called");
        },
      },
      nativeSurfaceProviderAvailable: () => available,
      nativeSurfaceProviderSupported: () => true,
    });
    const read = async (query: string, token = OWNER) =>
      app.request(`/api/v2/capabilities${query}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: "{}",
      });
    expect((await (await read("")).json()).capabilities).not.toHaveProperty("nativeSurfaces");
    expect((await (await read("?nativeSurfaces=1")).json()).capabilities.nativeSurfaces).toEqual({
      available: false,
      protocolVersion: 116,
      supported: true,
    });
    available = true;
    expect((await (await read("?nativeSurfaces=1")).json()).capabilities.nativeSurfaces).toEqual({
      available: true,
      protocolVersion: 116,
      supported: true,
    });
    expect((await read("?nativeSurfaces=1", "remote-access-token")).status).toBe(401);
    available = false;
    expect(
      (await (await read("?nativeSurfaces=1")).json()).capabilities.nativeSurfaces.available,
    ).toBe(false);
  });
  it("advertises many-pane (126) only on opt-in and only with a pane-stream backend (#975)", async () => {
    const read = async (app: ReturnType<typeof createApp>, query: string) =>
      (
        await app.request(`/api/v2/capabilities${query}`, {
          method: "POST",
          headers: { Authorization: `Bearer ${OWNER}`, "Content-Type": "application/json" },
          body: "{}",
        })
      ).json();
    const streams = createApp({
      remoteAccess: { ownerToken: OWNER },
      paneStreamIssueBackend: {
        issue: async () => {
          throw new Error("not called");
        },
      },
    });
    expect((await read(streams, "")).capabilities).not.toHaveProperty("manyPane");
    expect((await read(streams, "?manyPane=1")).capabilities.manyPane).toEqual({
      supported: true,
      protocolVersion: 126,
    });
    const none = createApp({ remoteAccess: { ownerToken: OWNER } });
    expect((await read(none, "?manyPane=1")).capabilities).not.toHaveProperty("manyPane");
  });

  it("advertises the bridge only on opt-in and only while it is attached", async () => {
    let attached = true;
    const app = createApp({
      remoteAccess: { ownerToken: OWNER },
      remoteBridgeAvailable: () => attached,
    });
    const read = async (query: string) =>
      (
        await app.request(`/api/v2/capabilities${query}`, {
          method: "POST",
          headers: { Authorization: `Bearer ${OWNER}`, "Content-Type": "application/json" },
          body: "{}",
        })
      ).json();
    expect((await read("")).capabilities).not.toHaveProperty("remoteBridge");
    expect((await read("?remoteBridge=1")).capabilities.remoteBridge).toEqual({
      version: 1,
      path: "/api/v2/bridge",
      features: ["clipboard-write"],
    });
    expect(
      (await read("?remoteBridge=1&nativeSurfaces=1")).capabilities.remoteBridge,
    ).toBeDefined();
    attached = false;
    expect((await read("?remoteBridge=1")).capabilities).not.toHaveProperty("remoteBridge");
    // A daemon built without the bridge says nothing about it.
    const bare = createApp({ remoteAccess: { ownerToken: OWNER } });
    const answer = await (
      await bare.request("/api/v2/capabilities?remoteBridge=1", {
        method: "POST",
        headers: { Authorization: `Bearer ${OWNER}`, "Content-Type": "application/json" },
        body: "{}",
      })
    ).json();
    expect(answer.capabilities).not.toHaveProperty("remoteBridge");
  });
  it("advertises port forwarding only on opt-in and only while it is switched on", async () => {
    let available = true;
    const app = createApp({
      remoteAccess: { ownerToken: OWNER },
      portForwardAvailable: () => available,
    });
    const read = async (query: string) =>
      (
        await app.request(`/api/v2/capabilities${query}`, {
          method: "POST",
          headers: { Authorization: `Bearer ${OWNER}`, "Content-Type": "application/json" },
          body: "{}",
        })
      ).json();
    expect((await read("")).capabilities).not.toHaveProperty("portForward");
    expect((await read("?portForward=1")).capabilities.portForward).toEqual({
      version: 1,
      path: "/api/v2/port",
    });
    expect((await read("?portForward=1&remoteBridge=1")).capabilities.portForward).toBeDefined();
    available = false;
    expect((await read("?portForward=1")).capabilities).not.toHaveProperty("portForward");
    const bare = createApp({ remoteAccess: { ownerToken: OWNER } });
    const answer = await (
      await bare.request("/api/v2/capabilities?portForward=1", {
        method: "POST",
        headers: { Authorization: `Bearer ${OWNER}`, "Content-Type": "application/json" },
        body: "{}",
      })
    ).json();
    expect(answer.capabilities).not.toHaveProperty("portForward");
  });
  it("says that a session can be renamed while it is open, when asked", async () => {
    const app = createApp({ remoteAccess: { ownerToken: OWNER } });
    const read = async (query: string) =>
      (
        await app.request(`/api/v2/capabilities${query}`, {
          method: "POST",
          headers: { Authorization: `Bearer ${OWNER}`, "Content-Type": "application/json" },
          body: "{}",
        })
      ).json();
    expect((await read("")).capabilities).not.toHaveProperty("sessionRename");
    expect((await read("?sessionRename=1")).capabilities.sessionRename).toEqual({
      version: 1,
      whileOpen: true,
    });
  });
  it("advertises the chat lane only on opt-in and only while it is attached", async () => {
    let attached = true;
    const app = createApp({
      remoteAccess: { ownerToken: OWNER },
      chatLaneAvailable: () => attached,
    });
    const read = async (target: typeof app, query: string) =>
      (
        await target.request(`/api/v2/capabilities${query}`, {
          method: "POST",
          headers: { Authorization: `Bearer ${OWNER}`, "Content-Type": "application/json" },
          body: "{}",
        })
      ).json();
    expect((await read(app, "")).capabilities).not.toHaveProperty("chatLane");
    expect((await read(app, "?chatLane=1")).capabilities.chatLane).toEqual({
      version: 1,
      path: "/api/v2/chat",
      features: ["subscribe", "commands"],
    });
    expect((await read(app, "?chatLane=1&remoteBridge=1")).capabilities.chatLane).toBeDefined();
    attached = false;
    expect((await read(app, "?chatLane=1")).capabilities).not.toHaveProperty("chatLane");
    const bare = createApp({ remoteAccess: { ownerToken: OWNER } });
    expect((await read(bare, "?chatLane=1")).capabilities).not.toHaveProperty("chatLane");
  });
  it("advertises uploads only on opt-in, only where the route is mounted, only with an owner token", async () => {
    const read = async (target: ReturnType<typeof createApp>, query: string) =>
      target.request(`/api/v2/capabilities${query}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${OWNER}`, "Content-Type": "application/json" },
        body: "{}",
      });
    const app = createApp({ remoteAccess: { ownerToken: OWNER }, uploads: {} });
    expect((await (await read(app, "")).json()).capabilities).not.toHaveProperty("uploads");
    expect((await (await read(app, "?uploads=1")).json()).capabilities.uploads).toEqual({
      version: 1,
      path: "/api/v2/uploads",
      maxBytes: 32 * 1024 * 1024,
    });
    expect(
      (await (await read(app, "?uploads=1&portForward=1")).json()).capabilities.uploads,
    ).toBeDefined();
    const bare = createApp({ remoteAccess: { ownerToken: OWNER } });
    expect((await (await read(bare, "?uploads=1")).json()).capabilities).not.toHaveProperty(
      "uploads",
    );
    const ownerless = createApp({ remoteAccess: { ownerToken: null }, uploads: {} });
    const refused = await read(ownerless, "?uploads=1");
    expect(refused.status).toBe(503);
    expect(await refused.text()).not.toContain("uploads");
  });
});
