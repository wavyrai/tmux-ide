import { createServer, type Server } from "node:http";
import { connect, type AddressInfo } from "node:net";
import { getRequestListener } from "@hono/node-server";
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "./server.ts";

/**
 * The `/api/*` loopback bypass serves the CLI and the app, never a web page:
 * a browser request from any origin other than the daemon's own is refused
 * before the route runs, and CORS answers only the daemon's own origin.
 */

const BYPASS = "local-bypass-credential-0123456789";
const OWNER = "owner-credential-0123456789abcdef";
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

async function startLoopbackApp(): Promise<number> {
  const app = createApp({
    remoteAccess: { bindHostname: "127.0.0.1", localBypassToken: BYPASS, ownerToken: BYPASS },
  });
  const server = createServer(getRequestListener(app.fetch));
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return (server.address() as AddressInfo).port;
}

// A state-changing route behind the loopback bypass that needs no tmux.
function mintToken(port: number, headers: Record<string, string>): Promise<Response> {
  return fetch(`http://127.0.0.1:${port}/api/auth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify({ userId: "cross-site-test" }),
  });
}

describe("REST gate on a network bind", () => {
  async function startNetworkApp(): Promise<number> {
    const app = createApp({
      remoteAccess: { bindHostname: "0.0.0.0", localBypassToken: BYPASS, ownerToken: OWNER },
    });
    const server = createServer(getRequestListener(app.fetch));
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    return (server.address() as AddressInfo).port;
  }

  it("takes only the exact bypass or owner token", async () => {
    const port = await startNetworkApp();
    const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });
    expect((await mintToken(port, {})).status).toBe(401);
    expect((await mintToken(port, { Authorization: "Bearer " })).status).toBe(401);
    for (const token of [BYPASS, OWNER]) {
      expect((await mintToken(port, bearer(token.slice(0, -1)))).status).toBe(401);
      expect((await mintToken(port, bearer(`${token}x`))).status).toBe(401);
      // Exact means case and whitespace too. HTTP strips trailing whitespace
      // from a header value, so only leading whitespace reaches the gate.
      expect((await mintToken(port, bearer(token.toUpperCase()))).status).toBe(401);
      expect((await mintToken(port, bearer(` ${token}`))).status).toBe(401);
      expect((await mintToken(port, bearer(`\t${token}`))).status).toBe(401);
      expect((await mintToken(port, bearer(token))).status).toBe(200);
    }
  });
});

describe("REST loopback bypass and browsers", () => {
  it("refuses a cross-origin page's request", async () => {
    const port = await startLoopbackApp();
    const response = await mintToken(port, { Origin: "http://evil.example" });
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: "Cross-site requests are refused" });
    expect((await mintToken(port, { Origin: "null" })).status).toBe(403);
  });

  it("refuses a cross-site request that carries no Origin", async () => {
    const port = await startLoopbackApp();
    const response = await fetch(`http://127.0.0.1:${port}/api/sessions`, {
      headers: { "Sec-Fetch-Site": "cross-site" },
    });
    expect(response.status).toBe(403);
  });

  it("serves the daemon's own origin, the app's scheme, and Origin-less clients with the credential", async () => {
    const port = await startLoopbackApp();
    const auth = { Authorization: `Bearer ${BYPASS}` };
    expect((await mintToken(port, { Origin: `http://127.0.0.1:${port}`, ...auth })).status).toBe(
      200,
    );
    expect((await mintToken(port, { Origin: "tmux-ide://app", ...auth })).status).toBe(200);
    expect((await mintToken(port, auth)).status).toBe(200);
  });

  it("refuses a browser request with a duplicated Host", async () => {
    const port = await startLoopbackApp();
    const status = await new Promise<string>((resolve, reject) => {
      const socket = connect(port, "127.0.0.1");
      let received = "";
      socket.setEncoding("utf8");
      socket.on("data", (chunk: string) => {
        received += chunk;
        if (received.includes("\r\n")) {
          socket.destroy();
          resolve(received.split("\r\n", 1)[0]!);
        }
      });
      socket.on("error", reject);
      socket.write(
        [
          "GET /api/sessions HTTP/1.1",
          `Host: 127.0.0.1:${port}`,
          "Host: evil.example",
          `Origin: http://127.0.0.1:${port}`,
          "Connection: close",
          "",
          "",
        ].join("\r\n"),
      );
    });
    expect(status).toBe("HTTP/1.1 403 Forbidden");
  });

  it("grants CORS to the daemon's own origin only", async () => {
    const port = await startLoopbackApp();
    const preflight = (origin: string) =>
      fetch(`http://127.0.0.1:${port}/api/auth/token`, {
        method: "OPTIONS",
        headers: {
          Origin: origin,
          "Access-Control-Request-Method": "POST",
          "Access-Control-Request-Headers": "content-type",
        },
      });
    const foreign = await preflight("http://evil.example");
    expect(foreign.headers.get("access-control-allow-origin")).toBeNull();
    const own = await preflight(`http://127.0.0.1:${port}`);
    expect(own.headers.get("access-control-allow-origin")).toBe(`http://127.0.0.1:${port}`);
    // The app is served as a non-browser client, never granted CORS.
    const app = await preflight("tmux-ide://app");
    expect(app.headers.get("access-control-allow-origin")).toBeNull();
  });

  it("refuses a Host and Origin that agree on another port than the socket's", async () => {
    const port = await startLoopbackApp();
    const status = await new Promise<string>((resolve, reject) => {
      const socket = connect(port, "127.0.0.1");
      let received = "";
      socket.setEncoding("utf8");
      socket.on("data", (chunk: string) => {
        received += chunk;
        if (received.includes("\r\n")) {
          socket.destroy();
          resolve(received.split("\r\n", 1)[0]!);
        }
      });
      socket.on("error", reject);
      socket.write(
        [
          "GET /api/sessions HTTP/1.1",
          `Host: 127.0.0.1:${port + 1}`,
          `Origin: http://127.0.0.1:${port + 1}`,
          `Authorization: Bearer ${BYPASS}`,
          "Connection: close",
          "",
          "",
        ].join("\r\n"),
      );
    });
    expect(status).toBe("HTTP/1.1 403 Forbidden");
  });
});
