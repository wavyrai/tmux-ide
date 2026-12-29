#!/usr/bin/env node
/** Every test beside the packages that no other script names, with a home of its own. */
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { scriptTests } from "./lib/test-gates.mjs";

const root = resolve(import.meta.dirname, "..");
const home = mkdtempSync(join(tmpdir(), "tmux-ide-script-tests-"));
const env = { ...process.env, HOME: home, TMUX_IDE_HOME: join(home, "state"), TMUX_TMPDIR: home };
for (const name of ["TMUX", "TMUX_PANE", "TMUX_IDE_REGISTRY_DIR", "TMUX_IDE_DAEMON_INFO_DIR"])
  delete env[name];
env.TMUX_IDE_CLI_NO_AUTOSTART = "1";
try {
  const files = await scriptTests(root);
  const args = ["--import", "tsx", "--test", "--test-concurrency=2", ...files];
  const run = spawnSync(process.execPath, args, { cwd: root, env, stdio: "inherit" });
  if (run.error) throw run.error;
  process.exitCode = run.status ?? 1;
} finally {
  rmSync(home, { recursive: true, force: true });
}
