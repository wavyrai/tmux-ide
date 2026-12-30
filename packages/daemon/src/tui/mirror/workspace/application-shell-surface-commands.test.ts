import { describe, expect, it } from "vitest";
import {
  APPLICATION_SHELL_COMMAND_IDS,
  CANONICAL_SURFACE_REGISTRY,
  type SemanticFocusTarget,
} from "@tmux-ide/contracts";
import {
  applicationShellReplayStateFromProjection,
  reduceApplicationShellTransaction,
} from "@tmux-ide/core";
import {
  applicationShellPaletteInvocation,
  applicationShellSurfaceInvocations,
} from "./application-shell-surface-commands.ts";
import {
  shellProjection,
  type ShellProjectionFixture,
} from "../../../../test-support/application-shell-projection.ts";

const projection = (overrides: Partial<ShellProjectionFixture> = {}) =>
  shellProjection({
    workspaceName: "main",
    dockMode: "open",
    focusZone: "dock-tabs",
    sessions: [{ name: "main", status: "working" }],
    activeSession: "main",
    ...overrides,
  });
const run = (
  shell: ReturnType<typeof projection>,
  invocations: Parameters<typeof reduceApplicationShellTransaction>[1],
) =>
  reduceApplicationShellTransaction(applicationShellReplayStateFromProjection(shell), invocations)
    .state;
const keyboard = { kind: "keyboard", surface: "application-bar" } as const;

describe("commands that open a surface or the palette", () => {
  it.each(["collapsed", "maximized"] as const)(
    "open every surface from a %s dock and move the focus there",
    (dockMode) => {
      const shell = projection({ dockMode });
      const source = { kind: "palette", surface: "command-palette" } as const;
      for (const surface of CANONICAL_SURFACE_REGISTRY) {
        const invocations = applicationShellSurfaceInvocations(shell, surface.id, source);
        expect(invocations.map(({ id }) => id)).toEqual(
          surface.kind === "primary-mode"
            ? [APPLICATION_SHELL_COMMAND_IDS.activateMode, APPLICATION_SHELL_COMMAND_IDS.moveFocus]
            : [
                APPLICATION_SHELL_COMMAND_IDS.activateMode,
                APPLICATION_SHELL_COMMAND_IDS.setDockMode,
                APPLICATION_SHELL_COMMAND_IDS.activateDockTool,
                APPLICATION_SHELL_COMMAND_IDS.moveFocus,
              ],
        );
        expect(invocations.map((invocation) => invocation.source)).toEqual(
          invocations.map(() => source),
        );

        const next = run(shell, invocations);
        expect(next.activeMode).toBe(surface.owningMode);
        if (surface.kind === "primary-mode") {
          expect(next.focus.focusZone).toBe("canvas");
        } else {
          expect(next.dockMode).toBe("open");
          expect(next.activeDockTool).toBe(surface.id);
          expect(next.focus.focusZone).toBe("dock-body");
        }
      }
    },
  );

  it.each<[string, Partial<ShellProjectionFixture>, SemanticFocusTarget]>([
    ["a dock tool", { focusZone: "dock-tabs" }, { kind: "dock-tool", tool: "missions" }],
    ["a zone", { focusZone: "canvas" }, { kind: "zone", zone: "canvas" }],
    [
      "the pane with the keyboard",
      { focusZone: "terminal", paneId: "pane.7" },
      { kind: "pane", paneId: "pane.7", input: "terminal" },
    ],
  ])("open the palette and remember %s", (_name, overrides, target) => {
    const closed = projection(overrides);
    const opened = run(closed, [applicationShellPaletteInvocation(closed, true, keyboard)]);
    expect(opened.focus.overlays).toEqual([
      expect.objectContaining({ kind: "command-palette", focusReturnTarget: target }),
    ]);
  });

  it("close the open palette", () => {
    const open = projection({ paletteReturn: { kind: "dock-tool", tool: "missions" } });
    const closed = run(open, [applicationShellPaletteInvocation(open, false, keyboard)]);
    expect(closed.focus.overlays).toEqual([]);
  });
});
