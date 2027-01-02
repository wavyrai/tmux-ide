import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ArchiveEntry } from "./archive-record.ts";
import {
  ARCHIVED_OPTION,
  createPaneArchive,
  settledArchive,
  type PaneMarks,
} from "./pane-archive.ts";
import { createPaneTmux } from "./pane-tmux.ts";
import { createPinnedWorkspaceTmuxAsyncRunner } from "./workspace-pane-creation.ts";

/** Archive and restore of running terminals, on a private tmux (#1080). */

const executable = spawnSync("which", ["tmux"], { encoding: "utf8" }).stdout.trim();
const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

/** Draws one line over the whole terminal, again whenever its size changes. */
const FULL_SCREEN = [
  ...["sh", "-c"],
  `printf '\\033[?1049h'; draw() { printf '\\033[H\\033[2Jsize %s' "$(stty size)"; }; ` +
    `trap draw WINCH; draw; while :; do sleep 0.05; done`,
];

describe.skipIf(!executable).sequential("archiving panes, live tmux", () => {
  vi.setConfig({ testTimeout: 40_000 });

  function rig(timeoutMs = 5_000) {
    const dir = realpathSync(mkdtempSync("/tmp/zz-arch-"));
    const socket = join(dir, "t");
    const tmux = (...args: string[]) => {
      const result = spawnSync(executable, ["-S", socket, "-f", "/dev/null", ...args], {
        encoding: "utf8",
        timeout: 5_000,
      });
      if (result.status !== 0) throw new Error(result.stderr || `tmux ${args[0]} failed`);
      return result.stdout.replace(/\n$/u, "");
    };
    cleanups.push(() => {
      spawnSync(executable, ["-S", socket, "kill-server"], { stdio: "ignore", timeout: 5_000 });
      rmSync(dir, { recursive: true, force: true });
    });
    const [pid, startTime, first] = tmux(
      ...["new-session", "-d", "-s", "work", "-x", "200", "-y", "60"],
      ...["-P", "-F", "#{pid}\t#{start_time}\t#{pane_id}", "cat"],
    ).split("\t") as [string, string, string];
    const thaw = () => process.kill(Number(pid), "SIGCONT");
    cleanups.push(thaw);

    const panes: Record<string, string> = {};
    const named = (name: string, runtimeId: string) => {
      panes[name] = runtimeId;
      tmux("set-option", "-p", "-t", runtimeId, "@tmux_ide_pane_id", `pane.${name}`);
    };
    const show = (pane: string, format: string) =>
      tmux("display-message", "-p", "-t", panes[pane] ?? pane, format);
    const split = (name: string, from: string, options: string[], command = ["cat"]) =>
      named(
        name,
        tmux(
          ...["split-window", "-d", "-t", panes[from]!, ...options],
          ...["-P", "-F", "#{pane_id}", ...command],
        ),
      );
    named("a", first);
    const home = show("a", "#{window_id}");
    tmux("set-option", "-w", "-t", home, "@tmux_ide_window_id", "window.home");
    /** `a` over `d` on the left, `b` over `c` on the right. */
    const four = () => {
      split("b", "a", ["-h", "-l", "40%"]);
      split("c", "b", ["-v", "-l", "30%"]);
      split("d", "a", ["-v", "-l", "25%"]);
    };

    const pinned = createPinnedWorkspaceTmuxAsyncRunner(
      { executablePath: executable, socketSelector: { kind: "path", path: socket } },
      { timeoutMs },
    );
    const sent: string[] = [];
    let beforeChange: () => void = () => undefined;
    const archive = createPaneArchive(
      createPaneTmux({
        run: (args, signal, options) => {
          const command = args[5] ?? "";
          if (command.includes(`set-option`)) {
            sent.push(command);
            const run = beforeChange;
            beforeChange = () => undefined;
            run();
          }
          return pinned(args, signal, options);
        },
        server: { pid, startTime },
      }),
    );
    const server = { socketPath: socket, pid: Number(pid), startTime: Number(startTime) };
    /** The records, as the daemon will keep them. */
    const entries: ArchiveEntry[] = [];
    const find = async (name: string, sessionName = "work") => {
      const found = await archive.find({ sessionName, paneId: `pane.${name}` }, entries);
      if ("outcome" in found) throw new Error(`refused: ${found.reason}`, { cause: found.cause });
      return found;
    };
    const put = async (name: string, sessionName = "work") => {
      const pane = await find(name, sessionName);
      const entry = {
        ...{ id: randomUUID(), state: "archived", archivedAt: entries.length },
        ...{ paneId: pane.paneId, place: pane.place, server },
      } as ArchiveEntry;
      entries.push(entry);
      return { entry, result: await archive.archive(pane, entry.id) };
    };
    const away = async (name: string, sessionName = "work") => {
      const { entry, result } = await put(name, sessionName);
      expect(result, name).toEqual({ outcome: "done" });
      expect(show(name, `#{${ARCHIVED_OPTION}}`)).toBe(entry.id);
      return entry;
    };
    const back = async (entry: ArchiveEntry, sessionName = "work") => {
      const result = await archive.restore(entry, sessionName);
      if (result.outcome === "done") entries.splice(entries.indexOf(entry), 1);
      return result;
    };
    /** tmux 3.8 also writes in a layout which panes were active, and in what order. */
    const withoutFocus = (list: string) => list.replace(/"[al]":\w+,/gu, "");
    /** Everything that a restore is to bring back. Without the numbers of panes in the layout. */
    const state = (window = home) =>
      withoutFocus(
        tmux(
          ...["list-panes", "-t", window, "-F"],
          `#{@tmux_ide_pane_id} #{pane_pid} #{pane_width}x#{pane_height}+#{pane_left}+#{pane_top} #{window_layout} #{window_zoomed_flag} #{${ARCHIVED_OPTION}}`,
        ),
      );
    const all = () =>
      withoutFocus(
        tmux(
          ...["list-panes", "-a", "-F"],
          `#{session_name} #{window_id} #{window_layout} #{pane_id} #{pane_pid} #{@tmux_ide_pane_id} #{${ARCHIVED_OPTION}}`,
        ),
      );
    const names = (window = home) =>
      tmux("list-panes", "-t", window, "-F", "#{@tmux_ide_pane_id}")
        .replaceAll("pane.", "")
        .split("\n")
        .join("");
    /** The list that settles an unknown outcome. */
    const listed = (): PaneMarks => ({
      ...{ server, complete: true },
      panes: tmux("list-panes", "-a", "-F", `#{@tmux_ide_pane_id}\t#{${ARCHIVED_OPTION}}`)
        .split("\n")
        .map((line) => line.split("\t"))
        .map(([paneId, mark]) => ({ paneId: paneId!, mark: mark! })),
    });
    return {
      ...{
        tmux,
        socket,
        panes,
        home,
        named,
        split,
        four,
        show,
        archive,
        entries,
        find,
        put,
        away,
        back,
      },
      ...{ state, all, names, listed, sent, thaw },
      freeze: () => process.kill(Number(pid), "SIGSTOP"),
      justBefore: (run: () => void) => (beforeChange = run),
    };
  }

  it("brings back each pane of a nested split exactly", async () => {
    const r = rig();
    r.four();
    const before = r.state();
    for (const name of ["a", "b", "c", "d"]) {
      const entry = await r.away(name);
      expect(r.names()).toBe("adbc".replace(name, ""));
      expect(r.show(name, "#{session_name} #{window_panes}")).toBe("work 1");
      expect(await r.back(entry)).toEqual({ outcome: "done" });
      expect(r.state(), name).toBe(before);
    }
    // Each was one request.
    expect(r.sent).toHaveLength(8);
  });

  it("brings back two and three archived panes in any order", async () => {
    const r = rig();
    r.four();
    const before = r.state();
    for (const [away, back] of [
      ["bd", "bd"],
      ["bd", "db"],
      ["abc", "abc"],
      ["abc", "bca"],
      ["cad", "dca"],
      ["bcad", "bcad"],
      ["bcad", "dacb"],
      ["abcd", "cabd"],
    ] as const) {
      const entries = new Map<string, ArchiveEntry>();
      for (const name of away) entries.set(name, await r.away(name));
      for (const name of back)
        expect(await r.back(entries.get(name)!)).toEqual({ outcome: "done" });
      expect(r.state(), `${away} ${back}`).toBe(before);
    }
  });

  it("keeps the last archived pane of a window out of sight when another comes back", async () => {
    const r = rig();
    r.split("b", "a", ["-h"]);
    const before = r.state();
    const a = await r.away("a");
    const b = await r.away("b");
    expect(await r.back(a)).toEqual({ outcome: "done" });
    expect(r.names()).toBe("a");
    expect(r.show("b", `#{window_panes} #{${ARCHIVED_OPTION}}`)).toBe(`1 ${b.id}`);
    expect(await r.back(b)).toEqual({ outcome: "done" });
    expect(r.state()).toBe(before);
  });

  it("archives two at the same time", async () => {
    const r = rig();
    r.four();
    const before = r.state();
    // Both were read before either moved: the second one is refused, and is read again.
    const [first, second] = [await r.find("a"), await r.find("c")];
    const results = await Promise.all([
      r.archive.archive(first, randomUUID()),
      r.archive.archive(second, randomUUID()),
    ]);
    expect(results.map((result) => result.outcome).sort()).toEqual(["done", "refused"]);
    expect(results.find((result) => result.outcome === "refused")).toMatchObject({
      reason: "state-changed",
    });
    const [done, other] = results[0]!.outcome === "done" ? ["a", "c"] : ["c", "a"];
    const pane = done === "a" ? first : second;
    const entry = {
      ...{ id: r.show(done!, `#{${ARCHIVED_OPTION}}`), state: "archived", archivedAt: 0 },
      ...{ paneId: pane.paneId, place: pane.place },
    } as ArchiveEntry;
    r.entries.push(entry);
    const again = await r.away(other!);
    // And both come back at the same time.
    const restored = await Promise.all([r.back(entry), r.back(again)]);
    for (const [index, archived] of [entry, again].entries())
      if (restored[index]!.outcome === "refused") await r.back(archived);
    expect(r.state()).toBe(before);
  });

  it("keeps the zoom of a neighbour, and of the pane itself", async () => {
    const r = rig();
    r.four();
    const plain = r.state();
    r.tmux("resize-pane", "-Z", "-t", r.panes.a!);
    const before = r.state();
    const c = await r.away("c");
    expect(r.show("a", "#{window_zoomed_flag} #{pane_active}")).toBe("1 1");
    expect(await r.back(c)).toEqual({ outcome: "done" });
    expect(r.state()).toBe(before);
    expect(r.show("a", "#{pane_active}")).toBe("1");

    const a = await r.away("a");
    expect(r.show(r.home, "#{window_zoomed_flag}")).toBe("0");
    expect(await r.back(a)).toEqual({ outcome: "done" });
    expect(r.state()).toBe(before);
    expect(r.show("a", "#{pane_active}")).toBe("1");
    r.tmux("resize-pane", "-Z", "-t", r.panes.a!);
    expect(r.state()).toBe(plain);
  });

  it("puts a pane beside an old neighbour when others are gone or new", async () => {
    const r = rig();
    r.four();
    const c = await r.away("c");
    const pid = r.show("c", "#{pane_pid}");
    r.tmux("kill-pane", "-t", r.panes.b!);
    r.split("e", "d", ["-v"]);
    expect(await r.back(c)).toEqual({ outcome: "done" });
    expect(r.names()).toBe("adce");
    expect(r.show("c", `#{pane_pid}#{${ARCHIVED_OPTION}}`)).toBe(pid);
    // Its only old neighbour comes after it.
    const a = await r.away("a");
    r.tmux("kill-pane", "-t", r.panes.c!);
    expect(await r.back(a)).toEqual({ outcome: "done" });
    expect(r.names()).toBe("ade");
    r.split("c", "d", ["-h"]);
    const again = await r.away("c");
    for (const name of ["a", "d"]) r.tmux("kill-pane", "-t", r.panes[name]!);
    expect(await r.back(again)).toEqual({ outcome: "done" });
    expect(r.names()).toBe("ce");
    const last = await r.away("c");
    // None of the old ones: still the same window.
    r.split("g", "e", []);
    r.tmux("kill-pane", "-t", r.panes.e!);
    expect(await r.back(last)).toEqual({ outcome: "done" });
    expect(r.names()).toBe("gc");
  });

  it("leaves a pane in its own window when the old one is gone", async () => {
    const r = rig();
    r.four();
    const c = await r.away("c");
    const own = r.show("c", "#{window_id} #{pane_pid}");
    r.tmux("kill-window", "-t", r.home);
    expect(r.show("c", "#{session_name}")).toBe("work");
    expect(await r.back(c)).toEqual({ outcome: "done" });
    expect(r.show("c", `#{window_id} #{pane_pid}#{${ARCHIVED_OPTION}}`)).toBe(own);
  });

  it("moves nothing for a pane alone in its window or session", async () => {
    const r = rig();
    const alone = r.all();
    const a = await r.away("a");
    expect(a.place).toBeNull();
    expect(r.all()).toBe(`${alone}${a.id}`);
    expect(await r.back(a)).toEqual({ outcome: "done" });
    expect(r.all()).toBe(alone);

    r.named("w", r.tmux("new-window", "-d", "-t", "=work:", "-P", "-F", "#{pane_id}", "cat"));
    const two = r.all();
    const w = await r.away("w");
    expect(r.all()).toBe(`${two}${w.id}`);
    expect(await r.back(w)).toEqual({ outcome: "done" });
    expect(r.all()).toBe(two);
  });

  it.each(["another session", "a session group", "the same session twice"])(
    "works in a window linked to %s",
    async (where) => {
      const r = rig();
      r.four();
      if (where === "another session") {
        r.tmux("new-session", "-d", "-s", "other", "cat");
        r.tmux("link-window", "-d", "-s", r.home, "-t", "=other:");
      } else if (where === "a session group") {
        r.tmux("new-session", "-d", "-s", "other", "-t", "=work");
      } else r.tmux("link-window", "-d", "-s", r.home, "-t", "=work:");
      const before = r.state();
      const everywhere = r.all();
      const b = await r.away("b");
      expect(r.names()).toBe("adc");
      expect(r.all()).toMatch(new RegExp(`^work @\\d+ \\S+ ${r.panes.b} `, "mu"));
      expect(await r.back(b)).toEqual({ outcome: "done" });
      expect(r.state()).toBe(before);
      expect(r.all()).toBe(everywhere);
    },
  );

  it("does nothing when the window changed on the way", async () => {
    for (const change of [
      (r: ReturnType<typeof rig>) => r.split("x", "a", []),
      (r: ReturnType<typeof rig>) => r.tmux("swap-pane", "-d", "-s", r.panes.a!, "-t", r.panes.b!),
      (r: ReturnType<typeof rig>) => r.tmux("resize-pane", "-x", "20", "-t", r.panes.a!),
      (r: ReturnType<typeof rig>) => r.tmux("resize-pane", "-Z", "-t", r.panes.a!),
      (r: ReturnType<typeof rig>) => r.tmux("kill-pane", "-t", r.panes.d!),
    ]) {
      const r = rig();
      r.four();
      let changed = "";
      const changeIt = () => {
        change(r);
        changed = r.all();
      };
      r.justBefore(changeIt);
      const { result } = await r.put("c");
      expect(result).toMatchObject({ outcome: "refused", reason: "state-changed" });
      expect(r.all()).toBe(changed);
      r.entries.pop();

      const s = rig();
      s.four();
      const c = await s.away("c");
      s.justBefore(() => {
        change(s);
        changed = s.all();
      });
      expect(await s.back(c)).toMatchObject({ outcome: "refused", reason: "state-changed" });
      expect(s.all()).toBe(changed);
    }
  });

  it("does nothing when the pane or its neighbour went elsewhere on the way", async () => {
    const expectRefused = async (r: ReturnType<typeof rig>, change: () => void, act: Act) => {
      let changed = "";
      r.justBefore(() => {
        change();
        changed = r.all();
      });
      expect(await act()).toMatchObject({ outcome: "refused" });
      expect(r.all()).toBe(changed);
    };
    type Act = () => Promise<{ readonly outcome: string }>;
    const archive = (r: ReturnType<typeof rig>) => async () => (await r.put("a")).result;

    const marked = rig();
    await expectRefused(
      marked,
      () => marked.tmux("set-option", "-p", "-t", marked.panes.a!, ARCHIVED_OPTION, "other"),
      archive(marked),
    );

    // Another session has the name now.
    const renamed = rig();
    renamed.tmux("new-session", "-d", "-s", "other", "-x", "200", "-y", "60", "cat");
    renamed.tmux("link-window", "-d", "-s", renamed.home, "-t", "=other:");
    await expectRefused(
      renamed,
      () => {
        renamed.tmux("rename-session", "-t", "=work", "old");
        renamed.tmux("rename-session", "-t", "=other", "work");
      },
      archive(renamed),
    );

    // The only neighbour is in another window, which looks the same.
    const moved = rig();
    moved.split("b", "a", []);
    const b = await moved.away("b");
    const other = moved.tmux("new-window", "-d", "-t", "=work:", "-P", "-F", "#{pane_id}", "cat");
    await expectRefused(
      moved,
      () => moved.tmux("swap-pane", "-d", "-s", moved.panes.a!, "-t", other),
      () => moved.back(b),
    );
  });

  it("never touches another pane that has the number now", async () => {
    const r = rig();
    r.four();
    const pane = await r.find("c");
    const c = await r.away("c");
    // As on a later server: the same number, with another program and another id of ours.
    r.tmux("set-option", "-p", "-t", r.panes.c!, "@tmux_ide_pane_id", "pane.other");
    const before = r.all();
    expect(await r.back(c)).toMatchObject({ outcome: "refused", reason: "pane-missing" });
    expect(await r.archive.archive(pane, randomUUID())).toMatchObject({ outcome: "refused" });
    expect(r.all()).toBe(before);
    // Found as `pane.c`, and another one by the time tmux gets the command.
    r.tmux("set-option", "-p", "-t", r.panes.c!, "@tmux_ide_pane_id", "pane.c");
    r.justBefore(() =>
      r.tmux("set-option", "-p", "-t", r.panes.c!, "@tmux_ide_pane_id", "pane.other"),
    );
    expect(await r.back(c)).toMatchObject({ outcome: "refused", reason: "state-changed" });
    expect(r.all()).toBe(before);
    // Archived again meanwhile, under another record.
    r.tmux("set-option", "-p", "-t", r.panes.c!, "@tmux_ide_pane_id", "pane.c");
    r.tmux("set-option", "-p", "-t", r.panes.c!, ARCHIVED_OPTION, randomUUID());
    expect(await r.back(c)).toMatchObject({ outcome: "refused", reason: "not-archived" });
  });

  it("doesn't know the outcome on a frozen tmux, and asks it only once", async () => {
    const r = rig(1_000);
    r.four();
    const before = r.state();
    r.justBefore(r.freeze);
    const { entry, result } = await r.put("b");
    expect(result).toMatchObject({ outcome: "unknown" });
    expect(r.sent).toHaveLength(1);
    // A question alone changes nothing, so that outcome is certain.
    expect(await r.archive.restore(entry, "work")).toMatchObject({
      outcome: "refused",
      reason: "unreadable",
    });
    r.thaw();
    const archived = settledArchive(entry, r.listed());
    expect(["archived", "not-archived"]).toContain(archived);
    if (archived === "not-archived") {
      expect(r.state()).toBe(before);
      r.entries.pop();
    }
    const again = archived === "archived" ? entry : await r.away("b");

    r.sent.length = 0;
    r.justBefore(r.freeze);
    expect(await r.back(again)).toMatchObject({ outcome: "unknown" });
    expect(r.sent).toHaveLength(1);
    r.thaw();
    if (settledArchive(again, r.listed()) === "archived")
      expect(await r.back(again)).toEqual({ outcome: "done" });
    expect(r.state()).toBe(before);
  });

  it("knows the outcome when a hook of the user fails after it", async () => {
    const r = rig();
    r.four();
    const before = r.state();
    r.tmux("set-hook", "-g", "after-set-option[90]", "select-pane -t no-such-pane");
    const { entry, result } = await r.put("b");
    expect(result).toEqual({ outcome: "done" });
    expect(await r.back(entry)).toEqual({ outcome: "done" });
    expect(r.state()).toBe(before);
  });

  it("restores a pane in its own window when there is no room in the old one", async () => {
    const r = rig();
    r.split("b", "a", ["-h"]);
    const b = await r.away("b");
    r.tmux("resize-window", "-t", r.home, "-x", "2", "-y", "2");
    expect(await r.back(b)).toEqual({ outcome: "done" });
    expect(r.names()).toBe("a");
    expect(r.show("b", `<#{${ARCHIVED_OPTION}}> #{session_name}`)).toBe("<> work");
  });

  it("gives a full-screen program its new size each time", async () => {
    const r = rig();
    r.split("f", "a", ["-h", "-l", "50"], FULL_SCREEN);
    const size = () => r.show("f", "size #{pane_height} #{pane_width}");
    const drawn = () =>
      vi.waitFor(
        () => expect(r.tmux("capture-pane", "-p", "-t", r.panes.f!).trim()).toBe(size()),
        5_000,
      );
    await drawn();
    const before = r.state();
    expect(size()).toBe("size 60 50");
    const f = await r.away("f");
    expect(size()).toBe("size 60 200");
    await drawn();
    expect(await r.back(f)).toEqual({ outcome: "done" });
    expect(r.state()).toBe(before);
    await drawn();
  });

  it("keeps the size that the window has by now", async () => {
    const r = rig();
    r.four();
    const c = await r.away("c");
    const client = spawn(executable, ["-S", r.socket, "-C", "attach-session", "-t", "=work:"], {
      stdio: ["pipe", "ignore", "ignore"],
    });
    const ended = new Promise((resolve) => client.once("exit", resolve));
    cleanups.push(() => client.kill("SIGKILL"));
    client.stdin.write("refresh-client -C 150x45\n");
    const size = () => r.show(r.home, "#{window_width}x#{window_height}");
    await vi.waitFor(() => expect(size()).toBe("150x45"), 5_000);
    expect(await r.back(c)).toEqual({ outcome: "done" });
    expect(size()).toBe("150x45");
    expect(r.names()).toBe("adbc");
    client.stdin.end();
    await ended;
  });

  const canFloat = spawnSync(executable, ["list-commands", "new-pane"]).status === 0;
  const float = (r: ReturnType<typeof rig>, name: string) =>
    r.named(name, r.tmux("new-pane", "-d", "-t", r.panes.a!, "-P", "-F", "#{pane_id}", "cat"));

  it.skipIf(!canFloat)("refuses a floating pane, also while another is zoomed", async () => {
    const r = rig();
    r.split("b", "a", ["-v"]);
    float(r, "f");
    const before = r.all();
    const find = (name: string) =>
      r.archive.find({ sessionName: "work", paneId: `pane.${name}` }, []);
    expect(await find("f")).toEqual({ outcome: "refused", reason: "pane-floating" });
    r.tmux("resize-pane", "-Z", "-t", r.panes.b!);
    // tmux 3.8 still says which one floats.
    expect(["pane-floating", "zoomed-with-floating"]).toContain(
      ((await find("f")) as { reason?: string }).reason,
    );
    r.tmux("resize-pane", "-Z", "-t", r.panes.b!);
    expect(r.all()).toBe(before);
  });

  it.skipIf(!canFloat)("brings a pane back beside its neighbour under a floating one", async () => {
    const r = rig();
    r.split("b", "a", ["-v", "-l", "18"]);
    float(r, "f");
    const floating = () => r.show("f", "#{pane_floating_flag} #{pane_width}x#{pane_height}");
    const before = floating();
    for (const name of ["a", "b"]) {
      expect(await r.back(await r.away(name))).toEqual({ outcome: "done" });
      expect(r.names()).toBe("abf");
      expect(floating()).toBe(before);
      expect(r.show(name, `<#{${ARCHIVED_OPTION}}>`)).toBe("<>");
    }
    // tmux 3.7 can't read its own layout with a floating pane: a known limit.
    if (r.show(r.home, "#{window_layout}").startsWith("{"))
      expect(r.show("b", "#{pane_height}")).toBe("18");

    // Alone with the floating one it stays.
    r.tmux("kill-pane", "-t", r.panes.b!);
    const all = r.all();
    const a = await r.away("a");
    expect(r.names()).toBe("af");
    expect(await r.back(a)).toEqual({ outcome: "done" });
    expect(r.all()).toBe(all);
  });

  it("ends no other session that only has the window of the archived pane", async () => {
    const r = rig();
    r.four();
    const c = await r.away("c");
    const own = r.show("c", "#{window_id}");
    r.tmux("new-session", "-d", "-s", "other", "cat");
    r.tmux("link-window", "-d", "-s", own, "-t", "=other:");
    r.tmux("kill-pane", "-t", "=other:0");
    expect(await r.back(c)).toEqual({ outcome: "done" });
    expect(r.tmux("list-sessions", "-F", "#{session_name}")).toBe("other\nwork");
    expect(r.show("c", `#{window_id}#{${ARCHIVED_OPTION}}`)).toBe(own);
  });

  it("does nothing when its window got into another session on the way", async () => {
    const r = rig();
    r.four();
    const c = await r.away("c");
    r.tmux("new-session", "-d", "-s", "other", "cat");
    r.justBefore(() =>
      r.tmux("link-window", "-d", "-s", r.show("c", "#{window_id}"), "-t", "=other:"),
    );
    expect(await r.back(c)).toMatchObject({ outcome: "refused", reason: "state-changed" });
    expect(r.show("c", `#{${ARCHIVED_OPTION}}`)).toBe(c.id);
  });

  it("does nothing when it became the last pane of a window that is in another session", async () => {
    const r = rig();
    r.four();
    const c = await r.away("c");
    r.split("x", "c", []);
    r.tmux("new-session", "-d", "-s", "other", "cat");
    r.tmux("link-window", "-d", "-s", r.show("c", "#{window_id}"), "-t", "=other:");
    r.tmux("kill-pane", "-t", "=other:0");
    r.justBefore(() => r.tmux("kill-pane", "-t", r.panes.x!));
    expect(await r.back(c)).toMatchObject({ outcome: "refused", reason: "state-changed" });
    expect(r.tmux("list-sessions", "-F", "#{session_name}")).toBe("other\nwork");
  });

  it("keeps a zoom that began or ended meanwhile", async () => {
    const r = rig();
    r.four();
    const plain = r.state();
    const c = await r.away("c");
    r.tmux("resize-pane", "-Z", "-t", r.panes.b!);
    expect(await r.back(c)).toEqual({ outcome: "done" });
    expect(r.show("b", "#{window_zoomed_flag}#{pane_active}")).toBe("11");
    const again = await r.away("c");
    r.tmux("resize-pane", "-Z", "-t", r.panes.b!);
    expect(await r.back(again)).toEqual({ outcome: "done" });
    expect(r.state()).toBe(plain);
  });

  it("doesn't call it refused when a hook closes the pane after the mark", async () => {
    const r = rig();
    r.four();
    r.tmux("set-hook", "-g", "after-set-option[90]", `kill-pane -t ${r.panes.c}`);
    const { entry, result } = await r.put("c");
    expect(result).toMatchObject({ outcome: "unknown" });
    expect(settledArchive(entry, r.listed())).toBe("gone");
  });
});
