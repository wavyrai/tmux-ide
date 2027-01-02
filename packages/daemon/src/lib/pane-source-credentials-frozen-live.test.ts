/** A pane sends text while tmux is frozen (#1238). Its right is unknown then, not gone. */
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
  PANE_SOURCE_CREDENTIAL_OPTION,
  PaneSourceCredentialAuthority,
} from "./pane-source-credentials.ts";
import { createServerGenerationFencedTmuxAsyncRunner } from "./tmux-server-generation-runner.ts";
import { TmuxNotAnsweringError } from "./tmux-unanswered.ts";
import { sendSignal } from "../../test-support/process-signal.ts";

const executablePath = spawnSync("which", ["tmux"], { encoding: "utf8" }).stdout.trim();
const LIMIT_MS = 800;

it.skipIf(!executablePath)("knows a pane again once a frozen tmux goes on", async () => {
  const root = realpathSync(mkdtempSync("/tmp/tmux-frozen-right-"));
  const path = join(root, "s");
  const tmux = (...args: string[]) =>
    execFileSync(executablePath, ["-S", path, "-f", "/dev/null", ...args], {
      env: { ...process.env, TMUX: "" },
      encoding: "utf8",
    }).trim();
  let server = 0;
  try {
    tmux("new-session", "-d", "-s", "work", "exec cat");
    tmux("set-option", "-p", "-t", "=work:", "@tmux_ide_pane_id", "pane.a");
    const [pid = "", startTime = ""] = tmux("display-message", "-p", "#{pid} #{start_time}").split(
      " ",
    );
    server = Number(pid);
    const run = createServerGenerationFencedTmuxAsyncRunner(
      { executablePath, socketSelector: { kind: "path", path } },
      { pid, startTime },
      { timeoutMs: LIMIT_MS },
    );
    const authority = new PaneSourceCredentialAuthority({ run });
    await authority.reconcileSession("work");
    const token = tmux("show-options", "-pqv", "-t", "=work:", PANE_SOURCE_CREDENTIAL_OPTION);
    const ask = () => authority.resolveBinding(token, "work", "pane.a");
    expect(await ask()).toMatchObject({ semanticPaneId: "pane.a" });

    sendSignal(server, "SIGSTOP");
    const delay = monitorEventLoopDelay({ resolution: 5 });
    delay.enable();
    await expect(ask()).rejects.toBeInstanceOf(TmuxNotAnsweringError);
    delay.disable();
    // A daemon that is blocked by the frozen tmux stands still for LIMIT_MS.
    expect(delay.max / 1e6).toBeLessThan(LIMIT_MS / 2);
    sendSignal(server, "SIGCONT");
    expect(await ask()).toMatchObject({ semanticPaneId: "pane.a" });
    authority.dispose();
  } finally {
    if (server) sendSignal(server, "SIGCONT");
    spawnSync(executablePath, ["-S", path, "kill-server"], { stdio: "ignore" });
    rmSync(root, { recursive: true, force: true });
  }
});
