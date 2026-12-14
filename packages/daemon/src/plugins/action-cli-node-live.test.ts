import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { grantConsent, hashPluginDirectory } from "./consent.ts";

/**
 * #923: `tmux-ide action list` and `tmux-ide action run`, as the published
 * CLI under Node, against a real daemon (`tmux-ide --headless`) on a private
 * tmux server and private daemon, registry and state directories. Node's
 * `fetch` sends `Sec-Fetch-Mode`; the plugin routes must still serve it.
 */

const hasTmux = spawnSync("tmux", ["-V"], { stdio: "ignore" }).status === 0;
const BUILT_CLI = fileURLToPath(new URL("../../../../bin/cli.js", import.meta.url));

describe
  .skipIf(!hasTmux || !existsSync(BUILT_CLI))
  .sequential("tmux-ide action under Node, real daemon", () => {
    vi.setConfig({ testTimeout: 90_000, hookTimeout: 60_000 });

    const root = realpathSync(mkdtempSync(join("/tmp", "zz-923-")));
    const socketPath = join(root, "tmux.sock");
    const home = join(root, "home");
    const daemonDir = join(root, "daemon");
    const tmuxBin = realpathSync(execFileSync("which", ["tmux"], { encoding: "utf8" }).trim());
    let daemon: ChildProcess | null = null;
    let daemonOutput = "";

    const env = (): NodeJS.ProcessEnv => {
      const base: NodeJS.ProcessEnv = { ...process.env };
      delete base.NODE_OPTIONS;
      delete base.NODE_PATH;
      delete base.TMUX_PANE;
      delete base.TMUX_IDE_SESSION;
      return {
        ...base,
        TMUX: `${socketPath},${process.pid},0`,
        TMUX_IDE_DAEMON_INFO_DIR: daemonDir,
        TMUX_IDE_REGISTRY_DIR: join(root, "registry"),
        TMUX_IDE_SETTINGS_DIR: join(root, "settings"),
        TMUX_IDE_HOME: home,
      };
    };

    const cli = (args: readonly string[]) =>
      spawnSync(process.execPath, [BUILT_CLI, ...args], {
        cwd: root,
        env: env(),
        encoding: "utf8",
        timeout: 30_000,
      });

    const waitFor = async (check: () => boolean, what: () => string, timeoutMs = 45_000) => {
      const deadline = Date.now() + timeoutMs;
      while (!check()) {
        if (Date.now() > deadline) {
          throw new Error(`timed out waiting for ${what()}\n${daemonOutput}`);
        }
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
    };

    beforeAll(async () => {
      const plugin = join(home, "plugins", "tasks");
      mkdirSync(plugin, { recursive: true });
      writeFileSync(
        join(plugin, "manifest.json"),
        JSON.stringify({ name: "tasks", version: "1.0.0", api: "^1.0" }),
      );
      writeFileSync(
        join(plugin, "init.lua"),
        `ide.action.register{
           id = "new", title = "New task", category = "Tasks",
           params = { { name = "name", label = "Branch name", pattern = "^[%w-]+$" } },
           run = function(ctx, args) return "made " .. args.name .. " from " .. ctx.source end,
         }`,
      );
      grantConsent(home, "tasks", hashPluginDirectory(plugin));
      execFileSync(tmuxBin, [
        "-S",
        socketPath,
        "-f",
        "/dev/null",
        "new-session",
        "-d",
        "-s",
        "keeper-923",
        "exec sleep 300",
      ]);
      daemon = spawn(process.execPath, [BUILT_CLI, "--headless"], {
        cwd: root,
        env: env(),
        stdio: ["ignore", "pipe", "pipe"],
      });
      daemon.stdout!.on("data", (chunk: Buffer) => (daemonOutput += chunk.toString()));
      daemon.stderr!.on("data", (chunk: Buffer) => (daemonOutput += chunk.toString()));
      await waitFor(
        () => existsSync(join(daemonDir, "daemon.json")),
        () => "the daemon record",
      );
    });

    afterAll(async () => {
      if (daemon && daemon.exitCode === null) {
        daemon.kill("SIGTERM");
        await new Promise((resolve) => {
          const timer = setTimeout(() => {
            daemon?.kill("SIGKILL");
            resolve(undefined);
          }, 10_000);
          daemon!.once("exit", () => {
            clearTimeout(timer);
            resolve(undefined);
          });
        });
      }
      spawnSync(tmuxBin, ["-S", socketPath, "kill-server"], { stdio: "ignore" });
      rmSync(root, { recursive: true, force: true });
    });

    it("lists and runs a plugin command", async () => {
      let last = cli(["action", "list"]);
      // Plugins load in the background after the daemon publishes its record.
      await waitFor(
        () => {
          last = cli(["action", "list"]);
          return last.status === 0 && last.stdout.includes("plugin.tasks.new");
        },
        () => `\`action list\` to succeed (last: exit ${last.status}, ${last.stderr.trim()})`,
      );
      expect(last.stdout).toContain("plugin.tasks.new");

      const run = cli(["action", "run", "plugin.tasks.new", "--arg", "name=fix-login"]);
      expect(run.stderr).not.toMatch(/403|browser/u);
      expect(run.status, run.stderr).toBe(0);
      expect(run.stdout.trim()).toBe("made fix-login from cli");
    });
  });
