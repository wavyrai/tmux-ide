import { defineConfig, mergeConfig } from "vitest/config";
import live from "./vitest.live.config.ts";

/**
 * The live tests that depend on what tmux itself does, on an upstream tmux.
 * People run one next to ours, and it can be newer (3.8 when ours is 3.7).
 * `pnpm test:live-stock`; TMUX_IDE_LIVE_TMUX=/path/to/tmux names another one.
 */
process.env.TMUX_IDE_LIVE_TMUX ||= "stock";

const config = mergeConfig(live, defineConfig({}));
config.test!.include = [
  "src/terminal/**/*-live.test.ts",
  "src/tui/mirror/**/*-live.test.ts",
  "src/lib/tmux-*-live.test.ts",
  "src/lib/pane-read-mark-live.test.ts",
  "src/lib/__tests__/{daemon-terminal-attachment,workspace-*}-live.test.ts",
];

export default config;
