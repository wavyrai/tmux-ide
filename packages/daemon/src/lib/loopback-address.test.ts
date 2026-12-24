import { describe, expect, it } from "vitest";
import { isLoopbackAddress, resolveLoopbackName } from "./loopback-address.ts";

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

describe("resolveLoopbackName", () => {
  it("takes localhost when every address is loopback, and returns the first", async () => {
    expect(await resolveLoopbackName("LOCALHOST", async () => ["::1", "127.0.0.1"])).toBe("::1");
  });
  it.each([
    ["a network address", ["192.168.1.5"]],
    ["one network address among loopback ones", ["127.0.0.1", "192.168.1.5"]],
    ["nothing", []],
  ])("refuses localhost when it resolves to %s", async (_name, addresses) => {
    await expect(resolveLoopbackName("localhost", async () => addresses)).rejects.toThrow("SSH");
  });
  it("refuses another name without looking it up", async () => {
    await expect(resolveLoopbackName("my-mac.local", async () => ["127.0.0.1"])).rejects.toThrow(
      "this machine only",
    );
  });
});
