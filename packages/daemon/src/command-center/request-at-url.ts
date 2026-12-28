/**
 * The request with another URL, for a route of our own that answers it.
 *
 * Built from its parts: `new Request(url, request)` also reads fields that the
 * web server's stand-in for a request may lack. With `@hono/node-server` below
 * 2.1.8, Node 26 then throws "Illegal invocation" (#1143).
 */
export function requestAtUrl(request: Request, url: URL): Request {
  const { method, headers, signal, body } = request;
  return new Request(url, {
    method,
    headers: new Headers(headers),
    signal,
    ...(body ? { body, duplex: "half" } : {}),
  });
}
