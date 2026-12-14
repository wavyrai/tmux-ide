import { timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";

/**
 * Which browser requests the daemon serves.
 *
 * A browser attaches `Origin` (every WebSocket upgrade and every cross-origin
 * fetch) and `Sec-Fetch-Site` (every request from a current browser). Pages
 * cannot forge either. The daemon serves no page of its own, so the only
 * browser origin it accepts is its own served origin: `http://<host>:<port>`
 * where the host is a name the daemon is bound to and the port is the port
 * the request arrived on. Checking the host as well as the origin refuses a
 * page that rebinds its own DNS name to the loopback address.
 *
 * Non-browser clients (the CLI, the TUI, the app) send neither header. Their
 * Origin-less requests are not decided here; the caller's credential rule
 * decides them.
 */
export type BrowserRequestVerdict = "not-browser" | "own-origin" | "foreign";

export interface BrowserRequestHeaders {
  /** Every raw `Origin` value, in order. */
  readonly origins: readonly string[];
  /** Every raw `Sec-Fetch-Site` value, in order. */
  readonly fetchSites: readonly string[];
  /** The `Host` header, or undefined when absent. */
  readonly host: string | undefined;
  /** The local port the request arrived on, when known. */
  readonly localPort: number | null;
  /** The hostname the daemon is bound to. */
  readonly bindHostname: string | null | undefined;
  /**
   * REST only: an `Origin` whose scheme is not a web scheme (the native app
   * sends `tmux-ide://app` on its issue requests) comes from an app, not a
   * page, as long as no `Sec-Fetch-Site` came with it.
   */
  readonly allowAppOrigins?: boolean;
}

const LOOPBACK_HOSTS = ["127.0.0.1", "localhost", "[::1]"] as const;
const WILDCARD_BINDS = new Set(["0.0.0.0", "::", "[::]", ""]);
const SAME_SITE_FETCH = new Set(["same-origin", "none"]);

export function isLoopbackBindHostname(bindHostname: string | null | undefined): boolean {
  return bindHostname === "127.0.0.1" || bindHostname === "::1" || bindHostname === "localhost";
}

function ownHostnames(bindHostname: string | null | undefined): ReadonlySet<string> {
  const hosts = new Set<string>(LOOPBACK_HOSTS);
  const bind = (bindHostname ?? "").toLowerCase();
  if (!WILDCARD_BINDS.has(bind) && !isLoopbackBindHostname(bind)) {
    hosts.add(bind.includes(":") && !bind.startsWith("[") ? `[${bind}]` : bind);
  }
  return hosts;
}

/** `host` is `<hostname>:<port>` with the hostname one the daemon is bound to. */
function isOwnHost(
  host: string | undefined,
  localPort: number | null,
  bindHostname: string | null | undefined,
): boolean {
  if (!host) return false;
  const match = /^(\[[0-9a-f:.]+\]|[a-z0-9.-]+):([0-9]{1,5})$/u.exec(host.toLowerCase());
  if (!match) return false;
  const [, hostname, port] = match;
  if (localPort !== null && Number(port) !== localPort) return false;
  return ownHostnames(bindHostname).has(hostname!);
}

function isWebOrigin(origin: string): boolean {
  return origin === "null" || /^(https?|file):/iu.test(origin);
}

/**
 * Whether a browser sent the request at all, whatever its origin. A browser
 * attaches `Origin` to every cross-origin request and `Sec-Fetch-Site` to
 * every request. Other `Sec-Fetch-*` headers do not count: Node's `fetch`
 * sends `Sec-Fetch-Mode` too, and the CLI runs under Node.
 */
export function isBrowserRequest(input: {
  readonly origins: readonly string[];
  readonly fetchSites: readonly string[];
}): boolean {
  return input.origins.length > 0 || input.fetchSites.length > 0;
}

export function classifyBrowserRequest(input: BrowserRequestHeaders): BrowserRequestVerdict {
  const { origins, fetchSites } = input;
  if (origins.length > 1 || fetchSites.length > 1) return "foreign";
  const origin = origins[0];
  const fetchSite = fetchSites[0];
  if (origin === undefined && fetchSite === undefined) return "not-browser";
  if (
    input.allowAppOrigins === true &&
    fetchSite === undefined &&
    origin !== undefined &&
    !isWebOrigin(origin)
  ) {
    return "not-browser";
  }
  if (fetchSite !== undefined && !SAME_SITE_FETCH.has(fetchSite.toLowerCase())) return "foreign";
  if (!isOwnHost(input.host, input.localPort, input.bindHostname)) return "foreign";
  if (origin !== undefined && origin !== `http://${input.host!.toLowerCase()}`) return "foreign";
  return "own-origin";
}

export function rawHeaderValues(request: IncomingMessage, name: string): readonly string[] {
  const values: string[] = [];
  for (let index = 0; index < request.rawHeaders.length; index += 2) {
    if (request.rawHeaders[index]?.toLowerCase() === name) {
      values.push(request.rawHeaders[index + 1] ?? "");
    }
  }
  return values;
}

/** The browser verdict for a raw Node request (a WebSocket upgrade). */
export function classifyIncomingBrowserRequest(
  request: IncomingMessage,
  bindHostname: string | null | undefined,
): BrowserRequestVerdict {
  const hosts = rawHeaderValues(request, "host");
  if (hosts.length > 1) return "foreign";
  return classifyBrowserRequest({
    origins: rawHeaderValues(request, "origin"),
    fetchSites: rawHeaderValues(request, "sec-fetch-site"),
    host: hosts[0],
    localPort: request.socket.localPort ?? null,
    bindHostname,
  });
}

/** Constant-time string compare; a null expected value never matches. */
export function secretMatches(
  supplied: string | null,
  expected: string | null | undefined,
): boolean {
  if (supplied === null || !expected) return false;
  const left = Buffer.from(supplied, "utf8");
  const right = Buffer.from(expected, "utf8");
  return left.byteLength === right.byteLength && timingSafeEqual(left, right);
}
