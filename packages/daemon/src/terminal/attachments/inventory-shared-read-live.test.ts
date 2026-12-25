import { execFile, execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { createTmuxProcessCounter } from "../../../test-support/tmux-process-counter.ts";
import { WorkspaceRegistry } from "../../lib/workspace-registry.ts";
import {
  discoverWorkspaceRegistryTerminalInventory,
  type NativeTerminalInventoryReadRunner,
} from "./native-runtime.ts";

const found = spawnSync("which", ["tmux"], { encoding: "utf8" }).stdout.trim();

describe.skipIf(!found).sequential("shared inventory reads on a real tmux", () => {
  // Building thirty sessions takes seconds on a busy machine.
  vi.setConfig({ testTimeout: 60_000 });
  const root = realpathSync(mkdtempSync("/tmp/tmux-shared-"));
  const tmux = realpathSync(found);
  const socket = join(root, "s");
  const env = { ...process.env, TMUX: "" };
  const run = (...args: string[]) =>
    execFileSync(tmux, ["-u", "-S", socket, "-f", "/dev/null", ...args], {
      encoding: "utf8",
      env,
    }).replace(/\n$/u, "");
  const counter = createTmuxProcessCounter(root, tmux);
  const reader = (options: { shared?: boolean; before?: (read: number) => void } = {}) => {
    let reads = 0;
    const runner: NativeTerminalInventoryReadRunner = {
      run: ({ argv }, _signal, maxBuffer = 128 * 1024) => {
        if (argv[0] === "list-panes") options.before?.((reads += 1));
        if (argv.includes("-a") && options.shared === false)
          return Promise.resolve({ status: "output-limit" });
        return new Promise((resolve) => {
          execFile(
            counter.executable,
            ["-u", "-S", socket, ...argv],
            { encoding: "utf8", env, maxBuffer },
            (error, stdout) => {
              if (!error) resolve({ status: "ok", stdout });
              else if ((error.code as unknown) === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER")
                resolve({ status: "output-limit" });
              else if (/can't find/u.test(error.message)) resolve({ status: "not-found" });
              else resolve({ status: "failed" });
            },
          );
        });
      },
    };
    return runner;
  };
  let stamps = 0;
  const stamp = (session: string) => {
    for (const pane of run("list-panes", "-s", "-t", session, "-F", "#{pane_id}").split("\n"))
      run("set-option", "-p", "-t", pane, "@tmux_ide_pane_id", `pane.p${(stamps += 1)}`);
  };
  const newSession = (name: string, ...more: string[]) => {
    const size = ["-x", "200", "-y", "50"];
    return run("new-session", "-d", "-P", "-F", "#{session_id}", ...size, "-s", name, ...more);
  };
  let registries = 0;
  const registryOf = (...sessions: string[]) => {
    const registry = new WorkspaceRegistry({
      dir: join(root, `r${(registries += 1)}`),
      listSessions: () => [],
    });
    sessions.forEach((sessionName, i) =>
      registry.add({ name: `w${i}`, sessionName, projectDir: root }),
    );
    return registry;
  };
  afterAll(() => {
    spawnSync(tmux, ["-S", socket, "kill-server"], { stdio: "ignore" });
    rmSync(root, { recursive: true, force: true });
  });

  it("takes three processes for 2, 10 and 30 sessions, and reads what single reads do", async () => {
    const names = Array.from({ length: 30 }, (_, i) => `s${i}`);
    for (const name of names) {
      const id = newSession(name, "exec sleep 600");
      run("split-window", "-d", "-t", id, "exec sleep 600");
      stamp(id);
    }
    for (const count of [2, 10, 30]) {
      const registry = registryOf(...names.slice(0, count));
      const { result, processes } = await counter.during(() =>
        discoverWorkspaceRegistryTerminalInventory(registry, reader()),
      );
      expect(processes).toHaveLength(3);
      expect(result.panes).toHaveLength(count * 2);
      const single = await counter.during(() =>
        discoverWorkspaceRegistryTerminalInventory(registry, reader({ shared: false })),
      );
      expect(single.processes).toHaveLength(1 + 2 * count);
      expect(result).toEqual(single.result);
    }
  });

  it("reads linked windows, groups, odd names and directories as single reads do", async () => {
    const odd = 'it\'s; "#{pid}" $1|2 [ü] 漢';
    const dir = join(root, "a, #{b} (c)|d ü");
    mkdirSync(dir);
    const first = newSession("linked-a", "exec sleep 600");
    const second = newSession("linked-b", "exec sleep 600");
    run("link-window", "-s", `${first}:`, "-t", `${second}:7`);
    const group = newSession("grouped-a", "exec sleep 600");
    run("new-window", "-d", "-t", `${group}:`, "exec sleep 600");
    run("new-session", "-d", "-s", "grouped-b", "-t", "grouped-a");
    const strange = newSession(
      odd.replaceAll("#", "##"),
      "-c",
      dir.replaceAll("#", "##"),
      "exec sleep 600",
    );
    for (const id of [first, second, group, strange]) stamp(id);
    const names = ["linked-a", "linked-b", "grouped-a", "grouped-b", odd];
    const registry = registryOf(...names);
    const shared = await discoverWorkspaceRegistryTerminalInventory(registry, reader());
    const single = await discoverWorkspaceRegistryTerminalInventory(
      registry,
      reader({ shared: false }),
    );
    expect(shared).toEqual(single);
    expect(new Set(shared.panes.map((pane) => pane.sessionName))).toEqual(new Set(names));
    expect(shared.panes.find((pane) => pane.sessionName === odd)!.dir).toBe(dir);
  });

  it("never reads a session nobody registered, however large or broken", async () => {
    const id = newSession("foreign", "exec sleep 600");
    run("set-option", "-p", "-t", `${id}:`, "@ide_name", "x".repeat(15_000));
    run("set-option", "-p", "-t", `${id}:`, "@ide_role", `a\n|tmux-ide-field-v2|\r`);
    for (let i = 0; i < 8; i += 1) {
      run(
        "split-window",
        "-d",
        "-t",
        id,
        "exec sleep 600",
        ";",
        "select-layout",
        "-t",
        id,
        "tiled",
      );
    }
    const registry = registryOf("s0", "s1");
    const { result, processes } = await counter.during(() =>
      discoverWorkspaceRegistryTerminalInventory(registry, reader()),
    );
    expect(processes).toHaveLength(3);
    expect(result.panes).toHaveLength(4);
  });

  it.each([
    ["killed", () => run("kill-session", "-t", "=gone"), "session-vanished-mid-read"],
    [
      "recreated",
      () => run("kill-session", "-t", "=gone", ";", "new-session", "-d", "-s", "gone"),
      "session-vanished-mid-read",
    ],
    ["renamed", () => run("rename-session", "-t", "=gone", "renamed"), undefined],
  ])(
    "ends alike with shared and single reads for a session %s midway",
    async (_what, act, detail) => {
      for (const shared of [true, false]) {
        spawnSync(tmux, ["-S", socket, "kill-session", "-t", "=gone"], { stdio: "ignore" });
        spawnSync(tmux, ["-S", socket, "kill-session", "-t", "=renamed"], { stdio: "ignore" });
        newSession("gone", "exec sleep 600");
        // The refused shared read counts too, so the second read of a session is one later.
        const registry = registryOf("gone", "s0");
        const before = (read: number) => void (read === (shared ? 2 : 3) && act());
        await expect(
          discoverWorkspaceRegistryTerminalInventory(registry, reader({ shared, before })),
        ).rejects.toMatchObject({
          code: detail ? "discovery-failed" : "invalid-tmux-output",
          detail,
        });
      }
    },
  );

  it("settles thirty sessions while a pane is made or closed before every read", async () => {
    const registry = registryOf(...Array.from({ length: 30 }, (_, i) => `s${i}`));
    for (let round = 0; round < 5; round += 1) {
      const inventory = await discoverWorkspaceRegistryTerminalInventory(
        registry,
        reader({
          before: (read) =>
            run("split-window", "-d", "-t", `=s${round * 5 + read}:`, "exec sleep 600"),
        }),
      );
      expect(new Set(inventory.panes.map((pane) => pane.sessionName)).size).toBe(30);
    }
  });
});
