import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
const source = fileURLToPath(new URL("../../../../", import.meta.url));
// Each test starts the whole CLI from source up to five times: 2.5 s on a quiet machine.
vi.setConfig({ testTimeout: 30_000 });
let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "supervisor-cli-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));
function cli(args: string[]) {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) =>
        !key.startsWith("TMUX_IDE_") &&
        !["TMUX", "NODE_OPTIONS", "NODE_PATH", "BASH_ENV", "ENV", "ZDOTDIR"].includes(key),
    ),
  );
  return spawnSync(
    process.execPath,
    ["--import", "tsx", join(source, "bin/cli.ts"), ...args, "--json"],
    {
      cwd: source,
      env: {
        ...env,
        HOME: root,
        ZDOTDIR: root,
        TMUX_IDE_DAEMON_INFO_DIR: root,
        TMUX_IDE_REGISTRY_DIR: root,
        TMUX_IDE_SETTINGS_DIR: root,
      },
      encoding: "utf8",
      timeout: 10000,
      maxBuffer: 16384,
    },
  );
}
// Each start of the command loads all of it from source, up to a second on a
// busy machine: one or two starts per test.
it("service status is read-only", () => {
  const status = cli(["daemon", "service", "status"]);
  expect(status.status).toBe(0);
  expect(JSON.parse(status.stdout)).toEqual({ status: "not-installed" });
  expect(existsSync(join(root, "service.json"))).toBe(false);
  expect(existsSync(join(root, "daemon.json"))).toBe(false);
});
it.each([[["install"]], [["remove"]], [["restart", "extra"]], [["unknown"]]])(
  "service mutations require complete arguments: %j",
  (args) => {
    expect(cli(["daemon", "service", ...args]).status).toBe(2);
    expect(existsSync(join(root, "daemon.json"))).toBe(false);
  },
);
it("explicit reserve is idempotent", () => {
  expect(cli(["daemon", "reserve-supervisor", "fixture"]).status).toBe(0);
  const path = join(root, "daemon.json"),
    before = readFileSync(path, "utf8");
  expect(cli(["daemon", "reserve-supervisor", "fixture"]).status).toBe(0);
  expect(readFileSync(path, "utf8")).toBe(before);
});
it.each([[["fixture"]], [["wrong", "--yes"]]])(
  "release requires confirmation and exact ID: %j",
  (args) => {
    expect(cli(["daemon", "reserve-supervisor", "fixture"]).status).toBe(0);
    const path = join(root, "daemon.json"),
      before = readFileSync(path, "utf8");
    expect(cli(["daemon", "release-supervisor", ...args]).status).not.toBe(0);
    expect(readFileSync(path, "utf8")).toBe(before);
  },
);
it("a confirmed release with the exact ID removes the reservation", () => {
  expect(cli(["daemon", "reserve-supervisor", "fixture"]).status).toBe(0);
  const path = join(root, "daemon.json");
  expect(existsSync(path)).toBe(true);
  const release = cli(["daemon", "release-supervisor", "fixture", "--yes"]);
  expect(release.status).toBe(0);
  expect(JSON.parse(release.stdout)).toEqual({
    ok: true,
    status: "released",
    supervisionId: "fixture",
  });
  expect(existsSync(path)).toBe(false);
});
it("supervised headless rejects absent or wrong registration before older-owner retirement", () => {
  const missing = cli(["--headless", "--supervised", "fixture"]);
  expect(missing.status).toBe(1);
  expect(missing.stdout + missing.stderr).toContain("Matching supervisor reservation required");
  expect(existsSync(join(root, "daemon.json"))).toBe(false);
  const record = {
    pid: process.pid,
    port: 9,
    protocolVersion: 1,
    productVersion: "1.0.0",
    instanceId: "11111111-1111-4111-8111-111111111111",
    startedAt: new Date().toISOString(),
    bindHostname: "127.0.0.1",
    authToken: "private",
    supervisionId: "other",
  };
  writeFileSync(join(root, "daemon.json"), JSON.stringify(record), { mode: 0o600 });
  const before = readFileSync(join(root, "daemon.json"), "utf8");
  const wrong = cli(["--headless", "--supervised", "fixture"]);
  expect(wrong.status).toBe(1);
  expect(wrong.stdout + wrong.stderr).toContain("Matching supervisor reservation required");
  expect(readFileSync(join(root, "daemon.json"), "utf8")).toBe(before);
});
it("supervised flag cannot silently affect another command and fresh ordinary if-running remains no-op", () => {
  expect(cli(["status", "--supervised", "fixture"]).status).toBe(2);
  const result = cli(["update", "--daemon", "--if-running"]);
  expect(result.status).toBe(0);
  expect(JSON.parse(result.stdout)).toEqual({ ok: true, status: "not-running" });
  expect(existsSync(join(root, "daemon.json"))).toBe(false);
});

it("explains a reservation's recorded owner without changing it or exposing credentials", () => {
  const path = join(root, "daemon.json");
  const record = {
    pid: process.pid,
    port: 9,
    protocolVersion: 1,
    productVersion: "2.9.2",
    instanceId: "11111111-1111-4111-8111-111111111111",
    startedAt: new Date().toISOString(),
    bindHostname: "127.0.0.1",
    authToken: "fixture-secret-must-not-be-printed",
  };
  writeFileSync(path, JSON.stringify(record), { mode: 0o600 });
  const before = readFileSync(path, "utf8");
  const result = cli(["daemon", "reserve-supervisor", "fixture"]);
  expect(result.status).toBe(1);
  const output = result.stdout + result.stderr;
  expect(output).toContain(`unsupervised daemon (PID ${process.pid})`);
  expect(output).toContain("tmux-ide daemon info --json");
  expect(output).not.toContain(record.authToken);
  expect(readFileSync(path, "utf8")).toBe(before);
});
