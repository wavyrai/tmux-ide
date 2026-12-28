import { describe, expect, it } from "vitest";
import { requestAtUrl } from "./request-at-url.ts";
import { standInRequest } from "../../test-support/stand-in-request.ts";

const target = new URL("http://127.0.0.1/there");

describe("requestAtUrl", () => {
  it("is needed: the stand-in itself can't be copied", () => {
    expect(() => new Request(target, standInRequest("http://127.0.0.1/here"))).toThrow(
      "Illegal invocation",
    );
  });

  it("keeps the method, headers and body", async () => {
    const moved = requestAtUrl(
      standInRequest("http://127.0.0.1/here?query=1", {
        method: "POST",
        headers: { Authorization: "Bearer owner", "Content-Type": "application/json" },
        body: '{"é":1}',
      }),
      target,
    );
    expect(moved.url).toBe(target.href);
    expect(moved.method).toBe("POST");
    expect([...moved.headers]).toEqual([
      ["authorization", "Bearer owner"],
      ["content-type", "application/json"],
    ]);
    expect(await moved.text()).toBe('{"é":1}');
  });

  it("takes a request without a body, and aborts with it", () => {
    const abort = new AbortController();
    const moved = requestAtUrl(
      standInRequest("http://127.0.0.1/here", { signal: abort.signal }),
      target,
    );
    expect(moved.method).toBe("GET");
    expect(moved.body).toBeNull();
    expect(moved.signal.aborted).toBe(false);
    abort.abort();
    expect(moved.signal.aborted).toBe(true);
  });
});
