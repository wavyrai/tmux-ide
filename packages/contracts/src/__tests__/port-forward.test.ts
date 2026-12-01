import { describe, expect, it } from "vitest";
import {
  PORT_FORWARD_MAX_CONNECTIONS,
  PORT_FORWARD_MAX_NEW_PER_SECOND,
  PortForwardCapabilitySchemaZ,
  parseForwardPort,
} from "../port-forward.ts";

describe("port forward contract", () => {
  it("reads a port only from plain decimal digits in 1..65535", () => {
    expect(parseForwardPort("3000")).toBe(3000);
    expect(parseForwardPort("1")).toBe(1);
    expect(parseForwardPort("65535")).toBe(65535);
    for (const raw of [
      null,
      undefined,
      "",
      "0",
      "65536",
      "99999",
      "-1",
      "+80",
      "080",
      "80.0",
      "0x50",
      "8e1",
      " 80",
      "80 ",
      "127.0.0.1:80",
      "123456",
    ])
      expect(parseForwardPort(raw), String(raw)).toBeNull();
  });

  it("advertises a version and a path, and nothing that names a host", () => {
    const offer = { version: 1, path: "/api/v2/port" };
    expect(PortForwardCapabilitySchemaZ.safeParse(offer).success).toBe(true);
    expect(PortForwardCapabilitySchemaZ.safeParse({ ...offer, host: "10.0.0.1" }).success).toBe(
      false,
    );
  });

  it("pins the daemon's limits", () => {
    // The card's numbers, as literals.
    expect(PORT_FORWARD_MAX_CONNECTIONS).toBe(256);
    expect(PORT_FORWARD_MAX_NEW_PER_SECOND).toBe(64);
  });
});
