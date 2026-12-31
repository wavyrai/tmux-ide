import { defineConfig, mergeConfig } from "vitest/config";
import { liveReporters } from "./test-support/live-record.ts";
import { LIVE_TESTS } from "./test-support/live-tests.ts";
import live from "./vitest.live.config.ts";

/**
 * The live tests that depend on what tmux itself does, on an upstream tmux.
 * People run one next to ours, and it can be newer (3.8 when ours is 3.7).
 * `pnpm test:live-stock`; TMUX_IDE_LIVE_TMUX=/path/to/tmux names another one.
 */
process.env.TMUX_IDE_LIVE_TMUX ||= "stock";

const config = mergeConfig(live, defineConfig({}));
config.test!.include = LIVE_TESTS["live-stock"];
Object.assign(config.test!, liveReporters("live-stock"));

export default config;
