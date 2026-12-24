import { describe, expect, it } from "vitest";
import { isLoopbackAddress, resolveLoopbackBind } from "./loopback-address.ts";

describe("isLoopbackAddress", () => {
  it.each(["127.0.0.1", "127.0.0.2", "127.255.255.254", "::1", "0:0:0:0:0:0:0:1"])(
    "accepts %s",
    (address) => expect(isLoopbackAddress(address)).toBe(true),
  );
  it.each([
    "",
    "0.0.0.0",
    "::",
    "128.0.0.1",
    "192.168.1.5",
    "fe80::1",
    "::1%lo0",
    "[::1]",
    "127.1",
    "127.0.0.1.example.com",
    "localhost",
  ])("refuses %j", (address) => expect(isLoopbackAddress(address)).toBe(false));
});

describe("resolveLoopbackBind", () => {
  it("returns a loopback address without a lookup", async () => {
    const never = async () => Promise.reject(new Error("looked up"));
    expect(await resolveLoopbackBind("127.0.0.2", never)).toBe("127.0.0.2");
    expect(await resolveLoopbackBind("::1", never)).toBe("::1");
  });
  it("takes a name when every address is loopback, and returns the first address", async () => {
    expect(await resolveLoopbackBind("my-alias", async () => ["::1", "127.0.0.1"])).toBe("::1");
  });
  it.each([
    ["a network address", ["192.168.1.5"]],
    ["one network address among loopback ones", ["127.0.0.1", "192.168.1.5"]],
    ["nothing", []],
  ])("refuses a name, localhost included, that resolves to %s", async (_name, addresses) => {
    expect(await resolveLoopbackBind("localhost", async () => addresses)).toBeNull();
  });
  it("refuses a name whose lookup fails", async () => {
    expect(
      await resolveLoopbackBind("nope.invalid", async () => Promise.reject(new Error("ENOTFOUND"))),
    ).toBeNull();
  });
  it.each(["", " ", "0.0.0.0", "::", "::ffff:127.0.0.1", "[::1]", "0"])(
    "refuses %j with the real lookup",
    async (host) => expect(await resolveLoopbackBind(host)).toBeNull(),
  );
});
