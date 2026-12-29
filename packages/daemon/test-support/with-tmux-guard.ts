import { spawnSync } from "node:child_process";
import {
  assertTmuxGuarded,
  installTmuxGuard,
  refusedTmuxCalls,
  removeTmuxGuard,
  tmuxGuardFailureMessage,
  undeclaredTmuxCalls,
} from "./tmux-isolation.ts";

/**
 * The tests' tmux guard for an end-to-end script in any language:
 *
 *   node packages/daemon/test-support/with-tmux-guard.ts <command> [arguments]
 *
 * The command and everything it starts get the guard as their tmux. A call
 * that names no private server never reaches the user's own one, and makes
 * this command fail, also when the script itself succeeds.
 */
const [command, ...args] = process.argv.slice(2);
if (!command) {
  console.error("Usage: with-tmux-guard.ts <command> [arguments]");
  process.exit(2);
}
for (const key of ["TMUX_IDE_TMUX_SOCKET_PATH", "TMUX_IDE_TMUX_SOCKET_NAME"])
  delete process.env[key];
const guard = installTmuxGuard();
assertTmuxGuarded();
// With this set, a call without a server would quietly run in the guard's own directory.
delete process.env.TMUX_TMPDIR;
// Ctrl-C reaches the command too. Stay until it has ended, to report and tidy up.
for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => {});
const result = spawnSync(command, args, { stdio: "inherit" });
const refused = refusedTmuxCalls(guard);
const undeclared = undeclaredTmuxCalls(guard);
removeTmuxGuard(guard);
if (result.error) console.error(result.error.message);
if (refused.length + undeclared.length > 0) {
  console.error(tmuxGuardFailureMessage(refused, undeclared));
  process.exitCode = 1;
} else process.exitCode = result.status ?? 1;
