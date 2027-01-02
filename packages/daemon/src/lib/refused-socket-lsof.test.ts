import { execFile, execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import {
  asyncRefusalProbe,
  lookForDeletedHolder,
  lookForHolder,
  socketHolder,
  systemRefusalProbe,
} from "../../../tmux-bridge/src/refused-socket.ts";
import { withoutWaiting } from "../../../tmux-bridge/src/steps.ts";

vi.mock("node:child_process", async (original) => ({
  ...(await original<typeof import("node:child_process")>()),
  execFile: vi.fn(),
  execFileSync: vi.fn(),
}));

it.each([
  ["with an error", { status: 1 }, { code: 1, killed: false }, "lsof failed (exit code 1)"],
  [
    "too late",
    { code: "ETIMEDOUT" },
    { code: null, stopped: "limit" },
    "lsof did not answer within 2 s",
    true,
  ],
])(
  "doesn't trust the list of an lsof that ends %s",
  async (_, end, asyncEnd, unclear, late?: boolean) => {
    const answer = { unclear, ...(late && { late }) };
    const folder = mkdtempSync(join(tmpdir(), "refused-lsof-"));
    onTestFinished(() => rmSync(folder, { recursive: true, force: true }));
    const socket = join(folder, "s.sock");
    writeFileSync(socket, "");
    const mac = { ...systemRefusalProbe, platform: "darwin" as const };
    const others = "p1\ncother\nn/tmp/other\n";
    vi.mocked(execFileSync).mockReturnValueOnce(others);
    expect(socketHolder(socket, mac)).toBe("nobody");
    // One network disk that hangs holds it up without -b.
    expect(vi.mocked(execFileSync).mock.lastCall![1]).toContain("-b");
    vi.mocked(execFileSync).mockImplementationOnce(() => {
      throw Object.assign(new Error("lsof"), { stdout: others, ...end });
    });
    expect(socketHolder(socket, mac)).toEqual(answer);

    // The daemon's own way to ask.
    const look = () =>
      withoutWaiting(lookForHolder(socket, { ...asyncRefusalProbe, platform: "darwin" }));
    // As the real one, it answers after it has given the process.
    const lsof = (error: object | null) =>
      vi.mocked(execFile).mockImplementationOnce(((...given: unknown[]) => {
        queueMicrotask(() => (given.at(-1) as (...answer: unknown[]) => void)(error, others));
        return {};
      }) as never);
    lsof(null);
    expect(await look()).toBe("nobody");
    for (let asked = 0; asked < (late ? 2 : 1); asked += 1)
      lsof(Object.assign(new Error("lsof"), asyncEnd));
    expect(await look()).toEqual(answer);
  },
);

/** A socket's file, and the list of an lsof that names another one at once and this one later. */
function heldSocket() {
  const folder = mkdtempSync(join(tmpdir(), "refused-lsof-"));
  onTestFinished(() => rmSync(folder, { recursive: true, force: true }));
  const socket = join(folder, "s.sock");
  writeFileSync(socket, "");
  const list = `printf 'p1\\ncother\\nn/tmp/other\\n'; sleep 0.2; printf 'p42\\nctmux\\nn${socket}\\n'`;
  return { socket, list };
}
/** The next lsof is this script, run as lsof would be. `busy` is for how long this process then is. */
async function nextLsof(script: string, busy = 0) {
  const real = await vi.importActual<typeof import("node:child_process")>("node:child_process");
  vi.mocked(execFile).mockImplementationOnce(((_: string, __: string[], ...rest: never[]) => {
    const child = real.execFile("/bin/sh", ["-c", script], ...(rest as unknown as [object]));
    if (busy)
      child.stdout?.once("data", () =>
        setImmediate(() => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, busy)),
      );
    return child;
  }) as never);
}
const look = (socket: string) =>
  withoutWaiting(lookForHolder(socket, { ...asyncRefusalProbe, platform: "darwin" }));
const LATE = { unclear: "lsof did not answer within 2 s", late: true };

// With Node's own limit the list is then empty or cut off, and a second server can start.
it("asks once more when lsof answered in time but this process was busy", async () => {
  const { socket, list } = heldSocket();
  await nextLsof(list, 2_500);
  await nextLsof(list);
  expect(await look(socket)).toEqual({ pid: 42, program: "tmux" });
  await nextLsof(list, 2_500);
  await nextLsof(list, 1_000);
  expect(await look(socket)).toEqual(LATE);
}, 20_000);

// Nobody knows what the first one would have said, so no second server may start.
it.each([
  ["fails", "exit 1"],
  ["fails with a list", "echo p1; echo cother; echo n/tmp/other; exit 1"],
  ["is killed", "kill -KILL $$"],
])(
  "stays late when the second lsof %s",
  async (_, second) => {
    const { socket } = heldSocket();
    await nextLsof("sleep 30");
    await nextLsof(second);
    expect(await look(socket)).toEqual(LATE);
    rmSync(socket);
    await nextLsof("sleep 30");
    await nextLsof(second);
    const probe = { ...asyncRefusalProbe, platform: "darwin" as const };
    expect(await withoutWaiting(lookForDeletedHolder(socket, probe, true))).toEqual(LATE);
  },
  20_000,
);

it("waits hardly longer for an lsof that never answers, and asks no third time", async () => {
  const { socket } = heldSocket();
  vi.mocked(execFile).mockClear();
  await nextLsof("sleep 30");
  await nextLsof("sleep 30");
  const asked = performance.now();
  expect(await look(socket)).toEqual(LATE);
  expect(performance.now() - asked).toBeLessThan(3_500);
  expect(execFile).toHaveBeenCalledTimes(2);
  // One network disk that hangs holds it up without -b.
  for (const [, args] of vi.mocked(execFile).mock.calls) expect(args).toContain("-b");
}, 20_000);
