import {
  existsSync,
  mkdtempSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { once } from "node:events";
import { createServer, type Server } from "node:net";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTmuxSocketKeeper, RENEW_EVERY_MS, touch } from "./tmux-socket-keeper.ts";
import { socketFileMark } from "./tmux-socket-watch.ts";

const OLD = new Date("2020-01-01T00:00:00Z");
let folder = "";
let servers: Server[] = [];
beforeEach(() => (folder = mkdtempSync("/tmp/tmux-keeper-")));
afterEach(async () => {
  for (const server of servers) await new Promise((resolve) => server.close(resolve));
  servers = [];
  rmSync(folder, { recursive: true, force: true });
});

async function socketAt(name: string): Promise<string> {
  const path = join(folder, name);
  const server = createServer();
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(path, resolve));
  utimesSync(path, OLD, OLD);
  return path;
}

function rig(platform: NodeJS.Platform = "darwin") {
  const state = { time: 1_000 };
  const renew = vi.fn((_path: string, _failed: (error: Error) => void) => undefined);
  const warn = vi.fn();
  const keeper = createTmuxSocketKeeper({ platform, now: () => state.time, renew, warn });
  const renewed = () => renew.mock.calls.splice(0).map(([path]) => path);
  return { state, renew, warn, keeper, renewed };
}

describe("keeping the socket files of running servers young (#1259)", () => {
  it.skipIf(process.platform !== "darwin")(
    "renews when the file was last read, and leaves the rest as the daemon knows it",
    async () => {
      const socket = await socketAt("a.sock");
      const mark = socketFileMark(socket);
      createTmuxSocketKeeper().keep([socket]);
      await vi.waitFor(() => expect(statSync(socket).atimeMs).toBeGreaterThan(Date.now() - 60_000));
      expect(statSync(socket).mtimeMs).toBe(OLD.getTime());
      expect(socketFileMark(socket)).toBe(mark);
    },
  );

  it("renews each server at once, and again after some hours or a long sleep", async () => {
    const [a, b] = [await socketAt("a.sock"), await socketAt("b.sock")];
    const r = rig();
    r.keeper.keep([a]);
    expect(r.renewed()).toEqual([a]);
    r.state.time += 2_000;
    r.keeper.keep([a, b]);
    expect(r.renewed()).toEqual([b]);
    r.state.time += RENEW_EVERY_MS - 2_000;
    r.keeper.keep([a, b]);
    expect(r.renewed()).toEqual([a]);
    // The computer slept for days between two sweeps.
    r.state.time += 5 * 24 * 60 * 60 * 1_000;
    r.keeper.keep([a, b]);
    expect(r.renewed()).toEqual([a, b]);
    // Somebody set the clock back.
    r.state.time -= 60_000;
    r.keeper.keep([a, b]);
    expect(r.renewed()).toEqual([a, b]);
  });

  it("renews the socket that a server opened again", async () => {
    const socket = await socketAt("a.sock");
    const r = rig();
    for (const sockets of [[socket], [], [socket]]) r.keeper.keep(sockets);
    expect(r.renewed()).toEqual([socket, socket]);
  });

  it("makes no file, and leaves everything that is no socket alone", async () => {
    const [missing, file, link] = ["missing", "file", "link"].map((name) => join(folder, name));
    writeFileSync(file!, "");
    symlinkSync(await socketAt("a.sock"), link!);
    const r = rig();
    r.keeper.keep([missing!, file!, link!]);
    expect(r.renewed()).toEqual([]);
    if (process.platform === "darwin") {
      createTmuxSocketKeeper({ warn: r.warn }).keep([missing!]);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    expect(existsSync(missing!)).toBe(false);
  });

  it.skipIf(process.platform !== "darwin")(
    "makes no file for a socket that went away after it was looked at",
    async () => {
      const gone = join(folder, "gone.sock");
      const failed = vi.fn();
      await once(touch(gone, failed), "exit");
      expect(existsSync(gone)).toBe(false);
      expect(failed).not.toHaveBeenCalled();
    },
  );

  it("leaves another user's socket alone", async () => {
    const socket = await socketAt("a.sock");
    const uid = vi.spyOn(process, "getuid").mockReturnValue(4_242);
    const r = rig();
    r.keeper.keep([socket]);
    uid.mockRestore();
    expect(r.renewed()).toEqual([]);
  });

  it("says once that it failed, and goes on", async () => {
    const [a, b] = [await socketAt("a.sock"), await socketAt("b.sock")];
    const r = rig();
    r.renew.mockImplementation((_path, failed) => failed(new Error("refused")));
    r.keeper.keep([a, b]);
    r.state.time += RENEW_EVERY_MS;
    r.keeper.keep([a, b]);
    expect(r.renew).toHaveBeenCalledTimes(4);
    expect(r.warn.mock.calls).toEqual([[a, new Error("refused")]]);
  });

  it("does nothing on Linux, where a socket in use is not cleaned up", async () => {
    const r = rig("linux");
    r.keeper.keep([await socketAt("a.sock")]);
    expect(r.renewed()).toEqual([]);
  });
});
