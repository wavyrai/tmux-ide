import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createPaneTmux } from "./pane-tmux.ts";
import { createSessionNameReader, withSessionNames } from "./renamed-session-actions.ts";
import { createNativeTmuxServerCatalog } from "./tmux-server-owner.ts";
import { createNativeTmuxSessionOpener } from "./tmux-server-session-open.ts";
import { WorkspaceMultiplexerAuthority } from "./workspace-multiplexer-verbs.ts";
import { WorkspaceOpenAuthority } from "./workspace-open.ts";
import { createPinnedWorkspaceTmuxAsyncRunner } from "./workspace-pane-creation.ts";
import {
  listTmuxSessionsForWorkspaceRegistry,
  readWorkspaceRegistrySessionInventory,
  WorkspaceRegistry,
} from "./workspace-registry.ts";

/** Sessions that got another name without the daemon, on a private tmux (#1151). */

const executable = spawnSync("which", ["tmux"], { encoding: "utf8" }).stdout.trim();
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

describe.skipIf(!executable).sequential("a session with another name, live tmux", () => {
  vi.setConfig({ testTimeout: 40_000 });

  async function rig(timeoutMs = 1_500) {
    const dir = realpathSync(mkdtempSync("/tmp/zz-late-"));
    const socket = join(dir, "t");
    const tmux = (...args: string[]) => {
      const result = spawnSync(executable, ["-S", socket, "-f", "/dev/null", ...args], {
        encoding: "utf8",
        timeout: 5_000,
      });
      if (result.status !== 0) throw new Error(result.stderr || `tmux ${args[0]} failed`);
      return result.stdout.replace(/\n$/u, "");
    };
    const [pane, pid, startTime] = tmux(
      ...["new-session", "-d", "-s", "work", "-P", "-F"],
      ...["#{pane_id}\t#{pid}\t#{start_time}", "cat"],
    ).split("\t") as [string, string, string];
    tmux("split-window", "-d", "-t", pane, "cat");
    tmux("new-session", "-d", "-s", "other", "cat");
    tmux("set-option", "-p", "-t", pane, "@tmux_ide_pane_id", "pane.a");
    const freeze = () => process.kill(Number(pid), "SIGSTOP");
    const thaw = () => process.kill(Number(pid), "SIGCONT");
    const registry = new WorkspaceRegistry({ dir: join(dir, "registry"), listSessions: () => [] });
    registry.add({ name: "work", projectDir: dir });
    const run = createPinnedWorkspaceTmuxAsyncRunner(
      { executablePath: executable, socketSelector: { kind: "path", path: socket } },
      { timeoutMs },
    );
    let beforeRename: (() => void) | null = null;
    const generation = randomUUID();
    const multiplexer = new WorkspaceMultiplexerAuthority({
      ...{ daemonInstanceId: generation, registry },
      io: {
        paneTmux: createPaneTmux({
          run: (args, signal, options) => {
            if (args.some((arg) => arg.includes("rename-session"))) {
              beforeRename?.();
              beforeRename = null;
            }
            return run(args, signal, options);
          },
          server: { pid, startTime },
        }),
      },
    });
    cleanups.push(async () => {
      try {
        thaw();
      } catch {
        // A test ended this server itself.
      }
      await multiplexer.dispose();
      spawnSync(executable, ["-S", socket, "kill-server"], { stdio: "ignore", timeout: 5_000 });
      rmSync(dir, { recursive: true, force: true });
    });
    const list = createNativeTmuxServerCatalog(registry, run);
    await list();
    const mutate = withSessionNames(
      (request) => multiplexer.mutate(request),
      createSessionNameReader(registry, run),
    );
    const act = (intent: object) =>
      mutate({
        ...{ operationId: randomUUID(), expectedDaemonInstanceId: generation },
        intent: { workspaceName: "work", ...intent },
      } as never);
    const names = () => tmux("list-sessions", "-F", "#{session_name}").split("\n").sort();
    return {
      ...{ dir, tmux, freeze, thaw, registry, act, names, list },
      freezeAtRename: () => void (beforeRename = freeze),
    };
  }

  const RENAME = { verb: "workspace.rename", scope: "session", name: "later" };
  it.each([
    [
      "zoom",
      { verb: "workspace.pane.zoom.toggle", semanticPaneId: "pane.a", desired: "zoomed" },
      ["later", "other"],
    ],
    ["second rename", { ...RENAME, name: "last" }, ["last", "other"]],
    ["close", { verb: "workspace.session.kill" }, ["other"]],
  ])("does a %s after a rename that tmux finished late", async (_, intent, left) => {
    const r = await rig();
    r.freezeAtRename();
    await expect(r.act(RENAME)).rejects.toMatchObject({ code: "mutation_unverified" });
    r.thaw();
    await vi.waitFor(() => expect(r.names()).toEqual(["later", "other"]), 5_000);
    // No list in between: the action itself has to find the session.
    expect(r.registry.get("work")?.sessionName).toBe("work");
    expect(await r.act(intent)).toMatchObject({ outcome: "applied" });
    expect(r.names()).toEqual(left);
  });

  it("closes its own session, not the one that has its old name now", async () => {
    const r = await rig();
    r.tmux("rename-session", "-t", "=work", "later");
    r.tmux("rename-session", "-t", "=other", "work");
    expect(await r.act({ verb: "workspace.session.kill" })).toMatchObject({ outcome: "applied" });
    expect(r.names()).toEqual(["work"]);
  });

  it("finds a session that was renamed while no daemon ran", async () => {
    const r = await rig();
    r.tmux("rename-session", "-t", "=work", "later");
    r.tmux("rename-session", "-t", "=other", "work");
    const next = new WorkspaceRegistry({ dir: join(r.dir, "registry") });
    await next.load(() => readWorkspaceRegistrySessionInventory((args) => r.tmux(...args)));
    expect(next.list().map((w) => [w.name, w.sessionName])).toEqual([["work", "later"]]);
  });

  it.each([
    ["close", { verb: "workspace.session.kill" }, ["other"]],
    ["rename", RENAME, ["later", "other"]],
  ])("does a %s when tmux answers after 2.5 seconds", async (_, intent, left) => {
    const r = await rig(5_000);
    r.freeze();
    setTimeout(r.thaw, 2_500);
    expect(await r.act(intent)).toMatchObject({ outcome: "applied" });
    expect(r.names()).toEqual(left);
  });

  it("says busy and does nothing when tmux doesn't answer at all", async () => {
    const r = await rig();
    r.freeze();
    await expect(r.act({ verb: "workspace.session.kill" })).rejects.toMatchObject({ code: "busy" });
    r.thaw();
    expect(r.names()).toEqual(["other", "work"]);
  });

  it("reads the sessions for a command in the C locale", async () => {
    const r = await rig();
    r.tmux("rename-session", "-t", "=work", "wörk");
    const inventory = listTmuxSessionsForWorkspaceRegistry((_file, args, { timeout }) =>
      execFileSync(executable, ["-S", join(r.dir, "t"), ...args], {
        ...{ encoding: "utf8", timeout, env: { PATH: process.env.PATH, LC_ALL: "C" } },
      }),
    );
    expect(inventory).toMatchObject({ status: "authoritative" });
    expect([...(inventory as { sessions: string[] }).sessions].sort()).toEqual(["other", "wörk"]);
  });

  /** A registry that starts while tmux doesn't run yet, as after a restart. Then tmux is back. */
  const reboot = async (r: Awaited<ReturnType<typeof rig>>, own: string) => {
    r.tmux("kill-server");
    const registry = new WorkspaceRegistry({ dir: join(r.dir, own) });
    await registry.load(() =>
      readWorkspaceRegistrySessionInventory((args) => r.tmux("-N", ...args)),
    );
    r.tmux("new-session", "-d", "-s", "other", "cat");
    return registry;
  };
  const catalogOf = (r: Awaited<ReturnType<typeof rig>>, registry: WorkspaceRegistry) =>
    createNativeTmuxServerCatalog(registry, async (args) => r.tmux(...args));

  it.each(["tmux", "the daemon"])(
    "opens two projects after a restart when %s gave one the name of the other",
    async (by) => {
      const r = await rig();
      const [alpha = "", beta = ""] = ["alpha", "beta"].map((name) => join(r.dir, name));
      mkdirSync(alpha);
      mkdirSync(beta);
      const opener = (registry: WorkspaceRegistry) => {
        const generation = randomUUID();
        const authority = new WorkspaceOpenAuthority({
          ...{ daemonInstanceId: generation, registry },
          io: { runTmux: (args) => r.tmux(...args) },
        });
        return async (projectDir: string) =>
          (
            await authority.open({
              ...{ operationId: randomUUID(), expectedDaemonInstanceId: generation },
              intent: { projectDir },
            })
          ).resource.workspaceName;
      };
      const before = new WorkspaceRegistry({ dir: join(r.dir, "open"), listSessions: () => [] });
      const open = opener(before);
      const [a, b] = [await open(alpha), await open(beta)];
      await catalogOf(r, before)();
      r.tmux("kill-session", "-t", `=${a}`);
      r.tmux("rename-session", "-t", `=${b}`, a);
      if (by !== "tmux") before.renameSession(b, a);
      await catalogOf(r, before)();
      expect(before.get(b)?.sessionName).toBe(a);
      // While it runs, the project opens the session that it has.
      expect(await open(beta)).toBe(b);

      const after = await reboot(r, "open");
      const openAgain = opener(after);
      expect(await openAgain(alpha)).toBe(a);
      expect(await openAgain(beta)).toBe(b);
      await catalogOf(r, after)();
      expect(r.names()).toEqual([a, b, "other"].sort());
      expect(after.list().map((w) => w.sessionName)).toEqual([a, b, "other"]);
      const next = new WorkspaceRegistry({ dir: join(r.dir, "open") });
      expect(
        await next.load(() => readWorkspaceRegistrySessionInventory((args) => r.tmux(...args))),
      ).toMatchObject({ removed: [] });
    },
  );

  it.each(["tmux", "the daemon"])(
    "opens both sessions after a restart when %s gave one the name of the other",
    async (by) => {
      const r = await rig();
      const session = (registry: WorkspaceRegistry) => {
        const list = catalogOf(r, registry);
        const opener = createNativeTmuxSessionOpener({
          ...{ generation: randomUUID(), registry, assertOpen: () => undefined },
          run: async (args) => r.tmux(...args),
        });
        return async (name: string) => {
          const row = (await list()).find((s) => s.sessionName === name)!;
          return (await opener.openSession(row.liveSessionId)).workspaceName;
        };
      };
      const start = () => {
        for (const name of ["api", "api-2"]) r.tmux("new-session", "-d", "-s", name, "cat");
      };
      start();
      const before = new WorkspaceRegistry({ dir: join(r.dir, "api"), listSessions: () => [] });
      const open = session(before);
      expect([await open("api"), await open("api-2")]).toEqual(["api", "api-2"]);
      r.tmux("kill-session", "-t", "=api");
      r.tmux("rename-session", "-t", "=api-2", "api");
      if (by !== "tmux") before.renameSession("api-2", "api");
      expect(await open("api")).toBe("api-2");

      const after = await reboot(r, "api");
      start();
      const openAgain = session(after);
      expect(await openAgain("api")).toBe("api");
      const second = await openAgain("api-2");
      if (by === "tmux") expect(second).toBe("api-2");
      const next = new WorkspaceRegistry({ dir: join(r.dir, "api") });
      expect(
        await next.load(() => readWorkspaceRegistrySessionInventory((args) => r.tmux(...args))),
      ).toMatchObject({ removed: [] });
    },
  );
});
