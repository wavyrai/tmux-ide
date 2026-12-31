/**
 * Which files are live tests, relative to packages/daemon. The two live
 * configs collect these, and scripts/check-live-parts.mjs compares them with
 * what the jobs in CI ran. No imports: that script runs without dependencies.
 */
export const LIVE_TESTS = {
  /** All of them, on the tmux we ship. */
  live: ["src/**/*-live.test.ts", "src/lib/__tests__/headless-cli-entrypoint.test.ts"],
  /** Those that depend on what tmux itself does, on an upstream tmux as well. */
  "live-stock": [
    "src/terminal/**/*-live.test.ts",
    "src/tui/mirror/**/*-live.test.ts",
    "src/lib/tmux-*-live.test.ts",
    "src/lib/pane-read-mark-live.test.ts",
    "src/lib/__tests__/{daemon-terminal-attachment,workspace-*}-live.test.ts",
  ],
};
export type LiveLane = keyof typeof LIVE_TESTS;
