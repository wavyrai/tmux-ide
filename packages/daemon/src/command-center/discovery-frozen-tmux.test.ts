import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { getSessionCwd } from "./discovery.ts";

const folder = mkdtempSync(join(tmpdir(), "tmux-never-"));
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(folder, { recursive: true, force: true });
});

it("gives up on a tmux that never answers, which on Linux also never refuses (#1238)", () => {
  writeFileSync(join(folder, "tmux"), "#!/bin/sh\nexec /bin/sleep 20\n", { mode: 0o755 });
  vi.stubEnv("PATH", folder);
  const began = performance.now();
  expect(getSessionCwd("work")).toBe("");
  expect(performance.now() - began).toBeLessThan(10_000);
}, 30_000);
