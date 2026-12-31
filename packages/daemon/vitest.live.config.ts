import { fileURLToPath } from "node:url";
import solid from "vite-plugin-solid";
import { defineConfig } from "vitest/config";
import { CI_LIMITS } from "./test-support/ci-limits.ts";
import { LivePartsSequencer } from "./test-support/live-parts.ts";
import { liveReporters } from "./test-support/live-record.ts";
import { LIVE_TESTS } from "./test-support/live-tests.ts";

/**
 * Process-isolated acceptance lane for tests that own real tmux sockets,
 * daemons, PTYs, or concurrent CLI contenders. Running these serially keeps
 * their fixed lifecycle budgets meaningful under the canonical package gate.
 */
export default defineConfig({
  plugins: [solid()],
  resolve: {
    alias: [{ find: /^ws$/, replacement: fileURLToPath(import.meta.resolve("ws")) }],
  },
  test: {
    ...CI_LIMITS,
    css: true,
    environment: "node",
    // One tmux for the whole run (TMUX_IDE_LIVE_TMUX; the one we ship by default),
    // and no test may reach a live server: private socket directory + guard.
    globalSetup: ["./test-support/live-tmux-global.ts"],
    setupFiles: ["./test-support/tmux-isolation-setup.ts"],
    maxWorkers: 1,
    // CI runs these on several machines, one part on each: `--shard=1/4`.
    sequence: { sequencer: LivePartsSequencer },
    ...liveReporters("live"),
    include: LIVE_TESTS.live,
    exclude: ["**/node_modules/**", "**/dist/**"],
  },
});
