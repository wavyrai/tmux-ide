import { createHash } from "node:crypto";
import type { Socket } from "node:net";

/** What a paired device may do. The owner has no rights value: the owner may do everything. */
export type DeviceRights = "full" | "read-only";

/**
 * One device's admission with one set of rights. It never changes: lowering
 * or taking away the rights ends it, and a device that keeps access gets a
 * new grant. So whatever holds a grant (a ticket, a stream, a socket) can
 * compare it by identity and ask only whether it has ended.
 */
export class DeviceGrant {
  readonly kind = "device" as const;
  readonly deviceId: string;
  readonly rights: DeviceRights;
  readonly #holds = new Set<() => void>();
  readonly #sockets = new WeakSet<Socket>();
  #ended = false;

  constructor(deviceId: string, rights: DeviceRights) {
    this.deviceId = deviceId;
    this.rights = rights;
  }

  get ended(): boolean {
    return this.#ended;
  }

  /**
   * Run `close` when the grant ends, or now if it has ended. The returned
   * function forgets it; call it once the held thing is gone.
   */
  hold(close: () => void): () => void {
    if (this.#ended) {
      close();
      return () => undefined;
    }
    // One entry per call, also when two callers pass the same function.
    const entry = (): void => close();
    this.#holds.add(entry);
    return () => {
      this.#holds.delete(entry);
    };
  }

  /** Destroy this connection when the grant ends. A kept-alive socket is held once. */
  holdSocket(socket: Socket): void {
    if (this.#sockets.has(socket)) return;
    this.#sockets.add(socket);
    const release = this.hold(() => socket.destroy());
    socket.once("close", release);
  }

  /** @internal Only {@link DeviceAccess} ends a grant. */
  end(): void {
    if (this.#ended) return;
    this.#ended = true;
    const holds = [...this.#holds];
    this.#holds.clear();
    for (const close of holds) {
      try {
        close();
      } catch {
        // One connection that fails to close must not keep the others open.
      }
    }
  }
}

/** What identifies the caller of one request or upgrade. */
export interface DeviceRequest {
  readonly authorization: string | null | undefined;
  readonly socket: Socket | null;
}

function digest(credential: string): string {
  return createHash("sha256").update(credential).digest("base64");
}

/**
 * The devices this daemon admits. Nothing in the product creates one yet, so
 * every daemon answers its owner only; the connect listener will.
 */
export class DeviceAccess {
  /** By credential digest. A plain credential is never kept. */
  readonly #grants = new Map<string, DeviceGrant>();

  /** Let the holder of `credential` in as this device. */
  admit(device: {
    readonly deviceId: string;
    readonly rights: DeviceRights;
    readonly credential: string;
  }): DeviceGrant {
    if (!/^[A-Za-z0-9_-]{1,64}$/u.test(device.deviceId)) throw new TypeError("Invalid device id");
    if (device.credential.length < 32) throw new TypeError("Device credential is too short");
    const key = digest(device.credential);
    if (this.#grants.has(key)) throw new TypeError("Device credential is already in use");
    const grant = new DeviceGrant(device.deviceId, device.rights);
    this.#grants.set(key, grant);
    return grant;
  }

  identify(request: DeviceRequest): DeviceGrant | null {
    if (this.#grants.size === 0) return null;
    const header = request.authorization;
    if (!header?.startsWith("Bearer ")) return null;
    return this.#grants.get(digest(header.slice("Bearer ".length))) ?? null;
  }

  /**
   * The one way a device's rights change. Every ticket, stream and connection
   * it has ends now. With `null` the device is gone; otherwise its credential
   * stays valid and it can come back with the new rights.
   */
  setRights(deviceId: string, rights: DeviceRights | null): void {
    const ended: DeviceGrant[] = [];
    for (const [key, grant] of [...this.#grants]) {
      if (grant.deviceId !== deviceId) continue;
      if (rights === null) this.#grants.delete(key);
      else this.#grants.set(key, new DeviceGrant(deviceId, rights));
      ended.push(grant);
    }
    // After the list is final, so nothing that closes can come back in as it was.
    for (const grant of ended) grant.end();
  }
}

/**
 * The host client id names a client to the session runtime, which shares one
 * client's typing, focus and size between its streams. A device must name
 * itself in it, so it can never pass for the owner's app or another device.
 */
export function deviceMayUseClientId(
  grant: DeviceGrant,
  hostClientId: string | null | undefined,
): boolean {
  return (
    hostClientId === undefined ||
    hostClientId === null ||
    hostClientId.startsWith(`device:${grant.deviceId}:`)
  );
}
