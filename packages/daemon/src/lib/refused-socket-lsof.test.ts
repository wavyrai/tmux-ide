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
    const lsof = (error: object | null) =>
      vi
        .mocked(execFile)
        .mockImplementationOnce(((...given: unknown[]) =>
          (given.at(-1) as (...answer: unknown[]) => void)(error, others)) as never);
    lsof(null);
    expect(await look()).toBe("nobody");
    lsof(Object.assign(new Error("lsof"), asyncEnd));
    expect(await look()).toEqual(answer);
  },
);
