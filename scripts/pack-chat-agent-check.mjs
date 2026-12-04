#!/usr/bin/env node
// Packs tmux-ide, installs the tarball the way docs/public/install.sh does
// (npm install --global --ignore-scripts into a private prefix), and checks
// that the installed CLI finds and starts Claude Code's chat agent from its
// own node_modules (#933). Needs the npm registry for the dependencies.
// Run from a checkout after `pnpm build:cli`.

import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const PACKAGE = "@agentclientprotocol/claude-agent-acp";
const root = fileURLToPath(new URL("../", import.meta.url));
const scratch = realpathSync(mkdtempSync(join(tmpdir(), "tmux-ide-chat-agent-")));
const keep = process.env.TMUX_IDE_KEEP_SCRATCH === "1";

function fail(message) {
  console.error(`pack-chat-agent-check: ${message}`);
  process.exitCode = 1;
}

function sizeMiB(path) {
  const out = execFileSync("du", ["-sk", path], { encoding: "utf8" });
  return Math.round(Number(out.split("\t")[0]) / 1024);
}

try {
  const home = join(scratch, "home");
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    npm_config_cache: join(scratch, "npm-cache"),
    npm_config_userconfig: join(home, ".npmrc"),
    npm_config_update_notifier: "false",
  };
  const packed = JSON.parse(
    execFileSync("npm", ["pack", "--ignore-scripts", "--json", "--pack-destination", scratch], {
      cwd: root,
      env,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
    }),
  )[0];
  const tarball = join(scratch, packed.filename);
  const manifest = JSON.parse(
    execFileSync("tar", ["-xOzf", tarball, "package/package.json"], { encoding: "utf8" }),
  );
  const pinned = manifest.dependencies?.[PACKAGE];
  if (!/^\d+\.\d+\.\d+$/u.test(pinned ?? "")) {
    throw new Error(`the packed package.json must pin ${PACKAGE} exactly; it has ${pinned}`);
  }

  const prefix = join(scratch, "npm");
  execFileSync(
    "npm",
    [
      "install",
      "--global",
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
      "--prefix",
      prefix,
      tarball,
    ],
    {
      env: { ...env, TMUX_IDE_RUNTIME_MODE: "development" },
      stdio: ["ignore", "ignore", "inherit"],
    },
  );
  const installed = join(prefix, "lib", "node_modules", "tmux-ide");

  // A launchd daemon's short PATH: nothing global can stand in for the shipped copy.
  const doctor = JSON.parse(
    execFileSync(
      process.execPath,
      [join(installed, "bin", "cli.js"), "doctor", "--agents", "--json"],
      {
        cwd: scratch,
        env: { PATH: "/usr/bin:/bin", HOME: home, TMUX_IDE_HOME: join(home, ".tmux-ide") },
        encoding: "utf8",
      },
    ),
  );
  const row = doctor.checks.find((check) => check.label === "chat agent (Claude Code)");
  const shipped = `claude-agent-acp ${pinned}, shipped with tmux-ide (${installed}/`;
  if (row === undefined) {
    fail("doctor --agents has no chat agent row");
  } else if (!row.pass || !row.detail.startsWith(shipped)) {
    fail(`the installed CLI doesn't start its own chat agent: ${row.detail}`);
  } else {
    console.log(`ok   ${row.detail}`);
  }
  console.log(`     installed tmux-ide: ${sizeMiB(installed)} MiB`);
} catch (error) {
  fail(error instanceof Error ? error.message : String(error));
} finally {
  if (keep) console.log(`kept ${scratch}`);
  else rmSync(scratch, { recursive: true, force: true });
}
