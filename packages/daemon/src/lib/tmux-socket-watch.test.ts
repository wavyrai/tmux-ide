import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
  type FSWatcher,
  type WatchListener,
} from "node:fs";
import { createServer, type Server } from "node:net";
import { basename, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTmuxSocketWatch, socketFileMark } from "./tmux-socket-watch.ts";

/** Every watch that was opened, and whether it was closed again. */
const opened = vi.hoisted(() => [] as { closed: boolean }[]);
/** What Linux can do: say nothing of a deleted directory, and use its number again. */
const linux = vi.hoisted(() => ({ silent: false, sameNumber: false }));
vi.mock("node:fs", async (original) => {
  const real = await original<typeof import("node:fs")>();
  const watch = (...args: Parameters<typeof real.watch>): FSWatcher => {
    const [path, options, listener] = args as unknown as [string, object, WatchListener<string>];
    const watcher = real.watch(path, options, (event, file) => {
      if (!linux.silent || file !== basename(path)) listener(event, file);
    });
    const entry = { closed: false };
    watcher.on("close", () => (entry.closed = true));
    opened.push(entry);
    return watcher;
  };
  const statSync = (path: string, options: { bigint: true }) => {
    const stats = real.statSync(path, options);
    if (linux.sameNumber) stats.ino = 1n;
    return stats;
  };
  return { ...real, watch, statSync };
});

const listen = (path: string) =>
  new Promise<Server>((resolve) => {
    const server = createServer();
    server.listen(path, () => resolve(server));
  });
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("tmux socket watch (#1126)", () => {
  let root = "";
  let directory = "";
  const open: { close(): unknown }[] = [];
  beforeEach(() => {
    root = mkdtempSync("/tmp/tmux-watch-");
    opened.length = 0;
    Object.assign(linux, { silent: false, sameNumber: false });
    directory = join(root, `tmux-${process.getuid!()}`);
    mkdirSync(directory);
  });
  afterEach(() => {
    for (const item of open.splice(0)) item.close();
    rmSync(root, { recursive: true, force: true });
  });
  const watching = (paths: () => readonly string[]) => {
    const look = vi.fn();
    const watch = createTmuxSocketWatch({ paths, look });
    open.push(watch);
    watch.update();
    return { look, watch };
  };
  const looked = (look: ReturnType<typeof vi.fn>, times = 1) =>
    vi.waitFor(() => expect(look.mock.calls.length).toBeGreaterThanOrEqual(times), {
      timeout: 3_000,
      interval: 10,
    });

  it("tells a new socket file from the last one, and has nothing to say without one", async () => {
    const path = join(directory, "default");
    expect(socketFileMark(path)).toBeNull();
    writeFileSync(path, "");
    expect(socketFileMark(path)).toBeNull();
    rmSync(path);
    open.push(await listen(path));
    const first = socketFileMark(path);
    expect(first).not.toBeNull();
    expect(socketFileMark(path)).toBe(first);
    rmSync(path);
    open.push(await listen(path));
    expect(socketFileMark(path)).not.toBe(first);
  });

  it("looks when a socket comes, and again while its server starts", async () => {
    const path = join(directory, "default");
    const { look } = watching(() => [path]);
    await pause(200);
    look.mockClear();
    const started = performance.now();
    open.push(await listen(path));
    await looked(look);
    expect(performance.now() - started).toBeLessThan(700);
    await looked(look, 3);
  });

  it("does nothing for other files, nor by itself", async () => {
    const { look } = watching(() => [join(directory, "default")]);
    await pause(200);
    look.mockClear();
    writeFileSync(join(directory, "other"), "");
    await pause(800);
    expect(look).not.toHaveBeenCalled();
  });

  it("leaves a socket outside tmux's own directory to the sweep", async () => {
    const path = join(root, "chosen.sock");
    const { look } = watching(() => [path]);
    open.push(await listen(path));
    await pause(800);
    expect(look).not.toHaveBeenCalled();
  });

  it("watches a directory that comes later or is made again", async () => {
    const path = join(directory, "default");
    rmSync(directory, { recursive: true });
    const { look, watch } = watching(() => [path]);
    for (const round of [1, 2]) {
      mkdirSync(directory);
      // The sweep calls this every two seconds.
      await vi.waitFor(async () => {
        watch.update();
        // Not a late look for the directory before this one.
        expect(opened.filter(({ closed }) => !closed)).toHaveLength(1);
        rmSync(path, { force: true });
        look.mockClear();
        open.push(await listen(path));
        await pause(300);
        expect(look, `round ${round}`).toHaveBeenCalled();
      }, 5_000);
      rmSync(directory, { recursive: true });
      await pause(300);
    }
    // The watch of a directory that is gone is given back.
    watch.update();
    await vi.waitFor(() => expect(opened.every(({ closed }) => closed)).toBe(true));
    expect(opened.length).toBeGreaterThanOrEqual(2);
  });

  it.each([false, true])(
    "sees at the next sweep that a directory was made again, with the same number: %s",
    async (sameNumber) => {
      Object.assign(linux, { silent: true, sameNumber });
      const path = join(directory, "default");
      const { look, watch } = watching(() => [path]);
      watch.update();
      expect(opened).toHaveLength(1);
      // The old server keeps running, so Linux keeps its directory.
      open.push(await listen(path));
      // Linux counts birth times in steps of a few milliseconds.
      await pause(50);
      rmSync(directory, { recursive: true });
      mkdirSync(directory);
      watch.update();
      await vi.waitFor(() => expect(opened).toEqual([{ closed: true }, { closed: false }]));
      // Until the looks for the old directory are over.
      await pause(2_200);
      look.mockClear();
      open.push(await listen(path));
      await looked(look);
    },
  );

  it("is quiet once it is closed", async () => {
    const path = join(directory, "default");
    const { look, watch } = watching(() => [path]);
    await pause(200);
    open.push(await listen(path));
    watch.close();
    await vi.waitFor(() => expect(opened).toEqual([{ closed: true }]));
    look.mockClear();
    watch.update();
    writeFileSync(join(directory, "x"), "");
    await pause(800);
    expect(look).not.toHaveBeenCalled();
    // An update that comes after the close opens nothing.
    expect(opened).toHaveLength(1);
  });
});
