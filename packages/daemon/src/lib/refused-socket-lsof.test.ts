import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { socketHolder, systemRefusalProbe } from "../../../tmux-bridge/src/refused-socket.ts";

vi.mock("node:child_process", async (original) => ({
  ...(await original<typeof import("node:child_process")>()),
  execFileSync: vi.fn(),
}));

it.each([
  ["with an error", { status: 1 }, "lsof failed (exit code 1)"],
  ["too late", { code: "ETIMEDOUT" }, "lsof did not answer within 2 s"],
])("doesn't trust the list of an lsof that ends %s: a server can be missing", (_, end, unclear) => {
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
  expect(socketHolder(socket, mac)).toEqual({ unclear });
});
