import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getRequestListener } from "@hono/node-server";
import { deprecatedServerArgv, deprecatedServerOptions } from "../server/deprecated-server-args.ts";
import {
  COMMAND_CENTER_TOKEN_ENV,
  CommandCenterTokenError,
  commandCenterOptionsFromArgs,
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
  const warnings: string[] = [];
  const server = await startCommandCenter({
    port: 0,
    log: (line) => lines.push(line),
    warn: (line) => warnings.push(line),
    ...options,
  });
  servers.push(server);
  const address = server.address() as AddressInfo;
  return { address, lines, warnings };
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
    expect((await mintToken(port, { Authorization: "Bearer " })).status).toBe(401);
    expect((await mintToken(port, { Authorization: `Bearer ${token.slice(0, -1)}` })).status).toBe(
      401,
    );
    expect((await mintToken(port, { Authorization: `Bearer ${token}x` })).status).toBe(401);
    expect((await mintToken(port, { Authorization: `Bearer ${token}` })).status).toBe(200);
  });

  it.each(["::", "[::]", "192.168.1.5", "127.0.0.2", "LOCALHOST", "::ffff:127.0.0.1", ""])(
    "requires a token on host %j",
    async (hostname) => {
      const tokenFile = join(tempDir(), "command-center-token");
      const access = resolveCommandCenterAccess({ hostname, tokenFile }, {});
      expect(access.token).toBe(readFileSync(tokenFile, "utf8").trim());
      expect(access.tokenFile).toBe(tokenFile);
      const port = await serveOnLoopback(access);
      expect((await mintToken(port)).status).toBe(401);
      expect((await mintToken(port, { Authorization: `Bearer ${access.token}` })).status).toBe(200);
    },
  );

  it("treats an empty given token as unset and generates one", async () => {
    for (const [options, env] of [
      [{ token: "" }, {}],
      [{}, { [COMMAND_CENTER_TOKEN_ENV]: "" }],
    ] as const) {
      const tokenFile = join(tempDir(), "command-center-token");
      const access = resolveCommandCenterAccess(
        { hostname: "0.0.0.0", tokenFile, ...options },
        env,
      );
      expect(access.tokenFile).toBe(tokenFile);
      expect(access.token.length).toBeGreaterThanOrEqual(43);
      const port = await serveOnLoopback(access);
      expect((await mintToken(port)).status).toBe(401);
      expect((await mintToken(port, { Authorization: "Bearer " })).status).toBe(401);
    }
  });

  it("refuses a blank or short given token", () => {
    const tokenFile = join(tempDir(), "command-center-token");
    for (const token of [
      " ",
      "short-token",
      " ".repeat(20),
      "a".repeat(15),
      ` ${"a".repeat(15)} `,
    ]) {
      expect(() =>
        resolveCommandCenterAccess({ hostname: "0.0.0.0", token, tokenFile }, {}),
      ).toThrow(CommandCenterTokenError);
      expect(() =>
        resolveCommandCenterAccess(
          { hostname: "0.0.0.0", tokenFile },
          { [COMMAND_CENTER_TOKEN_ENV]: token },
        ),
      ).toThrow(CommandCenterTokenError);
    }
    expect(() => statSync(tokenFile)).toThrow();
    // Exactly the minimum is accepted, from the option and from the env.
    const sixteen = "a".repeat(16);
    expect(
      resolveCommandCenterAccess({ hostname: "0.0.0.0", token: sixteen, tokenFile }, {}),
    ).toEqual({ hostname: "0.0.0.0", token: sixteen, tokenFile: null });
    expect(
      resolveCommandCenterAccess(
        { hostname: "0.0.0.0", tokenFile },
        { [COMMAND_CENTER_TOKEN_ENV]: sixteen },
      ),
    ).toEqual({ hostname: "0.0.0.0", token: sixteen, tokenFile: null });
  });

  it("starts off loopback with the token required, and prints no token", async (ctx) => {
    const tokenFile = join(tempDir(), "command-center-token");
    const consoleLines: unknown[] = [];
    for (const method of ["log", "warn", "error", "info", "debug"] as const) {
      vi.spyOn(console, method).mockImplementation((...args) => void consoleLines.push(...args));
    }
    let started: Awaited<ReturnType<typeof start>>;
    try {
      // Not loopback by the rule, yet reachable only from this machine.
      started = await start({ hostname: "::ffff:127.0.0.1", tokenFile });
    } catch (error) {
      vi.restoreAllMocks();
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EADDRNOTAVAIL" || code === "EAFNOSUPPORT") return ctx.skip();
      throw error;
    }
    vi.restoreAllMocks();
    const token = readFileSync(tokenFile, "utf8").trim();
    const url = `http://[::ffff:127.0.0.1]:${started.address.port}/api/auth/token`;
    const mint = (headers: Record<string, string>) =>
      fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...headers },
        body: JSON.stringify({ userId: "command-center-test" }),
      });
    expect((await mint({})).status).toBe(401);
    expect((await mint({ Authorization: `Bearer ${token}` })).status).toBe(200);
    const printed = [...started.lines, ...consoleLines.map(String)].join("\n");
    expect(printed).toContain(tokenFile);
    expect(printed).not.toContain(token);
    expect(started.lines[0]).toBe(
      `Command Center API on http://[::ffff:127.0.0.1]:${started.address.port}`,
    );
  });

  it("warns on stderr at every start on a network address", async (ctx) => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      for (let run = 1; run <= 2; run += 1) {
        const { lines } = await start({
          // Not loopback by the rule, yet reachable only from this machine.
          hostname: "::ffff:127.0.0.1",
          token: "given-token-0123456789",
          warn: undefined,
        });
        expect(errors).toHaveBeenCalledTimes(run);
        const warning = String(errors.mock.calls.at(-1)![0]);
        expect(warning).toContain("not encrypted");
        expect(warning).toContain("type into your terminals");
        expect(warning).toContain("SSH");
        expect(warning).not.toContain("given-token");
        expect(lines.join("\n")).not.toContain("Warning");
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EADDRNOTAVAIL" || code === "EAFNOSUPPORT") return ctx.skip();
      throw error;
    } finally {
      errors.mockRestore();
    }
  });

  it.each([undefined, "127.0.0.1", "::1", "localhost"])(
    "does not warn on loopback (%s)",
    async (hostname) => {
      const { warnings } = await start({
        ...(hostname ? { hostname } : {}),
        token: "given-token-0123456789",
      });
      expect(warnings).toEqual([]);
    },
  );

  it("tightens a token file that already exists with a wider mode", () => {
    const tokenFile = join(tempDir(), "command-center-token");
    writeFileSync(tokenFile, "old\n");
    chmodSync(tokenFile, 0o644);
    resolveCommandCenterAccess({ hostname: "0.0.0.0", tokenFile }, {});
    expect(statSync(tokenFile).mode & 0o777).toBe(0o600);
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

  it("maps the CLI's arguments to start options", () => {
    expect(commandCenterOptionsFromArgs({})).toEqual({ port: 4000 });
    expect(commandCenterOptionsFromArgs({ port: "4100", host: "" })).toEqual({ port: 4100 });
    expect(commandCenterOptionsFromArgs({ host: "0.0.0.0" })).toEqual({
      port: 4000,
      hostname: "0.0.0.0",
    });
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

describe("tmux-ide server arguments", () => {
  it("starts the deprecated server only with the explicit flag", () => {
    expect(deprecatedServerOptions({})).toEqual({ allowDeprecated: false });
    expect(deprecatedServerOptions({ "allow-deprecated": false, port: "6071" })).toEqual({
      allowDeprecated: false,
      port: 6071,
    });
    expect(deprecatedServerOptions({ "allow-deprecated": true })).toEqual({
      allowDeprecated: true,
    });
    expect(deprecatedServerArgv({})).toEqual([]);
    expect(deprecatedServerArgv({ port: "6071" })).toEqual(["--port", "6071"]);
    expect(deprecatedServerArgv({ "allow-deprecated": true, port: "6071" })).toEqual([
      "--allow-deprecated",
      "--port",
      "6071",
    ]);
  });

  it("exits 2 from standalone.ts without the flag and writes nothing", () => {
    const home = tempDir();
    const script = join(import.meta.dirname, "..", "server", "standalone.ts");
    const result = spawnSync(process.execPath, ["--experimental-strip-types", script], {
      env: { ...process.env, TMUX_IDE_HOME: home },
      encoding: "utf8",
      timeout: 30_000,
    });
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("starts only with --allow-deprecated");
    expect(() => statSync(join(home, "server-token"))).toThrow();
  });
});
