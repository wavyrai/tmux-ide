import { describe, expect, it } from "vitest";
import { portForwardEnabled } from "./daemon-embed.ts";

describe("port forward off switch", () => {
  it("is on unless TMUX_IDE_PORT_FORWARD says off", () => {
    expect(portForwardEnabled({})).toBe(true);
    expect(portForwardEnabled({ TMUX_IDE_PORT_FORWARD: "on" })).toBe(true);
    for (const off of ["off", "OFF", "0", "false", "no", " off "])
      expect(portForwardEnabled({ TMUX_IDE_PORT_FORWARD: off }), off).toBe(false);
  });
});
