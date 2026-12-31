import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, it, vi } from "vitest";

const folder = mkdtempSync(join(tmpdir(), "upgrade-io-"));
afterAll(() => rmSync(folder, { recursive: true, force: true }));
const executable = join(folder, "tmux");
vi.mock("../lib/bundled-tmux.ts", async (original) => ({
  ...(await original<typeof import("../lib/bundled-tmux.ts")>()),
  resolveBundledTmux: () => executable,
  withBundledTmuxResources: (_: string, environment: NodeJS.ProcessEnv) => ({
    ...environment,
    OWN_RESOURCES: "with its resources",
  }),
}));
const { createUpgradeIo } = await import("./io.ts");

it("asks our own tmux for its version, with its own resources", () => {
  writeFileSync(executable, '#!/bin/sh\necho "tmux 9.9 $* $OWN_RESOURCES"\n', { mode: 0o755 });
  const io = createUpgradeIo({ target: { socketPath: "/s" }, cliEntry: "x", json: true });
  expect(io.bundled()).toEqual({ executable, version: "9.9 -V with its resources" });
});
