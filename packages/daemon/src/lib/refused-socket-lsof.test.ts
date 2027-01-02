import { execFile, execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import {
  asyncRefusalProbe,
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
    lsof(Object.assign(new Error("lsof"), asyncEnd));
    expect(await look()).toEqual(answer);
  },
);

// With Node's own limit the list is then empty or cut off, and a second server can start.
it("doesn't trust an lsof that answered in time while this process was busy", async () => {
  const folder = mkdtempSync(join(tmpdir(), "refused-lsof-"));
  onTestFinished(() => rmSync(folder, { recursive: true, force: true }));
  const socket = join(folder, "s.sock");
  writeFileSync(socket, "");
  const real = await vi.importActual<typeof import("node:child_process")>("node:child_process");
  // The same call, but of a program that names another socket at once and the right one later.
  const list = `printf 'p1\\ncother\\nn/tmp/other\\n'; sleep 0.2; printf 'p42\\nctmux\\nn${socket}\\n'`;
  vi.mocked(execFile).mockImplementationOnce(((_: string, __: string[], ...rest: never[]) => {
    const child = real.execFile("/bin/sh", ["-c", list], ...(rest as unknown as [object]));
    // Busy from the first line until after the limit of 2 s.
    child.stdout?.once("data", () =>
      setImmediate(() => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2_500)),
    );
    return child;
  }) as never);
  const probe = { ...asyncRefusalProbe, platform: "darwin" as const };
  expect(await withoutWaiting(lookForHolder(socket, probe))).toEqual({
    unclear: "lsof did not answer within 2 s",
    late: true,
  });
}, 20_000);
