import { lookup } from "node:dns/promises";
import { isIPv4, isIPv6 } from "node:net";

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
 * The address to bind for `host`, or null when it is not on this machine only:
 * the daemon and the command center speak plain HTTP. A name counts when every
 * address it resolves to is loopback. Bind to the returned address and not to
 * the name, because a second lookup could answer another one.
 */
export async function resolveLoopbackBind(
  host: string,
  resolve: (hostname: string) => Promise<string[]> = resolveAll,
): Promise<string | null> {
  if (isLoopbackAddress(host)) return host;
  // Node would look up an empty name, and listen everywhere on it.
  if (host.trim() === "") return null;
  const addresses = await resolve(host).catch(() => []);
  return addresses.every(isLoopbackAddress) ? (addresses[0] ?? null) : null;
}
