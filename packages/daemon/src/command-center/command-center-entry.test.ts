import { mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { getRequestListener } from "@hono/node-server";
import {
  COMMAND_CENTER_TOKEN_ENV,
  commandCenterStartupLines,
  createCommandCenterApp,
  resolveCommandCenterAccess,
  startCommandCenter,
} from "./index.ts";

/**
 * `tmux-ide command-center` binds loopback unless a host is given, and every
 * bind needs an access token, generated into a 0600 file when none is
 * supplied. The token itself is never printed.
 */

const servers: Server[] = [];
const dirs: string[] = [];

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
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "tmux-ide-cc-"));
  dirs.push(dir);
  return dir;
}

async function start(options: Parameters<typeof startCommandCenter>[0]) {
  const lines: string[] = [];
  const server = await startCommandCenter({ port: 0, log: (line) => lines.push(line), ...options });
  servers.push(server);
  const address = server.address() as AddressInfo;
  return { address, lines };
}

/**
 * Serves the app a non-loopback command center would serve, on loopback, so
 * the test opens no port beyond this machine.
 */
async function serveOnLoopback(access: ReturnType<typeof resolveCommandCenterAccess>) {
  const server = createServer(getRequestListener(createCommandCenterApp(access).fetch));
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return (server.address() as AddressInfo).port;
}

function mintToken(port: number, headers: Record<string, string> = {}): Promise<Response> {
  return fetch(`http://127.0.0.1:${port}/api/auth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify({ userId: "command-center-test" }),
  });
}

describe("tmux-ide command-center access", () => {
  it("binds loopback when no host is given", async () => {
    const { address } = await start({ tokenFile: join(tempDir(), "command-center-token") });
    expect(address.address).toBe("127.0.0.1");
  });

  it("requires the token on loopback too", async () => {
    const tokenFile = join(tempDir(), "command-center-token");
    const { address } = await start({ tokenFile });
    const token = readFileSync(tokenFile, "utf8").trim();
    expect(token.length).toBeGreaterThanOrEqual(43);
    expect((await mintToken(address.port)).status).toBe(401);
    expect((await mintToken(address.port, { Authorization: "Bearer wrong" })).status).toBe(401);
    expect((await mintToken(address.port, { Authorization: `Bearer ${token}` })).status).toBe(200);
    const ipv6 = resolveCommandCenterAccess(
      { hostname: "::1", token: "given-token-0123456789" },
      {},
    );
    expect(ipv6.token).toBe("given-token-0123456789");
  });

  it("requires the generated token on a non-loopback host and writes it to a 0600 file", async () => {
    const tokenFile = join(tempDir(), "state", "command-center-token");
    const access = resolveCommandCenterAccess({ hostname: "0.0.0.0", tokenFile }, {});
    expect(access.tokenFile).toBe(tokenFile);
    const token = readFileSync(tokenFile, "utf8").trim();
    expect(token).toBe(access.token);
    expect(token.length).toBeGreaterThanOrEqual(43);
    expect(statSync(tokenFile).mode & 0o777).toBe(0o600);
    expect(statSync(join(tokenFile, "..")).mode & 0o777).toBe(0o700);

    const port = await serveOnLoopback(access);
    expect((await mintToken(port)).status).toBe(401);
    expect((await mintToken(port, { Authorization: "Bearer wrong" })).status).toBe(401);
    expect((await mintToken(port, { Authorization: `Bearer ${token}` })).status).toBe(200);
  });

  it("uses a given token and writes no file", async () => {
    const tokenFile = join(tempDir(), "command-center-token");
    const access = resolveCommandCenterAccess(
      { hostname: "192.0.2.10", token: "given-token-0123456789", tokenFile },
      {},
    );
    expect(access).toEqual({
      hostname: "192.0.2.10",
      token: "given-token-0123456789",
      tokenFile: null,
    });
    expect(() => statSync(tokenFile)).toThrow();
    const port = await serveOnLoopback(access);
    expect((await mintToken(port)).status).toBe(401);
    expect((await mintToken(port, { Authorization: "Bearer given-token-0123456789" })).status).toBe(
      200,
    );
  });

  it("prints where the token is, never the token", () => {
    const generated = commandCenterStartupLines(
      { hostname: "0.0.0.0", token: "secret-value-0123456789", tokenFile: "/state/cc-token" },
      4000,
    ).join("\n");
    expect(generated).toContain("/state/cc-token");
    expect(generated).toContain("Authorization: Bearer <token>");
    expect(generated).not.toContain("secret-value-0123456789");
    const given = commandCenterStartupLines(
      { hostname: "0.0.0.0", token: "secret-value-0123456789", tokenFile: null },
      4000,
    ).join("\n");
    expect(given).toContain(COMMAND_CENTER_TOKEN_ENV);
    expect(given).not.toContain("secret-value-0123456789");
  });

  it("takes the token from the environment", () => {
    const access = resolveCommandCenterAccess(
      { hostname: "0.0.0.0", tokenFile: join(tempDir(), "unused") },
      { [COMMAND_CENTER_TOKEN_ENV]: "env-token-0123456789" },
    );
    expect(access).toEqual({ hostname: "0.0.0.0", token: "env-token-0123456789", tokenFile: null });
  });

  it("never writes the token through a symlink", () => {
    const dir = tempDir();
    const target = join(dir, "elsewhere");
    writeFileSync(target, "untouched\n");
    const tokenFile = join(dir, "command-center-token");
    symlinkSync(target, tokenFile);
    expect(() => resolveCommandCenterAccess({ hostname: "0.0.0.0", tokenFile }, {})).toThrow();
    expect(readFileSync(target, "utf8")).toBe("untouched\n");
  });

  it("refuses a cross-origin page on loopback, even with the token", async () => {
    const { address } = await start({ token: "given-token-0123456789" });
    const auth = { Authorization: "Bearer given-token-0123456789" };
    expect((await mintToken(address.port, { Origin: "http://evil.example", ...auth })).status).toBe(
      403,
    );
    expect((await mintToken(address.port, auth)).status).toBe(200);
  });
});
