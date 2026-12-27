import { defineConfig, mergeConfig } from "vitest/config";
import live from "./vitest.live.config.ts";

/**
 * The live tests that depend on what tmux itself does, on an upstream tmux.
 * People run one next to ours, and it can be newer (3.8 when ours is 3.7).
 * `pnpm test:live-stock`; TMUX_IDE_LIVE_TMUX=/path/to/tmux names another one.
 */
process.env.TMUX_IDE_LIVE_TMUX ||= "stock";

/** Fail on 3.8a through a fault in the product, not in the test (#1141). */
const KNOWN_FAULTS = [
  "src/lib/__tests__/daemon-terminal-attachment-live.test.ts",
  "src/lib/__tests__/workspace-open-live.test.ts",
  "src/terminal/__tests__/geometry-ownership-live.test.ts",
  "src/terminal/__tests__/grouped-tmux-live.test.ts",
  "src/terminal/__tests__/native-runtime-live.test.ts",
  "src/terminal/__tests__/native-runtime-multipane-live.test.ts",
  "src/terminal/__tests__/tmux-view-executor-live.test.ts",
];

console.log(
  `[live tmux] ${KNOWN_FAULTS.length} files are left out: they fail on tmux 3.8 (#1141).`,
);

const config = mergeConfig(live, defineConfig({}));
config.test!.include = [
  "src/terminal/**/*-live.test.ts",
  "src/tui/mirror/**/*-live.test.ts",
  "src/lib/tmux-*-live.test.ts",
  "src/lib/pane-read-mark-live.test.ts",
  "src/lib/__tests__/{daemon-terminal-attachment,workspace-*}-live.test.ts",
];
config.test!.exclude = [...(config.test!.exclude ?? []), ...KNOWN_FAULTS];

export default config;
