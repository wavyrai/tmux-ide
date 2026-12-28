import {
  packedRendererSelection,
  assertPackedRendererSelectionUnchanged,
  packedRendererBuildArgs,
} from "./lib/packed-renderer-selection.mjs";
import assert from "node:assert/strict";
import { verifyBoundaryResults } from "./lib/boundary-results.mjs";
import {
  privateRootWitness,
  retirePackedCliResolution,
  readBoundedCliResolutionReceipt,
  packedExecutableIdentity,
  packedNativeMode,
  packedNativeIdentity,
} from "./lib/packed-cli-resolution.mjs";
import { spawn, spawnSync } from "node:child_process";
import { runPackedAutomationJourney } from "./lib/packed-automation-journey.mjs";
import { assertNoPackagedContributorTests } from "./lib/packaged-runtime-files.mjs";
import { createPackedCancellation } from "./lib/packed-cancellation.mjs";
import {
  assessSignalledDaemonStop,
  collectDaemonStopDiagnostics,
  daemonReportNodeOptions,
} from "./lib/daemon-stop-diagnostics.mjs";
import {
  captureGeneratedCliSource,
  restoreGeneratedCliSource,
} from "./lib/generated-cli-source.mjs";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { gzipSync } from "node:zlib";
import {
  capturePackedInstallEnvironment,
  privatePackedInstallEnvironment,
} from "./lib/packed-install-environment.mjs";
import {
  settlePackedChildren,
  createInstalledRuntimeCleanup,
  waitForPackedSocketRemoval,
  capturePackedTmuxWitness,
  retirePackedTmuxSocket,
  verifyPackedTmuxHandoff,
  packedTmuxWitnessDifferences,
} from "./lib/packed-install-cleanup.mjs";
import {
  runPackedInstallScenarios,
  verifyPackedPostinstallLinks,
} from "./lib/packed-install-scenarios.mjs";
import {
  frameShowsTerminalFocus,
  frameShowsSelectedHomeAgent,
} from "./lib/packed-opentui-frame.mjs";
import { diagnosePackedEmpty } from "./lib/packed-empty-diagnostics.mjs";
import { diagnosePackedHome } from "./lib/packed-home-diagnostics.mjs";
import {
  assertCleanEvidenceSource,
  checkedReleaseSourceState,
} from "./lib/release-source-state.mjs";

function boundedSpawnSync(file, args, options = {}) {
  return spawnSync(file, args, { timeout: 5000, ...options });
}

// Read only intentional top-level selectors before dropping all ambient child overrides.
const rendererSelection = packedRendererSelection(
  process.env.TMUX_IDE_PACK_RELEASE_SCROLL_MANIFEST,
);
const nativeMode = packedNativeMode(process.env.TMUX_IDE_PACK_NATIVE_MODE);
const gateEvidenceDir = process.env.TMUX_IDE_PACK_EVIDENCE_DIR;
const runtimeTraceEnabled = process.env.TMUX_IDE_PACK_RUNTIME_TRACE === "1";
const topologyInputReproEnabled = process.env.TMUX_IDE_PACK_TOPOLOGY_INPUT === "1";
const interruptionMode = process.env.TMUX_IDE_PACK_INTERRUPT_AT;
if (interruptionMode && !["hold-input-ready", "fail-input-ready"].includes(interruptionMode))
  throw new Error("Unknown packed interruption fixture");
const cancellation = createPackedCancellation();
const capturedEnvironment = capturePackedInstallEnvironment(process.env);
const root = process.cwd();
const packageVersion = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version;
const daemonPackageVersion = JSON.parse(
  readFileSync(join(root, "packages/daemon/package.json"), "utf8"),
).version;
if (packageVersion !== daemonPackageVersion) {
  throw new Error(
    `Release package versions disagree: tmux-ide=${packageVersion}, @tmux-ide/daemon=${daemonPackageVersion}`,
  );
}
const releaseCommitResult = boundedSpawnSync("git", ["rev-parse", "HEAD"], {
  cwd: root,
  encoding: "utf8",
});
const releaseCommit = releaseCommitResult.stdout?.trim() ?? "";
if (
  releaseCommitResult.error ||
  releaseCommitResult.signal !== null ||
  releaseCommitResult.status !== 0 ||
  !/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/u.test(releaseCommit)
) {
  throw new Error(
    `Could not resolve canonical release commit: ${releaseCommitResult.stderr ?? ""}`,
  );
}
const platformTag = `${process.platform}-${process.arch}`;
const evidenceDir = gateEvidenceDir ? join(gateEvidenceDir) : null;
const sourceState = checkedReleaseSourceState(
  boundedSpawnSync("git", ["status", "--porcelain", "--untracked-files=all"], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 1024 * 1024,
  }),
);
if (evidenceDir) assertCleanEvidenceSource(sourceState);
const tmpRoot = mkdtempSync(join(tmpdir(), "tmux-ide-pack-run-"));
const tarballDir = join(tmpRoot, "tarballs");
const projectDir = join(tmpRoot, "project");
const launchDir = join(tmpRoot, "configless-cwd");
const homeDir = join(tmpRoot, "home");
const privateEnvironment = privatePackedInstallEnvironment(capturedEnvironment, {
  home: homeDir,
  cache: join(tmpRoot, "npm-cache"),
});
const mockReleaseDir = join(tmpRoot, "mock-release");
const daemonReportDir = /\s/u.test(tmpRoot) ? null : join(tmpRoot, "daemon-reports");
const runtimeName = `tmux-ide-tui-${platformTag}`;
const mockReleaseBinaryPath = join(mockReleaseDir, runtimeName);
const mockReleaseAssetPath = join(mockReleaseDir, `${runtimeName}.gz`);
const mockReleaseManifestPath = join(mockReleaseDir, `${runtimeName}.gz.sha256`);
const mockFetchPreloadPath = join(tmpRoot, "mock-release-fetch.mjs");
// tmux's AF_UNIX path ceiling is only ~104 bytes on macOS. tmpdir() expands to
// a long /var/folders path there, so keep this one disposable socket root under
// the deliberately short /tmp spelling.
const tmuxTmpDir = mkdtempSync("/tmp/tip-");
const installedTmuxSocketPath = join(tmuxTmpDir, "pack.sock");
const installedTargetSession = "ordinary-isolated";
mkdirSync(tarballDir, { recursive: true });
mkdirSync(projectDir, { recursive: true });
mkdirSync(homeDir, { recursive: true });
mkdirSync(launchDir, { recursive: true });
mkdirSync(mockReleaseDir, { recursive: true });
if (daemonReportDir) mkdirSync(daemonReportDir, { recursive: true });
chmodSync(tmuxTmpDir, 0o700);
writeFileSync(
  mockFetchPreloadPath,
  `import { readFileSync } from "node:fs";

const nativeFetch = globalThis.fetch;
globalThis.fetch = async (resource, init) => {
  const url = typeof resource === "string" ? resource : resource instanceof URL ? resource.href : resource.url;
  if (!url.includes("/releases/download/")) {
    return nativeFetch(resource, init);
  }
  const mode = process.env.TMUX_IDE_PACK_FETCH_MODE ?? "success";
  if (mode === "offline") throw new TypeError("mock release channel offline");
  if (mode === "timeout") throw new Error("mock release channel timed out");
  if (mode === "http-error") {
    return new Response("unavailable", { status: 503, statusText: "Mock Unavailable" });
  }
  if (mode !== "success") throw new Error(\`unknown mock release channel mode: \${mode}\`);
  if (url.endsWith(".sha256")) {
    return new Response(readFileSync(process.env.TMUX_IDE_PACK_TUI_MANIFEST), { status: 200 });
  }
  if (!url.endsWith(".gz")) throw new Error(\`unexpected mock release asset: \${url}\`);
  return new Response(readFileSync(process.env.TMUX_IDE_PACK_TUI_ASSET), {
    status: 200,
    headers: { "content-type": "application/gzip" },
  });
};
`,
  { mode: 0o600 },
);

function run(command, args, opts = {}) {
  cancellation.check();
  const res = boundedSpawnSync(command, args, {
    cwd: opts.cwd ?? root,
    env: {
      ...privateEnvironment,
      HOME: homeDir,
      npm_config_cache: join(tmpRoot, "npm-cache"),
      ...opts.env,
    },
    encoding: "utf-8",
    stdio: opts.stdio ?? "pipe",
    timeout: opts.timeout ?? 5000,
  });
  if (res.status !== 0) {
    throw new Error(
      `${command} ${args.join(" ")} failed\n${res.stdout ?? ""}\n${res.stderr ?? ""}`,
    );
  }
  return res;
}

async function runAsync(command, args, opts = {}) {
  const result = await cancellation.command(command, args, {
    ...opts,
    cwd: opts.cwd ?? root,
    env: {
      ...privateEnvironment,
      HOME: homeDir,
      npm_config_cache: join(tmpRoot, "npm-cache"),
      ...opts.env,
    },
  });
  if (result.status !== 0)
    throw new Error(`Packed command failed: ${command} (exit ${result.status})`);
  return result;
}
const fixtureFetch = (url, options = {}) =>
  fetch(url, {
    ...options,
    signal: AbortSignal.any([
      AbortSignal.timeout(5000),
      ...(cancellation.signal() ? [cancellation.signal()] : []),
    ]),
  });

function shQuote(value) {
  return `'${String(value).replaceAll("'", `'\\''`)}'`;
}

function tmuxEnv(runtimePath, fetchMode = "success", includeBun = false) {
  const tmuxPath = run("sh", ["-c", "command -v tmux"]).stdout.trim();
  const bunPath = includeBun ? run("sh", ["-c", "command -v bun"]).stdout.trim() : "";
  return {
    HOME: homeDir,
    TMUX_TMPDIR: tmuxTmpDir,
    // The contributor shell may itself be inside tmux. Never let that ambient
    // socket override this gate's isolated TMUX_TMPDIR/default server.
    TMUX: "",
    TMUX_IDE_TMUX_SOCKET_PATH: installedTmuxSocketPath,
    TMUX_IDE_HOME: join(homeDir, ".tmux-ide"),
    ...(runtimeTraceEnabled
      ? { TMUX_IDE_SESSION_RUNTIME_TRACE_LOG: join(tmpRoot, "installed-daemon.performance.jsonl") }
      : {}),
    NODE_PATH: "",
    BUN_INSTALL: "",
    NODE_OPTIONS: `--import=${mockFetchPreloadPath}`,
    TMUX_IDE_PACK_FETCH_MODE: fetchMode,
    TMUX_IDE_PACK_TUI_ASSET: mockReleaseAssetPath,
    TMUX_IDE_PACK_TUI_MANIFEST: mockReleaseManifestPath,
    // Keep Bun visible to reproduce the real installed failure mode: shipped
    // `.tsx` files must not be mistaken for a development checkout merely
    // because Bun is installed. Still exclude this checkout's node_modules/.bin.
    PATH: [
      runtimePath,
      dirname(process.execPath),
      dirname(tmuxPath),
      ...(bunPath ? [dirname(bunPath)] : []),
      "/usr/bin",
      "/bin",
    ]
      .filter((value, index, values) => value && values.indexOf(value) === index)
      .join(":"),
  };
}

async function waitUntil(predicate, timeoutMs, description, diagnostics) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    cancellation.check();
    if (await predicate()) {
      cancellation.check();
      return;
    }
    await cancellation.pause(100);
  }
  const detail = (() => {
    try {
      return diagnostics?.() ?? "";
    } catch (error) {
      return `diagnostics failed: ${error instanceof Error ? error.message : String(error)}`;
    }
  })();
  throw new Error(`Timed out waiting for ${description}${detail ? `\n${detail}` : ""}`);
}

function findTarball(prefix) {
  const match = readdirSync(tarballDir).find(
    (file) => file.startsWith(prefix) && file.endsWith(".tgz"),
  );
  if (!match) throw new Error(`No tarball found for ${prefix}`);
  return join(tarballDir, match);
}

const children = [];
const childOutput = new Map();
const childExits = new Map();
let cleanupError = null;
let rootTarball = null;
let installedCliPath = null;
let cliResolution = null;
let cliResolutionExpected = null;
let cliResolutionReceiptPath = null;
let cliResolutionReportPath = null;
let installedVersion = null;
let runtimeEvidence = null;
let journeyObservations = null;
let automationObservations = null;
let homeDiagnostics = null;
let emptyDiagnostics = null;
let proofCompleted = false;
let installationScenarios = null;
let postinstallEvidence = null;
let npmVersion = null;
let generatedSource = null;
let tmuxWitness = null;
let tmuxStarted = false;
const tmuxGenerations = [];
const tmuxObservations = [];
let omittedTmuxObservations = 0;

async function recordTmuxGeneration(stage) {
  const pid = Number(
    run("tmux", ["-S", installedTmuxSocketPath, "display-message", "-p", "#{pid}"]).stdout.trim(),
  );
  const next = capturePackedTmuxWitness(installedTmuxSocketPath, pid);
  if (tmuxObservations.length < 64)
    tmuxObservations.push({
      stage,
      observedAt: new Date().toISOString(),
      pid,
      mode: next.socket.mode & 0o7777,
      previousMode: tmuxWitness ? tmuxWitness.socket.mode & 0o7777 : null,
      changedFields: packedTmuxWitnessDifferences(tmuxWitness, next),
    });
  else omittedTmuxObservations++;
  const transition = await verifyPackedTmuxHandoff(tmuxWitness, next);
  if (!tmuxWitness || transition.replaced)
    tmuxGenerations.push({
      stage,
      observedAt: new Date().toISOString(),
      ...transition,
      witness: next,
    });
  tmuxWitness = next;
}

function sha256File(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function spawnInstalledCli(installedCli) {
  cancellation.check();
  const daemonEnvironment = tmuxEnv(dirname(installedCli));
  const child = spawn(installedCli, ["--headless", "--json"], {
    cwd: projectDir,
    // The elected daemon and the later installed TUI must observe the same
    // isolated tmux server. Otherwise the daemon can be healthy while its
    // workspace catalog is reading the developer's default tmux socket.
    env: {
      ...privateEnvironment,
      ...daemonEnvironment,
      npm_config_cache: join(tmpRoot, "npm-cache"),
      // Costs nothing until a daemon ignores SIGTERM; then waitForChild asks
      // it for a diagnostic report instead of failing with no evidence (#839).
      // Appended, so the mock-release preload in NODE_OPTIONS stays in force.
      ...(daemonReportDir
        ? {
            NODE_OPTIONS: daemonReportNodeOptions(
              daemonReportDir,
              daemonEnvironment.NODE_OPTIONS ?? "",
            ),
          }
        : {}),
    },
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });
  const output = { stdout: "", stderr: "" };
  child.stdout?.on("data", (chunk) => {
    output.stdout += chunk.toString();
  });
  child.stderr?.on("data", (chunk) => {
    output.stderr += chunk.toString();
  });
  childOutput.set(child, output);
  childExits.set(
    child,
    new Promise((resolveExit, rejectExit) => {
      child.once("close", (code, signal) => {
        // The daemon's own account of the run (owner kept or retired, lifecycle,
        // stream closes) is evidence too; a soak that keeps only the trace cannot
        // say whether a failure involved it.
        saveDaemonOutput(child, output, { code, signal });
        resolveExit({ code, signal });
      });
      child.once("error", rejectExit);
    }),
  );
  void childExits.get(child).catch(() => {});
  children.push(child);
  return child;
}

/**
 * A daemon this gate stopped with SIGTERM must drain and exit 0. Since the
 * daemon bounds its own stop, a hung teardown also "closes" in time (forced
 * exit 1 after the deadline), so closing alone proves nothing (#839).
 */
function saveDaemonOutput(child, output, exit) {
  if (!evidenceDir) return;
  try {
    mkdirSync(evidenceDir, { recursive: true });
    const name = `installed-daemon-${String(child.pid)}`;
    writeFileSync(join(evidenceDir, `${name}.stdout.log`), output.stdout);
    writeFileSync(
      join(evidenceDir, `${name}.stderr.log`),
      `${output.stderr}\n[exit code=${String(exit.code)} signal=${String(exit.signal)}]\n`,
    );
  } catch {
    // Evidence is best effort; the journey's verdict does not depend on it.
  }
}

async function waitForSignalledDaemon(child, phase) {
  // Longer than the daemon's own 25 s total stop bound, so a hung teardown is
  // reported by the daemon (stuck stage and open steps) rather than cut off here.
  const result = await waitForChild(child, phase, 30_000);
  const failure = assessSignalledDaemonStop(result);
  if (!failure) return result;
  if (evidenceDir) {
    try {
      mkdirSync(evidenceDir, { recursive: true });
      writeFileSync(
        join(evidenceDir, `daemon-stop-failed-${String(child.pid)}.json`),
        `${JSON.stringify({ phase, pid: child.pid, ...failure, ...result }, null, 2)}\n`,
      );
    } catch {
      // The error below still carries the bounded copy.
    }
  }
  throw new Error(
    `Installed daemon did not stop cleanly during ${phase}: ${failure.reason}: ${JSON.stringify({
      pid: child.pid,
      code: result.code,
      signal: result.signal,
      deadline: failure.deadlineLine,
      stdout: result.stdout.slice(-4096),
      stderr: result.stderr.slice(-4096),
    })}`,
  );
}

async function waitForChild(child, phase, timeoutMs = 20_000) {
  try {
    const exit = await cancellation.waitFor(childExits.get(child), timeoutMs);
    return { ...exit, ...childOutput.get(child) };
  } catch (cause) {
    const output = childOutput.get(child);
    // The process is still there: record what it is doing before the gate's
    // cleanup kills it. Process tree, thread states and a Node report tell a
    // hung teardown from a blocked event loop.
    const diagnostics =
      child.pid !== undefined && child.exitCode === null && child.signalCode === null
        ? await collectDaemonStopDiagnostics({ pid: child.pid, reportDirectory: daemonReportDir })
        : null;
    const failure = {
      pid: child.pid,
      exitCode: child.exitCode,
      signalCode: child.signalCode,
      signalSent: child.killed,
      stdoutClosed: child.stdout?.closed,
      stderrClosed: child.stderr?.closed,
      stdout: output?.stdout.slice(-4096),
      stderr: output?.stderr.slice(-4096),
      diagnostics,
    };
    if (evidenceDir) {
      try {
        mkdirSync(evidenceDir, { recursive: true });
        writeFileSync(
          join(evidenceDir, `daemon-stop-timeout-${String(child.pid)}.json`),
          `${JSON.stringify({ phase, ...failure, stdout: output?.stdout, stderr: output?.stderr }, null, 2)}\n`,
        );
      } catch {
        // The error below still carries the bounded copy.
      }
    }
    throw new Error(`Installed daemon did not close during ${phase}: ${JSON.stringify(failure)}`, {
      cause,
    });
  }
}

async function runInstalledTuiGate(installedCli) {
  cancellation.check();
  if (!new Set(["darwin-arm64", "darwin-x64", "linux-x64", "linux-arm64"]).has(platformTag)) {
    throw new Error(`Installed TUI gate has no release binary for ${platformTag}`);
  }

  // Build a real compiled dispatcher, but expose it only as a gzipped mock
  // release asset. The installed CLI starts with an empty state HOME and must
  // exercise its automatic fetch, inflate, verify, chmod, and exact-version
  // discovery path rather than receiving TMUX_IDE_TUI_BIN or a pre-seeded file.
  const downloadedTui = join(
    homeDir,
    ".tmux-ide",
    "bin",
    `tmux-ide-tui-${platformTag}-${packageVersion}`,
  );
  // The packed CLI is retained in the tarball; its tracked build output has
  // already been restored. Capture the actual input state of the TUI build.
  const compiledSourceState = checkedReleaseSourceState(
    boundedSpawnSync("git", ["status", "--porcelain", "--untracked-files=all"], {
      cwd: root,
      encoding: "utf8",
      maxBuffer: 1024 * 1024,
    }),
  );
  assertPackedRendererSelectionUnchanged(rendererSelection);
  await runAsync("bun", packedRendererBuildArgs(rendererSelection, mockReleaseBinaryPath), {
    stdio: "inherit",
  });
  assertPackedRendererSelectionUnchanged(rendererSelection);
  const runtimeProvenanceResult = boundedSpawnSync(
    mockReleaseBinaryPath,
    ["__release-provenance"],
    {
      cwd: launchDir,
      env: { ...privateEnvironment, ...tmuxEnv(dirname(installedCli)) },
      encoding: "utf8",
    },
  );
  if (runtimeProvenanceResult.status !== 0) {
    throw new Error(
      `Compiled runtime provenance failed (${runtimeProvenanceResult.status}):\n${runtimeProvenanceResult.stdout}${runtimeProvenanceResult.stderr}`,
    );
  }
  const runtimeProvenance = JSON.parse(runtimeProvenanceResult.stdout.trim());
  const expectedProvenance = {
    version: packageVersion,
    commit: releaseCommit,
    platform: platformTag,
    sourceState: compiledSourceState,
    nativeRenderer: rendererSelection.nativeRenderer,
  };
  if (JSON.stringify(runtimeProvenance) !== JSON.stringify(expectedProvenance)) {
    throw new Error(
      `Compiled runtime provenance disagrees: ${JSON.stringify(runtimeProvenance)} != ${JSON.stringify(expectedProvenance)}`,
    );
  }
  // Exercise the executable directly: CLI cwd isolation must not hide a
  // standalone runtime accidentally loading a caller's development Bun config.
  for (const preload of ["missing-preload.cjs", "unexpected-preload.cjs"]) {
    const configuredCwd = join(tmpRoot, `runtime-bunfig-${preload}`);
    mkdirSync(configuredCwd);
    writeFileSync(join(configuredCwd, "bunfig.toml"), `preload = ["./${preload}"]\n`);
    if (preload === "unexpected-preload.cjs") {
      writeFileSync(
        join(configuredCwd, preload),
        'process.stdout.write("UNEXPECTED_PROJECT_PRELOAD\\n"); process.exit(87);\n',
      );
    }
    const isolatedProvenance = boundedSpawnSync(mockReleaseBinaryPath, ["__release-provenance"], {
      cwd: configuredCwd,
      env: { ...privateEnvironment, ...tmuxEnv(dirname(installedCli)) },
      encoding: "utf8",
      timeout: 5_000,
    });
    if (
      isolatedProvenance.status !== 0 ||
      isolatedProvenance.stderr !== "" ||
      isolatedProvenance.stdout !== runtimeProvenanceResult.stdout
    ) {
      throw new Error(
        `Standalone runtime consumed caller Bun config (${preload}):\n${isolatedProvenance.stdout}${isolatedProvenance.stderr}`,
      );
    }
  }
  const mockBinary = readFileSync(mockReleaseBinaryPath);
  const mockAsset = gzipSync(mockBinary);
  writeFileSync(mockReleaseAssetPath, mockAsset);
  const assetName = `tmux-ide-tui-${platformTag}.gz`;
  writeFileSync(
    mockReleaseManifestPath,
    [
      `${createHash("sha256").update(mockAsset).digest("hex")}  ${assetName}`,
      `${createHash("sha256").update(mockBinary).digest("hex")}  ${assetName.slice(0, -3)}`,
      `version ${packageVersion}`,
      `platform ${platformTag}`,
      `commit ${releaseCommit}`,
      "",
    ].join("\n"),
  );
  if (existsSync(downloadedTui)) {
    throw new Error("Installed TUI gate was not a clean automatic-acquisition first run");
  }

  const treeSitterSmoke = boundedSpawnSync(mockReleaseBinaryPath, ["__tree-sitter-smoke"], {
    cwd: launchDir,
    env: { ...privateEnvironment, ...tmuxEnv(dirname(installedCli)) },
    encoding: "utf8",
  });
  if (
    treeSitterSmoke.status !== 0 ||
    treeSitterSmoke.stdout.trim() !== "tree-sitter-worker-ready"
  ) {
    throw new Error(
      `Installed TUI Tree-sitter worker smoke failed (${treeSitterSmoke.status}):\n` +
        `${treeSitterSmoke.stdout}${treeSitterSmoke.stderr}`,
    );
  }

  const targetSession = installedTargetSession;
  const hostSession = "installed-tui-gate";
  const statusPath = join(tmpRoot, "installed-tui.status");
  const readyPath = join(tmpRoot, "installed-tui.ready.json");
  const performancePath = join(tmpRoot, "installed-tui.performance.jsonl");
  const stderrPath = join(tmpRoot, "installed-tui.stderr");
  const launcherPath = join(tmpRoot, "launch-installed-tui.sh");
  const inputMarker = `M59_PACKED_INPUT_${process.pid}`;
  const runtimeEnv = tmuxEnv(dirname(installedCli), "success", true);
  const tmuxArgs = (...args) => ["-S", installedTmuxSocketPath, ...args];
  const tmuxResult = (args, stdio = "pipe") =>
    boundedSpawnSync("tmux", tmuxArgs(...args), {
      cwd: launchDir,
      env: { ...privateEnvironment, ...runtimeEnv },
      encoding: "utf8",
      stdio,
    });
  const gateDiagnostics = () => {
    const frame = tmuxResult(["capture-pane", "-p", "-t", `=${hostSession}:0.0`]);
    const pane = tmuxResult([
      "list-panes",
      "-t",
      `=${hostSession}`,
      "-F",
      "pid=#{pane_pid} dead=#{pane_dead} status=#{pane_dead_status} command=#{pane_current_command}",
    ]);
    const readiness = existsSync(readyPath) ? readFileSync(readyPath, "utf8").trim() : "missing";
    const performance = existsSync(performancePath)
      ? readFileSync(performancePath, "utf8").trim().split("\n").slice(-200).join("\n")
      : "missing";
    const stderr = existsSync(stderrPath) ? readFileSync(stderrPath, "utf8").trim() : "";
    return [
      `readiness: ${readiness}`,
      `performance tail:\n${performance}`,
      `pane: ${pane.status === 0 ? pane.stdout.trim() : pane.stderr.trim()}`,
      `frame:\n${frame.status === 0 ? frame.stdout : frame.stderr}`,
      `stderr:\n${stderr || "(empty)"}`,
      `daemon stderr tails:\n${[...childOutput.values()]
        .map((output) => output.stderr.split("\n").slice(-80).join("\n"))
        .filter(Boolean)
        .join("\n")}`,
    ].join("\n");
  };
  const terminateLaunchedTui = createInstalledRuntimeCleanup(downloadedTui, readyPath);

  for (const forbidden of ["bunfig.toml", "node_modules", join(".tmux-ide", "workspace.yml")]) {
    if (existsSync(join(launchDir, forbidden))) {
      throw new Error(`Installed TUI gate cwd unexpectedly contains ${forbidden}`);
    }
  }
  const leakedHostBinary = join(
    projectDir,
    "node_modules",
    "tmux-ide",
    "packages",
    "daemon",
    "dist",
    "tui",
    "tmux-ide-tui",
  );
  if (existsSync(leakedHostBinary)) {
    throw new Error("Universal npm tarball leaked a host-only compiled TUI binary");
  }

  writeFileSync(
    launcherPath,
    [
      "#!/bin/sh",
      `export TMUX_IDE_TUI_READY_FILE=${shQuote(readyPath)}`,
      `export TMUX_IDE_TUI_PERF_LOG=${shQuote(performancePath)}`,
      `${shQuote(installedCli)} app ${shQuote(targetSession)} 2>${shQuote(stderrPath)}`,
      "status=$?",
      `printf '%s\\n' "$status" > ${shQuote(statusPath)}`,
      'exit "$status"',
      "",
    ].join("\n"),
    { mode: 0o700 },
  );
  chmodSync(launcherPath, 0o700);

  let captured = "";
  try {
    const host = tmuxResult([
      "new-session",
      "-d",
      "-s",
      hostSession,
      "-x",
      "120",
      "-y",
      "36",
      "-c",
      launchDir,
      launcherPath,
    ]);
    if (host.status !== 0) throw new Error(`Could not launch installed TUI: ${host.stderr}`);

    await waitUntil(
      () => {
        if (existsSync(statusPath)) {
          const earlyStatus = readFileSync(statusPath, "utf8").trim();
          throw new Error(
            `Installed configless TUI exited ${earlyStatus} before terminal readiness\n${gateDiagnostics()}`,
          );
        }
        const frame = tmuxResult(["capture-pane", "-p", "-t", `=${hostSession}:0.0`]);
        if (frame.status === 0) captured = frame.stdout;
        return existsSync(readyPath) && captured.includes("tmux-ide");
      },
      20_000,
      "the installed TUI's input-ready barrier",
      gateDiagnostics,
    );

    cancellation.check();
    if (interruptionMode) {
      const ready = JSON.parse(readFileSync(readyPath, "utf8"));
      if (ready.version !== 1 || ready.phase !== "input-ready" || ready.surface !== "app")
        throw new Error("Packed interruption readiness refused");
      if (!evidenceDir) throw new Error("Packed interruption requires evidence directory");
      mkdirSync(evidenceDir, { recursive: true, mode: 0o700 });
      writeFileSync(
        join(evidenceDir, "interruption-ready.json"),
        JSON.stringify({
          stage: "installed-tui-input-ready",
          runnerPid: process.pid,
          runtimePid: Number.isSafeInteger(ready.pid) ? ready.pid : null,
          directPids: children.map((child) => child.pid ?? null),
          tmuxWitness,
          roots: [tmpRoot, tmuxTmpDir],
          mode: interruptionMode,
        }) + "\n",
        { mode: 0o600 },
      );
      if (interruptionMode === "fail-input-ready")
        throw new Error("Injected packed qualification failure");
      await cancellation.pause(30000);
      throw new Error("Packed interruption signal was not delivered");
    }

    // Once the host is ready, every remaining milestone is mandatory. An early
    // clean exit above is a failure, never a shortcut around these assertions.
    {
      const readiness = JSON.parse(readFileSync(readyPath, "utf8"));
      if (
        readiness.version !== 1 ||
        readiness.phase !== "input-ready" ||
        readiness.surface !== "app"
      ) {
        throw new Error(`Installed TUI published invalid readiness: ${JSON.stringify(readiness)}`);
      }

      await waitUntil(
        () => {
          if (!existsSync(performancePath)) return false;
          return readFileSync(performancePath, "utf8")
            .split("\n")
            .some((line) => {
              if (!line) return false;
              try {
                return JSON.parse(line).phase === "first-terminal-frame";
              } catch {
                return false;
              }
            });
        },
        20_000,
        "the installed TUI's first coherent terminal frame",
        gateDiagnostics,
      );

      const input = tmuxResult([
        "send-keys",
        "-l",
        "-t",
        `=${hostSession}:0.0`,
        `printf '${inputMarker}\\n'`,
      ]);
      if (input.status !== 0) throw new Error(`Could not type into installed TUI: ${input.stderr}`);
      const enter = tmuxResult(["send-keys", "-t", `=${hostSession}:0.0`, "Enter"]);
      if (enter.status !== 0)
        throw new Error(`Could not submit installed TUI input: ${enter.stderr}`);

      await waitUntil(
        () => {
          const native = tmuxResult(["capture-pane", "-p", "-t", `=${targetSession}:0.0`]);
          const hostFrame = tmuxResult(["capture-pane", "-p", "-t", `=${hostSession}:0.0`]);
          if (hostFrame.status === 0) captured = hostFrame.stdout;
          return (
            native.status === 0 &&
            native.stdout.includes(inputMarker) &&
            hostFrame.status === 0 &&
            hostFrame.stdout.includes(inputMarker)
          );
        },
        10_000,
        "the installed TUI input to reach both the canonical frame and native pane",
        gateDiagnostics,
      );

      for (const option of ["@tmux_ide_adopted", "@tmux_ide_workspace_promoted_v1"]) {
        const observed = tmuxResult(["show-options", "-v", "-t", targetSession, option]);
        if (observed.status !== 0 || observed.stdout.trim() !== "1") {
          throw new Error(
            `Installed configless TUI did not publish ${option}=1: ${observed.stderr || observed.stdout}`,
          );
        }
      }
      const quit = tmuxResult(["send-keys", "-t", `=${hostSession}:0.0`, "C-q"]);
      if (quit.status !== 0) throw new Error(`Could not ask installed TUI to exit: ${quit.stderr}`);
    }
    await waitUntil(
      () => existsSync(statusPath),
      10_000,
      "the installed TUI's clean exit",
      gateDiagnostics,
    );

    const status = readFileSync(statusPath, "utf8").trim();
    const stderr = existsSync(stderrPath) ? readFileSync(stderrPath, "utf8") : "";
    const transcript = `${captured}\n${stderr}`;
    if (status !== "0") {
      throw new Error(`Installed configless TUI exited ${status}:\n${transcript}`);
    }
    if (/preload not found|@opentui\/solid\/preload/iu.test(transcript)) {
      throw new Error(`Installed configless TUI attempted a checkout preload:\n${transcript}`);
    }
    if (!existsSync(downloadedTui)) {
      throw new Error("Installed configless TUI did not persist its automatic release runtime");
    }
    if (
      !/downloading checksum manifest https:\/\/github\.com\/.+tmux-ide-tui-.+\.gz\.sha256/iu.test(
        stderr,
      ) ||
      !/installed .+tmux-ide-tui-.+\([^)]+commit [a-f0-9]{12}\)/iu.test(stderr)
    ) {
      throw new Error(
        `Installed configless TUI did not report verified automatic acquisition:\n${stderr}`,
      );
    }
  } finally {
    await cancellation.cleanup(async () => {
      await terminateLaunchedTui();
      tmuxResult(["kill-server"]);
    });
  }
  return {
    provenance: runtimeProvenance,
    binarySha256: createHash("sha256").update(mockBinary).digest("hex"),
    compressedSha256: createHash("sha256").update(mockAsset).digest("hex"),
    manifestSha256: createHash("sha256")
      .update(readFileSync(mockReleaseManifestPath))
      .digest("hex"),
  };
}

async function runPackedGoldenJourney(installedCli, initialOwner) {
  const runtimeEnv = tmuxEnv(dirname(installedCli));
  const tmuxArgs = (...args) => ["-S", installedTmuxSocketPath, ...args];
  const tmuxResult = (args, options = {}) =>
    boundedSpawnSync("tmux", tmuxArgs(...args), {
      cwd: launchDir,
      env: { ...privateEnvironment, ...runtimeEnv },
      encoding: "utf8",
      ...options,
    });
  const observations = [];
  const observe = async (name, timeoutMs, operation, diagnostics) => {
    const startedAt = performance.now();
    await waitUntil(operation, timeoutMs, name, diagnostics);
    observations.push({ name, elapsedMs: Math.round(performance.now() - startedAt), timeoutMs });
  };
  const sessionNames = () => {
    const result = tmuxResult(["list-sessions", "-F", "#{session_name}"]);
    return result.status === 0 ? result.stdout.trim().split("\n").filter(Boolean) : [];
  };
  const daemonSessionNames = async () => {
    const infoPath = join(homeDir, ".tmux-ide", "daemon.json");
    if (!existsSync(infoPath)) return [];
    const info = JSON.parse(readFileSync(infoPath, "utf8"));
    try {
      const response = await fixtureFetch(
        `http://127.0.0.1:${info.port}/api/resources/workspace-catalog?version=2`,
        info.authToken ? { headers: { Authorization: `Bearer ${info.authToken}` } } : undefined,
      );
      if (!response.ok) return [];
      const catalog = await response.json();
      return Array.isArray(catalog.liveSessions)
        ? catalog.liveSessions.map(({ sessionName }) => sessionName).filter(Boolean)
        : [];
    } catch {
      return [];
    }
  };
  // Card #764: what tmux, the daemon and a second click say after the
  // recreated agent's click did not navigate. Diagnostics only: the journey
  // still fails, so a repaired retry never hides the bug.
  const recreatedAgentClickReport = async (before, after, nativePane, semanticPane) => {
    const panes = tmuxResult([
      "list-panes",
      "-s",
      "-t",
      "=journey-beta",
      "-F",
      "#{pane_id} window=#{window_id} window_active=#{window_active} pane_active=#{pane_active} semantic=#{@tmux_ide_pane_id} command=#{pane_current_command}",
    ]).stdout.trim();
    const shell = await daemonApplicationShell("journey-beta");
    const resource = shell?.resource;
    const daemonView = JSON.stringify({
      selectedPane:
        resource?.workspace?.selectedPaneId ?? resource?.workspace?.activePaneId ?? null,
      agents: (resource?.workspace?.sidebar?.agents ?? []).map(({ id, paneId, status }) => ({
        id,
        paneId,
        status,
      })),
      inventory: (resource?.terminalInventory?.resources ?? []).map(
        ({ id, kind }) => `${kind}:${id}`,
      ),
    });
    clickText(one, agentClickLabel);
    await cancellation.pause(3_000);
    const retried = activePane("journey-beta") === nativePane;
    if (evidenceDir) {
      mkdirSync(evidenceDir, { recursive: true });
      const trace = join(tmpRoot, "installed-daemon.performance.jsonl");
      if (existsSync(trace))
        writeFileSync(
          join(evidenceDir, "recreated-agent-daemon.performance.jsonl"),
          readFileSync(trace),
        );
      writeFileSync(join(evidenceDir, "recreated-agent-frame-before-click.txt"), before);
      writeFileSync(join(evidenceDir, "recreated-agent-frame-after-click.txt"), after);
    }
    return [
      `recreated agent: native ${nativePane} semantic ${semanticPane}`,
      `tmux panes:\n${panes}`,
      `daemon: ${daemonView}`,
      `frame 300 ms after the click:\n${after}`,
      `a second click navigated: ${retried}`,
    ].join("\n");
  };
  const daemonApplicationShell = async (sessionName) => {
    const infoPath = join(homeDir, ".tmux-ide", "daemon.json");
    if (!existsSync(infoPath)) return null;
    const info = JSON.parse(readFileSync(infoPath, "utf8"));
    try {
      const response = await fixtureFetch(
        `http://127.0.0.1:${info.port}/api/project/${encodeURIComponent(sessionName)}/application-shell?version=3`,
        info.authToken ? { headers: { Authorization: `Bearer ${info.authToken}` } } : undefined,
      );
      return response.ok ? await response.json() : null;
    } catch {
      return null;
    }
  };
  const paneCount = (session) => {
    const result = tmuxResult(["list-panes", "-t", `=${session}`, "-F", "#{pane_id}"]);
    return result.status === 0 ? result.stdout.trim().split("\n").filter(Boolean).length : 0;
  };
  const windowCount = (session) => {
    const result = tmuxResult(["list-windows", "-t", `=${session}`, "-F", "#{window_id}"]);
    return result.status === 0 ? result.stdout.trim().split("\n").filter(Boolean).length : 0;
  };
  const activePane = (session) => {
    // `display-message` expects a pane target; the trailing colon selects the
    // active pane in the session's active window while preserving exact-name
    // session matching.
    const result = tmuxResult(["display-message", "-p", "-t", `=${session}:`, "#{pane_id}"]);
    return result.status === 0 && result.stdout.trim() ? result.stdout.trim() : null;
  };
  const paneWidth = (pane) => {
    const result = tmuxResult(["display-message", "-p", "-t", pane, "#{pane_width}"]);
    return result.status === 0 ? Number(result.stdout.trim()) : null;
  };
  const capture = (target) => {
    const result = tmuxResult(["capture-pane", "-p", "-t", target]);
    return result.status === 0 ? result.stdout : result.stderr;
  };
  let launchIndex = 0;
  const launchApp = async ({ target = null, hosted = false } = {}) => {
    launchIndex += 1;
    const hostSession = hosted ? "_tmux-ide-app" : `_tmux-ide-pack-journey-${launchIndex}`;
    const stem = join(tmpRoot, `journey-${launchIndex}`);
    const statusPath = `${stem}.status`;
    const readyPath = `${stem}.ready.json`;
    const performancePath = `${stem}.performance.jsonl`;
    const stderrPath = `${stem}.stderr`;
    const launcherPath = `${stem}.sh`;
    const args = ["app", ...(target ? [target] : [])];
    writeFileSync(
      launcherPath,
      [
        "#!/bin/sh",
        "export TMUX_IDE_CLIPBOARD_BACKEND=osc52",
        `export TMUX_IDE_TUI_READY_FILE=${shQuote(readyPath)}`,
        `export TMUX_IDE_TUI_PERF_LOG=${shQuote(performancePath)}`,
        ...(hosted ? ["export TMUX_IDE_HOSTED=1"] : []),
        `${shQuote(installedCli)} ${args.map(shQuote).join(" ")} 2>${shQuote(stderrPath)}`,
        "status=$?",
        `printf '%s\\n' "$status" > ${shQuote(statusPath)}`,
        'exit "$status"',
        "",
      ].join("\n"),
      { mode: 0o700 },
    );
    const created = tmuxResult([
      "new-session",
      "-d",
      "-s",
      hostSession,
      "-x",
      "120",
      "-y",
      "36",
      "-c",
      launchDir,
      launcherPath,
    ]);
    if (created.status !== 0) throw new Error(`Could not launch ${hostSession}: ${created.stderr}`);
    await recordTmuxGeneration(`golden-app:${hostSession}`);
    if (hosted) {
      const binding = tmuxResult([
        "bind-key",
        "-T",
        "root",
        "C-q",
        "if-shell",
        "-F",
        "#{==:#{session_name},_tmux-ide-app}",
        "if-shell -F '#{!=:#{client_last_session},}' 'switch-client -l' 'detach-client'",
        "send-keys C-q",
      ]);
      if (binding.status !== 0)
        throw new Error(`Could not install hosted Ctrl-Q binding: ${binding.stderr}`);
    }
    const targetPane = `=${hostSession}:0.0`;
    const diagnostics = () =>
      [
        `sessions: ${sessionNames().join(", ") || "(none)"}`,
        `host: ${hostSession}`,
        `frame:\n${capture(targetPane)}`,
        `stderr:\n${existsSync(stderrPath) ? readFileSync(stderrPath, "utf8") : "(missing)"}`,
        `performance tail:\n${
          existsSync(performancePath)
            ? readFileSync(performancePath, "utf8")
                .trim()
                .split("\n")
                .filter(
                  (line) =>
                    line.includes('"phase":"terminal-host-') ||
                    line.includes('"phase":"terminal-input-gate-') ||
                    line.includes('"phase":"window-switch-') ||
                    line.includes('"phase":"generation-status"') ||
                    line.includes('"phase":"generation-host-internal-snapshot-publication"') ||
                    line.includes('"scenario":"terminal-input-to-paint"'),
                )
                .slice(-80)
                .join("\n")
            : "(missing)"
        }`,
      ].join("\n");
    await observe(
      `${hosted ? "hosted " : ""}app ${target ?? "chooser"} input-ready`,
      20_000,
      () => {
        if (existsSync(statusPath))
          throw new Error(`Packed app exited before readiness\n${diagnostics()}`);
        return existsSync(readyPath) && capture(targetPane).includes("tmux-ide");
      },
      diagnostics,
    );
    return {
      hostSession,
      targetPane,
      statusPath,
      readyPath,
      performancePath,
      stderrPath,
      diagnostics,
    };
  };
  const send = (app, ...keys) => {
    const result = tmuxResult(["send-keys", "-t", app.targetPane, ...keys]);
    if (result.status !== 0) throw new Error(`Could not send ${keys.join(" ")}: ${result.stderr}`);
  };
  const clickText = (app, text) => {
    const lines = capture(app.targetPane).split("\n");
    const row = lines.findIndex((line) => line.includes(text));
    if (row === -1) throw new Error(`Could not find ${JSON.stringify(text)} to click`);
    const x = 2;
    const y = row + 1;
    const sequence = `\u001b[<0;${x};${y}M\u001b[<0;${x};${y}m`;
    const result = tmuxResult(["send-keys", "-l", "-t", app.targetPane, sequence]);
    if (result.status !== 0) throw new Error(`Could not click ${text}: ${result.stderr}`);
  };
  const typeCommand = (app, command) => {
    const literal = tmuxResult(["send-keys", "-l", "-t", app.targetPane, command]);
    if (literal.status !== 0) throw new Error(`Could not type packed input: ${literal.stderr}`);
    send(app, "Enter");
  };
  const selectPaletteCommand = async (app, label) => {
    send(app, "F5");
    await observe(
      "command palette opens",
      5_000,
      () => capture(app.targetPane).includes("Search"),
      app.diagnostics,
    );
    typeCommand(app, label);
  };
  const cleanQuit = async (app) => {
    send(app, "C-q");
    await observe("clean quit", 10_000, () => existsSync(app.statusPath), app.diagnostics);
    const status = readFileSync(app.statusPath, "utf8").trim();
    if (status !== "0") throw new Error(`Packed app quit with ${status}\n${app.diagnostics()}`);
  };
  const createSession = async (name) => {
    const result = tmuxResult([
      "new-session",
      "-d",
      "-s",
      name,
      "-x",
      "100",
      "-y",
      "30",
      "-c",
      launchDir,
    ]);
    if (result.status !== 0) throw new Error(`Could not create ${name}: ${result.stderr}`);
    await recordTmuxGeneration(`golden-session:${name}`);
  };

  // The preceding gate killed the private server. Recreate it with a hidden
  // fixture session, then rebind our owned daemon before launching the app.
  // Explicit socket intent correctly refuses the old daemon's dead generation;
  // waiting for app readiness before that restart would never reach the chooser.
  await createSession("_tmux-ide-pack-empty-seed");
  initialOwner.kill("SIGTERM");
  await waitForSignalledDaemon(initialOwner, "empty chooser server rebind");
  const emptyCatalogOwner = spawnInstalledCli(installedCli);
  await observe(
    "daemon binds empty chooser tmux server",
    20_000,
    () => {
      const infoPath = join(homeDir, ".tmux-ide", "daemon.json");
      if (!existsSync(infoPath)) return false;
      return JSON.parse(readFileSync(infoPath, "utf8")).pid === emptyCatalogOwner.pid;
    },
    () => `sessions: ${sessionNames().join(", ")}; daemon pid: ${emptyCatalogOwner.pid}`,
  );
  const empty = await launchApp();
  try {
    await observe(
      "no-session chooser",
      10_000,
      () => capture(empty.targetPane).includes("No live tmux sessions yet"),
      empty.diagnostics,
    );
  } catch (error) {
    try {
      const info = JSON.parse(readFileSync(join(homeDir, ".tmux-ide", "daemon.json"), "utf8"));
      emptyDiagnostics = await diagnosePackedEmpty(info);
    } catch {
      emptyDiagnostics = { failure: "diagnostic-unavailable" };
    }
    throw error;
  }
  await cleanQuit(empty);

  for (const name of ["journey-alpha", "journey-beta", "journey-gamma"]) await createSession(name);
  // The first-run gate intentionally killed and recreated the isolated tmux
  // server. Restart the installed daemon so its tmux observer is bound to the
  // new server generation before asserting catalog-driven chooser behavior.
  emptyCatalogOwner.kill("SIGTERM");
  await waitForSignalledDaemon(emptyCatalogOwner, "populated catalog server rebind");
  const catalogOwner = spawnInstalledCli(installedCli);
  await observe(
    "daemon binds recreated tmux server",
    20_000,
    () => {
      const infoPath = join(homeDir, ".tmux-ide", "daemon.json");
      if (!existsSync(infoPath)) return false;
      return JSON.parse(readFileSync(infoPath, "utf8")).pid === catalogOwner.pid;
    },
    () => `tmux sessions: ${sessionNames().join(", ")}`,
  );
  await observe(
    "daemon discovers many sessions",
    10_000,
    async () => {
      const discovered = await daemonSessionNames();
      return ["journey-alpha", "journey-beta", "journey-gamma"].every((name) =>
        discovered.includes(name),
      );
    },
    () => `tmux sessions: ${sessionNames().join(", ")}`,
  );
  const many = await launchApp();
  // Home is intentionally a focused splash surface; session selection lives
  // in Terminals where the catalog sidebar has a concrete navigation job.
  send(many, "F2");
  await observe(
    "many-session chooser",
    10_000,
    () =>
      ["journey-alpha", "journey-beta", "journey-gamma"].every((name) =>
        capture(many.targetPane).includes(name),
      ),
    many.diagnostics,
  );
  send(many, "Down", "Enter");
  const chooserMarker = `PACK_CHOOSER_${process.pid}`;
  await observe(
    "chooser opens selected session",
    10_000,
    () => capture(many.targetPane).includes("journey-beta"),
    many.diagnostics,
  );
  let stableTerminalFocusFrames = 0;
  await observe(
    "chooser terminal focus settles",
    5_000,
    () => {
      if (!frameShowsTerminalFocus(capture(many.targetPane))) {
        stableTerminalFocusFrames = 0;
        return false;
      }
      stableTerminalFocusFrames += 1;
      return stableTerminalFocusFrames >= 5;
    },
    many.diagnostics,
  );
  typeCommand(many, `printf '${chooserMarker}\\n'`);
  await observe(
    "chooser keyboard input",
    10_000,
    () => capture("=journey-beta:0.0").includes(chooserMarker),
    many.diagnostics,
  );
  // Prime both targets before measuring five real, warm F5 activations. Each
  // sample ends only when input sent through the TUI reaches the correct pane.
  const warmTargets = [
    "journey-alpha",
    "journey-beta",
    "journey-alpha",
    "journey-beta",
    "journey-alpha",
    "journey-beta",
    "journey-alpha",
  ];
  for (const [index, target] of warmTargets.entries()) {
    const label = index < 2 ? `F5 prime ${target}` : `F5 warm switch ${index - 1} ${target}`;
    // Refresh the sentinel before each sample: passive previews deliberately
    // show only recent lines, so earlier switch output may scroll it away.
    // Preparation stays outside measured activation and targets fixture panes.
    const targetMarker = `PACK_WARM_TARGET_${target}_${index}`;
    const prepare = tmuxResult([
      "send-keys",
      "-l",
      "-t",
      `=${target}:0.0`,
      `printf 'PACK_WARM_TARGET_%s\\n' '${target}_${index}'`,
    ]);
    if (prepare.status !== 0)
      throw new Error(`Could not prepare warm switch fixture: ${prepare.stderr}`);
    const enter = tmuxResult(["send-keys", "-t", `=${target}:0.0`, "Enter"]);
    if (enter.status !== 0)
      throw new Error(`Could not submit warm switch fixture: ${enter.stderr}`);
    await observe(
      `${label} fixture ready`,
      10_000,
      () => capture(`=${target}:0.0`).includes(targetMarker),
      many.diagnostics,
    );
    send(many, "F5");
    await observe(
      `${label} palette opens`,
      10_000,
      () => capture(many.targetPane).includes("Command palette"),
      many.diagnostics,
    );
    const typed = tmuxResult(["send-keys", "-l", "-t", many.targetPane, target]);
    if (typed.status !== 0) throw new Error(`Could not search F5 target: ${typed.stderr}`);
    await observe(
      `${label} route-qualified preview`,
      10_000,
      () => {
        const frame = capture(many.targetPane);
        return (
          frame.includes(`Open session · ${target} · Local`) &&
          frame.includes("Read-only") &&
          frame.includes(targetMarker)
        );
      },
      many.diagnostics,
    );
    const marker = `PACK_WARM_INPUT_${process.pid}_${index}`;
    let activated = false;
    let inputSent = false;
    await observe(
      label,
      10_000,
      () => {
        if (!activated) {
          activated = true;
          send(many, "Enter");
        }
        const frame = capture(many.targetPane);
        if (
          !inputSent &&
          !frame.includes("Command palette") &&
          frameShowsTerminalFocus(frame) &&
          frame.includes(targetMarker)
        ) {
          inputSent = true;
          // Split the marker in the command so captured shell echo alone cannot
          // satisfy readiness; the fixture shell must execute this exact input.
          typeCommand(many, `printf 'PACK_WARM_INPUT_%s\\n' '${process.pid}_${index}'`);
        }
        const other = target === "journey-alpha" ? "journey-beta" : "journey-alpha";
        if (capture(`=${other}:0.0`).includes(marker))
          throw new Error(`Warm switch input reached the wrong session: ${other}`);
        return inputSent && capture(`=${target}:0.0`).includes(marker);
      },
      many.diagnostics,
    );
  }
  // Shared physical windows must refuse control visibly, then recover in the
  // same installed app after unlinking and the user selecting Retry.
  if (evidenceDir) mkdirSync(evidenceDir, { recursive: true });
  const linked = tmuxResult([
    "link-window",
    "-d",
    "-s",
    "=journey-alpha:0",
    "-t",
    "=journey-beta:20",
  ]);
  if (linked.status !== 0) throw new Error(`Cannot link fixture window: ${linked.stderr}`);
  // Wall-clock time of the trigger, to line up with the renderer's
  // performance rows ("at") in the diagnostics when the wait times out.
  const linkedAt = new Date().toISOString();
  const linkedDiagnostics = () => {
    const frame = capture(many.targetPane);
    if (evidenceDir) writeFileSync(join(evidenceDir, "linked-refusal-frame.txt"), frame);
    return `window linked at ${linkedAt}\n${many.diagnostics()}`;
  };
  try {
    await observe(
      "linked window actionable refusal",
      15000,
      () => {
        const frame = capture(many.targetPane);
        if (evidenceDir) writeFileSync(join(evidenceDir, "linked-refusal-frame.txt"), frame);
        return /unlink/i.test(frame);
      },
      linkedDiagnostics,
    );
  } catch (error) {
    // Card #764: does anything push the shared window, or does only the
    // next operation find it? Diagnostics only; the journey still fails.
    const windows = tmuxResult([
      "list-windows",
      "-a",
      "-F",
      "#{session_name} #{window_id} linked=#{window_linked} sessions=#{window_linked_sessions} active=#{window_active}",
    ]).stdout.trim();
    const shells = {};
    for (const name of ["journey-alpha", "journey-beta"]) {
      const shell = await daemonApplicationShell(name);
      shells[name] = shell
        ? Object.keys(shell.resource ?? {}).length
          ? {
              runtime:
                shell.resource?.terminalRuntime?.status ?? shell.resource?.runtime?.status ?? null,
              keys: Object.keys(shell.resource).sort(),
            }
          : null
        : null;
    }
    const before = capture(many.targetPane);
    const poke = tmuxResult([
      "send-keys",
      "-l",
      "-t",
      many.targetPane,
      `\u001b[200~printf 'PACK_LINK_POKE_%s\\n' '${process.pid}'\n\u001b[201~`,
    ]);
    await cancellation.pause(2_000);
    const after = capture(many.targetPane);
    const pokeLanded = ["journey-alpha", "journey-beta"].some((name) =>
      capture(`=${name}:0.0`).includes(`PACK_LINK_POKE_${process.pid}`),
    );
    if (evidenceDir) {
      const trace = join(tmpRoot, "installed-daemon.performance.jsonl");
      if (existsSync(trace))
        writeFileSync(
          join(evidenceDir, "linked-refusal-daemon.performance.jsonl"),
          readFileSync(trace),
        );
      writeFileSync(join(evidenceDir, "linked-refusal-frame-after-poke.txt"), after);
    }
    throw new Error(
      [
        error instanceof Error ? error.message : String(error),
        `tmux windows:\n${windows}`,
        `daemon shells: ${JSON.stringify(shells)}`,
        `refusal before the poke: ${/unlink/i.test(before)}`,
        `poke sent: ${poke.status === 0}; refusal 2 s after the poke: ${/unlink/i.test(after)}; poke reached a terminal: ${pokeLanded}`,
        `frame after the poke:\n${after}`,
      ].join("\n"),
      { cause: error },
    );
  }
  const blockedMarker = `PACK_LINK_BLOCKED_${process.pid}`;
  // Paste is a terminal input event. Raw keystrokes on a recovery screen
  // intentionally navigate UI controls instead of testing terminal delivery.
  const blockedPaste = tmuxResult([
    "send-keys",
    "-l",
    "-t",
    many.targetPane,
    `\u001b[200~printf 'PACK_LINK_BLOCKED_%s\\n' '${process.pid}'\n\u001b[201~`,
  ]);
  if (blockedPaste.status !== 0) throw new Error("Cannot paste blocked input");
  await new Promise((resolve) => setTimeout(resolve, 250));
  if (
    ["journey-alpha", "journey-beta"].some((name) =>
      capture(`=${name}:0.0`).includes(blockedMarker),
    )
  )
    throw new Error("Linked terminal accepted input");
  const unlinked = tmuxResult(["unlink-window", "-t", "=journey-beta:20"]);
  if (unlinked.status !== 0) throw new Error(`Cannot unlink fixture window: ${unlinked.stderr}`);
  const retryLines = capture(many.targetPane).split("\n");
  const retryRow = retryLines.findIndex((line) => /^(?:[○●]\s+)?Retry$/.test(line.trim()));
  if (retryRow < 0) throw new Error("Retry button not visible after unlink");
  const retryX = retryLines[retryRow].indexOf("Retry") + 1;
  const retryY = retryRow + 1;
  const retryClick = tmuxResult([
    "send-keys",
    "-l",
    "-t",
    many.targetPane,
    `\u001b[<0;${retryX};${retryY}M\u001b[<0;${retryX};${retryY}m`,
  ]);
  if (retryClick.status !== 0) throw new Error("Could not click Retry");
  await observe(
    "linked window live recovery",
    15000,
    () => {
      const frame = capture(many.targetPane);
      if (evidenceDir) writeFileSync(join(evidenceDir, "linked-recovery-frame.txt"), frame);
      return (
        frameShowsTerminalFocus(frame) &&
        frame.includes("PACK_WARM_TARGET_journey-alpha_6") &&
        !/unlink/i.test(frame)
      );
    },
    many.diagnostics,
  );
  const recoveredMarker = `PACK_LINK_RECOVERED_${process.pid}`;
  typeCommand(many, `printf 'PACK_LINK_RECOVERED_%s\\n' '${process.pid}'`);
  await observe(
    "input after unlink",
    10000,
    () => capture("=journey-alpha:0.0").includes(recoveredMarker),
    many.diagnostics,
  );
  if (
    ["journey-alpha", "journey-beta"].some((name) =>
      capture(`=${name}:0.0`).includes(blockedMarker),
    )
  )
    throw new Error("Blocked input replayed after unlink");
  if (capture("=journey-beta:0.0").includes(recoveredMarker))
    throw new Error("Recovered input reached the wrong session");
  if (evidenceDir)
    writeFileSync(
      join(evidenceDir, "linked-installed-result.json"),
      JSON.stringify({ passed: true, blockedMarker, recoveredMarker }) + "\n",
    );

  await cleanQuit(many);

  for (const name of ["journey-alpha", "journey-gamma"])
    tmuxResult(["kill-session", "-t", `=${name}`]);
  await observe(
    "daemon discovers one session",
    10_000,
    async () => {
      const discovered = await daemonSessionNames();
      return discovered.length === 1 && discovered[0] === "journey-beta";
    },
    () => `tmux sessions: ${sessionNames().join(", ")}`,
  );
  // Prove process discovery rather than synthetic @agent_hint metadata. The
  // already-required Bun compiler produces a standalone stdin/stdout fixture
  // under a representative manifest basename. Copying the current Node binary
  // is not portable: shared-library distributions lose their relative libnode
  // dependency when relocated to this temporary directory.
  const agentFixtureBinary = join(tmpRoot, "codex");
  const agentFixtureSource = join(tmpRoot, "agent-fixture.js");
  const agentFixtureProgram =
    "process.stdin.on('data',chunk=>process.stdout.write(chunk));process.stdin.resume();setInterval(()=>{},2147483647)";
  writeFileSync(agentFixtureSource, agentFixtureProgram, { mode: 0o600 });
  await runAsync("bun", [
    "build",
    "--compile",
    agentFixtureSource,
    "--outfile",
    agentFixtureBinary,
  ]);
  chmodSync(agentFixtureBinary, 0o700);
  const agentFixtureCommand = shQuote(agentFixtureBinary);
  const createPackedAgentWindow = (deferAgentExec = false) => {
    const created = tmuxResult([
      "new-window",
      "-d",
      "-P",
      "-F",
      "#{pane_id}",
      "-n",
      "pack-agent",
      "-t",
      "=journey-beta:",
      "-c",
      launchDir,
      deferAgentExec ? "exec sh -i" : agentFixtureCommand,
    ]);
    const paneId = created.stdout.trim();
    if (created.status !== 0 || !paneId.startsWith("%"))
      throw new Error(`Could not create real packed agent pane: ${created.stderr}`);
    return paneId;
  };
  const preparedAgentPane = createPackedAgentWindow();
  const agentClickLabel = "Codex";
  const one = await launchApp();
  await observe(
    "one-session automatic open",
    10_000,
    () => capture(one.targetPane).includes("journey-beta"),
    one.diagnostics,
  );
  let stableOneSessionFocusFrames = 0;
  await observe(
    "one-session terminal focus settles",
    5_000,
    () => {
      if (!frameShowsTerminalFocus(capture(one.targetPane))) {
        stableOneSessionFocusFrames = 0;
        return false;
      }
      stableOneSessionFocusFrames += 1;
      return stableOneSessionFocusFrames >= 5;
    },
    one.diagnostics,
  );

  const paneBeforeAgentJump = activePane("journey-beta");
  if (!paneBeforeAgentJump || paneBeforeAgentJump === preparedAgentPane) {
    throw new Error(`Could not establish a distinct source pane for installed agent navigation`);
  }
  await observe(
    "installed real-process agent row publication",
    10_000,
    () => {
      const command = tmuxResult([
        "display-message",
        "-p",
        "-t",
        preparedAgentPane,
        "#{pane_current_command}",
      ]).stdout.trim();
      const frame = capture(one.targetPane);
      return command === "codex" && frame.split(agentClickLabel).length - 1 === 1;
    },
    one.diagnostics,
  );
  for (const option of ["@agent_hint", "@agent_state", "@agent_display_name"]) {
    const value = tmuxResult(["show-options", "-p", "-v", "-t", preparedAgentPane, option]);
    if (value.status === 0 && value.stdout.trim().length > 0)
      throw new Error(`Packed real-process agent unexpectedly depended on ${option}`);
  }
  const semanticAgentPane = tmuxResult([
    "show-options",
    "-p",
    "-v",
    "-t",
    preparedAgentPane,
    "@tmux_ide_pane_id",
  ]).stdout.trim();
  if (!semanticAgentPane.startsWith("pane.")) {
    throw new Error(
      `Agent pane ${preparedAgentPane} has no durable semantic identity: ${semanticAgentPane}`,
    );
  }
  // Exercise Home through its actual observer and wire resources. Sidebar
  // publication alone does not prove that the Home roster receives agent data.
  send(one, "F1");
  try {
    await observe(
      "installed Home real-process agent indicator",
      10_000,
      () => {
        const frame = capture(one.targetPane);
        // The fixture only echoes input; enriched discovery correctly reports it idle.
        return frameShowsSelectedHomeAgent(frame, agentClickLabel, "journey-beta", "idle");
      },
      one.diagnostics,
    );
  } catch (error) {
    // Probe only after the observation failed; extra subscriptions must not
    // repair or otherwise influence the behavior being qualified.
    try {
      const info = JSON.parse(readFileSync(join(homeDir, ".tmux-ide", "daemon.json"), "utf8"));
      homeDiagnostics = await diagnosePackedHome(info, "journey-beta");
    } catch {
      homeDiagnostics = { failure: "diagnostic-unavailable" };
    }
    throw error;
  }
  send(one, "F2");
  await observe(
    "installed Home returns to terminals",
    5_000,
    () => frameShowsTerminalFocus(capture(one.targetPane)),
    one.diagnostics,
  );
  clickText(one, agentClickLabel);
  const agentJumpMarker = `PACK_AGENT_JUMP_${process.pid}`;
  typeCommand(one, agentJumpMarker);
  await observe(
    "sidebar agent exact-pane navigation and immediate input",
    10_000,
    () =>
      activePane("journey-beta") === preparedAgentPane &&
      capture(preparedAgentPane).includes(agentJumpMarker) &&
      !capture(paneBeforeAgentJump).includes(agentJumpMarker),
    one.diagnostics,
  );

  // Close the focused agent through the shipped palette's two-step destructive
  // action. Its sidebar row must retire before a replacement can publish.
  await selectPaletteCommand(one, "Close pane");
  await observe(
    "installed agent close confirmation armed",
    5_000,
    () => capture(one.targetPane).includes("Confirm close pane"),
    one.diagnostics,
  );
  send(one, "Enter");
  await observe(
    "installed agent row removed after close",
    10_000,
    () => {
      const livePanes = tmuxResult(["list-panes", "-a", "-F", "#{pane_id}"])
        .stdout.trim()
        .split("\n")
        .filter(Boolean);
      return (
        !livePanes.includes(preparedAgentPane) && !capture(one.targetPane).includes(agentClickLabel)
      );
    },
    one.diagnostics,
  );

  const recreatedAgentPane = createPackedAgentWindow(true);
  if (recreatedAgentPane === preparedAgentPane)
    throw new Error(`Packed recreated agent reused stale runtime pane ${preparedAgentPane}`);
  await observe(
    "installed V3 shell pane readiness before agent exec",
    10_000,
    async () => {
      const command = tmuxResult([
        "display-message",
        "-p",
        "-t",
        recreatedAgentPane,
        "#{pane_current_command}",
      ]).stdout.trim();
      const semanticPaneId = tmuxResult([
        "show-options",
        "-p",
        "-v",
        "-t",
        recreatedAgentPane,
        "@tmux_ide_pane_id",
      ]).stdout.trim();
      if (!/^(?:ba|z)?sh$/u.test(command) || !semanticPaneId.startsWith("pane.")) return false;
      const shell = await daemonApplicationShell("journey-beta");
      const resource = shell?.resource;
      return (
        resource?.terminalInventory?.resources?.some(
          ({ id, kind }) => id === semanticPaneId && kind === "terminal",
        ) === true &&
        resource?.workspace?.sidebar?.agents?.every(({ paneId }) => paneId !== semanticPaneId) ===
          true &&
        !capture(one.targetPane).includes(agentClickLabel)
      );
    },
    one.diagnostics,
  );
  const enterRecreatedAgent = tmuxResult([
    "send-keys",
    "-l",
    "-t",
    recreatedAgentPane,
    agentFixtureCommand,
  ]);
  const submitRecreatedAgent = tmuxResult(["send-keys", "-t", recreatedAgentPane, "Enter"]);
  if (enterRecreatedAgent.status !== 0 || submitRecreatedAgent.status !== 0) {
    throw new Error(
      `Could not exec recreated packed agent: ${enterRecreatedAgent.stderr || submitRecreatedAgent.stderr}`,
    );
  }
  await observe(
    "installed recreated agent publishes exactly one row",
    10_000,
    () => {
      const command = tmuxResult([
        "display-message",
        "-p",
        "-t",
        recreatedAgentPane,
        "#{pane_current_command}",
      ]).stdout.trim();
      return command === "codex" && capture(one.targetPane).split(agentClickLabel).length - 1 === 1;
    },
    () => {
      const paneState = tmuxResult([
        "list-panes",
        "-a",
        "-F",
        "#{pane_id} command=#{pane_current_command} start=#{pane_start_command} dead=#{pane_dead}",
      ]).stdout.trim();
      return `${one.diagnostics()}\npanes:\n${paneState}`;
    },
  );
  const recreatedSemanticAgentPane = tmuxResult([
    "show-options",
    "-p",
    "-v",
    "-t",
    recreatedAgentPane,
    "@tmux_ide_pane_id",
  ]).stdout.trim();
  if (
    !recreatedSemanticAgentPane.startsWith("pane.") ||
    recreatedSemanticAgentPane === semanticAgentPane
  ) {
    throw new Error(
      `Recreated agent semantic identity was not fresh: ${recreatedSemanticAgentPane}`,
    );
  }
  const agentClickedAt = new Date().toISOString();
  const clickFrame = capture(one.targetPane);
  clickText(one, agentClickLabel);
  // Card #764: what the app showed around the click, for a timeout's report.
  await cancellation.pause(300);
  const frameAfterClick = capture(one.targetPane);
  try {
    await observe(
      "recreated sidebar agent exact-pane navigation",
      10_000,
      () => activePane("journey-beta") === recreatedAgentPane,
      () => `clicked ${agentClickLabel} at ${agentClickedAt}\n${one.diagnostics()}`,
    );
  } catch (error) {
    throw new Error(
      `${error instanceof Error ? error.message : String(error)}\n${await recreatedAgentClickReport(
        clickFrame,
        frameAfterClick,
        recreatedAgentPane,
        recreatedSemanticAgentPane,
      )}`,
      { cause: error },
    );
  }
  let topologyInputWindow = null;
  if (topologyInputReproEnabled) {
    const topologyStatus = () =>
      readFileSync(one.performancePath, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line))
        .filter((row) => row.phase === "generation-status")
        .at(-1);
    await observe(
      "pre-topology renderer live",
      10_000,
      () => topologyStatus()?.status === "live",
      one.diagnostics,
    );
    const before = topologyStatus();
    const background = tmuxResult([
      "new-window",
      "-d",
      "-t",
      "journey-beta",
      "-n",
      "topology-rebind-input",
      "-P",
      "-F",
      "#{window_id}",
      "/bin/sh",
    ]);
    if (background.status !== 0) throw new Error("Owned background topology trigger failed");
    topologyInputWindow = background.stdout.trim();
    if (!/^@\d+$/.test(topologyInputWindow))
      throw new Error("Owned background topology window identity missing");
    await observe(
      "topology rebinding before immediate input",
      10_000,
      () => {
        const row = topologyStatus();
        return row?.status === "rebinding" && row.elapsedMs > before.elapsedMs;
      },
      one.diagnostics,
    );
    const trigger = {
      before,
      atInput: topologyStatus(),
      sameNativePane: activePane("journey-beta") === recreatedAgentPane,
    };
    if (evidenceDir) {
      mkdirSync(evidenceDir, { recursive: true });
      writeFileSync(
        join(evidenceDir, "topology-input-trigger.json"),
        JSON.stringify(trigger, null, 2),
      );
    }
    if (!trigger.sameNativePane) throw new Error("Topology trigger changed the selected pane");
  }
  const recreatedAgentMarker = `PACK_AGENT_RECREATED_${process.pid}`;
  typeCommand(one, recreatedAgentMarker);
  await observe(
    "recreated sidebar agent exact-pane navigation and input",
    10_000,
    () =>
      activePane("journey-beta") === recreatedAgentPane &&
      capture(recreatedAgentPane).includes(recreatedAgentMarker) &&
      !capture(paneBeforeAgentJump).includes(recreatedAgentMarker),
    one.diagnostics,
  );
  if (topologyInputWindow) {
    if (evidenceDir)
      writeFileSync(
        join(evidenceDir, "topology-input-delivery.json"),
        JSON.stringify(
          {
            marker: recreatedAgentMarker,
            selectedPane: recreatedAgentPane,
            activePane: activePane("journey-beta"),
            selectedPaneCapture: capture(recreatedAgentPane),
            previousPaneCapture: capture(paneBeforeAgentJump),
          },
          null,
          2,
        ),
      );
    const beforeRemoval = readFileSync(one.performancePath, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
      .filter((row) => row.phase === "generation-status")
      .at(-1);
    const removed = tmuxResult(["kill-window", "-t", topologyInputWindow]);
    if (removed.status !== 0) throw new Error("Owned topology window removal failed");
    await observe(
      "runtime live after topology fixture removal",
      10_000,
      () => {
        const status = readFileSync(one.performancePath, "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line))
          .filter((row) => row.phase === "generation-status")
          .at(-1);
        return status?.status === "live" && status.elapsedMs > beforeRemoval.elapsedMs;
      },
      one.diagnostics,
    );
  }
  send(one, "C-t");
  await observe(
    "return from agent window",
    10_000,
    () => activePane("journey-beta") === paneBeforeAgentJump,
    one.diagnostics,
  );

  // #764: tmux's active pane moves before the TUI has switched its input to
  // that terminal; keys typed in between are dropped on purpose ("queued
  // input was not sent"). Type only once the TUI shows terminal focus again.
  await observe(
    "terminal input ready after return from agent window",
    10_000,
    () => frameShowsTerminalFocus(capture(one.targetPane)),
    one.diagnostics,
  );
  const keyboardMarker = `PACK_KEYBOARD_${process.pid}`;
  typeCommand(one, `printf '${keyboardMarker}\\n'`);
  await observe(
    "keyboard input",
    10_000,
    () => capture("=journey-beta:0.0").includes(keyboardMarker),
    one.diagnostics,
  );

  const pasteMarker = `PACK_PASTE_${process.pid}`;
  const setBuffer = tmuxResult([
    "set-buffer",
    "-b",
    "pack-journey-paste",
    `printf '${pasteMarker}\\n'`,
  ]);
  if (setBuffer.status !== 0) throw new Error(`Could not prepare paste: ${setBuffer.stderr}`);
  const paste = tmuxResult([
    "paste-buffer",
    "-p",
    "-b",
    "pack-journey-paste",
    "-t",
    one.targetPane,
  ]);
  if (paste.status !== 0) throw new Error(`Could not paste into packed TUI: ${paste.stderr}`);
  send(one, "Enter");
  await observe(
    "bracketed paste input",
    10_000,
    () => capture("=journey-beta:0.0").includes(pasteMarker),
    one.diagnostics,
  );

  await selectPaletteCommand(one, "Split pane right");
  await observe("split pane right", 10_000, () => paneCount("journey-beta") === 2, one.diagnostics);
  // Prove both terminal surfaces with distinct output, without changing
  // provisional metadata while the split owner is still committing it.
  const splitPanes = tmuxResult(["list-panes", "-t", "=journey-beta", "-F", "#{pane_id}"])
    .stdout.trim()
    .split("\n");
  if (splitPanes.length !== 2 || new Set(splitPanes).size !== 2)
    throw new Error(`Expected two distinct native split panes: ${JSON.stringify(splitPanes)}`);
  const splitMarkers = splitPanes.map((_, index) => `PACK_SPLIT_${index + 1}_${process.pid}`);
  for (const [index, paneId] of splitPanes.entries()) {
    const sent = tmuxResult([
      "send-keys",
      "-t",
      paneId,
      "-l",
      `printf '${splitMarkers[index]}\\n'`,
    ]);
    if (sent.status !== 0) throw new Error(`Could not paint split fixture: ${sent.stderr}`);
    tmuxResult(["send-keys", "-t", paneId, "Enter"]);
  }
  const splitDiagnostics = () =>
    `${one.diagnostics()}\nsplit pane identities:\n${
      tmuxResult([
        "list-panes",
        "-t",
        "=journey-beta",
        "-F",
        "#{pane_id} | #{@tmux_ide_pane_id} | #{pane_title}",
      ]).stdout
    }`;
  let stableSplitFrames = 0;
  await observe(
    "split pane UI publication settles",
    10_000,
    () => {
      const frame = capture(one.targetPane);
      if (
        paneCount("journey-beta") !== 2 ||
        splitMarkers.some((marker) => !frame.includes(marker))
      ) {
        stableSplitFrames = 0;
        return false;
      }
      stableSplitFrames += 1;
      return stableSplitFrames >= 3;
    },
    splitDiagnostics,
  );

  const beforeFocus = activePane("journey-beta");
  send(one, "C-o");
  await observe(
    "keyboard pane focus cycle",
    10_000,
    () => Boolean(activePane("journey-beta") && activePane("journey-beta") !== beforeFocus),
    one.diagnostics,
  );
  const focused = activePane("journey-beta");
  if (!focused) throw new Error(`No focused pane after Ctrl+O\n${one.diagnostics()}`);
  const focusMarker = `PACK_FOCUS_${process.pid}`;
  typeCommand(one, `printf '${focusMarker}\\n'`);
  await observe(
    "focused-pane input",
    10_000,
    () => capture(focused).includes(focusMarker),
    one.diagnostics,
  );

  const widthBefore = paneWidth(focused);
  send(one, "M-Right");
  await observe(
    "keyboard pane resize",
    10_000,
    () => widthBefore !== null && paneWidth(focused) !== widthBefore,
    one.diagnostics,
  );

  // Resize the actual terminal hosting the installed app, not its mirror API.
  // Both inherited and explicit manual policies must recover in this viewer.
  const sizingCommand = (...args) => {
    const result = tmuxResult(args);
    if (result.status !== 0) throw new Error(`Manual sizing fixture failed: ${result.stderr}`);
    return result.stdout.trim();
  };
  const sizingState = (target) => {
    const [window, cols, rows, panePid] = sizingCommand(
      "display-message",
      "-p",
      "-t",
      target,
      "#{window_id}|#{window_width}|#{window_height}|#{pane_pid}",
    ).split("|");
    return { window, cols: Number(cols), rows: Number(rows), panePid };
  };
  const sourceSize = sizingState(focused);
  const hostSize = sizingState(one.targetPane);
  const neighbour = sizingCommand("list-windows", "-t", "=journey-beta", "-F", "#{window_id}")
    .split("\n")
    .find((id) => id !== sourceSize.window);
  if (!neighbour) throw new Error("Manual sizing proof needs an unrelated window");
  sizingCommand("resize-window", "-t", neighbour, "-x", "90", "-y", "25");
  const neighbourSize = sizingState(neighbour);
  const globalSizing = sizingCommand("show-options", "-gwv", "window-size");
  const viewerPid = sizingState(one.targetPane).panePid;
  const manualSizing = [];
  try {
    for (const [index, scope] of ["window", "inherited"].entries()) {
      const deltaCols = index === 0 ? 20 : 8;
      const deltaRows = index === 0 ? 8 : 4;
      // Keep setup, readback and the host resize in one tmux command queue.
      // Separate CLI invocations let the live viewer repair manual sizing
      // between establishing the fixture policy and triggering the resize.
      const policyArgs =
        scope === "inherited"
          ? [
              "set-option",
              "-gw",
              "window-size",
              "manual",
              ";",
              "set-option",
              "-wu",
              "-t",
              sourceSize.window,
              "window-size",
            ]
          : ["set-option", "-w", "-t", sourceSize.window, "window-size", "manual"];
      const policyBefore = sizingCommand(
        ...policyArgs,
        ";",
        "show-options",
        "-Awv",
        "-t",
        sourceSize.window,
        "window-size",
        ";",
        "resize-window",
        "-t",
        hostSize.window,
        "-x",
        String(hostSize.cols + deltaCols),
        "-y",
        String(hostSize.rows + deltaRows),
      );
      if (policyBefore !== "manual")
        throw new Error(
          `Fixture did not establish ${scope} manual sizing: ${JSON.stringify({ policyBefore, source: sizingState(focused), host: sizingState(one.targetPane) })}\n${one.diagnostics()}`,
        );
      const expected = { cols: sourceSize.cols + deltaCols, rows: sourceSize.rows + deltaRows };
      await observe(
        `installed viewport repairs ${scope} manual sizing`,
        10_000,
        () => {
          const actual = sizingState(focused);
          return (
            actual.cols === expected.cols &&
            actual.rows === expected.rows &&
            sizingCommand("show-options", "-Awv", "-t", sourceSize.window, "window-size") ===
              "latest"
          );
        },
        () =>
          `${one.diagnostics()}\nmanual sizing: ${JSON.stringify({ scope, expected, actual: sizingState(focused) })}`,
      );
      if (
        JSON.stringify(sizingState(neighbour)) !== JSON.stringify(neighbourSize) ||
        sizingCommand("show-options", "-Awv", "-t", neighbour, "window-size") !== "manual"
      )
        throw new Error(
          `Viewport repair changed the unrelated manual window: ${JSON.stringify({ scope, before: neighbourSize, after: sizingState(neighbour), policy: sizingCommand("show-options", "-Awv", "-t", neighbour, "window-size") })}`,
        );
      if (
        sizingState(focused).panePid !== sourceSize.panePid ||
        sizingState(one.targetPane).panePid !== viewerPid
      )
        throw new Error("Viewport repair replaced the viewer or pane process");
      const marker = `PACK_MANUAL_${scope}_${process.pid}`;
      typeCommand(one, `printf 'PACK_MANUAL_%s\\n' '${scope}_${process.pid}'`);
      await observe(
        `input after ${scope} manual sizing repair`,
        10_000,
        () => capture(focused).includes(marker),
        one.diagnostics,
      );
      manualSizing.push({
        scope,
        policyBefore,
        expected,
        actual: sizingState(focused),
        neighbour: neighbourSize,
        viewerPid,
      });
    }
  } finally {
    sizingCommand("set-option", "-gw", "window-size", globalSizing);
    sizingCommand(
      "resize-window",
      "-t",
      hostSize.window,
      "-x",
      String(hostSize.cols),
      "-y",
      String(hostSize.rows),
    );
  }
  await observe(
    "installed viewport restores original dimensions",
    10_000,
    () => {
      const actual = sizingState(focused);
      return actual.cols === sourceSize.cols && actual.rows === sourceSize.rows;
    },
    one.diagnostics,
  );
  observations.push({ name: "manual sizing policies and process continuity", cases: manualSizing });

  send(one, "C-t");
  await observe(
    "keyboard window switch",
    10_000,
    () => windowCount("journey-beta") === 2 && activePane("journey-beta") !== focused,
    one.diagnostics,
  );

  // Backend selection can precede the selected terminal's first frame.
  // Qualify the actual visible target before arming a destructive command.
  const switchedWindowPane = activePane("journey-beta");
  const switchedWindowMarker = `PACK_SWITCHED_WINDOW_${process.pid}`;
  // This pane may run the echoing agent fixture rather than a shell. The
  // literal marker witnesses output from this exact pane in either case.
  for (const args of [
    ["send-keys", "-l", "-t", switchedWindowPane, `printf '${switchedWindowMarker}\\n'`],
    ["send-keys", "-t", switchedWindowPane, "Enter"],
  ]) {
    const result = tmuxResult(args);
    if (result.status !== 0)
      throw new Error(`Could not prepare the switched window output witness: ${result.stderr}`);
  }
  await observe(
    "switched window rendered before close confirmation",
    10_000,
    () => {
      const frame = capture(one.targetPane);
      return (
        activePane("journey-beta") === switchedWindowPane &&
        frameShowsTerminalFocus(frame) &&
        frame.includes(switchedWindowMarker)
      );
    },
    () =>
      `${one.diagnostics()}\nswitched window witness: ${JSON.stringify({
        expectedPane: switchedWindowPane,
        activePane: activePane("journey-beta"),
        marker: switchedWindowMarker,
        terminalFocus: frameShowsTerminalFocus(capture(one.targetPane)),
        sourceFrame: capture(switchedWindowPane),
        inventory: tmuxResult([
          "list-panes",
          "-s",
          "-t",
          "=journey-beta",
          "-F",
          "#{pane_id}|#{window_id}|#{window_active}|#{pane_active}|#{pane_dead}|#{pane_current_command}",
        ]).stdout,
      })}`,
  );

  // Close is intentionally two activations: the first arms the destructive
  // palette row; only the second dispatches the daemon mutation.
  await selectPaletteCommand(one, "Close pane");
  await observe(
    "close confirmation armed",
    5_000,
    () => capture(one.targetPane).includes("Confirm close pane"),
    one.diagnostics,
  );
  send(one, "Enter");
  await observe(
    "confirmed pane close",
    10_000,
    () => windowCount("journey-beta") === 1,
    one.diagnostics,
  );

  const oldInstanceId = JSON.parse(
    readFileSync(join(homeDir, ".tmux-ide", "daemon.json"), "utf8"),
  ).instanceId;
  catalogOwner.kill("SIGTERM");
  await waitForSignalledDaemon(catalogOwner, "live client daemon replacement");
  const replacement = spawnInstalledCli(installedCli);
  let replacementInstanceId = null;
  await observe(
    "daemon replacement",
    20_000,
    () => {
      if (!existsSync(join(homeDir, ".tmux-ide", "daemon.json"))) return false;
      const next = JSON.parse(readFileSync(join(homeDir, ".tmux-ide", "daemon.json"), "utf8"));
      if (next.instanceId === oldInstanceId || next.pid !== replacement.pid) return false;
      replacementInstanceId = next.instanceId;
      return true;
    },
    one.diagnostics,
  );
  let stableReconnectFocusFrames = 0;
  await observe(
    "TUI replacement generation focus settles",
    20_000,
    () => {
      const frame = capture(one.targetPane);
      if (!frameShowsTerminalFocus(frame)) {
        stableReconnectFocusFrames = 0;
        return false;
      }
      const replacementIsLive = readFileSync(one.performancePath, "utf8")
        .trim()
        .split("\n")
        .some((line) => {
          try {
            const event = JSON.parse(line);
            return (
              event.phase === "generation-status" &&
              event.status === "live" &&
              event.daemonGeneration === replacementInstanceId
            );
          } catch {
            return false;
          }
        });
      if (!replacementIsLive) {
        stableReconnectFocusFrames = 0;
        return false;
      }
      stableReconnectFocusFrames += 1;
      return stableReconnectFocusFrames >= 5;
    },
    one.diagnostics,
  );
  const reconnectMarker = `PACK_RECONNECT_${process.pid}`;
  const reconnectPane = activePane("journey-beta");
  if (!reconnectPane)
    throw new Error(`No focused pane after daemon replacement\n${one.diagnostics()}`);
  typeCommand(one, `printf '${reconnectMarker}\\n'`);
  await observe(
    "TUI daemon reconnect input",
    20_000,
    () => capture(reconnectPane).includes(reconnectMarker),
    one.diagnostics,
  );
  await cleanQuit(one);

  // Exercise hosted put-away with a real isolated tmux client. Control mode is
  // terminal-independent but still owns a genuine client/session stack.
  await createSession("_tmux-ide-pack-return-seed");
  const hosted = await launchApp({ target: "journey-beta", hosted: true });
  const controlClient = spawn(
    "tmux",
    tmuxArgs("-C", "attach-session", "-t", "=_tmux-ide-pack-return-seed"),
    { env: { ...privateEnvironment, ...runtimeEnv }, stdio: ["pipe", "pipe", "pipe"] },
  );
  children.push(controlClient);
  childExits.set(
    controlClient,
    new Promise((resolveExit, rejectExit) => {
      controlClient.once("close", (code, signal) => resolveExit({ code, signal }));
      controlClient.once("error", rejectExit);
    }),
  );
  void childExits.get(controlClient).catch(() => {});
  childOutput.set(controlClient, { stdout: "", stderr: "" });
  const controlClientTarget = () => {
    const clients = tmuxResult([
      "list-clients",
      "-F",
      "#{client_name}\t#{client_pid}\t#{session_name}",
    ]);
    if (clients.status !== 0) return null;
    const row = clients.stdout
      .trim()
      .split("\n")
      .map((line) => line.split("\t"))
      .find(([, , session]) => session === "_tmux-ide-pack-return-seed");
    return row?.[0] || null;
  };
  const switchTo = (session) => {
    const client = controlClientTarget();
    if (!client) throw new Error("Could not resolve the isolated control client name.");
    const result = tmuxResult(["switch-client", "-c", client, "-t", `=${session}`]);
    if (result.status !== 0) throw new Error(`Could not switch control client: ${result.stderr}`);
  };
  await observe(
    "hosted client attached",
    10_000,
    () => controlClientTarget() !== null,
    hosted.diagnostics,
  );
  const invokingHostedClient = controlClientTarget();
  if (!invokingHostedClient) throw new Error("Could not retain the hosted control client name.");
  switchTo(hosted.hostSession);
  const putAway = tmuxResult(["send-keys", "-K", "-c", invokingHostedClient, "C-q"]);
  if (putAway.status !== 0)
    throw new Error(`Could not route hosted Ctrl-Q from its client: ${putAway.stderr}`);
  await observe(
    "hosted put-away preserves app",
    10_000,
    () => {
      const client = controlClientTarget();
      const clients = tmuxResult(["list-clients", "-F", "#{client_name}:#{session_name}"]);
      return (
        client !== null &&
        clients.status === 0 &&
        clients.stdout.includes(`${client}:_tmux-ide-pack-return-seed`) &&
        !existsSync(hosted.statusPath)
      );
    },
    hosted.diagnostics,
  );
  switchTo(hosted.hostSession);
  let stableReturnFocusFrames = 0;
  await observe(
    "hosted return focus settles",
    10_000,
    () => {
      const frame = capture(hosted.targetPane);
      const clients = tmuxResult(["list-clients", "-F", "#{session_name}"]);
      if (
        clients.status !== 0 ||
        !clients.stdout.split("\n").includes(hosted.hostSession) ||
        !frameShowsTerminalFocus(frame)
      ) {
        stableReturnFocusFrames = 0;
        return false;
      }
      stableReturnFocusFrames += 1;
      return stableReturnFocusFrames >= 5;
    },
    hosted.diagnostics,
  );
  const returnMarker = `PACK_RETURN_${process.pid}`;
  typeCommand(hosted, `printf '${returnMarker}\\n'`);
  await observe(
    "hosted return preserves workspace",
    10_000,
    () => capture(focused).includes(returnMarker),
    hosted.diagnostics,
  );
  const hostedRendererPidResult = tmuxResult([
    "display-message",
    "-p",
    "-t",
    `=${hosted.hostSession}:0.0`,
    "#{pane_pid}",
  ]);
  const hostedRendererPid = Number(hostedRendererPidResult.stdout.trim());
  const hostedRendererIdentity = Number.isSafeInteger(hostedRendererPid)
    ? boundedSpawnSync("ps", ["-p", String(hostedRendererPid), "-o", "lstart=", "-o", "command="], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).stdout.trim()
    : "";
  tmuxResult(["kill-session", "-t", `=${hosted.hostSession}`]);
  controlClient.kill("SIGTERM");
  // The hosted renderer belongs to this pane. Killing the isolated host must
  // therefore make the exact compiled process exit through its lifecycle.
  // Keep an identity-checked reaper as defense-in-depth so a failed gate never
  // leaks the process it created or targets any ambient tmux-ide process.
  if (hostedRendererIdentity) {
    const stillExactRenderer = () => {
      const observed = boundedSpawnSync(
        "ps",
        ["-p", String(hostedRendererPid), "-o", "lstart=", "-o", "command="],
        { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
      );
      return observed.status === 0 && observed.stdout.trim() === hostedRendererIdentity;
    };
    let naturalExit = false;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      if (!stillExactRenderer()) {
        naturalExit = true;
        break;
      }
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 25));
    }
    if (!naturalExit && stillExactRenderer()) {
      try {
        process.kill(hostedRendererPid, "SIGTERM");
      } catch {
        // It exited after the identity probe.
      }
    }
    for (let attempt = 0; attempt < 20 && stillExactRenderer(); attempt += 1) {
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 25));
    }
    if (stillExactRenderer()) {
      try {
        process.kill(hostedRendererPid, "SIGKILL");
      } catch {
        // It exited after the final identity probe.
      }
    }
    if (!naturalExit) {
      throw new Error(
        `Hosted renderer ${hostedRendererPid} did not exit naturally after its tmux host died.`,
      );
    }
  }

  console.log(`packed OpenTUI journey latency ${JSON.stringify(observations)}`);
  return observations;
}

try {
  // The public root package contains the compiled root entrypoint and bundles
  // workspace-owned TypeScript. The private @tmux-ide/daemon workspace package
  // is not an installed runtime dependency of that CLI and must not mask an
  // incomplete root tarball in this smoke test.
  const originalCli = captureGeneratedCliSource(join(root, "bin/cli.js"));
  await runAsync("pnpm", ["build:cli"], { stdio: "inherit" });
  // Match release.yml's npm publisher. pnpm's packlist has different files/ignore
  // semantics and can retain files excluded from the actual npm release.
  await runAsync("npm", ["pack", "--pack-destination", tarballDir], { stdio: "inherit" });

  rootTarball = findTarball("tmux-ide-");
  const packagedCli = boundedSpawnSync("tar", ["-xOzf", rootTarball, "package/bin/cli.js"], {
    maxBuffer: 32 * 1024 * 1024,
  });
  if (packagedCli.error || packagedCli.status !== 0 || packagedCli.signal !== null)
    throw new Error("Could not verify generated CLI against the completed package");
  generatedSource = restoreGeneratedCliSource(originalCli, packagedCli.stdout);
  generatedSource.packagedSha256 = generatedSource.generatedSha256;
  assertNoPackagedContributorTests(run("tar", ["-tzf", rootTarball]).stdout.trim().split("\n"));
  npmVersion = run("npm", ["--version"]).stdout.trim();
  await runAsync("npm", ["init", "-y"], { cwd: projectDir });
  await runAsync("npm", ["install", rootTarball], { cwd: projectDir, stdio: "inherit" });

  postinstallEvidence = verifyPackedPostinstallLinks(
    join(projectDir, "node_modules", "tmux-ide"),
    true,
  );
  const installedCli = join(projectDir, "node_modules", ".bin", "tmux-ide");
  installedCliPath = installedCli;
  installedVersion = run(installedCli, ["--version"], { cwd: projectDir })
    .stdout.trim()
    .replace(/^tmux-ide v/u, "");
  if (installedVersion !== packageVersion) {
    throw new Error(`Installed CLI version ${installedVersion} disagrees with ${packageVersion}`);
  }
  const installedRootVersion = JSON.parse(
    readFileSync(join(projectDir, "node_modules", "tmux-ide", "package.json"), "utf8"),
  ).version;
  if (installedRootVersion !== packageVersion) {
    throw new Error(
      `Installed package version ${installedRootVersion} disagrees with ${packageVersion}`,
    );
  }
  const selectedCli = packedExecutableIdentity(
    join(projectDir, "node_modules", "tmux-ide", "bin", "cli.js"),
  );
  assert.equal(
    realpathSync(installedCli),
    selectedCli.realpath,
    "Installed launcher target mismatch",
  );
  assert.equal(
    selectedCli.sha256,
    generatedSource.packagedSha256,
    "Installed CLI differs from tarball",
  );
  const selectedNative = packedNativeIdentity(
    nativeMode,
    join(
      projectDir,
      "node_modules",
      "tmux-ide",
      "packages",
      "daemon",
      "dist",
      "native",
      "tmux",
      platformTag,
      "tmux",
    ),
    nativeMode === "system-fallback"
      ? run("sh", ["-c", "command -v tmux"]).stdout.trim()
      : undefined,
  );
  const resolutionRoot = realpathSync(mkdtempSync("/tmp/tcr-"));
  cliResolutionExpected = {
    root: resolutionRoot,
    rootWitness: privateRootWitness(resolutionRoot),
    cli: selectedCli.realpath,
    cliHash: selectedCli.sha256,
    binary: selectedNative.realpath,
    binaryHash: selectedNative.sha256,
  };
  cliResolutionReceiptPath = join(tmpRoot, "cli-resolution-case.json");
  cliResolutionReportPath = join(tmpRoot, "cli-resolution-vitest.json");
  const resolutionSuite = "src/lib/__tests__/cli-tmux-resolution-live.test.ts";
  await runAsync(
    "pnpm",
    [
      "exec",
      "vitest",
      "run",
      "--config",
      "vitest.live.config.ts",
      resolutionSuite,
      "--reporter=default",
      "--reporter=json",
      `--outputFile.json=${cliResolutionReportPath}`,
    ],
    {
      cwd: join(root, "packages", "daemon"),
      stdio: "inherit",
      env: {
        TMPDIR: resolutionRoot,
        TMUX_IDE_LIVE_TMUX: selectedNative.realpath,
        TMUX_IDE_TEST_CLI_EXECUTABLE: selectedCli.realpath,
        ...(nativeMode === "bundled"
          ? { TMUX_IDE_TEST_BUNDLED_CLI_ANCHOR: selectedCli.realpath }
          : { TMUX_IDE_TEST_SYSTEM_TMUX: selectedNative.realpath }),
        TMUX_IDE_TEST_CLI_RECEIPT: cliResolutionReceiptPath,
      },
    },
  );
  const passed = verifyBoundaryResults(JSON.parse(readFileSync(cliResolutionReportPath, "utf8")), [
    resolutionSuite,
  ]);
  assert.equal(passed, 1);
  cliResolution = {
    nativeMode,
    passed,
    selectedCli,
    selectedNative,
    case: readBoundedCliResolutionReceipt(cliResolutionReceiptPath),
  };
  const daemonInfo = join(homeDir, ".tmux-ide", "daemon.json");
  const installedCommand = (args, fetchMode = "success", timeout = 10_000) =>
    boundedSpawnSync(installedCli, args, {
      cwd: launchDir,
      env: {
        ...privateEnvironment,
        ...tmuxEnv(dirname(installedCli), fetchMode),
        npm_config_cache: join(tmpRoot, "npm-cache"),
      },
      encoding: "utf8",
      timeout,
    });

  const web = installedCommand(["web"]);
  if (
    web.status === 0 ||
    !`${web.stdout ?? ""}\n${web.stderr ?? ""}`.includes(
      "The Web GUI is not included in the OpenTUI beta",
    )
  ) {
    throw new Error(
      `Installed OpenTUI beta did not fail honestly for the deferred Web GUI:\n${web.stdout ?? ""}${web.stderr ?? ""}`,
    );
  }

  for (const [mode, expected] of [
    ["offline", "mock release channel offline"],
    ["timeout", "mock release channel timed out"],
    ["http-error", "HTTP 503 Mock Unavailable"],
  ]) {
    const failed = installedCommand(["app", installedTargetSession], mode);
    if (failed.error) {
      throw new Error(
        `Installed first-run ${mode} proof did not exit cleanly: ${failed.error.message}`,
      );
    }
    const transcript = `${failed.stdout ?? ""}\n${failed.stderr ?? ""}`;
    if (
      failed.status === 0 ||
      !transcript.includes("Automatic OpenTUI runtime acquisition failed") ||
      !transcript.includes(expected) ||
      !transcript.includes("tmux-ide update --tui-binary")
    ) {
      throw new Error(
        `Installed first-run ${mode} failure was not bounded and actionable (${failed.status}):\n${transcript}`,
      );
    }
    if (existsSync(daemonInfo)) {
      throw new Error(`Installed first-run ${mode} failure started a persistent daemon`);
    }
  }

  const downloadedDir = join(homeDir, ".tmux-ide", "bin");
  if (
    existsSync(downloadedDir) &&
    readdirSync(downloadedDir).some((name) => name.startsWith("tmux-ide-tui-"))
  ) {
    throw new Error("Failed automatic acquisition left a runtime in the clean install HOME");
  }

  tmuxStarted = true;
  const target = boundedSpawnSync(
    "tmux",
    [
      "-S",
      installedTmuxSocketPath,
      "new-session",
      "-d",
      "-s",
      installedTargetSession,
      "-x",
      "100",
      "-y",
      "30",
      "-c",
      launchDir,
    ],
    {
      cwd: launchDir,
      env: { ...privateEnvironment, ...tmuxEnv(dirname(installedCli)) },
      encoding: "utf8",
    },
  );
  if (target.status !== 0) {
    throw new Error(`Could not create isolated target session: ${target.stderr}`);
  }
  await recordTmuxGeneration("initial-target");
  const installedBundle = readFileSync(
    join(projectDir, "node_modules", "tmux-ide", "bin", "cli.js"),
    "utf8",
  );
  for (const removed of [
    "TerminalInputAuthority",
    "terminal/input-authority",
    "SessionRuntimeClientCapability",
    "SessionRuntimeSourcePaneBinding",
    "executeAuthorized",
    "The daemon has reached its bounded multiplexer operation capacity.",
    "tmux-ide-internal-read-v1",
    "withTrustedOrigin",
  ]) {
    if (installedBundle.includes(removed)) {
      throw new Error(`Installed CLI still contains removed authority architecture: ${removed}`);
    }
  }
  for (const required of [
    "PaneSourceCredentialAuthority",
    "X-Tmux-Ide-Pane-Source-Credential",
    "X-Tmux-Ide-Host-Client-Id",
    "submitPaneCredentialIntent",
    "SessionSemanticMutationExecutor",
    "registerInternalReadOperation",
    "Semantic mutation requires a live host, pane, or owner principal",
    "Automatic OpenTUI runtime acquisition failed",
    "tmux-ide update --tui-binary",
  ]) {
    if (!installedBundle.includes(required)) {
      throw new Error(`Installed CLI is missing required release contract: ${required}`);
    }
  }
  const contenders = Array.from({ length: 12 }, () => spawnInstalledCli(installedCli));

  const deadline = Date.now() + 10_000;
  while (!existsSync(daemonInfo) && Date.now() < deadline) {
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 150));
  }
  if (!existsSync(daemonInfo)) {
    const diagnostics = contenders.map((child) => {
      const output = childOutput.get(child);
      return `pid ${child.pid}, exit ${child.exitCode}, signal ${child.signalCode}:\n${output?.stderr ?? ""}`;
    });
    throw new Error(`Headless daemon did not write daemon.json\n${diagnostics.join("\n")}`);
  }

  const info = JSON.parse(readFileSync(daemonInfo, "utf-8"));
  const owner = contenders.find((candidate) => candidate.pid === info.pid);
  if (!owner) {
    throw new Error(`daemon.json PID ${info.pid} is not one of the installed CLI contenders`);
  }
  if (typeof info.authToken !== "string" || info.authToken.length < 32) {
    throw new Error("Headless loopback daemon did not publish a strong owner auth token");
  }
  if (!Number.isInteger(info.protocolVersion) || info.protocolVersion < 1) {
    throw new Error(`daemon.json has invalid protocolVersion: ${info.protocolVersion}`);
  }
  if (typeof info.productVersion !== "string" || info.productVersion.length === 0) {
    throw new Error(`daemon.json has invalid productVersion: ${info.productVersion}`);
  }
  if (typeof info.instanceId !== "string" || info.instanceId.length === 0) {
    throw new Error("daemon.json has no instance identity");
  }
  const health = await fixtureFetch(`http://127.0.0.1:${info.port}/health`);
  if (!health.ok) throw new Error(`Headless daemon health returned HTTP ${health.status}`);
  const healthBody = await health.json();
  if (healthBody.protocolVersion !== info.protocolVersion) {
    throw new Error(
      `daemon.json protocol ${info.protocolVersion} disagrees with health ${healthBody.protocolVersion}`,
    );
  }
  if (healthBody.productVersion !== info.productVersion) {
    throw new Error(
      `daemon.json product ${info.productVersion} disagrees with health ${healthBody.productVersion}`,
    );
  }
  const healthz = await fixtureFetch(`http://127.0.0.1:${info.port}/healthz`);
  if (!healthz.ok) throw new Error(`Headless daemon healthz returned HTTP ${healthz.status}`);
  const healthzBody = await healthz.json();
  if (healthzBody.productVersion !== info.productVersion) {
    throw new Error(
      `daemon.json product ${info.productVersion} disagrees with healthz ${healthzBody.productVersion}`,
    );
  }
  const identity = await fixtureFetch(`http://127.0.0.1:${info.port}/identity`);
  if (!identity.ok) throw new Error(`Headless daemon identity returned HTTP ${identity.status}`);
  const identityBody = await identity.json();
  for (const key of ["pid", "protocolVersion", "productVersion", "instanceId", "startedAt"]) {
    if (identityBody[key] !== info[key]) {
      throw new Error(
        `daemon.json ${key} ${JSON.stringify(info[key])} disagrees with identity ${JSON.stringify(identityBody[key])}`,
      );
    }
  }

  const losers = contenders.filter((candidate) => candidate !== owner);
  const loserResults = await Promise.all(
    losers.map((candidate) => waitForChild(candidate, "concurrent owner election")),
  );
  for (const result of loserResults) {
    if (result.code !== 0) {
      throw new Error(
        `Installed contender failed (${result.code ?? result.signal}):\n${result.stdout}\n${result.stderr}`,
      );
    }
    const contenderStatus = JSON.parse(result.stdout.trim());
    if (
      contenderStatus.status !== "already-running" ||
      contenderStatus.pid !== owner.pid ||
      contenderStatus.port !== info.port
    ) {
      throw new Error(`Installed contender did not reuse owner: ${result.stdout}`);
    }
  }

  const liveChildren = contenders.filter(
    (candidate) => candidate.exitCode === null && candidate.signalCode === null,
  );
  if (liveChildren.length !== 1 || liveChildren[0] !== owner) {
    throw new Error(
      `Expected exactly owner PID ${owner.pid} alive; found ${liveChildren.map((child) => child.pid).join(", ")}`,
    );
  }

  // Exercise the installed configless app only after the cold-start election.
  // The app is now a thin client which intentionally ensures and reuses the
  // persistent canonical daemon; running it before this section would make the
  // election warm and leave an untracked detached owner outside `children`.
  // This journey retires the last session; automation needs the initial live owner.
  automationObservations = {};
  await runPackedAutomationJourney({
    evidence: automationObservations,
    root,
    directory: join(tmpRoot, "automation"),
    installedCli,
    socket: installedTmuxSocketPath,
    environment: tmuxEnv(dirname(installedCli)),
    daemonInfoPath: daemonInfo,
    run,
    runAsync,
    cancellation,
  });
  runtimeEvidence = await runInstalledTuiGate(installedCli);
  installationScenarios = {};
  await runPackedInstallScenarios(
    {
      root: join(tmpRoot, "scripts-disabled"),
      socket: join(tmuxTmpDir, "disabled.sock"),
      tarball: rootTarball,
      primaryCli: join(projectDir, "node_modules", "tmux-ide", "bin", "cli.js"),
      version: packageVersion,
      runtimeBinary: mockReleaseBinaryPath,
      platform: platformTag,
      baseEnvironment: capturedEnvironment,
      runtimeEnvironment: tmuxEnv(dirname(installedCli)),
      cancellation,
    },
    installationScenarios,
  );
  journeyObservations = await runPackedGoldenJourney(installedCli, owner);
  proofCompleted = true;
} finally {
  cancellation.beginCleanup();
  const cleanupStarted = Date.now();
  let cliResolutionCleanup = { confirmed: cliResolutionExpected === null };
  if (cliResolutionExpected) {
    try {
      assert.ok(
        !cancellation.facts().uncertainCommand,
        new Error("Selected CLI runner retirement uncertain"),
      );
      assert.equal(
        packedExecutableIdentity(cliResolutionExpected.cli).sha256,
        cliResolutionExpected.cliHash,
      );
      assert.equal(
        packedExecutableIdentity(cliResolutionExpected.binary).sha256,
        cliResolutionExpected.binaryHash,
      );
      cliResolutionCleanup = await retirePackedCliResolution(
        cliResolutionExpected,
        readBoundedCliResolutionReceipt(cliResolutionReceiptPath),
      );
      rmSync(cliResolutionExpected.root, { recursive: true });
    } catch (error) {
      cliResolutionCleanup = {
        confirmed: false,
        error: String(error),
        retainedRoot: cliResolutionExpected.root,
      };
    }
  }

  const cleanup = { runtime: false, tmuxSocketRemoved: false, children: null, failures: [] };
  try {
    await createInstalledRuntimeCleanup(
      join(homeDir, ".tmux-ide", "bin", `tmux-ide-tui-${platformTag}-${packageVersion}`),
    )();
    cleanup.runtime = true;
  } catch (error) {
    cleanup.runtimeDiagnostics = error.diagnostics ?? [];
    cleanup.failures.push("runtime-retirement-unconfirmed");
  }
  const tmuxStop = boundedSpawnSync("tmux", ["-S", installedTmuxSocketPath, "kill-server"], {
    env: { ...privateEnvironment, TMUX: "" },
    stdio: "ignore",
    timeout: 5000,
  });
  if (tmuxWitness) {
    try {
      const retired = await retirePackedTmuxSocket(tmuxWitness);
      cleanup.tmuxSocketRemoved = retired.socketRemoved;
      cleanup.tmuxOwnerDead = retired.ownerDead;
      cleanup.staleSocketRemoved = retired.staleSocketRemoved;
    } catch {
      cleanup.tmuxOwnerDead = false;
    }
  } else if (!tmuxStarted) {
    cleanup.tmuxSocketRemoved =
      !tmuxStop.error && (await waitForPackedSocketRemoval(installedTmuxSocketPath));
  }
  if (!cleanup.tmuxSocketRemoved) cleanup.failures.push("tmux-retirement-unconfirmed");
  cleanup.children = await settlePackedChildren(children, childExits);
  if (!cleanup.children.confirmed) cleanup.failures.push("child-close-unconfirmed");
  else if (!cleanup.children.graceful) cleanup.failures.push("child-required-forced-retirement");
  cleanup.installationScenarios =
    installationScenarios === null || installationScenarios.cleanupConfirmed === true;
  if (!cleanup.installationScenarios)
    cleanup.failures.push("installed-scenarios-retirement-unconfirmed");
  if (!cliResolutionCleanup.confirmed)
    cleanup.failures.push("cli-resolution-retirement-unconfirmed");
  cleanup.cliResolution = cliResolutionCleanup;
  const cleanupConfirmed =
    cliResolutionCleanup.confirmed &&
    !cancellation.facts().uncertainCommand &&
    cleanup.runtime &&
    cleanup.tmuxSocketRemoved &&
    cleanup.children.confirmed &&
    cleanup.installationScenarios;
  let completed = proofCompleted && cleanupConfirmed && cleanup.failures.length === 0;
  let proof = null;
  if (cancellation.facts().uncertainCommand)
    cleanup.failures.push("command-tree-retirement-unconfirmed");
  if (cleanup.failures.length)
    cleanupError = new Error("Packed fixture cleanup did not complete cleanly");
  if (evidenceDir) {
    mkdirSync(evidenceDir, { recursive: true, mode: 0o700 });
    const copied = [];
    const diagnosticArtifacts = [];
    for (const source of [
      cliResolutionReceiptPath,
      cliResolutionReportPath,
      rootTarball,
      automationObservations?.sdkTarballPath ?? null,
      mockReleaseBinaryPath,
      mockReleaseAssetPath,
      mockReleaseManifestPath,
      installedCliPath ? join(projectDir, "node_modules", "tmux-ide", "bin", "cli.js") : null,
      // Keep the complete existing diagnostic stream: filtered timeout tails
      // can omit the frame-delivery events needed to explain stale output.
      ...readdirSync(tmpRoot)
        .filter((name) =>
          /^(?:journey-\d+|installed-tui|installed-daemon)\.performance\.jsonl$/u.test(name),
        )
        .map((name) => join(tmpRoot, name)),
    ]) {
      if (!source || !existsSync(source)) continue;
      const name = source.endsWith("/cli.js") ? "tmux-ide-cli.js" : source.split("/").at(-1);
      const destination = join(evidenceDir, name);
      copyFileSync(source, destination);
      const inventory = name.endsWith(".performance.jsonl") ? diagnosticArtifacts : copied;
      inventory.push({
        name,
        bytes: readFileSync(destination).byteLength,
        sha256: sha256File(destination),
      });
    }
    for (const name of [
      "linked-refusal-frame.txt",
      "linked-recovery-frame.txt",
      "linked-installed-result.json",
    ]) {
      const path = join(evidenceDir, name);
      if (existsSync(path))
        diagnosticArtifacts.push({
          name,
          bytes: readFileSync(path).byteLength,
          sha256: sha256File(path),
        });
    }
    proof = {
      schemaVersion: 1,
      completed,
      interruption: cancellation.facts(),
      cleanup,
      retainedRoots: cleanupConfirmed ? [] : [tmpRoot, tmuxTmpDir],
      install: {
        manager: "npm",
        managerVersion: npmVersion,
        postinstall: postinstallEvidence,
        scripts: "enabled",
        tarballSha256: rootTarball && existsSync(rootTarball) ? sha256File(rootTarball) : null,
      },
      version: packageVersion,
      commit: releaseCommit,
      platform: platformTag,
      sourceState,
      generatedSource,
      installedVersion,
      runtime: runtimeEvidence,
      rendererSelection,
      artifacts: copied,
      diagnosticArtifacts,
      journey: journeyObservations,
      automation: automationObservations,
      homeDiagnostics,
      emptyDiagnostics,
      installationScenarios,
      cliResolution,
      tmuxWitness,
      tmuxGenerations,
      tmuxObservations,
      omittedTmuxObservations,
      isolation: {
        emptyHome: true,
        emptyCwd: true,
        repositoryNodeModulesOnPath: false,
        sourceOverride: false,
        preseededRuntime: false,
        privateTmuxSocket: true,
      },
      platformMatrix: Object.fromEntries(
        ["darwin-arm64", "darwin-x64", "linux-x64", "linux-arm64"].map((platform) => [
          platform,
          platform === platformTag
            ? completed
              ? "passed-local"
              : "failed-local"
            : platform.startsWith("linux-")
              ? "requires-ci"
              : "not-tested-locally",
        ]),
      ),
    };
  }
  if (cleanupConfirmed) {
    for (const path of [tmpRoot, tmuxTmpDir]) {
      try {
        rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      } catch {
        cleanup.failures.push("fixture-root-removal-failed");
      }
    }
  } else {
    // Leave exact owned files available for recovery; never erase uncertain ownership.
    writeFileSync(
      join(tmpRoot, "cleanup-refused.json"),
      JSON.stringify({ cleanup, roots: [tmpRoot, tmuxTmpDir] }, null, 2) + "\n",
      { flag: "wx", mode: 0o600 },
    );
  }
  completed = completed && cleanup.failures.length === 0;
  if (!completed && cleanup.failures.length)
    cleanupError = new Error("Packed fixture cleanup did not complete cleanly");
  if (proof) {
    proof.interruption = cancellation.facts();
    proof.cleanup.elapsedMs = Date.now() - cleanupStarted;
    proof.completed = completed;
    proof.retainedRoots = [
      tmpRoot,
      tmuxTmpDir,
      ...(cliResolutionExpected ? [cliResolutionExpected.root] : []),
    ].filter((path) => existsSync(path));
    proof.platformMatrix[platformTag] = completed ? "passed-local" : "failed-local";
    writeFileSync(join(evidenceDir, "proof.json"), JSON.stringify(proof, null, 2) + "\n", {
      mode: 0o600,
    });
  }
}

cancellation.dispose();
if (cleanupError) throw cleanupError;
