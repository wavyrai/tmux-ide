/** A web server's stand-in for a request: it has the parts, but `new Request(url, it)` throws. */
export function standInRequest(url: string, init: RequestInit = {}): Request {
  const request = new Request(url, init);
  return new Proxy(request, {
    get(target, key) {
      if (key === "duplex") throw new TypeError("Illegal invocation");
      const value: unknown = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}
