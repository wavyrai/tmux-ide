import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { getRequestListener } from "@hono/node-server";
import { afterEach, describe, expect, it } from "vitest";
import { createApp, type CreateAppOptions } from "./server.ts";

/**
 * Every `/api/*` request needs one of the daemon's credentials, loopback
 * included: any local account can reach loopback, so the bind alone is not a
 * credential.
 */

const BYPASS = "local-bypass-credential-0123456789";
const OWNER = "owner-credential-0123456789abcdef";
const REMOTE = "remote-credential-0123456789abcd";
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

async function serve(remoteAccess: CreateAppOptions["remoteAccess"]): Promise<number> {
  const app = createApp(remoteAccess ? { remoteAccess } : {});
  const server = createServer(getRequestListener(app.fetch));
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return (server.address() as AddressInfo).port;
}

// A route behind the bearer gate with no owner gate of its own and no tmux.
function mintToken(port: number, headers: Record<string, string> = {}, query = "") {
  return fetch(`http://127.0.0.1:${port}/api/auth/token${query}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify({ userId: "api-credential-test" }),
  });
}

const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });
const flipCase = (value: string) =>
  [...value].map((c) => (c === c.toUpperCase() ? c.toLowerCase() : c.toUpperCase())).join("");

describe("/api credential on a loopback daemon", () => {
  const loopback = { bindHostname: "127.0.0.1", localBypassToken: BYPASS, ownerToken: OWNER };

  it("refuses a request with no credential", async () => {
    const port = await serve(loopback);
    const response = await mintToken(port);
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "A daemon credential is required" });
  });

  it("refuses a wrong, truncated or empty credential", async () => {
    const port = await serve(loopback);
    expect((await mintToken(port, bearer("wrong"))).status).toBe(401);
    expect((await mintToken(port, bearer(BYPASS.slice(0, -1)))).status).toBe(401);
    expect((await mintToken(port, bearer(`${BYPASS}x`))).status).toBe(401);
    expect((await mintToken(port, { Authorization: "Bearer " })).status).toBe(401);
    expect((await mintToken(port, { Authorization: BYPASS })).status).toBe(401);
    // Exact means case and whitespace too (HTTP strips trailing whitespace).
    for (const token of [BYPASS, OWNER]) {
      expect((await mintToken(port, bearer(flipCase(token)))).status).toBe(401);
      expect((await mintToken(port, bearer(` ${token}`))).status).toBe(401);
      expect((await mintToken(port, bearer(`\t${token}`))).status).toBe(401);
    }
  });

  it("serves the local bypass and the owner credential", async () => {
    const port = await serve(loopback);
    expect((await mintToken(port, bearer(BYPASS))).status).toBe(200);
    expect((await mintToken(port, bearer(OWNER))).status).toBe(200);
  });

  it("never reads a credential from the URL, even the right one", async () => {
    const port = await serve(loopback);
    expect((await mintToken(port, {}, `?token=${BYPASS}`)).status).toBe(401);
    expect((await mintToken(port, {}, `?token=${OWNER}`)).status).toBe(401);
    const remotePort = await serve({ bindHostname: "0.0.0.0", token: REMOTE });
    expect((await mintToken(remotePort, {}, `?token=${REMOTE}`)).status).toBe(401);
    expect((await mintToken(remotePort, bearer(REMOTE))).status).toBe(200);
  });

  it.each(["127.0.0.1", "localhost", "::1"])(
    "does not take a remote-access token on a loopback bind (%s)",
    async (bindHostname) => {
      const port = await serve({ ...loopback, bindHostname, token: REMOTE });
      expect((await mintToken(port, bearer(REMOTE))).status).toBe(401);
      expect((await mintToken(port, bearer(BYPASS))).status).toBe(200);
    },
  );

  it("treats an app with no bind as loopback", async () => {
    const port = await serve({ token: REMOTE, localBypassToken: BYPASS });
    expect((await mintToken(port, bearer(REMOTE))).status).toBe(401);
    expect((await mintToken(port, bearer(BYPASS))).status).toBe(200);
  });

  it("stays closed when the only configured credential is empty", async () => {
    const port = await serve({ bindHostname: "127.0.0.1", localBypassToken: "" });
    expect((await mintToken(port)).status).toBe(401);
    expect((await mintToken(port, { Authorization: "Bearer " })).status).toBe(401);
    expect((await mintToken(port, {}, "?token=")).status).toBe(401);
  });
});

describe("/api credential on a remote-bound daemon", () => {
  const remote = { bindHostname: "0.0.0.0", token: REMOTE, localBypassToken: BYPASS };

  it("serves the remote token and the local bypass, nothing else", async () => {
    const port = await serve(remote);
    expect((await mintToken(port)).status).toBe(401);
    expect((await mintToken(port, bearer("wrong"))).status).toBe(401);
    expect((await mintToken(port, { Authorization: "Bearer " })).status).toBe(401);
    for (const token of [REMOTE, BYPASS]) {
      expect((await mintToken(port, bearer(token.slice(0, -1)))).status).toBe(401);
      expect((await mintToken(port, bearer(`${token}x`))).status).toBe(401);
      // Case and leading whitespace count; HTTP strips trailing whitespace.
      expect((await mintToken(port, bearer(token.toUpperCase()))).status).toBe(401);
      expect((await mintToken(port, bearer(` ${token}`))).status).toBe(401);
      expect((await mintToken(port, bearer(`\t${token}`))).status).toBe(401);
    }
    expect((await mintToken(port, bearer(REMOTE))).status).toBe(200);
    expect((await mintToken(port, bearer(BYPASS))).status).toBe(200);
  });
});

describe("the browser-origin check on routes mounted before the bearer gate", () => {
  it.each([
    ["POST", "/api/v1/terminal/attachments/issue"],
    ["POST", "/api/v2/terminal/pane-streams/issue"],
    ["GET", "/api/diagnostics"],
  ])(
    "refuses a page on another origin at %s %s, even with the owner token",
    async (method, path) => {
      const port = await serve({
        bindHostname: "127.0.0.1",
        localBypassToken: BYPASS,
        ownerToken: OWNER,
      });
      const response = await fetch(`http://127.0.0.1:${port}${path}`, {
        method,
        headers: {
          Origin: "http://evil.example",
          ...bearer(OWNER),
          "Content-Type": "application/json",
        },
        ...(method === "POST" ? { body: "{}" } : {}),
      });
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ error: "Cross-site requests are refused" });
    },
  );
});
