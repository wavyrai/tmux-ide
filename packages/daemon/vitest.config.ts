import { defineConfig } from "vitest/config";
import solid from "vite-plugin-solid";
import { fileURLToPath } from "node:url";
import { CI_LIMITS } from "./test-support/ci-limits.ts";

/**
 * Vitest config for the daemon package. Collection is a glob over every
 * `src/**` test file, minus the live tests and the renderer tests, which run
 * under `bun test` instead.
 *
 * The include list used to be enumerated by hand, which silently dropped any
 * test whose path nobody remembered to add (it dropped five). OpenTUI renderer
 * tests have a naming-based ownership boundary so adding one cannot make
 * Vitest collect an incompatible Bun suite.
 */
export default defineConfig({
  plugins: [solid()],
  // vite-plugin-solid adds the `browser` export condition in test mode so DOM
  // host tests compile with the client Solid runtime. Pin ws to its Node ESM
  // entry so embedded-daemon tests retain WebSocketServer under that condition.
  resolve: {
    alias: [{ find: /^ws$/, replacement: fileURLToPath(import.meta.resolve("ws")) }],
  },
  test: {
    ...CI_LIMITS,
    css: true,
    environment: "node",
    // No test may reach a live tmux server: private socket directory + guard.
    globalSetup: ["./test-support/tmux-isolation-global.ts"],
    setupFiles: ["./test-support/tmux-isolation-setup.ts"],
    // The hermetic suite still includes several subprocess-heavy compact-state
    // and takeover proofs. Keep two workers so those fixed lifecycle budgets
    // remain meaningful while a developer has the real GUI/TUI stack open.
    maxWorkers: 2,
    include: ["src/**/*.test.ts", "src/**/*.test.tsx"],
    // These import `bun:test`, which Vitest cannot resolve. They need Bun's
    // renderer: `test:tui-renderer` in the root package.json names each of them.
    // A new test that doesn't render belongs here in Vitest, on the product's own
    // runtime. scripts/check-test-gates.mjs reports a test that no gate runs.
    exclude: [
      "**/node_modules/**",
      "**/dist/**",
      // Real tmux/daemon integration owns shared process and PTY resources.
      // The package test script runs these through vitest.live.config.ts with
      // one worker after the hermetic suite has retired.
      "src/**/*-live.test.ts",
      "src/lib/__tests__/headless-cli-entrypoint.test.ts",
      // OpenTUI renderer suites require Bun plus the Solid/OpenTUI preloads.
      // The root `test:tui-renderer` gate owns every file with this suffix.
      "src/tui/**/*-renderer.test.tsx",
      // This explicitly registered Bun renderer oracle predates the suffix convention.
      "src/tui/mirror/testing/styled-frame-oracle.test.tsx",
      "src/tui/mirror/features/rich-preview/feature.test.ts",
      "src/tui/mirror/runtime/terminal-fast-lane-renderer-adapter.test.ts",
      "src/tui/mirror/testing/renderer-harness.test.ts",
      "src/tui/mirror/workspace/terminal-pane-chrome-view.test.tsx",
    ],
    coverage: {
      provider: "v8",
      reporter: ["text", "html", "json-summary"],
      reportsDirectory: "./coverage",
      include: ["src/terminal/**/*.ts"],
      exclude: ["**/*.test.ts", "**/__tests__/**", "**/__mocks__/**", "**/types.ts", "**/index.ts"],
      thresholds: {
        lines: 40,
        functions: 35,
        statements: 40,
        branches: 30,
      },
    },
  },
});
