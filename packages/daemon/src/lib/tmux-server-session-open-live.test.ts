import { createTmuxSessionMutationFence } from "./tmux-session-mutation-fence.ts";
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { createNativeTmuxServerOwner, type NativeTmuxServerOwner } from "./tmux-server-owner.ts";
import { createNativeTmuxSessionOpener } from "./tmux-server-session-open.ts";
import { ownSessionName } from "./workspace-session-names.ts";
import { createServerGenerationFencedTmuxAsyncRunner } from "./tmux-server-generation-runner.ts";
const hasTmux = spawnSync("tmux", ["-V"], { stdio: "ignore" }).status === 0;
describe.skipIf(!hasTmux).sequential("scoped ordinary session admission", () => {
  const root = mkdtempSync("/tmp/tmux-open-");
  const socket = join(root, "socket");
  const executablePath = realpathSync(execFileSync("which", ["tmux"], { encoding: "utf8" }).trim());
  const authority = { executablePath, socketSelector: { kind: "path" as const, path: socket } };
  const run = (args: string[]) =>
    execFileSync(executablePath, ["-S", socket, "-f", "/dev/null", ...args], {
      encoding: "utf8",
      env: { ...process.env, TMUX: "" },
    }).trim();
  let owner: NativeTmuxServerOwner;
  afterAll(async () => {
    await owner?.dispose();
    spawnSync(executablePath, ["-S", socket, "kill-server"], { stdio: "ignore" });
    rmSync(root, { recursive: true, force: true });
  });
  it("opens an unstamped ordinary session and retains healthy IDs on repeated opens", async () => {
    run(["new-session", "-d", "-s", "ordinary", "exec sleep 300"]);
    owner = await createNativeTmuxServerOwner({
      environmentId: "00000000-0000-4000-8000-000000000001",
      serverId: `tmux-server.${"a".repeat(32)}`,
      generation: randomUUID(),
      tmuxAuthority: authority,
      stateDirectory: join(root, "state"),
      webSocketUrl: "ws://127.0.0.1:12345/v2/terminal/pane-streams/redeem",
    });
    const session = (await owner.catalog())[0]!;
    expect(run(["display-message", "-p", "-t", "ordinary", "#{@tmux_ide_pane_id}"])).toBe("");
    const opened = await owner.openSession(session.liveSessionId);
    expect(opened).toEqual({ liveSessionId: session.liveSessionId, workspaceName: "ordinary" });
    const stamps = run([
      "display-message",
      "-p",
      "-t",
      "ordinary",
      "#{@tmux_ide_pane_id}\t#{@tmux_ide_window_id}",
    ]);
    expect(stamps).not.toBe("");
    const inventory =
      await owner.terminalInventoryRuntime.discoverTerminalRuntimeSession("ordinary");
    expect(inventory).not.toBeNull();
    expect(inventory!.panes.length).toBe(1);
    await owner.openSession(session.liveSessionId);
    expect(
      run([
        "display-message",
        "-p",
        "-t",
        "ordinary",
        "#{@tmux_ide_pane_id}\t#{@tmux_ide_window_id}",
      ]),
    ).toBe(stamps);
  }, 20000);
  it("re-opens a finished session without stamping, and still stamps a pane split since", async () => {
    const session = (await owner.catalog()).find((entry) => entry.sessionName === "ordinary")!;
    const opened = await owner.openSession(session.liveSessionId);
    const stamp = (target: string) =>
      run(["display-message", "-p", "-t", target, "#{@tmux_ide_pane_id}"]);
    const split = run([
      "split-window",
      "-d",
      "-P",
      "-F",
      "#{pane_id}",
      "-t",
      "ordinary",
      "exec sleep 300",
    ]);
    expect(stamp(split)).toBe("");
    // A pane without a stamp takes the full promotion, which stamps it.
    expect(await owner.openSession(session.liveSessionId)).toEqual(opened);
    expect(stamp(split)).not.toBe("");
    // Now every pane is stamped: the re-open answers the same alias.
    expect(await owner.openSession(session.liveSessionId)).toEqual(opened);
  }, 20000);
  it("preserves trailing session whitespace without adopting its trimmed-name neighbor", async () => {
    const name = "zzzz whitespace session ";
    const neighbor = name.trim();
    run(["new-session", "-d", "-s", neighbor, "exec sleep 300"]);
    const createdId = run([
      "new-session",
      "-d",
      "-P",
      "-F",
      "#{session_id}",
      "-s",
      "whitespace-before-rename",
      "-n",
      "long window title ",
      "exec sleep 300",
    ]);
    run(["rename-session", "-t", createdId, name]);
    const selected = (await owner.catalog()).find((entry) => entry.sessionName === name)!;
    expect(selected).toBeDefined();
    const nativeId = run(["display-message", "-p", "-t", `=${name}`, "#{session_id}"]);
    const stamps = () =>
      run([
        "display-message",
        "-p",
        "-t",
        nativeId,
        "#{@tmux_ide_pane_id}\t#{@tmux_ide_window_id}",
      ]);
    const opened = await owner.openSession(selected.liveSessionId);
    expect(owner.workspaceRegistry.get(opened.workspaceName)?.sessionName).toBe(name);
    const first = stamps();
    expect(first.split("\t").every(Boolean)).toBe(true);
    expect(await owner.openSession(selected.liveSessionId)).toEqual(opened);
    expect(stamps()).toBe(first);
    expect(
      run([
        "display-message",
        "-p",
        "-t",
        `=${neighbor}`,
        "#{@tmux_ide_pane_id}#{@tmux_ide_window_id}",
      ]),
    ).toBe("");
    expect((await owner.catalog()).find((entry) => entry.sessionName === name)?.liveSessionId).toBe(
      selected.liveSessionId,
    );
  }, 20000);
  it.each([true, false])(
    "opens a session that got the name of an ended one (listed in between: %s)",
    async (listed) => {
      const [first, second] = [`api-${listed}`, `api-${listed}-2`];
      for (const name of [first, second]) run(["new-session", "-d", "-s", name, "exec sleep 300"]);
      const live = async (name: string) =>
        (await owner.catalog()).find((entry) => entry.sessionName === name)!.liveSessionId;
      const ended = await owner.openSession(await live(first));
      const id = await live(second);
      const opened = await owner.openSession(id);
      run(["kill-session", "-t", `=${first}`]);
      if (listed) await owner.catalog();
      run(["rename-session", "-t", `=${second}`, first]);
      expect(await live(first)).toBe(id);
      expect(await owner.openSession(id)).toEqual(opened);
      expect(owner.workspaceRegistry.get(opened.workspaceName)?.sessionName).toBe(first);
      // The ended one stays, as before, but not with this session.
      const { workspaceRegistry } = owner;
      expect(workspaceRegistry.list().filter((w) => w.sessionName === first)).toHaveLength(1);
      expect(ownSessionName(workspaceRegistry.get(ended.workspaceName)!)).toBe(first);
      run(["kill-session", "-t", `=${first}`]);
    },
    20000,
  );
  it("refuses replacement between selection validation and the first stamping command", async () => {
    run(["new-session", "-d", "-s", "race", "exec sleep 300"]);
    const selected = (await owner.catalog()).find((s) => s.sessionName === "race")!;
    const [pid, startTime] = run(["display-message", "-p", "#{pid}\t#{start_time}"]).split("\t");
    const nativeRun = createServerGenerationFencedTmuxAsyncRunner(authority, {
      pid: pid!,
      startTime: startTime!,
    });
    let replaced = false;
    const opener = createNativeTmuxSessionOpener({
      generation: owner.generation,
      registry: owner.workspaceRegistry,
      assertOpen() {},
      run: async (args) => {
        if (args[0] === "if-shell" && !replaced) {
          replaced = true;
          run(["kill-session", "-t", "race"]);
          run(["new-session", "-d", "-s", "race", "exec sleep 300"]);
        }
        return nativeRun(args);
      },
    });
    try {
      await expect(opener.openSession(selected.liveSessionId)).rejects.toThrow();
    } finally {
      await opener.dispose();
    }
    expect(replaced).toBe(true);
    expect(run(["display-message", "-p", "-t", "race", "#{@tmux_ide_pane_id}"])).toBe("");
    await expect(owner.openSession(selected.liveSessionId)).rejects.toThrow("no longer available");
  }, 15000);
  /** Opens `name` while `during` runs once, before the first guarded command that has `marker`. */
  async function openRacing(name: string, marker: string, during: () => void) {
    const selected = (await owner.catalog()).find((s) => s.sessionName === name)!;
    const [pid, startTime] = run(["display-message", "-p", "#{pid}\t#{start_time}"]).split("\t");
    const nativeRun = createServerGenerationFencedTmuxAsyncRunner(authority, {
      pid: pid!,
      startTime: startTime!,
    });
    let raced = false;
    const opener = createNativeTmuxSessionOpener({
      generation: owner.generation,
      registry: owner.workspaceRegistry,
      assertOpen() {},
      run: async (args) => {
        if (args[0] === "if-shell" && !raced && args.at(-2)!.includes(marker)) {
          raced = true;
          during();
        }
        return nativeRun(args);
      },
    });
    try {
      return await opener.openSession(selected.liveSessionId);
    } finally {
      await opener.dispose();
      expect(raced).toBe(true);
    }
  }
  /** Sessions with a lasting entry; the catalog alone lists every session as volatile. */
  const registered = () =>
    owner.workspaceRegistry
      .list()
      .filter((entry) => !owner.workspaceRegistry.isVolatile(entry.name))
      .map((entry) => entry.sessionName);
  /** A new session called `name`; tmux stores some characters escaped, so also what it answers. */
  function named(name: string) {
    const id = run(["new-session", "-d", "-P", "-F", "#{session_id}", "exec sleep 300"]);
    run(["rename-session", "-t", id, name.replaceAll("#", "##")]);
    return { id, stored: run(["display-message", "-p", "-t", id, "#{session_name}"]) };
  }
  // A name tmux reads as part of the format would make the guard always true.
  it.each(["name-before", "before, } and {", "#[fg=red]*?[a]"])(
    "registers nothing under the old name of session %s, renamed after the listing",
    async (name) => {
      const { id, stored } = named(name);
      const after = `renamed-${id.slice(1)}`;
      await expect(
        openRacing(stored, "list-panes", () => run(["rename-session", "-t", id, after])),
      ).rejects.toThrow();
      expect(registered()).not.toContain(stored);
      expect(run(["display-message", "-p", "-t", id, "#{@tmux_ide_pane_id}"])).toBe("");
      // The next open reads the new name.
      const renamed = (await owner.catalog()).find((s) => s.sessionName === after)!;
      await expect(owner.openSession(renamed.liveSessionId)).resolves.toMatchObject({
        workspaceName: after,
      });
    },
    15000,
  );
  it("does not answer an open whose session was renamed at the very end", async () => {
    run(["new-session", "-d", "-s", "late-before", "exec sleep 300"]);
    await expect(
      openRacing("late-before", "#{session_id}'", () =>
        run(["rename-session", "-t", "=late-before", "late-after"]),
      ),
    ).rejects.toThrow("changed during admission");
  }, 15000);
  it.each([
    "comma, and } brace {",
    "star * mark ? [set]",
    "back\\slash",
    "#[fg=red]style",
    "hash # tag",
    "100% it's $1; ok",
    "$1",
    "=equals",
    "\u6f22\u5b57 \u00e9",
  ])(
    "opens a session called %s",
    async (name) => {
      const { id, stored } = named(name);
      const session = (await owner.catalog()).find((s) => s.sessionName === stored)!;
      await expect(owner.openSession(session.liveSessionId)).resolves.toMatchObject({
        liveSessionId: session.liveSessionId,
      });
      expect(registered()).toContain(stored);
      run(["kill-session", "-t", id]);
    },
    15000,
  );
  it("fences mutation after native session replacement and leaves unscoped IO unchanged", async () => {
    const selected = (await owner.catalog()).find((entry) => entry.sessionName === "race")!;
    const fence = createTmuxSessionMutationFence();
    const guarded = fence.wrap((args) => run([...args]));
    await expect(
      fence.execute({
        liveSessionId: selected.liveSessionId,
        sessionName: "race",
        run: async (args) => run([...args]),
        mutate: async () => {
          run(["kill-session", "-t", "race"]);
          run(["new-session", "-d", "-s", "race", "-n", "untouched", "exec sleep 300"]);
          guarded(["rename-window", "-t", "race:0", "wrong"]);
        },
      }),
    ).rejects.toThrow();
    expect(run(["display-message", "-p", "-t", "race:0", "#{window_name}"])).toBe("untouched");
    expect(guarded(["display-message", "-p", "-t", "race:0", "#{window_name}"])).toBe("untouched");
  });
  it("creates a new window only in the selected live session", async () => {
    const selected = (await owner.catalog()).find((entry) => entry.sessionName === "ordinary")!;
    const before = run(["list-windows", "-t", "ordinary", "-F", "#{window_id}"]).split("\n").length;
    const result = await owner.createSessionPane(selected.liveSessionId, {
      operationId: randomUUID(),
      expectedDaemonInstanceId: owner.generation,
      intent: { workspaceName: "ordinary", kind: "terminal", placement: { kind: "window" } },
    });
    expect(result.daemonInstanceId).toBe(owner.generation);
    expect(run(["list-windows", "-t", "ordinary", "-F", "#{window_id}"]).split("\n")).toHaveLength(
      before + 1,
    );
    const other = (await owner.catalog()).find((entry) => entry.sessionName === "race")!;
    await expect(
      owner.createSessionPane(other.liveSessionId, {
        operationId: randomUUID(),
        expectedDaemonInstanceId: owner.generation,
        intent: { workspaceName: "ordinary", kind: "terminal", placement: { kind: "window" } },
      }),
    ).rejects.toThrow("no longer available");
    expect(run(["list-windows", "-t", "ordinary", "-F", "#{window_id}"]).split("\n")).toHaveLength(
      before + 1,
    );
  }, 15000);
  it("makes no pane in a session that took the name after it was selected", async () => {
    run(["new-session", "-d", "-s", "taken", "exec sleep 300"]);
    const selected = (await owner.catalog()).find((entry) => entry.sessionName === "taken")!;
    const { workspaceName } = await owner.openSession(selected.liveSessionId);
    const get = owner.workspaceRegistry.get.bind(owner.workspaceRegistry);
    let asked = 0;
    const replaced = vi.spyOn(owner.workspaceRegistry, "get").mockImplementation((name) => {
      // Once the session was selected, as its pane is made.
      const byPane = new Error().stack!.includes("workspace-pane-creation");
      if (name === workspaceName && byPane && (asked += 1) === 1) {
        run(["rename-session", "-t", "=taken", "first"]);
        run(["new-session", "-d", "-s", "taken", "exec sleep 300"]);
      }
      return get(name);
    });
    try {
      await expect(
        owner.createSessionPane(selected.liveSessionId, {
          operationId: randomUUID(),
          expectedDaemonInstanceId: owner.generation,
          intent: { workspaceName, kind: "terminal", placement: { kind: "window" } },
        }),
      ).rejects.toThrow();
      expect(asked).toBe(1);
    } finally {
      replaced.mockRestore();
    }
    for (const session of ["taken", "first"])
      expect(run(["list-panes", "-s", "-t", `=${session}:`, "-F", "x"])).toBe("x");
    for (const session of ["taken", "first"]) run(["kill-session", "-t", `=${session}`]);
  }, 20000);
  it("creates a session on the explicit online owner with replay and no chrome process", async () => {
    run(["set-environment", "-g", "SHELL", "/bin/sh"]);
    const operationId = randomUUID();
    const input = {
      displayName: "Created here",
      cwd: root,
      expectedDaemonInstanceId: owner.generation,
    };
    const created = await owner.createSession(operationId, input);
    expect(created.outcome).toBe("created");
    expect(created.daemonInstanceId).toBe(owner.generation);
    expect(owner.workspaceRegistry.get(created.workspaceName)).toBeTruthy();
    expect((await owner.createSession(operationId, input)).outcome).toBe("replayed");
    expect(run(["list-sessions", "-F", "#{session_name}"])).not.toContain("_tmux-ide-chrome");
    await expect(async () =>
      owner.createSession(randomUUID(), { ...input, expectedDaemonInstanceId: randomUUID() }),
    ).rejects.toThrow("generation changed");
  }, 15000);
  it("refuses a same-name replacement even while the original session remains alive", async () => {
    run(["new-session", "-d", "-s", "rename-race", "-n", "before", "exec sleep 300"]);
    const selected = (await owner.catalog()).find((entry) => entry.sessionName === "rename-race")!;
    const fence = createTmuxSessionMutationFence();
    const guarded = fence.wrap((args) => run([...args]));
    await expect(
      fence.execute({
        liveSessionId: selected.liveSessionId,
        sessionName: "rename-race",
        run: async (args) => run([...args]),
        mutate: async () => {
          run(["rename-session", "-t", "rename-race", "original-retained"]);
          run(["new-session", "-d", "-s", "rename-race", "-n", "replacement", "exec sleep 300"]);
          guarded(["rename-window", "-t", "rename-race:0", "wrong"]);
        },
      }),
    ).rejects.toThrow("changed before mutation");
    expect(run(["display-message", "-p", "-t", "rename-race:0", "#{window_name}"])).toBe(
      "replacement",
    );
    expect(run(["display-message", "-p", "-t", "original-retained:0", "#{window_name}"])).toBe(
      "before",
    );
  });
  // The daemon reads the panes twice while it opens a session. `known` is a
  // name it opened before, for a session that has since ended (#1179).
  describe.each(["new", "known"])(
    "a session of a %s name that changes between the reads",
    (kind) => {
      const panes = (id: string) =>
        run(["list-panes", "-s", "-t", id, "-F", "#{pane_id} #{@tmux_ide_pane_id}"])
          .split("\n")
          .map((line) => line.split(" "));
      const start = (name: string) =>
        run([
          "new-session",
          "-d",
          "-P",
          "-F",
          "#{session_id}",
          "-s",
          name,
          "-n",
          "first",
          "exec sleep 300",
        ]);
      /** Runs `change` before the second read of each proof, at most `times`. */
      async function changing(change: (id: string, name: string) => void, times = 1) {
        const name = `changing-${randomUUID().slice(0, 8)}`;
        if (kind === "known") {
          const before = start(name);
          const first = (await owner.catalog()).find((entry) => entry.sessionName === name)!;
          await owner.openSession(first.liveSessionId);
          run(["kill-session", "-t", before]);
        }
        const id = start(name);
        run(["split-window", "-d", "-t", id, "exec sleep 300"]);
        run(["new-window", "-d", "-t", id, "-n", "second", "exec sleep 300"]);
        const selected = (await owner.catalog()).find((entry) => entry.sessionName === name)!;
        const [pid, startTime] = run(["display-message", "-p", "#{pid}\t#{start_time}"]).split(
          "\t",
        );
        const native = createServerGenerationFencedTmuxAsyncRunner(authority, {
          pid: pid!,
          startTime: startTime!,
        });
        let reads = 0;
        const opener = createNativeTmuxSessionOpener({
          generation: owner.generation,
          registry: owner.workspaceRegistry,
          assertOpen() {},
          run: async (args) => {
            const command = args.at(-2) ?? "";
            const second = /^.?list-panes/u.test(command) && command.includes("window_index");
            if (args[0] === "if-shell" && second && ++reads <= times) change(id, name);
            return native(args);
          },
        });
        const opened = await opener.openSession(selected.liveSessionId).then(
          () => "opened",
          (error: { context?: { reason?: string }; message: string }) =>
            error.context?.reason ?? error.message,
        );
        await opener.dispose();
        return { id, name, opened, reads };
      }

      it("opens at the first proof when only the window's name is another", async () => {
        const { id, opened, reads } = await changing((id) =>
          run(["rename-window", "-t", `${id}:first`, "renamed"]),
        );
        expect([opened, reads]).toEqual(["opened", 1]);
        run(["kill-session", "-t", id]);
      }, 20000);

      it("opens when a pane is split, and the new pane is stamped", async () => {
        const { id, opened, reads } = await changing((id) =>
          run(["split-window", "-d", "-t", `${id}:first`, "exec sleep 300"]),
        );
        expect([opened, reads]).toEqual(["opened", 2]);
        expect(panes(id)).toHaveLength(4);
        expect(panes(id).every(([, stamp]) => stamp)).toBe(true);
        run(["kill-session", "-t", id]);
      }, 20000);

      it("opens when a pane is closed", async () => {
        const { id, opened, reads } = await changing((id) =>
          run(["kill-pane", "-t", panes(id)[1]![0]!]),
        );
        expect([opened, reads]).toEqual(["opened", 2]);
        expect(panes(id)).toHaveLength(2);
        run(["kill-session", "-t", id]);
      }, 20000);

      // Why the name is no proof: tmux gives it to any window, but an id once.
      it("proves again when another window takes the place and the name of one", async () => {
        const { id, opened, reads } = await changing((id) => {
          run(["kill-window", "-t", `${id}:second`]);
          run(["new-window", "-d", "-t", id, "-n", "second", "exec sleep 300"]);
        });
        expect([opened, reads]).toEqual(["opened", 2]);
        expect(panes(id).every(([, stamp]) => stamp)).toBe(true);
        run(["kill-session", "-t", id]);
      }, 20000);

      it("refuses after three proofs when panes never stop changing", async () => {
        const { id, opened, reads } = await changing(
          (id) => run(["split-window", "-d", "-t", `${id}:second`, "exec sleep 300"]),
          99,
        );
        expect([opened, reads]).toEqual(["inventory_changed_during_proof", 3]);
        run(["kill-session", "-t", id]);
      }, 20000);

      it("refuses another session of the same name, and writes nothing to it", async () => {
        let other = "";
        const { opened, reads } = await changing((id, name) => {
          run(["kill-session", "-t", id]);
          other = start(name);
        });
        expect(opened).not.toBe("opened");
        expect(reads).toBe(1);
        expect(panes(other).map(([, stamp]) => stamp ?? "")).toEqual([""]);
        run(["kill-session", "-t", other]);
      }, 20000);
    },
  );

  // A new server starts its ids again, so there the
  // same ids and names stand for another session.
  it("refuses another server with the same ids and names", async () => {
    const socketB = join(root, "socket-b");
    const runB = (args: string[]) =>
      execFileSync(executablePath, ["-S", socketB, "-f", "/dev/null", ...args], {
        encoding: "utf8",
        env: { ...process.env, TMUX: "" },
      }).trim();
    const start = () =>
      runB([
        "new-session",
        "-d",
        "-P",
        "-F",
        "#{pid}\t#{start_time}\t#{session_id}\t#{pane_id}",
        "-s",
        "same",
        "exec sleep 300",
      ]).split("\t");
    const [pid, startTime, session, pane] = start();
    const native = createServerGenerationFencedTmuxAsyncRunner(
      { executablePath, socketSelector: { kind: "path", path: socketB } },
      { pid: pid!, startTime: startTime! },
    );
    const { liveSessionIdForNativeIdentity } = await import("./live-session-identity.ts");
    const created = runB(["display-message", "-p", "-t", session!, "#{session_created}"]);
    let again: string[] = [];
    const opener = createNativeTmuxSessionOpener({
      generation: owner.generation,
      registry: owner.workspaceRegistry,
      assertOpen() {},
      run: async (args) => {
        const command = args.at(-2) ?? "";
        if (!again.length && /^.?list-panes/u.test(command) && command.includes("window_index")) {
          runB(["kill-server"]);
          again = start();
        }
        return native(args);
      },
    });
    try {
      await expect(
        opener.openSession(liveSessionIdForNativeIdentity(pid!, session!, created)!),
      ).rejects.toThrow();
      expect(again.slice(2)).toEqual([session, pane]);
      expect(runB(["display-message", "-p", "-t", pane!, "#{@tmux_ide_pane_id}"])).toBe("");
      expect(registered()).not.toContain("same");
    } finally {
      await opener.dispose();
      spawnSync(executablePath, ["-S", socketB, "kill-server"], { stdio: "ignore" });
    }
  }, 20000);
});
