import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, vi } from "vitest";

/**
 * A state folder for this test file alone, also for the commands it starts.
 * Without it they write into the person's own, and a command that finds the
 * person's daemon there talks to it. No daemon is started either.
 */
export function useOwnStateHome(): void {
  const home = mkdtempSync(join(tmpdir(), "tmux-ide-test-home-"));
  vi.stubEnv("TMUX_IDE_HOME", home);
  vi.stubEnv("TMUX_IDE_CLI_NO_AUTOSTART", "1");
  afterAll(() => {
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });
}
