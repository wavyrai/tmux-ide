import { spawn } from "node:child_process";
import { describe, expect, it, vi } from "vitest";
import {
  createTmuxServerProcesses,
  linuxStartTicks,
  readProcessStartMark,
} from "./tmux-server-process.ts";

const server = { pid: "41", startTime: "100" };
function rig() {
  const state = { mark: "started 1" as string | null, now: 0 };
  const readMark = vi.fn(async (_pid: string) => state.mark);
  const processes = createTmuxServerProcesses({ readMark, now: () => state.now });
  return { state, readMark, processes };
}

describe("is a process number still that tmux server? (#1124)", () => {
  it("says yes while the start mark is the same, and no once it differs", async () => {
    const r = rig();
    r.processes.remember(server);
    expect(await r.processes.isOther(server)).toBe(false);
    r.state.mark = "started 2";
    r.state.now += 2_000;
    expect(await r.processes.isOther(server)).toBe(true);
  });

  it("decides nothing about a server it never saw", async () => {
    const r = rig();
    expect(await r.processes.isOther(server)).toBeNull();
    r.processes.remember({ ...server, startTime: "99" });
    expect(await r.processes.isOther(server)).toBeNull();
    expect(r.readMark).toHaveBeenCalledTimes(1);
  });

  it.each(["at first", "later"])("decides nothing when the mark can't be read %s", async (when) => {
    const r = rig();
    if (when === "at first") r.state.mark = null;
    r.processes.remember(server);
    expect(await r.processes.isOther(server)).toBe(when === "at first" ? null : false);
    r.state.mark = when === "at first" ? "started 2" : null;
    r.state.now += 2_000;
    expect(await r.processes.isOther(server)).toBeNull();
  });

  it("reads a mark that failed again when the server answers, and never at a look", async () => {
    const r = rig();
    r.state.mark = null;
    r.processes.remember(server);
    expect(await r.processes.isOther(server)).toBeNull();
    const look = (mark: string) => {
      r.state.mark = mark;
      r.state.now += 2_000;
      return r.processes.isOther(server);
    };
    // Whoever has the number now, it is not known to be the server.
    for (let looks = 0; looks < 3; looks += 1) expect(await look("started 2")).toBeNull();
    expect(r.readMark).toHaveBeenCalledTimes(1);
    r.state.mark = "started 1";
    r.processes.remember(server);
    r.processes.remember(server);
    expect(r.readMark).toHaveBeenCalledTimes(2);
    expect(await look("started 1")).toBe(false);
    expect(await look("started 2")).toBe(true);
  });

  it("takes a failing read for no answer", async () => {
    const processes = createTmuxServerProcesses({
      readMark: async () => {
        throw new Error("no ps");
      },
    });
    processes.remember(server);
    expect(await processes.isOther(server)).toBeNull();
  });

  it("reads the mark once for a server, and once for failures that come together", async () => {
    const r = rig();
    for (let round = 0; round < 5; round += 1) r.processes.remember(server);
    expect(r.readMark).toHaveBeenCalledTimes(1);
    await Promise.all([r.processes.isOther(server), r.processes.isOther(server)]);
    r.state.now += 1_900;
    await r.processes.isOther(server);
    expect(r.readMark).toHaveBeenCalledTimes(2);
    r.state.now += 100;
    await r.processes.isOther(server);
    expect(r.readMark).toHaveBeenCalledTimes(3);
  });

  it("keeps a bounded number of servers, those seen last", async () => {
    const r = rig();
    const nth = (n: number) => ({ pid: String(n), startTime: "1" });
    for (let n = 1; n <= 64; n += 1) r.processes.remember(nth(n));
    r.processes.remember(nth(1));
    r.processes.remember(nth(65));
    expect(await r.processes.isOther(nth(1))).toBe(false);
    expect(await r.processes.isOther(nth(2))).toBeNull();
  });

  it("finds the start ticks after any process name", () => {
    const rest = Array.from({ length: 30 }, (_, index) => String(index + 4)).join(" ");
    expect(linuxStartTicks(`41 (tmux: server) S ${rest}`)).toBe("22");
    expect(linuxStartTicks(`41 (a) b (c d) S ${rest}`)).toBe("22");
    expect(linuxStartTicks("41 (tmux) S 1 2")).toBeNull();
    expect(linuxStartTicks("")).toBeNull();
  });

  it("reads real processes, in any time zone, and nothing for one that is gone", async () => {
    const own = await readProcessStartMark(String(process.pid));
    expect(own).toBeTruthy();
    const zone = process.env.TZ;
    process.env.TZ = "America/New_York";
    try {
      expect(await readProcessStartMark(String(process.pid))).toBe(own);
    } finally {
      if (zone === undefined) delete process.env.TZ;
      else process.env.TZ = zone;
    }
    const child = spawn("/bin/sleep", ["0"]);
    await new Promise((resolve) => child.once("exit", resolve));
    expect(await readProcessStartMark(String(child.pid))).toBeNull();
    for (const pid of ["0", "-1", "abc", "1; id"])
      expect(await readProcessStartMark(pid)).toBeNull();
  });
});
