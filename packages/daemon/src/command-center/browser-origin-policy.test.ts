import { describe, expect, it } from "vitest";
import {
  classifyBrowserRequest,
  isBrowserRequest,
  type BrowserRequestHeaders,
} from "./browser-origin-policy.ts";

const base: BrowserRequestHeaders = {
  origins: [],
  fetchSites: [],
  host: "127.0.0.1:4000",
  localPort: 4000,
  bindHostname: "127.0.0.1",
};

const verdict = (overrides: Partial<BrowserRequestHeaders>) =>
  classifyBrowserRequest({ ...base, ...overrides });

describe("classifyBrowserRequest", () => {
  it("leaves a request with neither Origin nor Sec-Fetch-Site to the credential rule", () => {
    expect(verdict({})).toBe("not-browser");
    expect(verdict({ host: undefined })).toBe("not-browser");
  });

  it("accepts the daemon's own served origin on every loopback name", () => {
    expect(verdict({ origins: ["http://127.0.0.1:4000"] })).toBe("own-origin");
    expect(verdict({ host: "localhost:4000", origins: ["http://localhost:4000"] })).toBe(
      "own-origin",
    );
    expect(verdict({ host: "[::1]:4000", origins: ["http://[::1]:4000"] })).toBe("own-origin");
    expect(verdict({ fetchSites: ["same-origin"] })).toBe("own-origin");
    expect(verdict({ fetchSites: ["none"] })).toBe("own-origin");
  });

  it("refuses any other origin", () => {
    expect(verdict({ origins: ["http://evil.example"] })).toBe("foreign");
    expect(verdict({ origins: ["null"] })).toBe("foreign");
    expect(verdict({ origins: ["https://127.0.0.1:4000"] })).toBe("foreign");
    expect(verdict({ origins: ["http://127.0.0.1:4001"] })).toBe("foreign");
    expect(verdict({ origins: ["http://127.0.0.1:4000/"] })).toBe("foreign");
    expect(verdict({ origins: ["http://localhost:4000"] })).toBe("foreign");
  });

  it("refuses a page that rebinds its own name to loopback", () => {
    expect(verdict({ host: "evil.example:4000", origins: ["http://evil.example:4000"] })).toBe(
      "foreign",
    );
    expect(verdict({ host: "evil.example:4000", fetchSites: ["same-origin"] })).toBe("foreign");
    // The whole Host must be an own name and port: nothing after the port,
    // and no name that only ends in an own hostname.
    expect(verdict({ host: "localhost:4000x", origins: ["http://localhost:4000x"] })).toBe(
      "foreign",
    );
    expect(verdict({ host: "a_localhost:4000", origins: ["http://a_localhost:4000"] })).toBe(
      "foreign",
    );
  });

  it("refuses a Host on another port than the one the request arrived on", () => {
    expect(verdict({ host: "127.0.0.1:4001", origins: ["http://127.0.0.1:4001"] })).toBe("foreign");
  });

  it("refuses cross-site and same-site fetch markers, and duplicated headers", () => {
    expect(verdict({ fetchSites: ["cross-site"] })).toBe("foreign");
    expect(verdict({ fetchSites: ["same-site"] })).toBe("foreign");
    expect(verdict({ origins: ["http://127.0.0.1:4000"], fetchSites: ["cross-site"] })).toBe(
      "foreign",
    );
    expect(verdict({ origins: ["http://127.0.0.1:4000", "http://127.0.0.1:4000"] })).toBe(
      "foreign",
    );
    expect(verdict({ fetchSites: ["same-origin", "same-origin"] })).toBe("foreign");
  });

  it("refuses a browser request with no Host", () => {
    expect(verdict({ host: undefined, origins: ["http://127.0.0.1:4000"] })).toBe("foreign");
  });

  it("treats the app's own scheme as an app only where allowed and without fetch markers", () => {
    expect(verdict({ origins: ["tmux-ide://app"], allowAppOrigins: true })).toBe("not-browser");
    expect(verdict({ origins: ["tmux-ide://app"] })).toBe("foreign");
    expect(
      verdict({ origins: ["tmux-ide://app"], fetchSites: ["cross-site"], allowAppOrigins: true }),
    ).toBe("foreign");
    expect(verdict({ origins: ["http://evil.example"], allowAppOrigins: true })).toBe("foreign");
    expect(verdict({ origins: ["HTTP://evil.example"], allowAppOrigins: true })).toBe("foreign");
    expect(verdict({ origins: ["File://"], allowAppOrigins: true })).toBe("foreign");
    expect(verdict({ origins: ["null"], allowAppOrigins: true })).toBe("foreign");
    expect(verdict({ origins: ["file://"], allowAppOrigins: true })).toBe("foreign");
  });

  it("accepts a specific bind hostname as an own host, never a wildcard", () => {
    expect(
      verdict({
        bindHostname: "mac.tail.example",
        host: "mac.tail.example:4000",
        origins: ["http://mac.tail.example:4000"],
      }),
    ).toBe("own-origin");
    expect(
      verdict({
        bindHostname: "0.0.0.0",
        host: "0.0.0.0:4000",
        origins: ["http://0.0.0.0:4000"],
      }),
    ).toBe("foreign");
    expect(
      verdict({
        bindHostname: "0.0.0.0",
        host: "evil.example:4000",
        origins: ["http://evil.example:4000"],
      }),
    ).toBe("foreign");
  });

  it("checks the Host port only when the local port is known", () => {
    expect(
      verdict({ localPort: null, host: "127.0.0.1:4001", origins: ["http://127.0.0.1:4001"] }),
    ).toBe("own-origin");
  });
});

describe("isBrowserRequest", () => {
  it("is any Origin or any Sec-Fetch-Site, and nothing else", () => {
    expect(isBrowserRequest({ origins: [], fetchSites: [] })).toBe(false);
    expect(isBrowserRequest({ origins: ["tmux-ide://app"], fetchSites: [] })).toBe(true);
    expect(isBrowserRequest({ origins: [""], fetchSites: [] })).toBe(true);
    expect(isBrowserRequest({ origins: [], fetchSites: ["none"] })).toBe(true);
    expect(isBrowserRequest({ origins: [], fetchSites: ["same-origin"] })).toBe(true);
  });
});
