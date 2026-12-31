import { readdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const HERE = dirname(fileURLToPath(import.meta.url));
const SRC = resolve(HERE, "..");

/** Which folder may import which is checked in `src/architecture/backward-imports.test.ts`. */
describe("engine/adapter import direction", () => {
  it("has no protocol library left behind in the TUI adapter", () => {
    const moved = [
      "control.ts",
      "chunk-bytes.ts",
      "input-coalescer.ts",
      "layout-parse.ts",
      "session-descriptor-discovery.ts",
      "workspace-tmux-adapter.ts",
    ];
    const protocol = new Set(readdirSync(resolve(SRC, "terminal/protocol")));
    for (const file of moved) expect(protocol.has(file)).toBe(true);
    const tuiMirror = new Set(readdirSync(resolve(SRC, "tui/mirror")));
    for (const file of moved) expect(tuiMirror.has(file)).toBe(false);
  });
});
