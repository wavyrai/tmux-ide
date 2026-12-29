import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

/**
 * `bin/cli.ts`'s own call sites for `tmux-ide server` and
 * `tmux-ide command-center`, run as the user runs them, each with a
 * temporary state home.
 */

const CLI = join(import.meta.dirname, "..", "..", "..", "..", "bin", "cli.ts");
// The daemon's sources use TypeScript syntax that type stripping alone cannot
// run, so the CLI runs through tsx, as other tests' child processes do.
const TSX_LOADER = pathToFileURL(
  join(dirname(createRequire(import.meta.url).resolve("tsx/package.json")), "dist/loader.mjs"),
).href;
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), "tmux-ide-cli-entry-"));
  dirs.push(dir);
  return dir;
}

describe("bin/cli.ts entry points", () => {
  it.each([[], ["--allow-deprecated"]])(
    "says that `server` was removed, given %j",
    (...flags) => {
      const home = tempHome();
      const result = spawnSync(
        process.execPath,
        ["--import", TSX_LOADER, CLI, "server", "--port", "0", ...flags],
        { env: { ...process.env, TMUX_IDE_HOME: home }, encoding: "utf8", timeout: 60_000 },
      );
      expect(result.status).toBe(1);
      expect(result.stderr + result.stdout).toContain(
        "was removed. Use `tmux-ide --headless` instead",
      );
      expect(() => statSync(join(home, "server-token"))).toThrow();
    },
    90_000,
  );

  it.each(["0.0.0.0", ""])(
    "refuses `command-center --host %j` and writes no token",
    (host) => {
      const home = tempHome();
      const result = spawnSync(
        process.execPath,
        ["--import", TSX_LOADER, CLI, "command-center", "--port", "0", `--host=${host}`],
        // A start that is not refused runs until the timeout.
        { env: { ...process.env, TMUX_IDE_HOME: home }, encoding: "utf8", timeout: 20_000 },
      );
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("ssh -N -L 4000:127.0.0.1:4000 user@host");
      expect(result.stdout).not.toContain("Command Center API on");
      expect(() => statSync(join(home, "command-center-token"))).toThrow();
    },
    90_000,
  );

  it("starts `command-center` on loopback by default", async () => {
    const home = tempHome();
    const child = spawn(
      process.execPath,
      ["--import", TSX_LOADER, CLI, "command-center", "--port", "0"],
      { env: { ...process.env, TMUX_IDE_HOME: home }, stdio: ["ignore", "pipe", "pipe"] },
    );
    try {
      const firstLine = await new Promise<string>((resolve, reject) => {
        let out = "";
        const timer = setTimeout(() => reject(new Error(`no startup line: ${out}`)), 60_000);
        child.stdout!.setEncoding("utf8");
        child.stdout!.on("data", (chunk: string) => {
          out += chunk;
          const line = out.split("\n").find((l) => l.startsWith("Command Center API on "));
          if (line) {
            clearTimeout(timer);
            resolve(line);
          }
        });
        child.once("exit", (code) => {
          clearTimeout(timer);
          reject(new Error(`exited ${code} before its startup line: ${out}`));
        });
      });
      expect(firstLine).toMatch(/^Command Center API on http:\/\/127\.0\.0\.1:\d+$/u);
    } finally {
      child.kill("SIGTERM");
    }
  }, 90_000);
});
