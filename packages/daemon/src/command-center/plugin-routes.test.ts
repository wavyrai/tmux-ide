import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { getRequestListener } from "@hono/node-server";
import { Hono } from "hono";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mountPluginRoutes, type PluginRouteBackend } from "./plugin-routes.ts";

const status = { host: { running: true, pid: 42, restarts: 0 }, plugins: [] };

function setup(backend: PluginRouteBackend | null = null, ownerToken: string | null = "owner") {
  const app = new Hono();
  mountPluginRoutes(app, { ownerToken, backend });
  const request = (path: string, init: RequestInit = {}, token: string | null = "owner") =>
    app.request(path, {
      ...init,
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(init.body ? { "Content-Type": "application/json" } : {}),
      },
    });
  return { request };
}

function backend(): PluginRouteBackend & {
  [K in keyof PluginRouteBackend]: ReturnType<typeof vi.fn>;
} {
  return {
    status: vi.fn(() => status),
    reload: vi.fn(async () => status),
    run: vi.fn(async () => ({ ok: true, values: [2], logs: [] })),
  };
}

describe("plugin routes", () => {
  it("require the owner capability on every route", async () => {
    const b = backend();
    const { request } = setup(b);
    for (const [path, init] of [
      ["/api/v2/plugins", {}],
      ["/api/v2/plugins/reload", { method: "POST", body: "{}" }],
      ["/api/v2/lua/run", { method: "POST", body: JSON.stringify({ code: "return 1" }) }],
    ] as const) {
      expect((await request(path, init, null)).status).not.toBe(200);
      expect((await request(path, init, "someone-else")).status).not.toBe(200);
    }
    expect(b.status).not.toHaveBeenCalled();
    expect(b.reload).not.toHaveBeenCalled();
    expect(b.run).not.toHaveBeenCalled();
  });

  it("refuse any browser request, even with the owner credential", async () => {
    const b = backend();
    const app = new Hono();
    mountPluginRoutes(app, { ownerToken: "owner", backend: b });
    const browserHeaders: Record<string, string>[] = [
      { Origin: "https://evil.example" },
      { Origin: "null" },
      { Origin: "http://127.0.0.1:4000" },
      { Origin: "tmux-ide://app" },
      { Origin: "" },
      { "Sec-Fetch-Site": "same-origin" },
      { "Sec-Fetch-Site": "same-site" },
      { "Sec-Fetch-Site": "cross-site" },
      { "Sec-Fetch-Site": "none" },
      { "Sec-Fetch-Site": "same-origin", "Sec-Fetch-Mode": "cors" },
    ];
    for (const extra of browserHeaders) {
      for (const [path, init] of [
        ["/api/v2/plugins", {}],
        ["/api/v2/plugins/reload", { method: "POST", body: "{}" }],
        ["/api/v2/lua/run", { method: "POST", body: JSON.stringify({ code: "return 1" }) }],
      ] as const) {
        const response = await app.request(path, {
          ...init,
          headers: { Authorization: "Bearer owner", "Content-Type": "application/json", ...extra },
        });
        expect(response.status, `${path} ${JSON.stringify(extra)}`).toBe(403);
      }
    }
    expect(b.status).not.toHaveBeenCalled();
    expect(b.reload).not.toHaveBeenCalled();
    expect(b.run).not.toHaveBeenCalled();
  });

  it("serve a non-browser client that sends other Sec-Fetch headers (Node's fetch)", async () => {
    const b = backend();
    const app = new Hono();
    mountPluginRoutes(app, { ownerToken: "owner", backend: b });
    for (const extra of [
      { "Sec-Fetch-Mode": "cors" },
      { "Sec-Fetch-Mode": "cors", "Sec-Fetch-Dest": "empty" },
      { "Sec-Fetch-User": "?1" },
    ]) {
      const response = await app.request("/api/v2/plugins", {
        headers: { Authorization: "Bearer owner", ...extra },
      });
      expect(response.status, JSON.stringify(extra)).toBe(200);
    }
  });

  it("are unavailable when the daemon has no owner token", async () => {
    const { request } = setup(backend(), null);
    expect((await request("/api/v2/plugins")).status).toBe(503);
  });

  it("answer 503 when the daemon runs without plugins", async () => {
    const { request } = setup(null);
    const response = await request("/api/v2/plugins");
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: "Plugins are not enabled in this daemon" });
  });

  it("return status, reload one plugin and run code", async () => {
    const b = backend();
    const { request } = setup(b);
    const list = await request("/api/v2/plugins");
    expect(list.headers.get("cache-control")).toBe("no-store");
    expect(await list.json()).toEqual({ ok: true, ...status });
    expect(
      (
        await request("/api/v2/plugins/reload", {
          method: "POST",
          body: JSON.stringify({ name: "tasks" }),
        })
      ).status,
    ).toBe(200);
    expect(b.reload).toHaveBeenCalledWith("tasks");
    expect((await request("/api/v2/plugins/reload", { method: "POST" })).status).toBe(200);
    expect(b.reload).toHaveBeenLastCalledWith(undefined);
    const run = await request("/api/v2/lua/run", {
      method: "POST",
      body: JSON.stringify({ code: "return 1 + 1", chunkName: "=cli", budgetMs: 500 }),
    });
    expect(await run.json()).toEqual({ result: { ok: true, values: [2], logs: [] } });
    expect(b.run).toHaveBeenCalledWith("return 1 + 1", { chunkName: "=cli", budgetMs: 500 });
  });

  it("reject malformed and oversized requests before reaching the backend", async () => {
    const b = backend();
    const { request } = setup(b);
    const post = (path: string, body: string) => request(path, { method: "POST", body });
    expect((await post("/api/v2/plugins/reload", "{")).status).toBe(400);
    expect((await post("/api/v2/plugins/reload", JSON.stringify({ name: 1 }))).status).toBe(400);
    expect((await post("/api/v2/lua/run", JSON.stringify({}))).status).toBe(400);
    expect((await post("/api/v2/lua/run", JSON.stringify({ code: "x", extra: 1 }))).status).toBe(
      400,
    );
    expect(
      (await post("/api/v2/lua/run", JSON.stringify({ code: "x", chunkName: "plain" }))).status,
    ).toBe(400);
    expect((await post("/api/v2/lua/run", JSON.stringify({ code: "x", budgetMs: 5 }))).status).toBe(
      400,
    );
    expect(
      (await post("/api/v2/lua/run", JSON.stringify({ code: "x".repeat(1024 * 1024 + 8192) })))
        .status,
    ).toBe(413);
    expect(b.reload).not.toHaveBeenCalled();
    expect(b.run).not.toHaveBeenCalled();
  });
});

describe("plugin routes in the daemon app", () => {
  it("refuse the shared remote-access token on a network listener and accept only the owner", async () => {
    const { createApp } = await import("./server.ts");
    const b = backend();
    const app = createApp({
      remoteAccess: {
        bindHostname: "0.0.0.0",
        token: "remote-access-token-1234",
        localBypassToken: "owner-token-123456789",
        ownerToken: "owner-token-123456789",
      },
      pluginBackend: b,
    });
    const run = (token: string | null) =>
      app.request("/api/v2/lua/run", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({ code: "return 1" }),
      });
    expect((await run(null)).status).toBe(401);
    expect((await run("remote-access-token-1234")).status).toBe(401);
    expect((await run("wrong")).status).toBe(401);
    expect(b.run).not.toHaveBeenCalled();
    expect((await run("owner-token-123456789")).status).toBe(200);
    expect(b.run).toHaveBeenCalledOnce();
  });
});

describe("plugin routes over real HTTP", () => {
  const servers: Server[] = [];
  afterEach(async () => {
    await Promise.all(
      servers.splice(0).map(
        (server) =>
          new Promise<void>((resolve) => {
            server.closeAllConnections();
            server.close(() => resolve());
          }),
      ),
    );
  });

  // Node's own fetch, as the CLI uses it: it adds `Sec-Fetch-Mode: cors`.
  it("serve Node's fetch with the owner credential", async () => {
    const app = new Hono();
    const seen: Array<string | undefined> = [];
    app.use("*", async (c, next) => {
      seen.push(c.req.header("sec-fetch-mode"));
      await next();
    });
    mountPluginRoutes(app, { ownerToken: "owner", backend: backend() });
    const server = createServer(getRequestListener(app.fetch));
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    const response = await fetch(`http://127.0.0.1:${port}/api/v2/plugins`, {
      headers: { Authorization: "Bearer owner" },
    });
    expect(response.status).toBe(200);
    expect(seen).toEqual(["cors"]);
  });
});
