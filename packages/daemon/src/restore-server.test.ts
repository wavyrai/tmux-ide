import { describe, expect, it } from "vitest";
import { configFaults } from "./restore-server.ts";

describe("configFaults", () => {
  it("names an option or a hook that ends restored sessions", () => {
    expect(configFaults("default-size 80x24\ndestroy-unattached on\n")).toEqual([
      "destroy-unattached is on",
    ]);
    expect(configFaults("destroy-unattached keep-group")).toHaveLength(1);
    expect(configFaults("session-created[0] run-shell true ; kill-server")).toEqual([
      "the hook session-created runs kill-server",
    ]);
  });

  it("accepts tmux's defaults and hooks that end nothing on a rebuild", () => {
    expect(
      configFaults(
        [
          "destroy-unattached off",
          "destroy-unattached keep-last",
          "default-command ''",
          "session-created",
          "session-created[0] refresh-client -S",
          "client-detached[0] kill-session",
        ].join("\n"),
      ),
    ).toEqual([]);
  });
});
