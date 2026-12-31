import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { signalSessionMonitor } from "./monitor.ts";

describe("signalSessionMonitor", () => {
  const kill = spyOn(process, "kill");
  afterEach(() => void kill.mockReset());

  it("ends the group, or else the process", () => {
    kill.mockImplementation((pid) => {
      if (pid < 0) throw new Error("no such group");
      return true;
    });
    signalSessionMonitor("4321\n");
    expect(kill.mock.calls).toEqual([
      [-4321, "SIGTERM"],
      [4321, "SIGTERM"],
    ]);
  });

  it.each(["", "0", "1", "-5", "12x", "1.5"])("signals nobody for %j", (pid) => {
    kill.mockImplementation(() => true);
    signalSessionMonitor(pid);
    expect(kill).not.toHaveBeenCalled();
  });
});
