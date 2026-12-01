import { createServer } from "node:net";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { SERVER_BIND_HOST, start, type StartedTmuxIdeServer } from "./index.ts";

describe("legacy standalone server boundary", () => {
  it("is restricted to loopback while it remains available for compatibility", () => {
    expect(SERVER_BIND_HOST).toBe("127.0.0.1");
  });
});

describe("legacy standalone server /ws/pty", () => {
  let running: StartedTmuxIdeServer | null = null;
  afterEach(async () => {
    await running?.close();
    running = null;
    vi.restoreAllMocks();
  });

  async function freePort(): Promise<number> {
    const probe = createServer();
    await new Promise<void>((resolve) => probe.listen(0, SERVER_BIND_HOST, resolve));
    const { port } = probe.address() as AddressInfo;
    await new Promise<void>((resolve) => probe.close(() => resolve()));
    return port;
  }

  function upgrade(port: number, headers: Record<string, string>): Promise<string> {
    return new Promise((resolve) => {
      const socket = new WebSocket(`ws://${SERVER_BIND_HOST}:${port}/ws/pty/standalone-test`, {
        headers,
      });
      socket.on("open", () => {
        socket.terminate();
        resolve("open");
      });
      socket.on("unexpected-response", (_req, res) => {
        socket.terminate();
        resolve(`http-${res.statusCode ?? 0}`);
      });
      socket.on("error", () => undefined);
    });
  }

  it("refuses every browser request, its own origin included", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const port = await freePort();
    running = await start(port);
    expect(await upgrade(port, { Origin: "http://evil.example" })).toBe("http-403");
    expect(await upgrade(port, { Origin: `http://${SERVER_BIND_HOST}:${port}` })).toBe("http-403");
    expect(await upgrade(port, { "Sec-Fetch-Site": "cross-site" })).toBe("http-403");
    expect(await upgrade(port, {})).toBe("open");
  });
});
