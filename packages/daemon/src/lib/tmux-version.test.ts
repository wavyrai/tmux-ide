import { expect, it } from "vitest";
import { isTmux3OrNewer, requireSupportedTmuxVersion } from "./tmux-version.ts";

it.each(["3.7", "3.7c", "tmux 3.7c", "tmux-3.7 3.7c", "3.10", "4.0"])(
  "accepts supported tmux %s",
  (version) => {
    expect(() => requireSupportedTmuxVersion(version)).not.toThrow();
  },
);
it.each(["3.4", "3.6a", "2.9", "", "next", "garbage", "3.7oops"])(
  "rejects unsupported or unknown tmux %s",
  (version) => {
    expect(() => requireSupportedTmuxVersion(version)).toThrow("tmux 3.7 or newer is required");
  },
);
it.each([
  ["tmux 3.5a", false],
  ["tmux-3.4 3.4", false],
  ["2.9", false],
  ["3.6", true],
  ["3.10", true],
  ["tmux next-3.6", null],
  ["", null],
  [null, null],
])("knows whether %s is 3.6 or newer", (version, answer) => {
  expect(isTmux3OrNewer(6, version)).toBe(answer);
});
