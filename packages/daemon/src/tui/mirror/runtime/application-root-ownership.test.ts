import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { OPENTUI_PRODUCTION_ROOT_SOURCES } from "../../../../test-support/opentui-production-root-manifest.ts";

const repoRoot = fileURLToPath(new URL("../../../../../../", import.meta.url));
const APPLICATION_ROOT_OWNER_SOURCES = [
  ...OPENTUI_PRODUCTION_ROOT_SOURCES,
  "packages/daemon/src/tui/mirror/runtime/application-terminal-interaction-controller.ts",
  "packages/daemon/src/tui/mirror/runtime/application-shell-view.tsx",
] as const;
const productionRootSource = () =>
  APPLICATION_ROOT_OWNER_SOURCES.map((path) => readFileSync(join(repoRoot, path), "utf8")).join(
    "\n",
  );

describe("sources of the application root", () => {
  it("keep one owner for the shell, the terminal input and the keyboard", () => {
    const app = productionRootSource();
    const applicationRoot = readFileSync(
      join(repoRoot, "packages/daemon/src/tui/mirror/runtime/application-root-v2.tsx"),
      "utf8",
    );
    const terminalInteraction = readFileSync(
      join(
        repoRoot,
        "packages/daemon/src/tui/mirror/runtime/application-terminal-interaction-controller.ts",
      ),
      "utf8",
    );
    expect(app).not.toContain("<ShellTabBar");
    expect(app).not.toContain("RENDERER_COMMAND_IDS.openPalette");
    expect(app).not.toContain("rendererInvocationForCanvas(");
    expect(app).not.toContain("rendererInvocationForDock(");
    expect(app).toContain("createOpenTuiSessionOwner({");
    expect(applicationRoot).toContain("createApplicationTerminalInteractionController({");
    expect(applicationRoot).not.toContain("new TerminalPaneInputRouter<");
    expect(applicationRoot).not.toContain("selectTerminalPane(");
    expect(terminalInteraction).toContain("new TerminalPaneInputRouter<{");
    // Audit ownership here; recovery and stale-generation behavior are covered
    // by the interaction controller's runtime tests, not a callback's spelling.
    expect(terminalInteraction).toContain('from "./select-terminal-pane.ts";');
    expect(terminalInteraction.match(/\bselectTerminalPane\(/gu)).toHaveLength(1);
    expect(app).toContain("active.fastLane.lane.sendInput(");
    expect(app).toContain("fixture?.probe");
    expect(app).toContain("<ApplicationTerminalWorkspace");
    expect(app).not.toMatch(
      /semanticView\?*\.(?:command|commandList|switchWindow|sendTextTo|sendKey)\(/u,
    );
    expect(app).not.toMatch(/<WorkbenchShell\b/u);
    expect(app.match(/<ApplicationShellView\b/gu)).toHaveLength(1);
    expect(app.match(/<ApplicationShell\b/gu)).toHaveLength(1);
    expect(app.match(/\buseKeyboard\(/gu)).toHaveLength(1);
    expect(app.match(/\busePaste\(/gu)).toHaveLength(1);
  });
});
