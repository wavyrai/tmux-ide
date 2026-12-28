/**
 * Which gate runs which test file. A gate is a command that CI or `pnpm check`
 * runs: vitest and `bun test` collect a package by glob, everything else is
 * named in a script or a workflow, or found by `test:scripts`.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { matchesGlob } from "node:path";

const git = (root, ...args) =>
  execFileSync("git", ["-C", root, ...args], { encoding: "utf8" })
    .split("\n")
    .filter(Boolean);

/** Tracked files, and new ones that are not ignored. */
export const testFiles = (root) =>
  git(root, "ls-files", "--cached", "--others", "--exclude-standard", "--deduplicate").filter(
    (file) => /\.(?:test|spec)\.[cm]?[jt]sx?$/u.test(file) && read(root, file) !== null,
  );

function read(root, file) {
  try {
    return readFileSync(`${root}/${file}`, "utf8");
  } catch {
    return null;
  }
}

/** The workflows, and every script that they or `pnpm check` lead to. */
function gateCommands(root) {
  const { scripts } = JSON.parse(read(root, "package.json"));
  const files = git(
    root,
    ...["ls-files", ".github/workflows", "packages/*/package.json", "apps/*/package.json"],
    "apps/*/scripts/*.sh",
  );
  const texts = [...files.map((file) => read(root, file) ?? ""), scripts.check];
  const waiting = new Set(Object.keys(scripts));
  for (let at = 0; at < texts.length; at += 1)
    for (const name of waiting)
      if (new RegExp(`(?:pnpm|npm)(?: run| -s)* ${name}(?![\\w:-])`, "u").test(texts[at])) {
        waiting.delete(name);
        texts.push(scripts[name]);
      }
  return texts;
}

/** Every path of a test, or glob for some, in those commands. */
function namedTests(root) {
  const words = gateCommands(root).flatMap((text) => text.split(/[\s"'\\]+/u));
  return [...new Set(words)]
    .filter((word) => /\.test\.[cm]?[jt]sx?$/u.test(word) && !word.startsWith("!"))
    .map((word) => word.replace(/^\.\//u, ""));
}

const strings = (text) => [...text.matchAll(/"([^"\n]+)"/gu)].map((match) => match[1]);

/** The files that the daemon's vitest runs leave out, by its two configs. */
function vitestOfDaemon(root) {
  const unit = read(root, "packages/daemon/vitest.config.ts");
  const excluded = strings(unit.slice(unit.indexOf("exclude: ["), unit.indexOf("coverage: {")));
  const live = read(root, "packages/daemon/vitest.live.config.ts");
  const included = strings(live.slice(live.indexOf("include: ["), live.indexOf("exclude: [")));
  return (file) => {
    const inPackage = file.slice("packages/daemon/".length);
    const matches = (glob) => matchesGlob(inPackage, glob);
    return inPackage.startsWith("src/") && (!excluded.some(matches) || included.some(matches));
  };
}

const importsBun = (root, file) => /from "bun:test"/u.test(read(root, file));

export function testsInNoGate(root) {
  const named = namedTests(root);
  const vitest = vitestOfDaemon(root);
  return testFiles(root).filter((file) => {
    if (named.some((name) => name === file || (name.includes("*") && matchesGlob(file, name))))
      return false;
    if (file.startsWith("packages/daemon/")) return importsBun(root, file) || !vitest(file);
    return !/^packages\/(?:contracts|core|daemon-client|presentation|sdk|tmux-bridge)\/src\//u.test(
      file,
    );
  });
}

/** Tests that no gate runs, and why. Take a file off this list to have it run. */
export const KNOWN_IN_NO_GATE = {
  "apps/tmux-gpui/bridge/performance/many-pane/compare.test.mjs":
    "about SSH; not yet checked whether it reaches a real server",
  "apps/tmux-gpui/bridge/performance/many-pane/options.test.mjs":
    "about SSH; not yet checked whether it reaches a real server",
  "apps/tmux-gpui/bridge/performance/many-pane/route.test.mjs":
    "about SSH; not yet checked whether it reaches a real server",
  "docker/development/ssh-control.test.mjs":
    "about SSH; not yet checked whether it reaches a real server",
  "docker/development/ssh-fixture.test.mjs":
    "about SSH; not yet checked whether it reaches a real server",
  "packages/daemon/native/ghostty-vt/test/full-canonical-conformance.test.ts":
    "needs the native terminal module, built by hand",
  "packages/daemon/src/tui/mirror/runtime/application-ssh-terminal-reconnect-renderer.test.tsx":
    "run by scripts/lib/styled-ssh-qualification.mjs",
  "packages/daemon/src/tui/mirror/testing/renderer-harness.test.ts":
    "helpers for the renderer tests, no tests of its own",
  "scripts/lib/daemon-stop-diagnostics.test.mjs":
    "starts or ends processes; not yet checked on a shared machine",
  "scripts/lib/development-ci.test.mjs":
    "starts or ends processes; not yet checked on a shared machine",
  "scripts/lib/development-container-context.test.mjs":
    "about the development container; not yet checked whether it needs Docker",
  "scripts/lib/development-container-packed-lock.test.mjs":
    "about the development container; not yet checked whether it needs Docker",
  "scripts/lib/development-container-prepare.test.mjs":
    "about the development container; not yet checked whether it needs Docker",
  "scripts/lib/development-manager-cache.test.mjs":
    "starts or ends processes; not yet checked on a shared machine",
  "scripts/lib/native-x64-qualification.test.mjs":
    "names tmux or its folder; not yet checked that it keeps to its own server",
  "scripts/lib/owned-launchd-fixture.test.mjs":
    "about launchd; not yet checked whether it loads a job",
  "scripts/lib/owned-ssh-fixture.test.mjs":
    "about SSH; not yet checked whether it reaches a real server",
  "scripts/lib/owned-ssh-pressure.test.mjs":
    "about SSH; not yet checked whether it reaches a real server",
  "scripts/lib/owned-ssh-secondary.test.ts":
    "about SSH; not yet checked whether it reaches a real server",
  "scripts/lib/owned-systemd-fixture.test.mjs":
    "names tmux or its folder; not yet checked that it keeps to its own server",
  "scripts/lib/packed-cancellation.test.mjs":
    "starts or ends processes; not yet checked on a shared machine",
  "scripts/lib/product-ansi-cursor-alt-screen.test.mjs":
    "names tmux or its folder; not yet checked that it keeps to its own server",
  "scripts/lib/product-causal-fixture-live.test.mjs":
    "needs its own environment variable; it drives a real tmux and app",
  "scripts/lib/product-configless-owner.test.mjs":
    "names tmux or its folder; not yet checked that it keeps to its own server",
  "scripts/lib/product-dual-tui-live.test.mjs":
    "needs its own environment variable: pnpm test:dual-tui-live",
  "scripts/lib/product-first-input.test.mjs":
    "names tmux or its folder; not yet checked that it keeps to its own server",
  "scripts/lib/product-frozen-view-live.test.mjs":
    "needs its own environment variable; it drives a real tmux and app",
  "scripts/lib/product-idle-process-proof.test.mjs":
    "names tmux or its folder; not yet checked that it keeps to its own server",
  "scripts/lib/product-selection-copy-app-mouse.test.mjs":
    "starts or ends processes; not yet checked on a shared machine",
  "scripts/lib/product-tui-recovery-live.test.mjs":
    "needs its own environment variable: pnpm test:multi-tui-recovery-live",
  "scripts/lib/tui-testdrive-launch.test.mjs":
    "starts or ends processes; not yet checked on a shared machine",
  "scripts/merge-update-manifests.test.mjs":
    "starts or ends processes; not yet checked on a shared machine",
  "scripts/qualify-spark-recovery.test.ts":
    "about SSH; not yet checked whether it reaches a real server",
  "scripts/tui-testdrive-capture.test.mjs":
    "names tmux or its folder; not yet checked that it keeps to its own server",
  "src/integration.test.ts": "starts or ends processes; not yet checked on a shared machine",
};

/** What `test:scripts` runs: the tests beside the packages that no other script names. */
export const scriptTests = (root) =>
  testsInNoGate(root).filter(
    (file) => /^(?:apps|docker|scripts)\//u.test(file) && !(file in KNOWN_IN_NO_GATE),
  );

/** What is wrong with the gates: a test that none runs, or a list that is out of date. */
export function testGateProblems(root) {
  const none = testsInNoGate(root);
  const scripts = new Set(scriptTests(root));
  const renderers = namedTests(root);
  const unit = read(root, "packages/daemon/vitest.config.ts");
  return [
    ...none
      .filter((file) => !(file in KNOWN_IN_NO_GATE) && !scripts.has(file))
      .map((file) =>
        file.startsWith("packages/daemon/src/")
          ? `${file} runs in no gate. Import vitest, or name it in test:tui-renderer if it renders.`
          : `${file} runs in no gate.`,
      ),
    ...Object.keys(KNOWN_IN_NO_GATE)
      .filter((file) => !none.includes(file))
      .map((file) => `${file} is in KNOWN_IN_NO_GATE, but it is gone or a gate runs it.`),
    ...renderers
      .filter((name) => !name.includes("*") && name.includes("/") && read(root, name) === null)
      .filter((name) => /^(?:apps|docker|packages|scripts)\//u.test(name))
      .map((name) => `${name} is named in a script or workflow, but it doesn't exist.`),
    ...strings(unit.slice(unit.indexOf("exclude: ["), unit.indexOf("coverage: {")))
      .filter((name) => !name.includes("*") && read(root, `packages/daemon/${name}`) === null)
      .map((name) => `${name} is excluded in packages/daemon/vitest.config.ts, but it is gone.`),
  ];
}
