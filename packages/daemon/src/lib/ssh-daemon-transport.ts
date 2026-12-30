import type { FleetConnectionFailureCode } from "@tmux-ide/daemon-client/fleet-connection-status";
import { spawn, type ChildProcess } from "node:child_process";
import { createServer } from "node:net";
import type { Readable } from "node:stream";
import { z } from "zod";
import { remoteTmuxIdeCommand } from "./remote-tmux-command.ts";
import { createSshDaemonRelay, type SshDaemonRelay } from "./ssh-daemon-relay.ts";
import {
  CanonicalDaemonInfoSchema,
  DAEMON_WIRE_PROTOCOL_VERSION,
  DaemonIdentitySchema,
  SavedMachineSchema,
  DesktopDaemonCapabilitiesResultSchemaZ,
  readIgnoringLaterFields,
} from "@tmux-ide/contracts";

const remoteDaemon = {
  bindHostname: z.enum(["127.0.0.1", "localhost", "::1", "0.0.0.0", "::"]),
  authToken: z.string().min(1).max(4096),
};
/** The remote CLI emits this over SSH stdout; it must never be logged or persisted. */
export const RemoteDaemonHandshakeSchema = z
  .object({
    version: z.literal(1),
    daemon: CanonicalDaemonInfoSchema.strict().extend(remoteDaemon),
  })
  .strict();
/**
 * The same from a CLI that may be newer (#1190): without the fields this
 * version does not know. How that daemon was started only explains it, so a
 * way this version does not know reads as not said.
 */
export const RemoteDaemonHandshakeReadSchema = z.object({
  version: z.literal(1),
  daemon: CanonicalDaemonInfoSchema.extend({
    ...remoteDaemon,
    provenance: CanonicalDaemonInfoSchema.shape.provenance.catch(undefined),
  }),
});
export const RemoteDaemonHandshakeFailureSchema = z.strictObject({
  version: z.literal(1),
  error: z.strictObject({ code: z.enum(["daemon-missing", "incompatible", "unavailable"]) }),
});
/** A reason this version does not know still says that the daemon can't be used now. */
const RemoteDaemonHandshakeFailureReadSchema = z.object({
  version: z.literal(1),
  error: z.object({
    code: RemoteDaemonHandshakeFailureSchema.shape.error.shape.code.or(
      z.string().transform(() => "unavailable" as const),
    ),
  }),
});
export type RemoteDaemonHandshake = z.infer<typeof RemoteDaemonHandshakeSchema>;
type RemoteDaemon = RemoteDaemonHandshake["daemon"];
export type SshTransportChild = Pick<ChildProcess, "once" | "kill" | "exitCode" | "signalCode"> & {
  stdout: Readable | null;
  stderr: Readable | null;
};
export interface SshDaemonTransportDependencies {
  spawn(args: string[]): SshTransportChild;
  allocatePort(): Promise<number>;
  /** Test seam; production always guards every upstream TCP connection. */
  relay?: typeof createSshDaemonRelay;
  /** Must authenticate and compare the complete expected daemon identity. */
  probe(baseUrl: string, daemon: RemoteDaemon, signal: AbortSignal): Promise<boolean>;
}

export class SshConnectionError extends Error {
  constructor(
    message: string,
    readonly code: FleetConnectionFailureCode = "unavailable",
  ) {
    super(`SSH daemon connection: ${message}`);
  }
  get retryable(): boolean {
    // A supervisor may temporarily remove the record while replacing its daemon.
    return this.code === "unavailable" || this.code === "daemon-missing";
  }
}
function failure(message: string, code: FleetConnectionFailureCode = "unavailable"): Error {
  return new SshConnectionError(message, code);
}

/** Classify known OpenSSH errors without publishing remote stderr or credentials. */
function observeSshFailure(child: SshTransportChild): () => FleetConnectionFailureCode {
  let tail = "";
  let code: FleetConnectionFailureCode = "unavailable";
  child.stderr?.on("data", (chunk: Buffer) => {
    tail = (tail + chunk.toString("utf8")).slice(-4096);
    if (/Host key verification failed|REMOTE HOST IDENTIFICATION HAS CHANGED/i.test(tail))
      code = "ssh-host-key";
    else if (/Permission denied \((?:publickey|password|keyboard-interactive)[^)]*\)/i.test(tail))
      code = "ssh-authentication";
  });
  child.once("close", () => {
    tail = "";
  });
  return () => code;
}
const stoppedChildren = new WeakSet<SshTransportChild>();
function stop(child: SshTransportChild): void {
  if (stoppedChildren.has(child) || child.exitCode !== null || child.signalCode !== null) return;
  stoppedChildren.add(child);
  child.kill("SIGTERM");
  const timer = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }, 250);
  timer.unref();
  child.once("close", () => clearTimeout(timer));
}
async function allocatePort(): Promise<number> {
  const server = createServer();
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close();
        reject(failure("could not allocate local port"));
        return;
      }
      server.close((error) => (error ? reject(error) : resolve(address.port)));
    });
  });
}
async function boundedJson(response: Response): Promise<unknown> {
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    return null;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      size += next.value.byteLength;
      if (size > 32 * 1024) throw failure("identity response exceeded limit");
      chunks.push(next.value);
    }
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
export async function probeSshDaemonIdentity(
  baseUrl: string,
  daemon: RemoteDaemon,
  signal: AbortSignal,
  request: typeof fetch = fetch,
): Promise<boolean> {
  const matches = (actual: {
    instanceId: string;
    startedAt: string;
    protocolVersion: number;
    productVersion: string;
    environmentId?: string;
  }) =>
    actual.instanceId === daemon.instanceId &&
    actual.startedAt === daemon.startedAt &&
    actual.protocolVersion === daemon.protocolVersion &&
    actual.productVersion === daemon.productVersion &&
    actual.environmentId === daemon.environmentId;
  // Port allocation necessarily releases its reservation before ssh binds. Never send a bearer
  // credential until the listener proves the nonce obtained over authenticated SSH.
  const identity = DaemonIdentitySchema.safeParse(
    await boundedJson(await request(`${baseUrl}/identity`, { signal, redirect: "error" })),
  );
  if (!identity.success || identity.data.pid !== daemon.pid || !matches(identity.data))
    return false;
  const response = await request(`${baseUrl}/api/v2/capabilities`, {
    method: "POST",
    headers: { Authorization: `Bearer ${daemon.authToken}`, "Content-Type": "application/json" },
    body: "{}",
    signal,
    redirect: "error",
  });
  // A newer daemon may offer more; who it says it is stays exact (#1245).
  const parsed = readIgnoringLaterFields(
    DesktopDaemonCapabilitiesResultSchemaZ,
    await boundedJson(response),
  );
  return parsed.success && parsed.data.status === "ok" && matches(parsed.data.daemon);
}
function cancellable<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(failure("cancelled or timed out"));
    signal.addEventListener("abort", abort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
    if (signal.aborted) abort();
  });
}

const defaults: SshDaemonTransportDependencies = {
  spawn: (args) => spawn("ssh", args, { stdio: ["ignore", "pipe", "pipe"] }),
  allocatePort,
  probe: probeSshDaemonIdentity,
};
function discover(child: SshTransportChild, signal: AbortSignal): Promise<RemoteDaemon> {
  const sshFailure = observeSshFailure(child);
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let bytes = 0;
    let settled = false;
    const finish = (error?: Error, daemon?: RemoteDaemon) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", abort);
      chunks.length = 0;
      if (error) {
        stop(child);
        reject(error);
      } else resolve(daemon!);
    };
    const abort = () => finish(failure("cancelled or timed out"));
    child.stdout?.on("data", (chunk: Buffer) => {
      if (settled) return;
      bytes += chunk.length;
      if (bytes > 32 * 1024) {
        finish(failure("discovery response exceeded limit"));
        return;
      }
      chunks.push(Buffer.from(chunk));
    });
    child.once("error", () => finish(failure("could not start OpenSSH")));
    child.once("close", (code) => {
      if (settled) return;
      if (code !== 0) {
        finish(
          failure(
            "discovery failed; check SSH authentication, host trust, and remote tmux-ide installation",
            code === 127 ? "remote-cli-missing" : sshFailure(),
          ),
        );
        return;
      }
      try {
        const payload: unknown = JSON.parse(
          new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)),
        );
        const failed = RemoteDaemonHandshakeFailureReadSchema.safeParse(payload);
        if (failed.success) {
          finish(failure("remote daemon preflight failed", failed.data.error.code));
          return;
        }
        const parsed = RemoteDaemonHandshakeReadSchema.parse(payload);
        if (parsed.daemon.protocolVersion !== DAEMON_WIRE_PROTOCOL_VERSION) {
          finish(failure("invalid or incompatible remote daemon descriptor", "incompatible"));
          return;
        }
        finish(undefined, parsed.daemon);
      } catch {
        finish(failure("invalid or incompatible remote daemon descriptor", "invalid-descriptor"));
      }
    });
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
  });
}
function delay(signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, 50);
    signal.addEventListener("abort", done, { once: true });
    if (signal.aborted) done();
  });
}

/** Owns its discovery/tunnel children and identity-gated relay, never remote daemon lifetime. */
export async function openSshDaemonTransport(
  options: { alias: string; signal?: AbortSignal; timeoutMs?: number },
  dependencies: SshDaemonTransportDependencies = defaults,
): Promise<{ daemon: RemoteDaemon; baseUrl: string; closed: Promise<void>; dispose(): void }> {
  if (!SavedMachineSchema.shape.sshTarget.safeParse(options.alias).success) {
    throw failure("invalid SSH destination", "invalid-target");
  }
  const timeoutMs = options.timeoutMs ?? 15_000;
  if (!Number.isFinite(timeoutMs) || timeoutMs < 1 || timeoutMs > 120_000)
    throw failure("invalid timeout");
  const controller = new AbortController();
  const abort = () => controller.abort();
  const signal = controller.signal;
  options.signal?.addEventListener("abort", abort, { once: true });
  if (options.signal?.aborted) abort();
  const timer = setTimeout(abort, timeoutMs);
  let child: SshTransportChild | undefined;
  let relay: SshDaemonRelay | undefined;
  let disposed = false;
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", abort);
    controller.abort();
    if (child) stop(child);
    relay?.dispose();
  };
  signal.addEventListener("abort", dispose, { once: true });
  try {
    if (signal.aborted) throw failure("cancelled or timed out");
    child = dependencies.spawn([
      "-T",
      "-o",
      "BatchMode=yes",
      "-o",
      "ForkAfterAuthentication=no",
      "--",
      options.alias,
      remoteTmuxIdeCommand("discover"),
    ]);
    const daemon = await discover(child, signal);
    const port = await cancellable(dependencies.allocatePort(), signal);
    if (signal.aborted) throw failure("cancelled or timed out");
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw failure("invalid local port");
    const host =
      daemon.bindHostname === "::" || daemon.bindHostname === "::1"
        ? "[::1]"
        : daemon.bindHostname === "localhost"
          ? "localhost"
          : "127.0.0.1";
    // This child owns the forward for its entire lifetime. ControlMaster=no
    // alone still permits joining an existing master; ControlPath=none prevents
    // that handoff. Also override backgrounding so exit reliably means loss of
    // our forward, without changing the user's host trust or jump-host options.
    child = dependencies.spawn([
      "-N",
      "-T",
      "-o",
      "BatchMode=yes",
      "-o",
      "ControlMaster=no",
      "-o",
      "ControlPath=none",
      "-o",
      "ForkAfterAuthentication=no",
      "-o",
      "ExitOnForwardFailure=yes",
      "-o",
      "ServerAliveInterval=15",
      "-o",
      "ServerAliveCountMax=3",
      "-L",
      `127.0.0.1:${port}:${host}:${daemon.port}`,
      "--",
      options.alias,
    ]);
    child.stdout?.resume();
    const sshFailure = observeSshFailure(child);
    child.once("exit", dispose);
    const tunnelClosed = new Promise<void>((resolve) => {
      child!.once("close", () => {
        dispose();
        resolve();
      });
      child!.once("error", () => {
        dispose();
        resolve();
      });
    });
    relay = await (dependencies.relay ?? createSshDaemonRelay)({
      upstreamPort: port,
      expected: DaemonIdentitySchema.parse({ ...daemon, ok: true }),
      signal,
    });
    if (disposed) relay.dispose();
    void relay.closed.then(dispose, dispose);
    const closed = Promise.all([tunnelClosed, relay.closed]).then(() => {});
    const baseUrl = relay.baseUrl;
    while (!signal.aborted) {
      try {
        if (await cancellable(dependencies.probe(baseUrl, daemon, signal), signal)) {
          if (signal.aborted || child.exitCode !== null || child.signalCode !== null) break;
          clearTimeout(timer);
          return { daemon, baseUrl, closed, dispose };
        }
      } catch {
        /* Retry bounded by the shared deadline, never expose token-bearing errors. */
      }
      await delay(signal);
    }
    throw failure(
      "tunnel could not authenticate the expected daemon before cancellation or timeout",
      sshFailure(),
    );
  } catch (error) {
    dispose();
    // Only our fixed messages may cross the boundary; spawn/probe failures can contain secrets.
    if (error instanceof SshConnectionError) throw error;
    throw failure("could not establish transport");
  }
}
