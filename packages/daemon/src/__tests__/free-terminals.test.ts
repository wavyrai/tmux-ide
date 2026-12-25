import { describe, expect, it } from "vitest";
import { terminalShortage } from "../../test-support/free-terminals.ts";

describe("terminalShortage", () => {
  it("leaves 100 terminals to the rest of the machine", () => {
    expect(terminalShortage(200, { used: 211, limit: 511 })).toBeNull();
    expect(terminalShortage(200, { used: 212, limit: 511 })).toContain(
      "needs 200 terminals and 212 of this system's 511 are in use",
    );
  });

  it("does not skip where the system does not say", () => {
    expect(terminalShortage(200, null)).toBeNull();
  });

  it("reads this system", () => {
    expect(terminalShortage(0)).toBeNull();
    expect(terminalShortage(1_000_000_000)).toMatch(/of this system's [1-9]\d* are in use/u);
  });
});
