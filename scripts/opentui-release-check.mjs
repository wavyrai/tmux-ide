#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  captureGeneratedCliSource,
  restoreGeneratedCliSource,
} from "./lib/generated-cli-source.mjs";

// Hermetic SSH proofs: no remote host, real SSH process, or live tmux mutation.
const sshTests = [
  "packages/daemon/src/command-center/resources/saved-machine-route.test.ts",
  "packages/daemon/src/command-center/resources/saved-machine-watch.test.ts",
  "packages/daemon/src/tui/team/fuzzy.test.ts",
  "packages/daemon/src/tui/mirror/runtime/fleet-presentation.test.ts",
  "packages/daemon/src/tui/mirror/runtime/fleet-lifecycle-client.test.ts",
  "packages/daemon/src/lib/fleet-session-kill.test.ts",
  "packages/daemon/src/command-center/actions/handlers/fleet-create-generation.test.ts",
  "packages/daemon/src/command-center/resources/fleet-preview-route.test.ts",
  "packages/daemon/src/tui/mirror/runtime/application-fleet-preview.test.ts",
  "packages/daemon/src/tui/mirror/runtime/application-fleet-tabs.test.ts",
  "packages/daemon/src/tui/mirror/runtime/application-route-connection.test.ts",

  "packages/daemon/src/tui/mirror/runtime/application-machine-agents.test.ts",
  "packages/daemon/src/tui/mirror/runtime/application-machine-agent-navigation.test.ts",
  "packages/daemon/src/lib/canonical-daemon-bootstrap.test.ts",
  "packages/daemon/src/tui/mirror/runtime/application-home-auto-open-fence.test.ts",
  "packages/daemon/src/tui/mirror/runtime/application-machine-authority.test.ts",
  "packages/daemon/src/tui/mirror/runtime/application-machine-catalog.test.ts",
  "packages/daemon/src/tui/mirror/runtime/application-machine-navigation.test.ts",
  "packages/daemon/src/tui/mirror/runtime/application-machine-startup.test.ts",
  "packages/daemon/src/tui/mirror/runtime/application-machine-mutation-fences.test.ts",

  "packages/daemon/src/lib/__tests__/ssh-cli-entrypoint.test.ts",
  "packages/daemon/src/lib/ssh-daemon-transport.test.ts",
  "packages/daemon/src/lib/remote-daemon-info.test.ts",
  "packages/daemon/src/terminal/protocol/native-backing-client.test.ts",
  "packages/daemon/src/tui/mirror/open-tui-verified-routing.test.ts",
  "packages/daemon/src/tui/mirror/application-shell-daemon-connection.test.ts",
  "packages/daemon/src/tui/mirror/agent-provisioning-executor.test.ts",
  "packages/daemon/src/tui/mirror/configless-session-bootstrap.test.ts",
  "packages/daemon/src/tui/mirror/multiplexer-action-executor.test.ts",
  "packages/daemon/src/tui/mirror/runtime/application-daemon-authority.test.ts",
  "packages/daemon/src/tui/mirror/runtime/application-daemon-authority-consumers.test.ts",
  "packages/daemon/src/tui/mirror/runtime/application-entry.test.ts",
  "packages/daemon/src/tui/mirror/runtime/open-tui-generation-host.test.ts",
];

const sshSources = [
  "packages/daemon/src/command-center/resources/saved-machine-route.ts",
  "packages/daemon/src/command-center/resources/saved-machine-watch.ts",
  "packages/daemon/src/command-center/resources/fleet-preview-route.ts",
  "packages/daemon/src/tui/mirror/runtime/application-fleet-preview.ts",
  "packages/daemon/src/tui/mirror/runtime/application-fleet-tabs.ts",
  "packages/daemon/src/tui/mirror/runtime/application-route-connection.ts",

  "packages/daemon/src/tui/mirror/runtime/application-machine-agents.ts",
  "packages/daemon/src/tui/mirror/runtime/application-machine-agent-navigation.ts",
  "packages/daemon/src/lib/canonical-daemon-bootstrap.ts",
  "packages/daemon/src/tui/mirror/runtime/application-machine-authority.ts",
  "packages/daemon/src/tui/mirror/runtime/application-machine-catalog.ts",
  "packages/daemon/src/tui/mirror/runtime/application-machine-navigation.ts",
  "packages/daemon/src/tui/mirror/runtime/application-machine-startup.ts",
  "packages/daemon/src/tui/mirror/runtime/application-daemon-authority-owner.ts",
  "packages/daemon/src/lib/saved-machines.ts",
  "packages/daemon/src/lib/ssh-daemon-transport.ts",
  "packages/daemon/src/lib/remote-daemon-info.ts",
  "packages/daemon/src/terminal/protocol/native-backing-client.ts",
  "packages/daemon/src/tui/mirror/open-tui-verified-routing.ts",
  "packages/daemon/src/tui/mirror/application-shell-daemon-connection.ts",
  "packages/daemon/src/tui/mirror/agent-provisioning-executor.ts",
  "packages/daemon/src/tui/mirror/configless-session-bootstrap.ts",
  "packages/daemon/src/tui/mirror/multiplexer-action-executor.ts",
  "packages/daemon/src/tui/mirror/runtime/application-daemon-authority.ts",
  "packages/daemon/src/tui/mirror/runtime/application-entry.ts",
  "packages/daemon/src/tui/mirror/runtime/open-tui-generation-host.ts",
  "packages/daemon/src/tui/mirror/runtime/application-home-agent-transport.ts",
  "packages/daemon/src/tui/mirror/runtime/application-home-catalog-owner.ts",
  "packages/daemon/src/tui/mirror/runtime/application-home-catalog.ts",
  "packages/daemon/src/tui/mirror/runtime/application-shell-catalog.tsx",
  "packages/daemon/src/tui/mirror/runtime/application-shell-view.tsx",
  "packages/daemon/src/tui/mirror/runtime/fleet-lifecycle-client.ts",
];

const checks = [
  {
    boundary: "Contract initializer tree shaking and validation",
    command: "pnpm",
    args: ["test:contracts-initializer-purity"],
  },
  {
    boundary: "OpenTUI release lint",
    command: "pnpm",
    args: [
      "exec",
      "eslint",
      "bin/cli.ts",
      "packages/daemon/src/lib/__tests__/installed-daemon-upgrade-live.test.ts",
      ...sshSources,
      ...sshTests,
      "packages/daemon/src/tui/main.ts",
      "packages/daemon/src/tui/compiled.ts",
      "packages/daemon/src/tui/compiled.test.ts",
      "packages/daemon/src/tui/mirror/hosted.ts",
      "packages/daemon/src/tui/mirror/hosted.test.ts",
      "packages/daemon/src/tui/mirror/hosted-client-routing-live.test.ts",
      "packages/daemon/src/tui/mirror/hosted-host-death-live.test.ts",
      "packages/daemon/src/tui/mirror/hosted-reattach-live.test.ts",
      "packages/daemon/src/tui/mirror/input-lifecycle.ts",
      "packages/daemon/src/tui/mirror/input-lifecycle.test.ts",
      "packages/daemon/src/tui/mirror/runtime/application-lifecycle.ts",
      "packages/daemon/src/tui/mirror/runtime/application-lifecycle.test.ts",
      "packages/daemon/src/tui/mirror/runtime/host-local-tmux-adapter.ts",
      "packages/daemon/src/tui/mirror/runtime/host-local-tmux-adapter.test.ts",
      "packages/daemon/src/tui/mirror/runtime/hosted-tty-size-bridge.ts",
      "packages/daemon/src/tui/mirror/runtime/hosted-tty-size-bridge.test.ts",
      "packages/daemon/src/tui/mirror/runtime/production-data-path.test.ts",
      "packages/daemon/src/tui/mirror/runtime/terminal-dimensions-owner.ts",
      "scripts/opentui-release-check.mjs",
      "scripts/build-tui.mjs",
      "scripts/pack-check-run.mjs",
      "scripts/pack-tui-check.mjs",
      "scripts/prepublish-opentui-check.mjs",
      "scripts/lib/npm-release-tag.mjs",
      "scripts/lib/npm-release-tag.test.mjs",
      "scripts/lib/release-source-state.mjs",
      "scripts/lib/release-source-state.test.mjs",
      "scripts/lib/packed-opentui-frame.mjs",
      "scripts/lib/packed-renderer-selection.mjs",
      "scripts/lib/packed-cli-resolution.mjs",
      "scripts/lib/packed-interruption-qualification.mjs",
      "scripts/lib/native-scroll-release-manifest.mjs",
      "scripts/lib/qualified-native-asset.mjs",
      "scripts/lib/qualified-native-asset.test.mjs",
      "scripts/lib/native-scroll-runtime-policy.mjs",
      "scripts/lib/native-scroll-runtime-policy.test.mjs",
      "scripts/lib/native-scroll-release-manifest.test.mjs",
      "scripts/native/build-opentui-scroll.mjs",
      "scripts/lib/native-scroll-prototype-entry.ts",
      "scripts/lib/packed-opentui-frame.test.mjs",
      "scripts/lib/packed-renderer-selection.test.mjs",
      "scripts/lib/packed-cli-resolution.test.mjs",
      "scripts/lib/packed-interruption-qualification.test.mjs",
    ],
  },
  {
    boundary: "OpenTUI release formatting",
    command: "pnpm",
    args: [
      "exec",
      "prettier",
      "--check",
      ".github/workflows/release.yml",
      "package.json",
      "bin/cli.ts",
      "packages/daemon/src/lib/__tests__/installed-daemon-upgrade-live.test.ts",
      ...sshSources,
      ...sshTests,
      "packages/daemon/src/tui/main.ts",
      "packages/daemon/src/tui/compiled.ts",
      "packages/daemon/src/tui/compiled.test.ts",
      "packages/daemon/src/tui/mirror/hosted.ts",
      "packages/daemon/src/tui/mirror/hosted.test.ts",
      "packages/daemon/src/tui/mirror/hosted-client-routing-live.test.ts",
      "packages/daemon/src/tui/mirror/hosted-host-death-live.test.ts",
      "packages/daemon/src/tui/mirror/hosted-reattach-live.test.ts",
      "packages/daemon/src/tui/mirror/input-lifecycle.ts",
      "packages/daemon/src/tui/mirror/input-lifecycle.test.ts",
      "packages/daemon/src/tui/mirror/runtime/application-lifecycle.ts",
      "packages/daemon/src/tui/mirror/runtime/application-lifecycle.test.ts",
      "packages/daemon/src/tui/mirror/runtime/application-root-v2.tsx",
      "packages/daemon/src/tui/mirror/runtime/host-local-tmux-adapter.ts",
      "packages/daemon/src/tui/mirror/runtime/host-local-tmux-adapter.test.ts",
      "packages/daemon/src/tui/mirror/runtime/hosted-tty-size-bridge.ts",
      "packages/daemon/src/tui/mirror/runtime/hosted-tty-size-bridge.test.ts",
      "packages/daemon/src/tui/mirror/runtime/production-data-path.test.ts",
      "packages/daemon/src/tui/mirror/runtime/terminal-dimensions-owner.ts",
      "packages/daemon/test-support/hosted-reattach-fixture.tsx",
      "packages/daemon/src/tui/mirror/runtime/application-machine-sidebar.tsx",
      "packages/daemon/src/tui/mirror/runtime/application-machine-sidebar-renderer.test.tsx",
      "packages/daemon/src/tui/mirror/runtime/application-add-machine-dialog.tsx",
      "packages/daemon/src/tui/mirror/runtime/application-add-machine-dialog-renderer.test.tsx",

      "scripts/opentui-release-check.mjs",
      "scripts/build-tui.mjs",
      "scripts/pack-check-run.mjs",
      "scripts/pack-tui-check.mjs",
      "scripts/prepublish-opentui-check.mjs",
      "scripts/lib/npm-release-tag.mjs",
      "scripts/lib/npm-release-tag.test.mjs",
      "scripts/lib/release-source-state.mjs",
      "scripts/lib/release-source-state.test.mjs",
      "scripts/lib/packed-opentui-frame.mjs",
      "scripts/lib/packed-renderer-selection.mjs",
      "scripts/lib/packed-cli-resolution.mjs",
      "scripts/lib/packed-interruption-qualification.mjs",
      "scripts/lib/native-scroll-release-manifest.mjs",
      "scripts/lib/qualified-native-asset.mjs",
      "scripts/lib/qualified-native-asset.test.mjs",
      "scripts/lib/native-scroll-runtime-policy.mjs",
      "scripts/lib/native-scroll-runtime-policy.test.mjs",
      "scripts/lib/native-scroll-release-manifest.test.mjs",
      "scripts/native/build-opentui-scroll.mjs",
      "scripts/lib/native-scroll-prototype-entry.ts",
      "scripts/lib/packed-opentui-frame.test.mjs",
      "scripts/lib/packed-renderer-selection.test.mjs",
      "scripts/lib/packed-cli-resolution.test.mjs",
      "scripts/lib/packed-interruption-qualification.test.mjs",
    ],
  },
  {
    boundary: "OpenTUI journey predicate tests",
    command: "node",
    args: [
      "--test",
      "scripts/postinstall-daemon-upgrade.test.mjs",
      "scripts/lib/qualified-native-asset.test.mjs",
      "scripts/lib/native-scroll-runtime-policy.test.mjs",
      "scripts/lib/native-scroll-release-manifest.test.mjs",
      "scripts/lib/packed-opentui-frame.test.mjs",
      "scripts/lib/packed-renderer-selection.test.mjs",
      "scripts/lib/packed-cli-resolution.test.mjs",
      "scripts/lib/packed-interruption-qualification.test.mjs",
      "scripts/lib/release-source-state.test.mjs",
    ],
  },
  {
    boundary: "OpenTUI daemon typecheck",
    command: "pnpm",
    args: ["--filter", "@tmux-ide/daemon", "run", "typecheck"],
  },
  {
    boundary: "OpenTUI install/runtime unit tests",
    command: "pnpm",
    args: [
      "--filter",
      "@tmux-ide/daemon",
      "exec",
      "vitest",
      "run",
      "src/tui/compiled.test.ts",
      "src/lib/__tests__/tui-binary.test.ts",
      "src/tui/mirror/runtime/application-performance-log.test.ts",
      "src/tui/mirror/runtime/bounded-performance-record-writer.test.ts",
      "src/tui/mirror/ui/status-presentation.test.ts",
      "src/tui/mirror/ui/pane-interaction-presentation.test.ts",
      "src/tui/mirror/ui/component-chrome-contract.test.ts",
      "src/tui/mirror/runtime/production-design-system-contract.test.ts",
    ],
  },
  {
    boundary: "OpenTUI native session admission unit tests",
    command: "pnpm",
    args: [
      "--filter",
      "@tmux-ide/daemon",
      "exec",
      "vitest",
      "run",
      "src/lib/__tests__/workspace-promotion.test.ts",
      "src/terminal/__tests__/native-runtime.test.ts",
      "src/terminal/mirror/registered-window-guard.test.ts",
      "src/terminal/mirror/shared-window-index.test.ts",
      "src/terminal/mirror/mirror-service.test.ts",
      "src/terminal/mirror/session-channel.test.ts",
      "src/terminal/session-runtime/registry.test.ts",
      "src/terminal/session-runtime/multiplexer-backend.test.ts",
      "src/terminal/pane-stream/pane-stream-websocket.test.ts",
    ],
  },
  {
    boundary: "OpenTUI current CLI build",
    buildsCli: true,
    command: "pnpm",
    args: ["build:cli"],
  },
  {
    boundary: "OpenTUI reactive command search",
    command: "pnpm",
    args: [
      "--filter",
      "@tmux-ide/daemon",
      "exec",
      "vitest",
      "run",
      "src/tui/mirror/runtime/application-palette-search-owner.test.ts",
    ],
  },
  {
    boundary: "OpenTUI SSH routing and machine isolation tests",
    command: "pnpm",
    args: [
      "--filter",
      "@tmux-ide/daemon",
      "exec",
      "vitest",
      "run",
      ...sshTests.map((path) => path.replace(/^packages\/daemon\//u, "")),
    ],
  },
  {
    boundary: "OpenTUI app control unit tests",
    command: "pnpm",
    args: [
      "--filter",
      "@tmux-ide/daemon",
      "exec",
      "vitest",
      "run",
      "src/tui/mirror/runtime/application-root-v2-input.test.ts",
      "src/tui/mirror/workspace/connection-feedback.test.ts",
      "src/tui/mirror/runtime/application-generation-starter.test.ts",
      "src/tui/mirror/runtime/application-palette-command-owner.test.ts",
      "src/tui/mirror/runtime/application-shell-binding.test.ts",
      "src/tui/mirror/runtime/application-session-focus-owner.test.ts",
      "src/tui/mirror/runtime/application-terminal-interaction-controller.test.ts",
    ],
  },
  {
    boundary: "OpenTUI hosted lifecycle unit tests",
    command: "pnpm",
    args: [
      "--filter",
      "@tmux-ide/daemon",
      "exec",
      "vitest",
      "run",
      "src/tui/mirror/hosted.test.ts",
      "src/tui/mirror/input-lifecycle.test.ts",
      "src/tui/mirror/runtime/application-lifecycle.test.ts",
      "src/tui/mirror/runtime/host-local-tmux-adapter.test.ts",
      "src/tui/mirror/runtime/hosted-tty-size-bridge.test.ts",
      "src/tui/mirror/runtime/production-data-path.test.ts",
    ],
  },
  {
    boundary: "OpenTUI installed daemon upgrade preserves tmux",
    command: "pnpm",
    args: [
      "--filter",
      "@tmux-ide/daemon",
      "exec",
      "vitest",
      "run",
      "--config",
      "vitest.live.config.ts",
      "src/lib/__tests__/installed-daemon-upgrade-live.test.ts",
    ],
  },
  {
    boundary: "OpenTUI multi-server routing and native coexistence",
    command: "pnpm",
    args: [
      "--filter",
      "@tmux-ide/daemon",
      "exec",
      "vitest",
      "run",
      "--config",
      "vitest.live.config.ts",
      "src/lib/tmux-server-owner-live.test.ts",
      "src/lib/tmux-server-transport-live.test.ts",
      "src/lib/tmux-server-session-open-live.test.ts",
      "src/lib/tmux-server-coexistence-live.test.ts",
      "src/terminal/mirror/manual-window-sizing-live.test.ts",
      "src/terminal/session-runtime/linked-window-authority-live.test.ts",
      "src/lib/__tests__/workspace-promotion-live.test.ts",
    ],
  },
  {
    boundary: "OpenTUI hosted viewer lifecycle proofs",
    command: "pnpm",
    args: [
      "--filter",
      "@tmux-ide/daemon",
      "exec",
      "vitest",
      "run",
      "--config",
      "vitest.live.config.ts",
      "src/tui/mirror/hosted-client-routing-live.test.ts",
      "src/tui/mirror/hosted-host-death-live.test.ts",
      "src/tui/mirror/hosted-reattach-live.test.ts",
    ],
  },
  {
    boundary: "OpenTUI beta renderer tests",
    command: "bun",
    args: [
      "test",
      "--preload",
      "@opentui/solid/preload",
      "--preload",
      "./packages/daemon/test-support/opentui-renderer-preload.ts",
      "./packages/daemon/src/tui/mirror/runtime/application-terminal-workspace-renderer.test.tsx",
      "./packages/daemon/src/tui/mirror/runtime/application-machine-sidebar-renderer.test.tsx",
      "./packages/daemon/src/tui/mirror/runtime/application-add-machine-dialog-renderer.test.tsx",
      "./packages/daemon/src/tui/mirror/runtime/application-fleet-switcher-renderer.test.tsx",
      "./packages/daemon/src/tui/mirror/runtime/application-palette-preview-renderer.test.tsx",
      "./packages/daemon/src/tui/mirror/runtime/application-fleet-palette-renderer.test.tsx",
      "./packages/daemon/src/tui/mirror/runtime/application-fleet-session-actions-renderer.test.tsx",

      "./packages/daemon/src/tui/mirror/runtime/application-shell-view-renderer.test.tsx",
      "./packages/daemon/src/tui/mirror/runtime/application-shell-home-renderer.test.tsx",
      "./packages/daemon/src/tui/mirror/testing/styled-frame-oracle.test.tsx",
      "./packages/daemon/src/tui/mirror/runtime/terminal-transient-frame-renderer.test.tsx",
      "./packages/daemon/src/tui/mirror/runtime/terminal-draw-failure-renderer.test.tsx",
      "./packages/daemon/src/tui/mirror/runtime/application-home-agent-roster-renderer.test.tsx",
      "./packages/daemon/src/tui/mirror/runtime/application-home-agent-flow-renderer.test.tsx",
      "./packages/daemon/src/tui/mirror/runtime/guided-tour-renderer.test.tsx",
      "./packages/daemon/src/tui/mirror/runtime/application-shell-sidebar-catalog-renderer.test.tsx",
      "./packages/daemon/src/tui/mirror/workspace/terminal-pane-header-polish-renderer.test.tsx",
      "./packages/daemon/src/tui/mirror/ui/pane-interaction-renderer.test.tsx",
    ],
  },
  {
    boundary: "OpenTUI workspace authority and presentation tests",
    command: "bun",
    args: ["test", "./packages/daemon-client/src/workspace-client.test.ts"],
  },
  {
    boundary: "OpenTUI canonical daemon election tests",
    command: "bun",
    args: ["test", "./packages/daemon/src/lib/canonical-daemon.test.ts"],
  },
  {
    boundary: "OpenTUI package contents",
    command: "pnpm",
    args: ["pack:check"],
  },
  {
    boundary: "OpenTUI installed-package journey",
    requiresCleanSource: true,
    command: "pnpm",
    args: ["test:pack-installed"],
  },
];

// The live tests run on the tmux we ship. The system-fallback lane has none.
const liveTestEnvironment =
  process.env.TMUX_IDE_PACK_NATIVE_MODE === "system-fallback"
    ? { TMUX_IDE_LIVE_TMUX: "stock", ...process.env }
    : process.env;
const cliPath = join(process.cwd(), "bin/cli.js");
let originalCli = null;
let generatedCli = null;
const restoreCli = () => {
  if (!originalCli || !generatedCli) return;
  restoreGeneratedCliSource(originalCli, generatedCli);
  originalCli = null;
  generatedCli = null;
};

try {
  for (const check of checks) {
    // Keep the freshly built CLI for live checks, but retire this gate's build
    // output before the independently source-bound installed-package journey.
    if (check.requiresCleanSource) restoreCli();
    if (check.buildsCli) originalCli = captureGeneratedCliSource(cliPath);
    process.stdout.write(`\n[release:opentui] ${check.boundary}\n`);
    const result = spawnSync(check.command, check.args, {
      cwd: process.cwd(),
      env: liveTestEnvironment,
      stdio: "inherit",
    });
    if (result.error) {
      throw new Error(`${check.boundary} could not start: ${result.error.message}`, {
        cause: result.error,
      });
    }
    if (result.status !== 0) {
      throw new Error(
        `${check.boundary} failed (${result.signal ? `signal ${result.signal}` : `exit ${result.status}`})`,
      );
    }
    if (check.buildsCli) generatedCli = readFileSync(cliPath);
  }
} finally {
  // Never erase a later edit: restoration requires the exact successful build.
  restoreCli();
}

process.stdout.write("\n[release:opentui] focused release gate passed\n");
