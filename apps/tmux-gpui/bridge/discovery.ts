import { registerVerifiedVersion } from "./diagnostic-versions.ts";
import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
  getCanonicalDaemonInfoPath,
  inspectCanonicalDaemonInfoPath,
  canonicalDaemonUrl,
} from "../../../packages/daemon/src/lib/canonical-daemon.ts";
import {
  DaemonIdentitySchema,
  DAEMON_WIRE_PROTOCOL_VERSION,
  isDaemonWireProtocolCompatible,
  TmuxServerScopeSchemaZ,
  type TmuxServerScope,
} from "../../../packages/contracts/src/index.ts";
import { listTmuxServers } from "../../../packages/daemon-client/src/tmux-server-client.ts";
import { hostSchema, type PreviewHost } from "./config.ts";

export interface LocalPreviewHostProof {
  assertCurrent(): void;
  verify(signal?: AbortSignal): Promise<void>;
}
// Provenance is process-private. Parsing a host file or copying its fields cannot mint it.
const identityVersions = new WeakMap<object, string>();
const localHosts = new WeakMap<PreviewHost, LocalPreviewHostProof>();
const localImages = new WeakMap<
  LocalPreviewHostProof,
  {
    host: PreviewHost;
    root: string;
    generation: string;
  }
>();
export function localPreviewHostProof(host: PreviewHost): LocalPreviewHostProof | null {
  return localHosts.get(host) ?? null;
}

/** File access is derived from discovery provenance, never a loopback URL or peer path. */
export function localPreviewImageAccess(
  proof: LocalPreviewHostProof | null,
  host: PreviewHost,
): { root: string; generation: string } | null {
  if (!proof || process.platform === "win32") return null;
  const bound = localImages.get(proof);
  if (
    !bound ||
    bound.host.baseUrl !== host.baseUrl ||
    bound.host.ownerToken !== host.ownerToken ||
    bound.host.scope.serverId !== host.scope.serverId ||
    bound.host.scope.generation !== host.scope.generation
  )
    return null;
  proof.assertCurrent();
  return { root: bound.root, generation: bound.generation };
}

const discoveryMessages = Object.freeze({
  "no-daemon": "Local sessions are not connected yet. Use setup or refresh sessions to continue.",
  unavailable:
    "The local daemon could not be reached. Check the tmux-ide daemon, then Refresh sessions.",
  "no-server":
    "The daemon has no online tmux server. Open an ordinary tmux session, then Refresh sessions.",
  "unknown-server":
    "This version cannot read the state of the tmux server. Update the app, then Refresh sessions.",
  "multiple-servers":
    "Multiple tmux servers are online. Launch with an explicit private host file to select a server.",
  "identity-changed":
    "Local daemon identity changed. Refresh sessions to discover the current daemon.",
  "record-changed": "Local daemon record changed. Refresh sessions to discover the current daemon.",
  "server-changed":
    "The selected tmux server is no longer available. Refresh and select the session again.",
});
/** Fixed guidance only: never interpolate private records, URLs or caught errors. */
export class DaemonDiscoveryError extends Error {
  constructor(readonly category: keyof typeof discoveryMessages) {
    super(discoveryMessages[category]);
    this.name = "DaemonDiscoveryError";
  }
}

/** Only numeric, validated protocol versions may cross the private-error boundary. */
export class DaemonCompatibilityError extends Error {
  constructor(protocolVersion: number) {
    if (!Number.isSafeInteger(protocolVersion) || protocolVersion <= 0)
      throw new Error("Invalid daemon protocol version");
    super(
      `Daemon protocol ${protocolVersion} is incompatible with this preview (requires ${DAEMON_WIRE_PROTOCOL_VERSION}). Update the daemon or preview, then refresh.`,
    );
    this.name = "DaemonCompatibilityError";
  }
}

/** Verify the daemon without requiring a particular tmux server to exist. */
export async function discoverPreviewDaemon(
  path = getCanonicalDaemonInfoPath(),
  request: typeof fetch = fetch,
) {
  const state = inspectCanonicalDaemonInfoPath(path);
  if (state.status !== "valid" || !state.info.authToken)
    throw new DaemonDiscoveryError("no-daemon");
  const info = state.info;
  // Validate loopback before even the credential-free probe.
  const baseUrl = hostSchema.shape.baseUrl.parse(
    canonicalDaemonUrl("http", info.bindHostname, info.port, "/"),
  );
  let response: Response;
  try {
    response = await request(new URL("/identity", baseUrl), {
      redirect: "error",
      signal: AbortSignal.timeout(2500),
    });
  } catch {
    throw new DaemonDiscoveryError("unavailable");
  }
  if (!response.ok) throw new DaemonDiscoveryError("unavailable");
  const identity = DaemonIdentitySchema.parse(await response.json());
  if (
    identity.instanceId !== info.instanceId ||
    identity.pid !== info.pid ||
    identity.startedAt !== info.startedAt ||
    identity.protocolVersion !== info.protocolVersion ||
    identity.environmentId !== info.environmentId
  )
    throw new DaemonDiscoveryError("identity-changed");
  if (!isDaemonWireProtocolCompatible(identity.protocolVersion))
    throw new DaemonCompatibilityError(identity.protocolVersion);
  const current = inspectCanonicalDaemonInfoPath(path);
  if (current.status !== "valid" || JSON.stringify(current.info) !== JSON.stringify(info))
    throw new DaemonDiscoveryError("record-changed");
  identityVersions.set(info, identity.productVersion);
  return info;
}

/** Read-only discovery. Never bootstrap, repair, or replace a user's daemon. */
export async function discoverPreviewHost(
  path = getCanonicalDaemonInfoPath(),
  request: typeof fetch = fetch,
  selectedScope?: TmuxServerScope,
): Promise<PreviewHost> {
  const parsedScope =
    selectedScope === undefined ? null : TmuxServerScopeSchemaZ.safeParse(selectedScope);
  if (parsedScope && !parsedScope.success) throw new DaemonDiscoveryError("server-changed");
  const scope = parsedScope?.data;
  const info = await discoverPreviewDaemon(path, request);
  const baseUrl = hostSchema.shape.baseUrl.parse(
    canonicalDaemonUrl("http", info.bindHostname, info.port, "/"),
  );
  const { servers } = await listTmuxServers({
    baseUrl,
    ownerToken: info.authToken!,
    hostClientId: `gpui-discovery:${randomUUID()}`,
    origin: "tmux-ide://app",
    fetch: request,
    timeoutMs: 2500,
  });
  const online = servers.filter((server) => server.state === "online");
  const matches = scope
    ? online.filter(
        (server) => server.serverId === scope.serverId && server.generation === scope.generation,
      )
    : online;
  if (scope && matches.length !== 1) throw new DaemonDiscoveryError("server-changed");
  if (!scope && online.length === 0)
    throw new DaemonDiscoveryError(
      servers.some((server) => server.state === "unknown") ? "unknown-server" : "no-server",
    );
  if (!scope && online.length > 1) throw new DaemonDiscoveryError("multiple-servers");
  const current = inspectCanonicalDaemonInfoPath(path);
  if (current.status !== "valid" || JSON.stringify(current.info) !== JSON.stringify(info))
    throw new DaemonDiscoveryError("record-changed");
  const host = hostSchema.parse({
    baseUrl,
    ownerToken: info.authToken,
    scope: { serverId: matches[0]!.serverId, generation: matches[0]!.generation },
  });
  const captured = JSON.stringify(info);
  const assertCurrent = () => {
    const current = inspectCanonicalDaemonInfoPath(path);
    if (current.status !== "valid" || JSON.stringify(current.info) !== captured)
      throw new DaemonDiscoveryError("record-changed");
    try {
      process.kill(info.pid, 0);
    } catch {
      throw new DaemonDiscoveryError("unavailable");
    }
  };
  const proof: LocalPreviewHostProof = {
    assertCurrent,
    async verify(signal) {
      assertCurrent();
      signal?.throwIfAborted();
      const response = await request(new URL("/identity", baseUrl), {
        redirect: "error",
        cache: "no-store",
        signal: signal
          ? AbortSignal.any([signal, AbortSignal.timeout(2500)])
          : AbortSignal.timeout(2500),
      });
      if (!response.ok) throw new DaemonDiscoveryError("unavailable");
      const identity = DaemonIdentitySchema.parse(await response.json());
      if (
        identity.instanceId !== info.instanceId ||
        identity.pid !== info.pid ||
        identity.startedAt !== info.startedAt ||
        identity.protocolVersion !== info.protocolVersion ||
        identity.environmentId !== info.environmentId
      )
        throw new DaemonDiscoveryError("identity-changed");
      signal?.throwIfAborted();
      assertCurrent();
    },
  };
  localHosts.set(host, proof);
  localImages.set(proof, {
    host: structuredClone(host),
    root: join(realpathSync(dirname(resolve(path))), `local-images-${info.instanceId}`),
    generation: info.instanceId,
  });
  registerVerifiedVersion(host, identityVersions.get(info), assertCurrent);
  return host;
}
