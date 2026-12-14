#!/usr/bin/env node
// Packs tmux-ide and installs the tarball the way docs/public/install.sh does
// (npm install --global --ignore-scripts into a private prefix). Then checks
// that Claude Code's chat agent is not in the package (#933): the installed
// size stays near 2.9.30's, and no adapter or Claude Code binary is inside.
// Then `doctor --agents --fix` installs the machine's shared copy into a
// scratch XDG_DATA_HOME, without the adapter's own Claude Code binary, and
// the version gate and the session/new check run against stand-in `claude`s.
// Needs the npm registry. Run from a checkout after `pnpm build:cli`.
// TMUX_IDE_CHECK_REAL_CLAUDE=<path to claude>: also expect a session from it.

import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ADAPTER = "@agentclientprotocol/claude-agent-acp";
const PINNED = "0.114.0";
/** 2.9.30 installed at about 118 MiB; the bundled adapter made it about 522. */
const MAX_INSTALLED_MIB = 160;
const root = fileURLToPath(new URL("../", import.meta.url));
const scratch = realpathSync(mkdtempSync(join(tmpdir(), "tmux-ide-chat-agent-")));
const keep = process.env.TMUX_IDE_KEEP_SCRATCH === "1";

function fail(message) {
  console.error(`pack-chat-agent-check: ${message}`);
  process.exitCode = 1;
}

function ok(message) {
  console.log(`ok   ${message}`);
}

function sizeMiB(path) {
  const out = execFileSync("du", ["-sk", path], { encoding: "utf8" });
  return Math.round(Number(out.split("\t")[0]) / 1024);
}

/** Every package directory under `dir`'s node_modules trees, as "scope/name" or "name". */
function packages(dir) {
  const found = [];
  const walk = (modules) => {
    if (!existsSync(modules)) return;
    for (const entry of readdirSync(modules, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
      const names = entry.name.startsWith("@")
        ? readdirSync(join(modules, entry.name)).map((name) => `${entry.name}/${name}`)
        : [entry.name];
      for (const name of names) {
        found.push(name);
        walk(join(modules, name, "node_modules"));
      }
    }
  };
  walk(join(dir, "node_modules"));
  return found;
}

const isClaudeBinary = (name) => /^@anthropic-ai\/claude-agent-sdk-/u.test(name);

function fakeClaude(dir, said) {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "claude");
  writeFileSync(path, `#!/bin/sh\necho '${said}'\n`);
  chmodSync(path, 0o755);
  return path;
}

try {
  const home = join(scratch, "home");
  mkdirSync(home);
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
  for (const field of ["dependencies", "optionalDependencies", "peerDependencies"]) {
    if (manifest[field]?.[ADAPTER] !== undefined) {
      fail(`the packed package.json lists ${ADAPTER} in ${field}`);
    }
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
  const size = sizeMiB(installed);
  if (size > MAX_INSTALLED_MIB)
    fail(`installed tmux-ide is ${size} MiB, over ${MAX_INSTALLED_MIB}`);
  else ok(`installed tmux-ide: ${size} MiB (at most ${MAX_INSTALLED_MIB})`);
  const inside = packages(installed).filter((name) => name === ADAPTER || isClaudeBinary(name));
  if (inside.length > 0) fail(`installed tmux-ide contains ${inside.join(", ")}`);
  else ok(`installed tmux-ide contains no ${ADAPTER} and no @anthropic-ai/claude-agent-sdk-*`);

  // A launchd daemon's short PATH, plus the Node (and its npm) that runs the CLI.
  const data = join(scratch, "data");
  const doctor = (extra) => {
    const args = [join(installed, "bin", "cli.js"), "doctor", "--agents", "--json", ...extra.args];
    let out;
    try {
      out = execFileSync(process.execPath, args, {
        cwd: scratch,
        env: {
          PATH: `${dirname(process.execPath)}:/usr/bin:/bin`,
          HOME: home,
          XDG_DATA_HOME: data,
          TMUX_IDE_HOME: join(home, ".tmux-ide"),
          npm_config_cache: env.npm_config_cache,
          npm_config_userconfig: env.npm_config_userconfig,
          ...extra.env,
        },
        encoding: "utf8",
        timeout: 120_000,
      });
    } catch (error) {
      out = error.stdout;
    }
    const checks = JSON.parse(out).checks;
    const row = (label) => {
      const found = checks.find((check) => check.label === label);
      if (found === undefined) throw new Error(`doctor --agents has no "${label}" row`);
      return found;
    };
    return { claude: row("Claude Code for chat"), agent: row("chat agent (Claude Code)") };
  };

  // Each adapter version has its own directory under the shared one.
  const shared = join(data, "tmux-ide", "agents", "claude-acp", PINNED);
  const none = join(scratch, "no-claude");
  const first = doctor({ args: ["--fix"], env: { CLAUDE_CODE_EXECUTABLE: join(none, "claude") } });
  const adapterManifest = join(shared, "node_modules", ADAPTER, "package.json");
  if (!existsSync(adapterManifest)) {
    fail(
      `doctor --agents --fix didn't install the shared copy in ${shared}: ${first.agent.detail}`,
    );
  } else {
    const version = JSON.parse(readFileSync(adapterManifest, "utf8")).version;
    if (version !== PINNED) fail(`the shared copy is ${version}, not ${PINNED}`);
    const binaries = packages(shared).filter(isClaudeBinary);
    if (binaries.length > 0) fail(`the shared copy contains ${binaries.join(", ")}`);
    else
      ok(
        `shared copy ${ADAPTER} ${version} in ${shared}: ${sizeMiB(shared)} MiB, no Claude Code binary`,
      );
  }
  // The row names the copy --fix just installed, not what was there before.
  const named = `claude-agent-acp ${PINNED} (${shared}) — not checked`;
  if (!first.agent.detail.startsWith(named)) {
    fail(`after --fix, the chat agent row says: ${first.agent.detail}`);
  } else ok(`after --fix: ${first.agent.detail}`);
  if (first.claude.pass || !first.claude.detail.includes("2.1.328 or newer")) {
    fail(`with no claude, the Claude Code row says: ${first.claude.detail}`);
  } else ok(`no claude: ${first.claude.detail}`);

  const old = fakeClaude(join(scratch, "old"), "2.1.325 (Claude Code)");
  const tooOld = doctor({ args: [], env: { CLAUDE_CODE_EXECUTABLE: old } });
  if (tooOld.claude.pass || !tooOld.claude.detail.includes(`${old} is 2.1.325`)) {
    fail(`with claude 2.1.325, the Claude Code row says: ${tooOld.claude.detail}`);
  } else ok(`claude 2.1.325: ${tooOld.claude.detail}`);

  // A stand-in that only prints a version: the adapter runs it at session/new and fails.
  const stand = fakeClaude(join(scratch, "stand-in"), "2.1.400 (Claude Code)");
  const standIn = doctor({ args: [], env: { CLAUDE_CODE_EXECUTABLE: stand } });
  const reached = `claude-agent-acp ${PINNED} (${shared}) — started, but refused a session:`;
  if (!standIn.claude.pass || !standIn.agent.detail.startsWith(reached)) {
    fail(
      `with a stand-in claude, the rows say: ${standIn.claude.detail} / ${standIn.agent.detail}`,
    );
  } else ok(`stand-in claude reaches session/new: ${standIn.agent.detail}`);

  // The usual setup: claude only on the PATH. The doctor must still hand the
  // adapter CLAUDE_CODE_EXECUTABLE, or session/new says "native binary not found".
  const onPath = doctor({
    args: [],
    env: { PATH: `${dirname(stand)}:${dirname(process.execPath)}:/usr/bin:/bin` },
  });
  if (!onPath.claude.detail.startsWith(stand) || !onPath.agent.detail.startsWith(reached)) {
    fail(
      `with claude only on the PATH, the rows say: ${onPath.claude.detail} / ${onPath.agent.detail}`,
    );
  } else ok(`claude only on the PATH reaches session/new: ${onPath.agent.detail}`);

  const real = process.env.TMUX_IDE_CHECK_REAL_CLAUDE;
  if (real) {
    const started = doctor({ args: [], env: { CLAUDE_CODE_EXECUTABLE: real } });
    if (!started.agent.pass)
      fail(`with ${real}: ${started.claude.detail} / ${started.agent.detail}`);
    else ok(`${started.claude.detail}: ${started.agent.detail}`);
  }
} catch (error) {
  fail(error instanceof Error ? error.message : String(error));
} finally {
  if (keep) console.log(`kept ${scratch}`);
  else rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
