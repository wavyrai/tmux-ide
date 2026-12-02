import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { connect, createServer } from "node:net";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import {
  DeprecatedServerRefusedError,
  SERVER_BIND_HOST,
  start,
  startDeprecatedServer,
  type StartedTmuxIdeServer,
} from "./index.ts";

describe("legacy standalone server boundary", () => {
  it("is restricted to loopback while it remains available for compatibility", () => {
    expect(SERVER_BIND_HOST).toBe("127.0.0.1");
  });
});

describe("legacy standalone server /ws/pty", () => {
  let running: StartedTmuxIdeServer | null = null;
  const dirs: string[] = [];
  afterEach(async () => {
    await running?.close();
    running = null;
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  function tokenFile(): string {
    const dir = mkdtempSync(join(tmpdir(), "tmux-ide-server-"));
    dirs.push(dir);
    return join(dir, "state", "server-token");
  }

  async function freePort(): Promise<number> {
    const probe = createServer();
    await new Promise<void>((resolve) => probe.listen(0, SERVER_BIND_HOST, resolve));
    const { port } = probe.address() as AddressInfo;
    await new Promise<void>((resolve) => probe.close(() => resolve()));
    return port;
  }

  function upgrade(port: number, headers: Record<string, string>, query = ""): Promise<string> {
    return new Promise((resolve) => {
      const socket = new WebSocket(
        `ws://${SERVER_BIND_HOST}:${port}/ws/pty/standalone-test${query}`,
        { headers },
      );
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

  const consoleLines: string[] = [];

  async function startAllowed() {
    consoleLines.length = 0;
    for (const method of ["log", "warn", "error", "info", "debug"] as const) {
      vi.spyOn(console, method).mockImplementation(
        (...args) => void consoleLines.push(args.join(" ")),
      );
    }
    const port = await freePort();
    const file = tokenFile();
    const lines: string[] = [];
    const started = await startDeprecatedServer({
      allowDeprecated: true,
      port,
      tokenFile: file,
      log: (line) => lines.push(line),
    });
    running = started;
    return { port, file, lines, token: readFileSync(file, "utf8").trim() };
  }

  it("refuses to start without the explicit flag", async () => {
    const file = tokenFile();
    await expect(
      startDeprecatedServer({ allowDeprecated: false, port: await freePort(), tokenFile: file }),
    ).rejects.toBeInstanceOf(DeprecatedServerRefusedError);
    expect(() => statSync(file)).toThrow();
  });

  it("refuses to start without a token", async () => {
    await expect(start(await freePort(), { token: "" })).rejects.toThrow(
      "requires an access token",
    );
  });

  it("writes this start's token to a 0600 file and prints only its path", async () => {
    const { file, lines, token } = await startAllowed();
    expect(token.length).toBeGreaterThanOrEqual(43);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(lines.join("\n")).toContain(file);
    expect(lines.join("\n")).not.toContain(token);
    expect(consoleLines.length).toBeGreaterThan(0);
    expect(consoleLines.join("\n")).not.toContain(token);
  });

  it("refuses an upgrade without this start's token", async () => {
    const { port, token } = await startAllowed();
    expect(await upgrade(port, {})).toBe("http-401");
    expect(await upgrade(port, { Authorization: "Bearer wrong" })).toBe("http-401");
    expect(await upgrade(port, { Authorization: `Bearer ${token}x` })).toBe("http-401");
    const flipped = [...token]
      .map((c) => (c === c.toUpperCase() ? c.toLowerCase() : c.toUpperCase()))
      .join("");
    expect(await upgrade(port, { Authorization: `Bearer ${flipped}` })).toBe("http-401");
    expect(await upgrade(port, { Authorization: `Bearer  ${token}` })).toBe("http-401");
    expect(await upgrade(port, { Authorization: `Bearer ${token}` })).toBe("open");
    // A token in the URL is never read, even the right one.
    expect(await upgrade(port, {}, `?token=${token}`)).toBe("http-401");
  });

  it("refuses a duplicated Authorization header", async () => {
    const { port, token } = await startAllowed();
    const status = await new Promise<string>((resolve, reject) => {
      const socket = connect(port, SERVER_BIND_HOST);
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
          "GET /ws/pty/standalone-test HTTP/1.1",
          `Host: ${SERVER_BIND_HOST}:${port}`,
          "Connection: Upgrade",
          "Upgrade: websocket",
          "Sec-WebSocket-Version: 13",
          `Sec-WebSocket-Key: ${randomBytes(16).toString("base64")}`,
          `Authorization: Bearer ${token}`,
          "Authorization: Bearer other",
          "",
          "",
        ].join("\r\n"),
      );
    });
    expect(status).toBe("HTTP/1.1 401 Unauthorized");
  });

  it("refuses every browser request, its own origin included, even with the token", async () => {
    const { port, token } = await startAllowed();
    const auth = { Authorization: `Bearer ${token}` };
    expect(await upgrade(port, { Origin: "http://evil.example", ...auth })).toBe("http-403");
    expect(await upgrade(port, { Origin: `http://${SERVER_BIND_HOST}:${port}`, ...auth })).toBe(
      "http-403",
    );
    expect(await upgrade(port, { "Sec-Fetch-Site": "cross-site", ...auth })).toBe("http-403");
  });
});
