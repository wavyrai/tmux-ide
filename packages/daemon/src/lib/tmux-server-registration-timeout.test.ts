import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { writeSlowTmux } from "../../test-support/slow-tmux.ts";
import { createDiagnosedTmuxServerProbe } from "./tmux-server-registration.ts";

const folders: string[] = [];
afterEach(() => {
  for (const path of folders.splice(0)) rmSync(path, { recursive: true, force: true });
});

describe("a tmux that answers too late", () => {
  it("is reported as a timeout", async () => {
    const folder = mkdtempSync(join(tmpdir(), "tmux-server-probe-"));
    folders.push(folder);
    const probe = createDiagnosedTmuxServerProbe(writeSlowTmux(folder));
    expect(await probe({ kind: "name", name: "slow" })).toMatchObject({ failure: "timeout" });
  });
});
