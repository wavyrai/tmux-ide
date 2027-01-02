import { spawn } from "node:child_process";
import { once } from "node:events";
import { afterEach, expect, it, vi } from "vitest";
import { processId, sendSignal } from "../../test-support/process-signal.ts";

afterEach(() => void vi.restoreAllMocks());

it.each([0, 1, -1, -4321, 1.5, NaN, Infinity, Number(""), "", " ", "0", "tmux", null, undefined])(
  "sends nothing to %j",
  (pid) => {
    const kill = vi.spyOn(process, "kill").mockReturnValue(true);
    for (const signal of ["SIGSTOP", "SIGCONT", "SIGTERM", "SIGKILL"] as const)
      expect(() => sendSignal(pid, signal)).toThrow("Not the number of a process");
    expect(kill).not.toHaveBeenCalled();
  },
);

it("takes the number as tmux prints it", () => {
  expect(processId("4321\n")).toBe(4321);
  expect(processId(4321)).toBe(4321);
});

it("freezes, wakes and ends one process", async () => {
  const child = spawn("/bin/sh", [
    "-c",
    "trap 'echo woken' USR1; echo up; while :; do sleep 0.1; done",
  ]);
  try {
    await once(child.stdout, "data");
    sendSignal(child.pid, "SIGSTOP");
    sendSignal(child.pid, "SIGUSR1");
    const said = vi.fn();
    child.stdout.once("data", said);
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(said).not.toHaveBeenCalled();
    sendSignal(child.pid, "SIGCONT");
    await vi.waitFor(() => expect(String(said.mock.calls[0]?.[0])).toBe("woken\n"), 5_000);
  } finally {
    sendSignal(child.pid, "SIGKILL");
  }
  expect(await once(child, "exit")).toEqual([null, "SIGKILL"]);
});
