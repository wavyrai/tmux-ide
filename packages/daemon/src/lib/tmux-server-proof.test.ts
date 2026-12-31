import { createTmuxSocketFence } from "./tmux-socket-fence.ts";
import { captureUnixSocketIdentity } from "./unix-socket-authority.ts";
import { createServer } from "node:net";
import { createHash } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  captureTmuxServerProof,
  captureTmuxServerProofAsync,
  captureUnboundTmuxSelectorProof,
} from "./tmux-server-proof.ts";

describe("tmux server proof", () => {
  it("requires a stable live socket and bounds proof to one server incarnation", async () => {
    const root = mkdtempSync(join(tmpdir(), "tmux-proof-"));
    const socket = join(root, "s");
    const server = createServer();
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(socket, resolve);
    });
    try {
      const authority = {
        executablePath: process.execPath,
        socketSelector: { kind: "name", name: "private-test" } as const,
      };
      const commitment = captureUnboundTmuxSelectorProof(authority);
      expect(commitment).toMatchObject({ kind: "unbound-name" });
      expect(
        captureUnboundTmuxSelectorProof({
          ...authority,
          socketSelector: { kind: "name", name: "other" },
        }),
      ).not.toEqual(commitment);
      createTmuxSocketFence(authority, process.execPath, {}).observe(
        captureUnixSocketIdentity(socket),
      );
      expect(captureUnboundTmuxSelectorProof(authority)).toBeNull();
      const run = vi.fn(() => `${socket}|123|456`);
      const proof = captureTmuxServerProof(run);
      expect(proof).toMatchObject({ version: 1, digest: expect.stringMatching(/^[a-f0-9]{64}$/u) });
      expect(JSON.stringify(proof)).not.toContain(socket);
      expect(run).toHaveBeenCalledTimes(2);
      expect(run.mock.calls).toEqual([
        [["-N", "display-message", "-p", "#{socket_path}|#{pid}|#{start_time}"]],
        [["-N", "display-message", "-p", "#{socket_path}|#{pid}|#{start_time}"]],
      ]);
      expect(await captureTmuxServerProofAsync(async () => `${socket}|123|456`)).toEqual(proof);
      expect(captureTmuxServerProof(() => `${socket}|123|457`)).not.toEqual(proof);
      let reads = 0;
      expect(captureTmuxServerProof(() => `${socket}|123|${++reads}`)).toBeNull();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(root, { recursive: true, force: true });
    }
  });
  // The other side can be 2.9.38 or older, so both digests stay as they were there.
  it("says the same as version 2.9.38 for a running server and for a name without one", async () => {
    const root = realpathSync(mkdtempSync("/tmp/tmux-proof-"));
    const socket = join(root, "s");
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(socket, resolve));
    try {
      const digest = (value: unknown) =>
        createHash("sha256").update(JSON.stringify(value)).digest("hex");
      expect(captureTmuxServerProof(() => `${socket}|123|456`)).toEqual({
        version: 1,
        kind: "live",
        digest: digest([socket, "123", "456"]),
      });
      const executable = realpathSync(process.execPath);
      const { dev, ino, mtimeNs, size } = statSync(executable, { bigint: true });
      expect(
        captureUnboundTmuxSelectorProof({
          executablePath: process.execPath,
          socketSelector: { kind: "name", name: "work" },
        }),
      ).toEqual({
        version: 1,
        kind: "unbound-name",
        digest: digest([
          "sanitized-tmux-environment-v1",
          executable,
          ...[dev, ino, mtimeNs, size].map(String),
          process.getuid!(),
          "work",
        ]),
      });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(root, { recursive: true, force: true });
    }
  });
  it("lets a client join a daemon whose socket path has no server yet (#1091)", () => {
    const at = (path: string) =>
      captureUnboundTmuxSelectorProof({
        executablePath: process.execPath,
        socketSelector: { kind: "path", path },
      });
    expect(at("/missing/socket")).toMatchObject({ kind: "unbound-name" });
    expect(at("/missing/socket")).toEqual(at("/missing/socket"));
    expect(at("/missing/socket")).not.toEqual(at("/missing/other"));
    const named = captureUnboundTmuxSelectorProof({
      executablePath: process.execPath,
      socketSelector: { kind: "name", name: "/missing/socket" },
    });
    expect(at("/missing/socket")).not.toEqual(named);
  });
  it("does not fabricate proof for unavailable or malformed servers", async () => {
    expect(captureTmuxServerProof(() => "/missing/socket|123|456")).toBeNull();
    expect(captureTmuxServerProof(() => "not a server")).toBeNull();
    expect(
      await captureTmuxServerProofAsync(async () => {
        throw new Error("offline");
      }),
    ).toBeNull();
  });
});
