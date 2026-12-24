import { lookup } from "node:dns/promises";
import { isIPv4, isIPv6 } from "node:net";
import { DaemonStartupError } from "./errors.ts";

/** An IP address that only this machine can reach: 127.0.0.0/8 or ::1. */
export function isLoopbackAddress(address: string): boolean {
  if (isIPv4(address)) return address.startsWith("127.");
  // A zone id ("::1%lo0") is no loopback spelling, and URL would throw on it.
  if (!isIPv6(address) || address.includes("%")) return false;
  return new URL(`http://[${address}]`).hostname === "[::1]";
}

const resolveAll = async (hostname: string): Promise<string[]> =>
  (await lookup(hostname, { all: true })).map(({ address }) => address);

/**
 * The address to bind for `localhost`, or an error for anything else: the
 * daemon speaks plain HTTP, so it never listens beyond this machine. Returns
 * the address that was checked, because a second lookup could answer another.
 */
export async function resolveLoopbackName(
  hostname: string,
  resolve: (hostname: string) => Promise<string[]> = resolveAll,
): Promise<string> {
  if (hostname.toLowerCase() === "localhost") {
    const addresses = await resolve(hostname);
    if (addresses[0] !== undefined && addresses.every(isLoopbackAddress)) return addresses[0];
  }
  throw new DaemonStartupError(
    `The daemon listens on this machine only and can't bind to ${JSON.stringify(hostname)}. ` +
      "Use 127.0.0.1, ::1 or localhost, and SSH to reach it from another machine.",
    "bind_failed",
  );
}
