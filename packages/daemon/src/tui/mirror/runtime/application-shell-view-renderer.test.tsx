/* @jsxImportSource @opentui/solid */
import { createHomeSidebarFocusGuard } from "./application-home-experience.ts";
import { EventEmitter } from "node:events";
import { createAppearanceOwner } from "./application-appearance-owner.ts";
import type { ApplicationTerminalPaletteSnapshot } from "./application-terminal-palette-owner.ts";
import { appearanceDialogLayer } from "./application-shell-overlays.tsx";
import { parseAppConfig } from "../../../lib/app-config.ts";
import { MouseButtons } from "@opentui/core/testing";
import { useKeyboard, usePaste, type JSX } from "@opentui/solid";
import { describe, expect, it } from "bun:test";
import { batch, createSignal, onCleanup } from "solid-js";
import type { TerminalReplicaSnapshot } from "@tmux-ide/contracts";

import { registerPaneSurface, type TerminalPaneRenderSource } from "../pane-surface.tsx";
import {
  colorToThemeBytes,
  createSemanticThemeSnapshot,
  createTerminalPaletteProjection,
} from "../theme.ts";
import { expectFrameBounds, renderForTest } from "../testing/renderer-harness.test.ts";
import { terminalDisplayWidth } from "../terminal-text.ts";
import { projectApplicationShell } from "../workspace/application-shell.ts";
import { projectOpenTuiApplicationShell } from "../workspace/application-shell-controller.ts";
import { windowTabBarLayout } from "../workspace/terminal-window-strip.tsx";
import { createKeyboardRouteOwner, KeyboardRouteProvider } from "../ui/keyboard-router.tsx";
import { createApplicationShellBinding } from "./application-shell-binding.ts";
import type { OpenTuiProductionWorkspaceClient } from "./open-tui-generation-host.ts";
import type { PaneScopedTerminalAdapter } from "./pane-scoped-terminal-surface.tsx";
import {
  ApplicationShellView,
  applicationHomeBrandVariant,
  applicationPaletteKeyAction,
  applicationShellKeyAction,
} from "./application-shell-view.tsx";
import { applicationMousePointerIngressCapability } from "./application-terminal-selection-owner.ts";
import { beginApplicationMouseIngress } from "./application-terminal-workspace.tsx";
import {
  terminalAgentStatusLabel,
  terminalPaneChromeLabel,
} from "./application-terminal-workspace.tsx";
import type { OpenTuiWorkspaceLayoutSnapshot } from "../open-tui-workspace-runtime-port.ts";
import { projectFocusFramebufferRect } from "../../../../../../scripts/lib/product-focus.mjs";
import { MinimalPalette, PaneRenameDialog } from "./application-shell-overlays.tsx";
import { createApplicationPaletteCommandOwner } from "./application-palette-command-owner.ts";
import { applicationPaletteCommands } from "./application-palette-input.ts";
import { ApplicationShellOverlayStack } from "./application-shell-overlay-stack.tsx";
import { createApplicationPaneRenameOwner } from "./application-pane-rename-owner.ts";

describe("production command discovery flow", () => {
  for (const mode of ["dark", "light"] as const) {
    it(`${mode}: keyboard/paste search, mouse activation and cancel preserve focus ownership`, async () => {
      const theme = createSemanticThemeSnapshot({ mode });
      let owner!: ReturnType<typeof createApplicationPaletteCommandOwner>;
      let setNote!: (value: string) => void;
      const opened: string[] = [];
      const restored: string[] = [];
      const leaked: string[] = [];
      const setup = await renderForTest(
        () => {
          const [open, setOpen] = createSignal(true);
          const [note, updateNote] = createSignal("");
          setNote = updateNote;
          owner = createApplicationPaletteCommandOwner({
            activeSurface: () => "terminals",
            isOpen: open,
            commands: () => applicationPaletteCommands(null, ["alpha", "beta workspace"]),
            binding: {
              setPaletteOpen: async (value) => {
                setOpen(value);
                return true;
              },
              openSurface: async () => true,
              activatePaletteSurface: async () => true,
            },
            commandSource: (kind, surface) => ({ kind, surface }),
            setSurface: () => {},
            setNote: () => {},
            newWindow: async () => "new",
            splitPane: async () => "split",
            closePane: async () => "closed",
            openAgent: async () => true,
            openSession: (name) => {
              opened.push(name);
            },
          });
          useKeyboard((event) => {
            if (!owner.handleKey(event)) leaked.push(event.name);
          });
          usePaste((event) => {
            if (!owner.handlePaste(event.bytes)) leaked.push("paste");
          });
          return (
            <ApplicationShellOverlayStack
              width={80}
              height={24}
              focusedOwner="pane-a"
              isFocusMounted={() => true}
              restoreFocus={(id) => restored.push(id)}
              onIntent={() => owner.setOpen(false, "keyboard")}
              layers={
                open()
                  ? [
                      {
                        id: "palette",
                        render: () => (
                          <MinimalPalette
                            width={80}
                            height={24}
                            theme={theme}
                            query={owner.query()}
                            selected={owner.selection()}
                            commands={owner.commands()}
                            closeArmed={owner.closeArmed()}
                            onSelect={owner.select}
                            onActivate={(command) => owner.activate(command, "mouse")}
                            onClose={() => owner.setOpen(false, "mouse")}
                          />
                        ),
                      },
                      ...(note()
                        ? [{ id: "notice", modal: false, render: () => <text content={note()} /> }]
                        : []),
                    ]
                  : []
              }
            />
          );
        },
        { width: 80, height: 24 },
      );
      await setup.renderOnce();
      setup.renderer.keyInput.emit("paste", { bytes: Buffer.from("beta") });
      await setup.renderOnce();
      expect(setup.captureCharFrame()).toContain("beta▏");
      expect(setup.captureCharFrame()).toContain("Open session · beta workspace");
      setNote("an unrelated notification");
      await setup.renderOnce();
      expect(restored).toEqual([]);
      const lines = setup.captureCharFrame().split("\n");
      const y = lines.findIndex((line) => line.includes("Open session · beta"));
      await setup.mockMouse.click(lines[y]!.indexOf("Open session"), y, MouseButtons.LEFT);
      await setup.renderOnce();
      expect(opened).toEqual(["beta workspace"]);
      expect(restored).toEqual(["pane-a"]);
      owner.setOpen(true, "keyboard");
      await setup.renderOnce();
      setup.renderer.keyInput.emit("paste", { bytes: Buffer.from("no-such-command") });
      await setup.renderOnce();
      expect(setup.captureCharFrame()).toContain("No matches");
      setup.renderer.keyInput.emit("keypress", {
        name: "escape",
        ctrl: false,
        meta: false,
        shift: false,
      });
      await setup.renderOnce();
      expect(restored).toEqual(["pane-a", "pane-a"]);
      expect(leaked).toEqual([]);
      setup.renderer.keyInput.emit("keypress", {
        name: "z",
        ctrl: false,
        meta: false,
        shift: false,
      });
      expect(leaked).toEqual(["z"]);
      setup.renderer.destroy();
    });
  }
  it("scrolls the selected result into the single available row at 20x7", async () => {
    const setup = await renderForTest(
      () => (
        <MinimalPalette
          width={20}
          height={7}
          theme={createSemanticThemeSnapshot({ mode: "dark" })}
          selected={applicationPaletteCommands(null).indexOf("close-pane")}
          commands={applicationPaletteCommands(null)}
          query=""
          closeArmed={false}
          onActivate={() => {}}
          onClose={() => {}}
        />
      ),
      { width: 20, height: 7 },
    );
    await setup.renderOnce();
    const frame = setup.captureCharFrame();
    expectFrameBounds(frame, 20, 7);
    expect(frame).toContain("Close pane…");
    setup.renderer.destroy();
  });
  it("renames by mouse and prevents an empty name or duplicate save", async () => {
    const renamed: string[] = [];
    let owner!: ReturnType<typeof createApplicationPaneRenameOwner>;
    const setup = await renderForTest(
      () => {
        owner = createApplicationPaneRenameOwner(
          async (_id, name) => {
            renamed.push(name);
            return "saved";
          },
          () => {},
        );
        owner.begin("pane-a", "Review");
        return (
          <PaneRenameDialog
            draft={owner.draft() ?? { paneId: "pane-a", value: "" }}
            width={80}
            height={24}
            theme={createSemanticThemeSnapshot({ mode: "dark" })}
            onCancel={owner.cancel}
            onSubmit={owner.submit}
          />
        );
      },
      { width: 80, height: 24 },
    );
    await setup.renderOnce();
    const lines = setup.captureCharFrame().split("\n");
    const y = lines.findIndex((line) => line.includes("Save"));
    await setup.mockMouse.click(lines[y]!.indexOf("Save"), y, MouseButtons.LEFT);
    owner.submit();
    await Promise.resolve();
    expect(renamed).toEqual(["Review"]);
    owner.begin("pane-a", "");
    owner.submit();
    expect(owner.draft()).not.toBeNull();
    setup.renderer.destroy();
  });
});

function windowLinksFor(windows: readonly { semanticWindowId: string; currentWindow: boolean }[]) {
  const links = windows.map((window, displayIndex) => ({
    linkId: `window-link.${String(displayIndex + 1).padStart(32, "0")}`,
    semanticWindowId: window.semanticWindowId,
    displayIndex,
  }));
  return {
    liveSessionId: `live-session.${"a".repeat(20)}`,
    linkRevision: 1,
    activeLinkId: links[windows.findIndex((window) => window.currentWindow)]!.linkId,
    links,
  };
}

function terminalLayout() {
  const current = {
    type: "layout" as const,
    semanticWindowId: "window.main",
    windowName: "main",
    currentWindow: true,
    cols: 40,
    rows: 12,
    zoomed: false,
    paneBorderStatus: "off" as const,
    panes: [{ pane: "pane.main", left: 0, top: 0, width: 40, height: 12, active: true }],
  };
  return { current, windows: [current], windowLinks: windowLinksFor([current]) };
}

function shellChromeSnapshot(frame: string): string {
  const rows = frame.split("\n").map((row) => row.trimEnd());
  return [...rows.slice(0, 10), "…", ...rows.slice(-3)].join("\n").trimEnd();
}

function trimFrameRight(frame: string): string {
  return frame
    .split("\n")
    .map((row) => row.trimEnd())
    .join("\n")
    .trimEnd();
}

function colorKey(color: Parameters<typeof colorToThemeBytes>[0]): string {
  return colorToThemeBytes(color).join(",");
}

function spanBackgroundAt(
  line: ReturnType<Awaited<ReturnType<typeof renderForTest>>["captureSpans"]>["lines"][number],
  column: number,
) {
  let offset = 0;
  for (const span of line.spans) {
    const width = terminalDisplayWidth(span.text);
    if (column >= offset && column < offset + width) return span.bg;
    offset += width;
  }
  return null;
}

function twoWindowLayout() {
  const main = terminalLayout().current;
  const logs = {
    ...main,
    semanticWindowId: "window.logs",
    windowName: "logs",
    currentWindow: false,
    panes: [{ pane: "pane.logs", left: 0, top: 0, width: 40, height: 12, active: true }],
  };
  return { current: main, windows: [main, logs], windowLinks: windowLinksFor([main, logs]) };
}

function mixedAgentLayout() {
  const current = {
    ...terminalLayout().current,
    cols: 80,
    panes: [
      { pane: "pane.main", left: 0, top: 0, width: 40, height: 12, active: true },
      { pane: "pane.secondary", left: 40, top: 0, width: 40, height: 12, active: false },
    ],
  };
  return { current, windows: [current], windowLinks: windowLinksFor([current]) };
}

const focusPaneId = "pane.promoted.4d2e6ef021a27f2ffc19";

function KeyboardRouteTestHost(props: { readonly children: JSX.Element }) {
  const owner = createKeyboardRouteOwner();
  onCleanup(() => owner.dispose());
  useKeyboard((event) => owner.route(event));
  return <KeyboardRouteProvider owner={owner}>{props.children}</KeyboardRouteProvider>;
}

function focusLayout() {
  const current = {
    type: "layout" as const,
    semanticWindowId: "window.main",
    windowName: "main",
    currentWindow: true,
    cols: 132,
    rows: 41,
    zoomed: false,
    paneBorderStatus: "top" as const,
    panes: [{ pane: focusPaneId, left: 0, top: 0, width: 132, height: 41, active: true }],
  };
  return { current, windows: [current], windowLinks: windowLinksFor([current]) };
}

function semantic() {
  return projectOpenTuiApplicationShell({
    projectName: "tmux-ide",
    rootLabel: "/workspace/tmux-ide",
    workspaceName: "main",
    activeMode: "terminals",
    dockMode: "collapsed",
    activeDockTool: "missions",
    focusZone: "terminal",
    focusedPaneId: "pane.main",
    terminalInputPaneId: "pane.main",
    paletteOpen: false,
    sessions: [
      { name: "main", status: "working" },
      { name: "website", status: "blocked" },
    ],
    activeSession: "main",
    agents: [{ paneId: "pane.main", name: "Codex", kind: "codex", status: "working" }],
    paneIdentities: [{ runtimePaneId: "pane.main", semanticPaneId: "pane.main" }],
    notification: "ready",
  });
}

function adapter(): PaneScopedTerminalAdapter {
  const renderSource: TerminalPaneRenderSource = {
    scrollbackDepth: () => 0,
    cursorState: () => null,
    blitPane: (_paneId, buffers, width, height, _scroll, fg, bg, options) => {
      buffers.char.fill(32);
      buffers.attributes.fill(0);
      for (let cell = 0; cell < width * height; cell += 1) {
        const offset = cell * 4;
        buffers.fg.set([(fg >> 16) & 0xff, (fg >> 8) & 0xff, fg & 0xff, 0xff], offset);
        buffers.bg.set([(bg >> 16) & 0xff, (bg >> 8) & 0xff, bg & 0xff, 0xff], offset);
      }
      for (const [index, char] of [..."CANONICAL-CELL"].entries())
        buffers.char[index] = char.codePointAt(0)!;
      for (let row = 0; row < height; row += 1) options.dirtyRows.push(row);
      return null;
    },
  };
  return {
    renderSource,
    paneSelectionSnapshot: () => null,
    paneVersion: () => 1,
    paneSourceEpoch: () => 1,
    subscribePaneVersion: () => () => undefined,
  };
}

function selectionAdapter(): PaneScopedTerminalAdapter {
  const defaultColor = { kind: "default" as const };
  const snapshot: TerminalReplicaSnapshot = {
    cols: 132,
    rows: 41,
    history: [],
    grid: Array.from({ length: 41 }, (_, row) => ({
      wrapped: false,
      cells: Array.from({ length: 132 }, (_, column) => ({
        grapheme: row === 0 ? ("SELECT_TARGET"[column] ?? " ") : " ",
        width: 1 as const,
        foreground: defaultColor,
        background: defaultColor,
        attributes: 0,
      })),
    })),
    cursor: { x: 0, y: 0, hidden: true, style: "block", blink: false },
    modes: {
      alternateScreen: false,
      applicationCursor: false,
      applicationKeypad: false,
      bracketedPaste: false,
      insert: false,
      origin: false,
      wraparound: true,
      mouseTracking: true,
      mouseProtocol: "drag",
      mouseEncoding: "sgr",
      synchronizedOutput: false,
    },
    placements: [],
    bootstrap: { kind: "authoritative-stream", hiddenState: "observed-from-start" },
  };
  const base = adapter();
  return {
    ...base,
    paneSelectionSnapshot: (paneId) => (paneId === focusPaneId ? snapshot : null),
    renderSource: {
      ...base.renderSource,
      blitPane: (_paneId, buffers, _width, height, _scroll, _fg, _bg, options) => {
        buffers.char.fill(32);
        buffers.attributes.fill(0);
        for (const [index, char] of [..."SELECT_TARGET"].entries())
          buffers.char[index] = char.codePointAt(0)!;
        for (let row = 0; row < height; row += 1) options.dirtyRows.push(row);
        return null;
      },
    },
  };
}

function trackedAdapter() {
  const lifecycle = { subscriptions: 0, unsubscriptions: 0, fullBlits: 0 };
  const blits: Array<{
    full: boolean;
    forceRows: readonly number[] | null;
    writtenRows: readonly number[];
  }> = [];
  const base = adapter();
  const tracked: PaneScopedTerminalAdapter = {
    ...base,
    renderSource: {
      ...base.renderSource,
      cursorState: () => ({ x: 2, y: 2, hidden: false, style: "block", blink: false }),
      blitPane: (paneId, buffers, width, height, scroll, fg, bg, options) => {
        if (options.full) lifecycle.fullBlits += 1;
        const result = options.full
          ? base.renderSource.blitPane(paneId, buffers, width, height, scroll, fg, bg, options)
          : (() => {
              options.dirtyRows.push(...(options.forceRows ?? []));
              return null;
            })();
        blits.push({
          full: options.full,
          forceRows: options.forceRows ? [...options.forceRows] : null,
          writtenRows: [...options.dirtyRows],
        });
        return result;
      },
    },
    subscribePaneVersion: () => {
      lifecycle.subscriptions += 1;
      let active = true;
      return () => {
        if (!active) return;
        active = false;
        lifecycle.unsubscriptions += 1;
      };
    },
  };
  return { adapter: tracked, lifecycle, blits };
}

function rendererShellClient(initial: ReturnType<typeof semantic>) {
  const listeners = new Set<(value: ReturnType<typeof semantic> | null) => void>();
  const client = {
    getSnapshot: () => ({ phase: "live", semantic: initial, authority: null }),
    subscribe: (scope: string, listener: (value: unknown) => void) => {
      if (scope === "semantic")
        listeners.add(listener as (value: ReturnType<typeof semantic> | null) => void);
      return () =>
        listeners.delete(listener as (value: ReturnType<typeof semantic> | null) => void);
    },
    dispatch: async () => ({ kind: "application-shell", operationId: null }),
  } as unknown as OpenTuiProductionWorkspaceClient;
  return {
    client,
    publishNull() {
      for (const listener of listeners) listener(null);
    },
  };
}

describe("production ApplicationShellView", () => {
  it("selects a deterministic terminal-safe Home brand for each golden viewport", () => {
    expect(applicationHomeBrandVariant(52, 21)).toBe("wordmark");
    expect(applicationHomeBrandVariant(92, 37)).toBe("ascii");
    expect(applicationHomeBrandVariant(172, 57)).toBe("ascii");
    expect(applicationHomeBrandVariant(24, 10)).toBe("wordmark");
  });

  it.each([
    [80, 24],
    [120, 40],
    [200, 60],
  ] as const)(
    "renders the responsive Home identity and clickable actions at %sx%s",
    async (width, height) => {
      const theme = createSemanticThemeSnapshot({ mode: "dark" });
      const palette = createTerminalPaletteProjection(theme);
      const events: string[] = [];
      const setup = await renderForTest(
        () => (
          <ApplicationShellView
            dimensions={() => ({ width, height })}
            surface={() => "home"}
            semantic={() => semantic()}
            generationStatus={() => "live"}
            sessions={["main", "website"]}
            selectedSession={() => 0}
            bootstrapNote={() => null}
            paletteOpen={() => false}
            terminalRendererSource={() => null}
            layout={terminalLayout}
            focusedPane={() => null}
            theme={theme}
            palette={palette}
            onOpenSurface={(surface, source) => events.push(`${source}:surface:${surface}`)}
            onOpenSession={() => undefined}
            onSetPaletteOpen={(open, source) => events.push(`${source}:palette:${open}`)}
            onCycleTheme={() => events.push("mouse:theme")}
            onOpenTutorial={() => events.push("mouse:tutorial")}
            tutorialLabel="Learn tmux-ide"
            onSelectPane={() => undefined}
            onResizePreview={() => undefined}
            onResizePane={() => undefined}
          />
        ),
        { width, height },
      );

      await setup.renderOnce();
      const frame = setup.captureCharFrame();
      expectFrameBounds(frame, width, height);
      expect(frame).toContain("tmux-ide");
      expect(frame).toContain("2 sessions in view");
      expect(frame).toContain("Current session · 1 working · 0 need attention");
      expect(frame).toContain("main · live");
      expect(frame).toContain("Open terminals F2");
      expect(frame).toContain("Commands F5");
      expect(frame).toContain("Theme: dark");
      expect(frame).toContain("Learn tmux-ide");
      expect(frame).not.toContain("website");
      expect(frame).not.toContain("░████████");
      expect(frame).not.toContain("▀█▀ █▄█ █ █ ▀▄▀");

      const rows = frame.split("\n");
      const terminalsY = rows.findIndex((row) => row.includes("Open terminals F2"));
      const commandsY = rows.findIndex((row) => row.includes("Commands F5"));
      const themeY = rows.findIndex((row) => row.includes("Theme: dark"));
      expect(terminalsY).toBeGreaterThanOrEqual(0);
      expect(commandsY).toBeGreaterThanOrEqual(0);
      expect(themeY).toBeGreaterThanOrEqual(0);
      await setup.mockMouse.click(rows[terminalsY]!.indexOf("Open terminals") + 2, terminalsY);
      await setup.mockMouse.click(rows[commandsY]!.indexOf("Commands") + 2, commandsY);
      await setup.mockMouse.click(rows[themeY]!.indexOf("Theme") + 2, themeY);
      const tutorialY = rows.findIndex((row) => row.includes("Learn tmux-ide"));
      expect(tutorialY).toBeGreaterThanOrEqual(0);
      await setup.mockMouse.click(rows[tutorialY]!.indexOf("Learn tmux-ide") + 2, tutorialY);
      expect(events).toEqual([
        "mouse:surface:terminals",
        "mouse:palette:true",
        "mouse:theme",
        "mouse:tutorial",
      ]);
      setup.renderer.destroy();
    },
  );

  it("opens the tutorial from Home before a terminal session exists", async () => {
    const theme = createSemanticThemeSnapshot({ mode: "light" });
    let opened = 0;
    const setup = await renderForTest(
      () => (
        <ApplicationShellView
          dimensions={() => ({ width: 80, height: 24 })}
          surface={() => "home"}
          semantic={() => null}
          generationStatus={() => "idle"}
          sessions={[]}
          selectedSession={() => 0}
          bootstrapNote={() => null}
          paletteOpen={() => false}
          terminalRendererSource={() => null}
          layout={terminalLayout}
          focusedPane={() => null}
          theme={theme}
          palette={createTerminalPaletteProjection(theme)}
          onOpenSurface={() => undefined}
          onOpenSession={() => undefined}
          onSetPaletteOpen={() => undefined}
          onOpenTutorial={() => opened++}
          tutorialLabel="Learn tmux-ide"
          onSelectPane={() => undefined}
          onResizePreview={() => undefined}
          onResizePane={() => undefined}
        />
      ),
      { width: 80, height: 24 },
    );
    await setup.renderOnce();
    const frame = setup.captureCharFrame();
    expectFrameBounds(frame, 80, 24);
    const rows = frame.split("\n");
    const y = rows.findIndex((row) => row.includes("Learn tmux-ide"));
    expect(y).toBeGreaterThanOrEqual(0);
    await setup.mockMouse.click(rows[y]!.indexOf("Learn tmux-ide") + 2, y);
    expect(opened).toBe(1);
    setup.renderer.destroy();
  });

  it("repaints every Home control background across a live theme switch", async () => {
    const dark = createSemanticThemeSnapshot({ mode: "dark" });
    const light = createSemanticThemeSnapshot({ mode: "light" });
    let selectTheme!: (theme: typeof dark) => void;
    function Harness() {
      const [theme, setTheme] = createSignal(dark);
      selectTheme = setTheme;
      return (
        <ApplicationShellView
          dimensions={() => ({ width: 120, height: 40 })}
          surface={() => "home"}
          semantic={() => semantic()}
          generationStatus={() => "live"}
          sessions={["main"]}
          selectedSession={() => 0}
          bootstrapNote={() => null}
          paletteOpen={() => false}
          terminalRendererSource={() => null}
          layout={terminalLayout}
          focusedPane={() => null}
          theme={theme()}
          palette={createTerminalPaletteProjection(theme())}
          onOpenSurface={() => undefined}
          onOpenSession={() => undefined}
          onSetPaletteOpen={() => undefined}
          onCycleTheme={() => undefined}
          onSelectPane={() => undefined}
          onResizePreview={() => undefined}
          onResizePane={() => undefined}
        />
      );
    }
    const setup = await renderForTest(() => <Harness />, { width: 120, height: 40 });
    await setup.renderOnce();

    selectTheme(light);
    await setup.renderOnce();
    const spans = setup.captureSpans().lines.flatMap((line) => line.spans);
    const backgroundFor = (label: string) =>
      spans.find((span) => span.text.includes(label))?.bg ?? null;

    expect({
      commands: Boolean(backgroundFor("Commands F5")),
      theme: Boolean(backgroundFor("Theme: light")),
    }).toEqual({ commands: true, theme: true });
    expect(colorKey(backgroundFor("Commands F5")!)).toBe(colorKey(light.roles.surfaces.canvas));
    expect(colorKey(backgroundFor("Theme: light")!)).toBe(colorKey(light.roles.surfaces.canvas));
    expect(colorKey(backgroundFor("Commands F5")!)).not.toBe("255,255,255,255");
    expect(colorKey(backgroundFor("Theme: light")!)).not.toBe("255,255,255,255");
    setup.renderer.destroy();
  });

  it("repaints terminal chrome and default terminal cells without retiring the workspace across a live theme switch", async () => {
    registerPaneSurface();
    const dark = createSemanticThemeSnapshot({ mode: "dark" });
    const light = createSemanticThemeSnapshot({ mode: "light" });
    const terminal = trackedAdapter();
    let selectTheme!: (theme: typeof dark) => void;
    function Harness() {
      const [theme, setTheme] = createSignal(dark);
      selectTheme = setTheme;
      return (
        <ApplicationShellView
          dimensions={() => ({ width: 120, height: 40 })}
          surface={() => "terminals"}
          semantic={() => semantic()}
          generationStatus={() => "live"}
          sessions={["main"]}
          selectedSession={() => 0}
          bootstrapNote={() => null}
          paletteOpen={() => false}
          terminalRendererSource={() => ({ adapter: terminal.adapter, rendererEpoch: 1 })}
          layout={terminalLayout}
          focusedPane={() => "pane.main"}
          theme={theme()}
          palette={createTerminalPaletteProjection(theme())}
          onOpenSurface={() => undefined}
          onOpenSession={() => undefined}
          onSetPaletteOpen={() => undefined}
          onSelectPane={() => undefined}
          onResizePreview={() => undefined}
          onResizePane={() => undefined}
        />
      );
    }
    const setup = await renderForTest(() => <Harness />, { width: 120, height: 40 });
    await setup.renderOnce();

    selectTheme(light);
    await setup.renderOnce();
    const spans = setup.captureSpans();
    const topNavigation = spans.lines[0]?.spans.find((span) => span.text.includes("tmux-ide"));
    const inactiveHomeTab = spans.lines[0]?.spans.find((span) => span.text.includes("Home"));
    const sidebarTitle = spans.lines[1]?.spans.find((span) => span.text.includes("tmux-ide"));
    const agentLine = spans.lines.find(
      (line) =>
        line.spans.some((span) => span.text.includes("Codex")) &&
        line.spans.some((span) => span.text.includes("WORKING")),
    );
    const agentLabel = agentLine?.spans.find((span) => span.text.includes("Codex"));
    const agentStatus = agentLine?.spans.find((span) => span.text.includes("WORKING"));
    const footerMessage = spans.lines.at(-1)?.spans.find((span) => span.text.includes("Sessions"));
    const terminalCell = spans.lines
      .flatMap((line) => line.spans)
      .find((span) => span.text.includes("CANONICAL-CELL"));
    const blankSidebarCell = spanBackgroundAt(spans.lines[10]!, 2);
    expect({
      topNavigation: Boolean(topNavigation),
      inactiveHomeTab: Boolean(inactiveHomeTab),
      sidebarTitle: Boolean(sidebarTitle),
      agentLabel: Boolean(agentLabel),
      agentStatus: Boolean(agentStatus),
      footerMessage: Boolean(footerMessage),
      terminalCell: Boolean(terminalCell),
      blankSidebarCell: Boolean(blankSidebarCell),
    }).toEqual({
      topNavigation: true,
      inactiveHomeTab: true,
      sidebarTitle: true,
      agentLabel: true,
      agentStatus: true,
      footerMessage: true,
      terminalCell: true,
      blankSidebarCell: true,
    });
    expect(colorKey(topNavigation!.bg)).toBe(colorKey(light.roles.surfaces.panel));
    expect(colorKey(inactiveHomeTab!.bg)).toBe(colorKey(light.roles.surfaces.panel));
    expect(colorKey(sidebarTitle!.bg)).toBe(colorKey(light.roles.surfaces.panel));
    expect(colorKey(agentLabel!.bg)).toBe(colorKey(light.roles.surfaces.panel));
    expect(colorKey(agentStatus!.bg)).toBe(colorKey(light.roles.surfaces.panel));
    expect(colorKey(footerMessage!.bg)).toBe(colorKey(light.roles.surfaces.panelRaised));
    expect(colorKey(terminalCell!.bg)).toBe(colorKey(light.roles.surfaces.terminal));
    expect(colorKey(blankSidebarCell!)).toBe(colorKey(light.roles.surfaces.panel));
    expect(terminal.lifecycle).toMatchObject({ subscriptions: 1, unsubscriptions: 0 });
    setup.renderer.destroy();
  });

  it("renders a catalog-backed Home as a focused full-width surface", async () => {
    const theme = createSemanticThemeSnapshot({ mode: "dark" });
    const palette = createTerminalPaletteProjection(theme);
    const setup = await renderForTest(
      () => (
        <ApplicationShellView
          dimensions={() => ({ width: 80, height: 24 })}
          surface={() => "home"}
          semantic={() => null}
          generationStatus={() => "unavailable"}
          sessions={["ordinary-one", "ordinary-two"]}
          selectedSession={() => 1}
          bootstrapNote={() => null}
          paletteOpen={() => true}
          terminalRendererSource={() => null}
          layout={() => ({ current: null, windows: [] })}
          focusedPane={() => null}
          theme={theme}
          palette={palette}
          onOpenSurface={() => undefined}
          onOpenSession={() => undefined}
          onSetPaletteOpen={() => undefined}
          onSelectPane={() => undefined}
          onResizePreview={() => undefined}
          onResizePane={() => undefined}
        />
      ),
      { width: 80, height: 24 },
    );

    await setup.renderOnce();
    const frame = setup.captureCharFrame();
    expect(frame).toMatch(/Home +F1/u);
    expect(frame).toMatch(/Terminals +F2/u);
    expect(frame).not.toContain("Sessions");
    expect(frame).not.toContain("ordinary-one");
    expect(frame).toContain("2 sessions live");
    expect(frame).not.toContain("no workspace authority");
    const footer = frame.trimEnd().split("\n").at(-1)!;
    expect(footer).not.toContain("↑↓ choose");
    expect(footer).not.toContain("Enter open");
    expect(frame).toContain("Command palette");
    setup.renderer.destroy();
  });

  it("labels an empty remote host without offering a local session action", async () => {
    const theme = createSemanticThemeSnapshot({ mode: "dark" });
    const setup = await renderForTest(
      () => (
        <ApplicationShellView
          machineLabel="build-host"
          dimensions={() => ({ width: 100, height: 24 })}
          surface={() => "terminals"}
          semantic={() => null}
          generationStatus={() => "unavailable"}
          sessions={[]}
          selectedSession={() => 0}
          bootstrapNote={() => null}
          catalogPhase={() => "live"}
          catalogNote={() => null}
          paletteOpen={() => false}
          terminalRendererSource={() => null}
          layout={() => ({ current: null, windows: [] })}
          focusedPane={() => null}
          theme={theme}
          palette={createTerminalPaletteProjection(theme)}
          onOpenSurface={() => undefined}
          onOpenSession={() => undefined}
          onSetPaletteOpen={() => undefined}
          onSelectPane={() => undefined}
          onResizePreview={() => undefined}
          onResizePane={() => undefined}
        />
      ),
      { width: 100, height: 24 },
    );
    await setup.renderOnce();
    const frame = setup.captureCharFrame();
    expect(frame).toContain("SSH build-host");
    expect(frame).toContain("Start a tmux session on build-host");
    expect(frame).not.toContain("New local session");
    expect(frame).not.toContain("Start a local workspace");
    expectFrameBounds(frame, 100, 24);
    setup.renderer.destroy();
  });

  it("turns an authoritative empty catalog into an actionable first-run screen", async () => {
    const theme = createSemanticThemeSnapshot({ mode: "dark" });
    const palette = createTerminalPaletteProjection(theme);
    let createCount = 0;
    let commandCount = 0;
    const setup = await renderForTest(
      () => (
        <ApplicationShellView
          dimensions={() => ({ width: 80, height: 24 })}
          surface={() => "terminals"}
          semantic={() => null}
          generationStatus={() => "unavailable"}
          sessions={[]}
          selectedSession={() => 0}
          bootstrapNote={() => null}
          catalogPhase={() => "live"}
          catalogNote={() => null}
          paletteOpen={() => false}
          terminalRendererSource={() => null}
          layout={() => ({ current: null, windows: [] })}
          focusedPane={() => null}
          theme={theme}
          palette={palette}
          onOpenSurface={() => undefined}
          onOpenSession={() => undefined}
          onSetPaletteOpen={(open) => {
            if (open) commandCount += 1;
          }}
          onCreateSession={() => {
            createCount += 1;
          }}
          onSelectPane={() => undefined}
          onResizePreview={() => undefined}
          onResizePane={() => undefined}
        />
      ),
      { width: 80, height: 24 },
    );

    await setup.renderOnce();
    const frame = setup.captureCharFrame();
    expect(frame).toContain("tmux-ide");
    expect(frame).toContain("Home");
    expect(frame).toContain("Terminals");
    expect(frame).toContain("No tmux sessions are running");
    expect(frame).toContain("New local session N");
    expect(frame).toContain("New session N");
    expect(frame).toContain("Commands");
    expect(frame).not.toContain("Discovering live tmux sessions");

    const buttonRow = frame.split("\n").findIndex((line) => line.includes("New local session N"));
    const buttonColumn = frame.split("\n")[buttonRow]!.indexOf("New local session N");
    await setup.mockMouse.click(buttonColumn, buttonRow, MouseButtons.LEFT);
    await setup.renderOnce();
    expect(createCount).toBe(1);
    const rows = frame.split("\n");
    const footerY = rows.findIndex((line) => line.includes("New session N"));
    const footer = rows[footerY]!;
    await setup.mockMouse.click(footer.indexOf("New session") + 2, footerY, MouseButtons.LEFT);
    await setup.mockMouse.click(footer.indexOf("Commands") + 2, footerY, MouseButtons.LEFT);
    expect(createCount).toBe(2);
    expect(commandCount).toBe(1);
    setup.renderer.destroy();
  });

  it.each([
    [80, 24],
    [120, 40],
    [200, 60],
  ] as const)(
    "retains shell, window strip, pane chrome, and canvas at %sx%s",
    async (width, height) => {
      registerPaneSurface();
      const theme = createSemanticThemeSnapshot({
        mode: "dark",
        accessibility: { reducedMotion: true },
      });
      const palette = createTerminalPaletteProjection(theme);
      const canonical = semantic();
      const setup = await renderForTest(
        () => (
          <ApplicationShellView
            dimensions={() => ({ width, height })}
            surface={() => "terminals"}
            semantic={() => canonical}
            generationStatus={() => "live"}
            sessions={["main", "website"]}
            selectedSession={() => 0}
            bootstrapNote={() => null}
            paletteOpen={() => false}
            terminalRendererSource={() => ({ adapter: adapter(), rendererEpoch: 1 })}
            layout={terminalLayout}
            focusedPane={() => "pane.main"}
            theme={theme}
            palette={palette}
            onOpenSurface={() => undefined}
            onOpenSession={() => undefined}
            onSetPaletteOpen={() => undefined}
            onSelectPane={() => undefined}
            onResizePreview={() => undefined}
            onResizePane={() => undefined}
          />
        ),
        { width, height },
      );

      await setup.renderOnce();
      const frame = setup.captureCharFrame();
      expectFrameBounds(frame, width, height);
      expect(frame).toContain("F1");
      expect(frame).toContain("F2");
      expect(frame).toContain("website");
      expect(frame).toContain("Agents");
      expect(frame).toContain("Codex");
      expect(frame).toContain("main");
      expect(frame.split("\n")[2]).toContain("Codex");
      expect(frame.split("\n")[2]).toContain("● Working");
      expect(frame).toContain("[WORKING]");
      expect(frame.split("\n")[1]).toContain("main");
      expect(frame.split("\n")[1]).toContain("workin…");
      expect(frame).toContain("⋯");
      expect(frame).not.toContain("[→][↓][×][⋯]");
      expect(frame).toContain("CANONICAL-CELL");
      expect(frame).not.toContain("Missions");
      expect(shellChromeSnapshot(frame)).toMatchSnapshot();
      setup.renderer.destroy();
    },
  );

  it("keeps the ProductRig focus projection exact through active-inactive-active frames", async () => {
    registerPaneSurface();
    const theme = createSemanticThemeSnapshot({ mode: "dark" });
    const palette = createTerminalPaletteProjection(theme);
    const canonical = semantic();
    const selected: string[] = [];
    let setRendererFocused!: (focused: boolean) => void;
    const setup = await renderForTest(
      () => {
        const [rendererFocused, setRendererFocusedSignal] = createSignal(true);
        setRendererFocused = setRendererFocusedSignal;
        return (
          <ApplicationShellView
            dimensions={() => ({ width: 160, height: 44 })}
            surface={() => "terminals"}
            semantic={() => canonical}
            generationStatus={() => "live"}
            sessions={["main", "inactive"]}
            selectedSession={() => 0}
            bootstrapNote={() => null}
            paletteOpen={() => false}
            terminalRendererSource={() => ({ adapter: adapter(), rendererEpoch: 1 })}
            layout={focusLayout}
            focusedPane={() => (rendererFocused() ? focusPaneId : null)}
            rendererFocused={rendererFocused}
            theme={theme}
            palette={palette}
            onOpenSurface={() => undefined}
            onOpenSession={() => undefined}
            onSetPaletteOpen={() => undefined}
            onSelectPane={(paneId) => selected.push(paneId)}
            onResizePreview={() => undefined}
            onResizePane={() => undefined}
          />
        );
      },
      { width: 160, height: 44 },
    );
    const projectedRect = projectFocusFramebufferRect({
      hostCols: 160,
      hostRows: 44,
      canonicalLayout: focusLayout().current,
      canonicalPaneId: focusPaneId,
    });
    expect(terminalPaneChromeLabel(focusPaneId, true, 132)).toBe(`● ${focusPaneId}`);
    expect(terminalPaneChromeLabel(focusPaneId, false, 132)).toBe(`○ ${focusPaneId}`);
    if (!projectedRect) throw new Error("focus projection unavailable");
    const inspect = (expectedMarker: "●" | "○") => {
      const rendererRows = setup.captureCharFrame().split("\n");
      while (rendererRows.length > 44 && rendererRows.at(-1) === "") rendererRows.pop();
      while (rendererRows.length < 44) rendererRows.push("");
      const chrome = rendererRows[projectedRect.chromeRow]!.padEnd(160);
      expect(chrome.slice(projectedRect.left + 2, projectedRect.left + 4)).toBe(
        `${expectedMarker} `,
      );
      expect(chrome.slice(projectedRect.left + 4)).toStartWith(focusPaneId);
      expect(rendererRows[projectedRect.firstBodyRow]!.slice(projectedRect.left)).toStartWith(
        "CANONICAL-CELL",
      );
      expect(
        rendererRows
          .slice(projectedRect.firstBodyRow, projectedRect.firstBodyRow + projectedRect.bodyRows)
          .every((row) => terminalDisplayWidth(row) >= projectedRect.left + projectedRect.width),
      ).toBe(true);
    };

    await setup.renderOnce();
    expect(projectedRect).toMatchObject({ left: 28, chromeRow: 2, firstBodyRow: 3 });
    inspect("●");
    setRendererFocused(false);
    await setup.renderOnce();
    inspect("○");
    setRendererFocused(true);
    await setup.renderOnce();
    inspect("●");
    await setup.mockMouse.click(projectedRect.left + 2, projectedRect.chromeRow, MouseButtons.LEFT);
    expect(selected).toEqual([focusPaneId]);
    setup.renderer.destroy();
  });

  it.each([true, false])(
    "routes exact SGR app mouse and local selection with sidebar visible=%s",
    async (sidebarVisible) => {
      const shift = sidebarVisible ? 0 : 28;
      registerPaneSurface();
      const theme = createSemanticThemeSnapshot({ mode: "dark" });
      const palette = createTerminalPaletteProjection(theme);
      const forwarded: Array<{ paneId: string; input: Record<string, unknown> }> = [];
      const selected: string[] = [];
      const copied: string[] = [];
      let selectionKey: ((name: string) => boolean) | null = null;
      const liveAdapter = selectionAdapter();
      liveAdapter.renderSource.paneCanonicalIdentity = (paneId) =>
        paneId === focusPaneId
          ? {
              generation: "11111111-1111-4111-8111-111111111111",
              incarnation: "11111111-1111-4111-8111-111111111111:0",
              revision: 1,
              stateHash: "selection-state",
              cols: 132,
              rows: 41,
              sourceEpoch: 1,
              historyTrim: 0,
            }
          : null;
      const connection = {};
      const client = {};
      let ingressOwnerCalls = 0;
      let ingressClockCalls = 0;
      const diagnosticsOffIngress = applicationMousePointerIngressCapability(false, () => {
        ingressOwnerCalls += 1;
        return null;
      });
      expect(
        beginApplicationMouseIngress(diagnosticsOffIngress, () => {
          ingressClockCalls += 1;
          return 1;
        }),
      ).toBeNull();
      const applicationIngress = applicationMousePointerIngressCapability(true, (input) => ({
        ...input,
        gestureId: "00000000-0000-4000-8000-000000000001",
      }));
      const setup = await renderForTest(
        () => (
          <ApplicationShellView
            dimensions={() => ({ width: 160 - shift, height: 44 })}
            surface={() => "terminals"}
            sidebarVisible={sidebarVisible}
            semantic={() => semantic()}
            generationStatus={() => "live"}
            sessions={["main"]}
            selectedSession={() => 0}
            bootstrapNote={() => null}
            paletteOpen={() => false}
            terminalRendererSource={() => ({ adapter: liveAdapter, rendererEpoch: 1 })}
            terminalGestureRuntime={() => ({
              daemonGeneration: "22222222-2222-4222-8222-222222222222",
              clientGeneration: 1,
              connection,
              client,
              adapter: liveAdapter,
              rendererEpoch: 1,
            })}
            onApplicationMousePointerIngress={applicationIngress}
            layout={focusLayout}
            focusedPane={() => focusPaneId}
            rendererFocused={() => true}
            theme={theme}
            palette={palette}
            onOpenSurface={() => undefined}
            onOpenSession={() => undefined}
            onSetPaletteOpen={() => undefined}
            onSelectPane={(paneId) => selected.push(paneId)}
            onResizePreview={() => undefined}
            onResizePane={() => undefined}
            onTerminalInput={(paneId, input) => forwarded.push({ paneId, input: { ...input } })}
            onCopyText={(text) => (copied.push(text), true)}
            onSelectionKeyOwner={(handle) => {
              selectionKey = handle;
            }}
          />
        ),
        { width: 160 - shift, height: 44 },
      );
      try {
        await setup.renderOnce();
        expect(setup.captureCharFrame()).toContain("SELECT_TARGET");

        await setup.mockMouse.pressDown(29 - shift, 3, MouseButtons.LEFT);
        await setup.mockMouse.release(159 - shift, 2, MouseButtons.LEFT);
        expect(forwarded.map(({ paneId, input }) => ({ paneId, data: input.data }))).toEqual([
          { paneId: focusPaneId, data: "\u001b[<0;2;1M" },
          { paneId: focusPaneId, data: "\u001b[<0;132;1m" },
        ]);
        expect(ingressOwnerCalls).toBe(0);
        expect(ingressClockCalls).toBe(0);
        expect(forwarded.map(({ input }) => input)).toEqual([
          expect.objectContaining({
            kind: "application-mouse",
            action: "down",
            column: 1,
            row: 0,
            button: 0,
            modifiers: { shift: false, alt: false, ctrl: false },
            ingress: expect.objectContaining({
              gestureId: "00000000-0000-4000-8000-000000000001",
              action: "down",
            }),
          }),
          expect.objectContaining({
            kind: "application-mouse",
            action: "up",
            column: 131,
            row: 0,
            button: 0,
            ingress: expect.objectContaining({
              gestureId: "00000000-0000-4000-8000-000000000001",
              action: "up",
            }),
          }),
        ]);
        expect(copied).toEqual([]);
        expect(selected).toEqual([focusPaneId]);

        await setup.mockMouse.click(29 - shift, 3, MouseButtons.RIGHT);
        await setup.renderOnce();
        expect(setup.captureCharFrame()).toContain("Select text…");
        expect(selectionKey?.("enter")).toBe(true);
        await setup.renderOnce();
        await setup.mockMouse.pressDown(29 - shift, 3, MouseButtons.LEFT);
        await setup.mockMouse.moveTo(34 - shift, 3);
        await setup.renderOnce();
        await setup.mockMouse.release(34 - shift, 3, MouseButtons.LEFT);
        await setup.renderOnce();
        expect(forwarded).toHaveLength(2);
        expect(copied).toEqual(["ELECT_"]);
        expect(setup.captureCharFrame()).not.toContain("⧉ select");
      } finally {
        setup.renderer.destroy();
      }
    },
  );

  it("projects vertical and horizontal pane resize guides through the real 160x44 shell", async () => {
    registerPaneSurface();
    const theme = createSemanticThemeSnapshot({ mode: "dark" });
    const palette = createTerminalPaletteProjection(theme);
    const run = async (
      panes: NonNullable<OpenTuiWorkspaceLayoutSnapshot["current"]>["panes"],
      gesture: { down: [number, number]; move: [number, number] },
      expected: Record<string, unknown>,
    ) => {
      const current = {
        type: "layout" as const,
        semanticWindowId: "window.main",
        windowName: "main",
        currentWindow: true,
        cols: 132,
        rows: 41,
        zoomed: false,
        paneBorderStatus: "top" as const,
        panes,
      };
      const previews: unknown[] = [];
      const submissions: unknown[] = [];
      let ingressOrdinal = 0;
      const setup = await renderForTest(
        () => (
          <ApplicationShellView
            dimensions={() => ({ width: 160, height: 44 })}
            surface={() => "terminals"}
            semantic={() => semantic()}
            generationStatus={() => "live"}
            sessions={["main"]}
            selectedSession={() => 0}
            bootstrapNote={() => null}
            paletteOpen={() => false}
            terminalRendererSource={() => ({ adapter: adapter(), rendererEpoch: 1 })}
            layout={() => ({ current, windows: [current] })}
            focusedPane={() => "pane.main"}
            rendererFocused={() => true}
            theme={theme}
            palette={palette}
            onOpenSurface={() => undefined}
            onOpenSession={() => undefined}
            onSetPaletteOpen={() => undefined}
            onSelectPane={() => undefined}
            onResizePreview={(preview) => previews.push(preview)}
            onResizePane={(preview) => submissions.push(preview)}
            onResizePointerIngress={(input) => ({
              ...input,
              gestureId: input.gestureId ?? "123e4567-e89b-42d3-a456-426614174000",
              traceId: `123e4567-e89b-42d3-a456-${String(ingressOrdinal++).padStart(12, "0")}`,
              atMicros: ingressOrdinal,
            })}
          />
        ),
        { width: 160, height: 44 },
      );
      try {
        await setup.renderOnce();
        await setup.mockMouse.pressDown(...gesture.down, MouseButtons.LEFT);
        await setup.mockMouse.moveTo(...gesture.move);
        await setup.renderOnce();
        expect(previews.at(-1)).toMatchObject(expected);
        const captured = setup.captureCharFrame().split("\n");
        const frameGuide = expected.globalGuide as {
          x: number;
          y: number;
          width: number;
          height: number;
        };
        const marker = expected.axis === "cols" ? "╎" : "╌";
        const markerCount = captured.reduce(
          (count, row) => count + [...row].filter((cell) => cell === marker).length,
          0,
        );
        expect(markerCount).toBe(frameGuide.width * frameGuide.height);
        for (let y = 0; y < frameGuide.height; y += 1)
          for (let x = 0; x < frameGuide.width; x += 1)
            expect(captured[frameGuide.y + y]?.[frameGuide.x + x]).toBe(marker);
        await setup.mockMouse.release(...gesture.move, MouseButtons.LEFT);
        await setup.renderOnce();
        expect(submissions).toHaveLength(1);
        expect(submissions[0]).toMatchObject(expected);
      } finally {
        setup.renderer.destroy();
      }
    };
    await run(
      [
        { pane: "pane.main", left: 0, top: 0, width: 65, height: 41, active: true },
        { pane: "pane.side", left: 66, top: 0, width: 66, height: 41, active: false },
      ],
      { down: [93, 10], move: [95, 10] },
      {
        semanticPaneId: "pane.main",
        axis: "cols",
        cells: 67,
        guide: { x: 65, y: 0, width: 1, height: 41 },
        globalGuide: { x: 93, y: 2, width: 1, height: 41 },
      },
    );
    await run(
      [
        { pane: "pane.main", left: 0, top: 0, width: 132, height: 20, active: true },
        { pane: "pane.lower", left: 0, top: 21, width: 132, height: 20, active: false },
      ],
      { down: [28, 22], move: [28, 24] },
      {
        semanticPaneId: "pane.main",
        axis: "rows",
        cells: 21,
        guide: { x: 0, y: 20, width: 132, height: 1 },
        globalGuide: { x: 28, y: 22, width: 132, height: 1 },
      },
    );
  });

  it("retains two 132x41 window surfaces through warm switches and an active rename", async () => {
    registerPaneSurface();
    const [theme, setTheme] = createSignal(
      createSemanticThemeSnapshot({
        mode: "dark",
        accessibility: { reducedMotion: true },
      }),
    );
    const palette = createTerminalPaletteProjection(theme());
    const tracked = trackedAdapter();
    const windowA = {
      type: "layout" as const,
      semanticWindowId: "window.a",
      windowName: "alpha",
      currentWindow: true,
      cols: 132,
      rows: 41,
      zoomed: false,
      paneBorderStatus: "top" as const,
      panes: [{ pane: "pane.main", left: 0, top: 0, width: 132, height: 41, active: true }],
    };
    const windowB = {
      ...windowA,
      semanticWindowId: "window.b",
      windowName: "beta",
      currentWindow: false,
      panes: [{ pane: "pane.logs", left: 0, top: 0, width: 132, height: 41, active: true }],
    };
    let setLayout!: (value: OpenTuiWorkspaceLayoutSnapshot) => void;
    let setFocused!: (value: string) => void;
    const Harness = () => {
      const [layout, updateLayout] = createSignal<OpenTuiWorkspaceLayoutSnapshot>({
        current: windowA,
        windows: [windowA, windowB],
      });
      const [focused, updateFocused] = createSignal("pane.main");
      setLayout = updateLayout;
      setFocused = updateFocused;
      return (
        <ApplicationShellView
          dimensions={() => ({ width: 160, height: 44 })}
          surface={() => "terminals"}
          semantic={() => semantic()}
          generationStatus={() => "live"}
          sessions={["main"]}
          selectedSession={() => 0}
          bootstrapNote={() => null}
          paletteOpen={() => false}
          terminalRendererSource={() => ({ adapter: tracked.adapter, rendererEpoch: 1 })}
          layout={layout}
          focusedPane={focused}
          rendererFocused={() => true}
          theme={theme()}
          palette={palette}
          onOpenSurface={() => undefined}
          onOpenSession={() => undefined}
          onSetPaletteOpen={() => undefined}
          onSelectPane={() => undefined}
          onResizePreview={() => undefined}
          onResizePane={() => undefined}
        />
      );
    };
    const setup = await renderForTest(() => <Harness />, { width: 160, height: 44 });
    await setup.renderOnce();
    expect(tracked.lifecycle.subscriptions).toBe(2);
    tracked.blits.length = 0;

    const inactiveA = { ...windowA, currentWindow: false };
    const activeB = { ...windowB, currentWindow: true };
    batch(() => {
      setFocused("pane.logs");
      setLayout({ current: activeB, windows: [inactiveA, activeB] });
    });
    await setup.renderOnce();
    expect(tracked.blits).toEqual([expect.objectContaining({ full: true })]);
    expect(setup.captureCharFrame()).toContain("CANONICAL-CELL");
    tracked.blits.length = 0;
    await Bun.sleep(30);
    let measuredFrames = 0;
    let measuredStage = "warm-a";
    const measuredFrameStages: string[] = [];
    const onMeasuredFrame = () => {
      measuredFrames += 1;
      measuredFrameStages.push(measuredStage);
    };
    setup.renderer.on("frame", onMeasuredFrame);
    const waitForMeasuredFrame = async (expected: number): Promise<void> => {
      const deadline = performance.now() + 250;
      while (measuredFrames < expected && performance.now() < deadline) await Bun.sleep(1);
      expect(measuredFrames).toBe(expected);
    };
    const expectQuiet = async (expected: number): Promise<void> => {
      await Bun.sleep(320);
      expect(measuredFrames).toBe(expected);
    };

    batch(() => {
      setFocused("pane.main");
      setLayout({ current: windowA, windows: [windowA, windowB] });
    });
    await waitForMeasuredFrame(1);
    await expectQuiet(1);
    expect(tracked.blits).toEqual([]);
    expect(setup.captureCharFrame()).toContain("CANONICAL-CELL");
    tracked.blits.length = 0;

    measuredStage = "warm-b";
    batch(() => {
      setFocused("pane.logs");
      setLayout({ current: activeB, windows: [inactiveA, activeB] });
    });
    await waitForMeasuredFrame(2);
    await expectQuiet(2);
    expect(tracked.blits).toEqual([]);
    expect(setup.captureCharFrame()).toContain("CANONICAL-CELL");
    tracked.blits.length = 0;

    measuredStage = "rename";
    const renamedB = { ...activeB, windowName: "renamed-beta" };
    setLayout({ current: renamedB, windows: [inactiveA, renamedB] });
    // A content-sized rename is fully painted in its first frame. Layout
    // callbacks must not schedule a second identical frame after it settles.
    await waitForMeasuredFrame(3);
    await expectQuiet(3);
    expect(setup.captureCharFrame()).toContain("renamed-beta");
    expect(tracked.blits).toEqual([]);
    expect(tracked.lifecycle.subscriptions).toBe(2);
    expect(tracked.lifecycle.unsubscriptions).toBe(0);
    expect(measuredFrameStages).toEqual(["warm-a", "warm-b", "rename"]);
    setup.renderer.off("frame", onMeasuredFrame);
    // Motion may paint chrome frames, but must not reblit or remount terminals.
    setTheme(createSemanticThemeSnapshot({ mode: "dark" }));
    await setup.renderOnce();
    tracked.blits.length = 0;
    const animatedBefore = setup.captureCharFrame();
    await Bun.sleep(180);
    expect(setup.captureCharFrame()).not.toBe(animatedBefore);
    expect(tracked.blits).toEqual([]);
    expect(tracked.lifecycle.subscriptions).toBe(2);
    expect(tracked.lifecycle.unsubscriptions).toBe(0);
    setup.renderer.destroy();
  });

  it("keeps the coherent shell and canonical framebuffer mounted through rebinding only", async () => {
    registerPaneSurface();
    const theme = createSemanticThemeSnapshot({ mode: "dark" });
    const palette = createTerminalPaletteProjection(theme);
    const fake = rendererShellClient(semantic());
    const binding = createApplicationShellBinding();
    binding.adoptGeneration({ status: "live", client: fake.client });
    const [bound, setBound] = createSignal(binding.getSnapshot());
    const stop = binding.subscribe(setBound);
    const retainedAdapter = adapter();
    const setup = await renderForTest(
      () => (
        <ApplicationShellView
          dimensions={() => ({ width: 120, height: 40 })}
          surface={() => "terminals"}
          semantic={() => bound().semantic}
          generationStatus={() => bound().status}
          sessions={["main"]}
          selectedSession={() => 0}
          bootstrapNote={() => null}
          paletteOpen={() => false}
          terminalRendererSource={() =>
            bound().status === "live" || bound().status === "rebinding"
              ? { adapter: retainedAdapter, rendererEpoch: 1 }
              : null
          }
          layout={terminalLayout}
          focusedPane={() => "pane.main"}
          theme={theme}
          palette={palette}
          onOpenSurface={() => undefined}
          onOpenSession={() => undefined}
          onSetPaletteOpen={() => undefined}
          onSelectPane={() => undefined}
          onResizePreview={() => undefined}
          onResizePane={() => undefined}
        />
      ),
      { width: 120, height: 40 },
    );

    await setup.renderOnce();
    expect(setup.captureCharFrame()).toContain("CANONICAL-CELL");
    fake.publishNull();
    binding.adoptGeneration({ status: "rebinding", client: fake.client });
    await setup.renderOnce();
    expect(setup.captureCharFrame()).toContain("CANONICAL-CELL");

    binding.adoptGeneration({ status: "unavailable", client: null });
    await setup.renderOnce();
    expect(setup.captureCharFrame()).not.toContain("CANONICAL-CELL");
    stop();
    binding.dispose();
    setup.renderer.destroy();
  });

  it("preserves one terminal owner across fresh semantic bursts and remounts only for availability or renderer identity", async () => {
    registerPaneSurface();
    const theme = createSemanticThemeSnapshot({ mode: "dark" });
    const palette = createTerminalPaletteProjection(theme);
    const first = trackedAdapter();
    const second = trackedAdapter();
    let setSurface!: (value: "home" | "terminals") => void;
    let setSemantic!: (value: ReturnType<typeof semantic>) => void;
    let setStatus!: (value: string) => void;
    let setRendererFocused!: (value: boolean) => void;
    let setSource!: (
      value: { adapter: PaneScopedTerminalAdapter; rendererEpoch: number } | null,
    ) => void;
    const setup = await renderForTest(
      () => {
        const [surface, updateSurface] = createSignal<"home" | "terminals">("terminals");
        setSurface = updateSurface;
        const [semanticProjection, setSemanticProjection] = createSignal(semantic());
        const [status, setStatusSignal] = createSignal("live");
        const [rendererFocused, setRendererFocusedSignal] = createSignal(true);
        const [source, setSourceSignal] = createSignal<{
          adapter: PaneScopedTerminalAdapter;
          rendererEpoch: number;
        } | null>({ adapter: first.adapter, rendererEpoch: 1 });
        setSemantic = setSemanticProjection;
        setStatus = setStatusSignal;
        setRendererFocused = setRendererFocusedSignal;
        setSource = setSourceSignal;
        return (
          <ApplicationShellView
            dimensions={() => ({ width: 120, height: 40 })}
            surface={surface}
            semantic={semanticProjection}
            generationStatus={status}
            sessions={["main"]}
            selectedSession={() => 0}
            bootstrapNote={() => null}
            paletteOpen={() => false}
            terminalRendererSource={() => {
              const current = source();
              return current
                ? { adapter: current.adapter, rendererEpoch: current.rendererEpoch }
                : null;
            }}
            layout={terminalLayout}
            focusedPane={() => (rendererFocused() ? "pane.main" : null)}
            rendererFocused={rendererFocused}
            theme={theme}
            palette={palette}
            onOpenSurface={() => undefined}
            onOpenSession={() => undefined}
            onSetPaletteOpen={() => undefined}
            onSelectPane={() => undefined}
            onResizePreview={() => undefined}
            onResizePane={() => undefined}
          />
        );
      },
      { width: 120, height: 40 },
    );

    await setup.renderOnce();
    expect(first.lifecycle).toEqual({ subscriptions: 1, unsubscriptions: 0, fullBlits: 1 });
    for (const notification of ["authority-release", "background", "authority-settled"]) {
      const next = structuredClone(semantic());
      next.notification = notification;
      setSemantic(next);
      await setup.renderOnce();
    }
    setStatus("rebinding");
    setSemantic(structuredClone(semantic()));
    await setup.renderOnce();
    expect(first.lifecycle).toEqual({ subscriptions: 1, unsubscriptions: 0, fullBlits: 1 });
    expect(first.blits).toEqual([
      {
        full: true,
        forceRows: null,
        writtenRows: Array.from({ length: 12 }, (_, row) => row),
      },
    ]);

    setRendererFocused(false);
    await setup.renderOnce();
    setRendererFocused(true);
    await setup.renderOnce();
    expect(first.blits.slice(1)).toEqual([
      { full: false, forceRows: [2], writtenRows: [2] },
      { full: false, forceRows: [2], writtenRows: [2] },
    ]);
    expect(first.lifecycle).toEqual({ subscriptions: 1, unsubscriptions: 0, fullBlits: 1 });

    // A fresh wrapper around the same adapter/epoch is not a renderer replacement.
    setSource({ adapter: first.adapter, rendererEpoch: 1 });
    await setup.renderOnce();
    expect(first.lifecycle).toEqual({ subscriptions: 1, unsubscriptions: 0, fullBlits: 1 });

    setSource({ adapter: first.adapter, rendererEpoch: 2 });
    await setup.renderOnce();
    expect(first.lifecycle).toEqual({ subscriptions: 2, unsubscriptions: 1, fullBlits: 2 });

    setSource({ adapter: second.adapter, rendererEpoch: 2 });
    await setup.renderOnce();
    expect(first.lifecycle.unsubscriptions).toBe(2);
    expect(second.lifecycle).toEqual({ subscriptions: 1, unsubscriptions: 0, fullBlits: 1 });

    setSurface("home");
    await setup.renderOnce();
    expect(setup.captureCharFrame()).not.toContain("CANONICAL-CELL");
    expect(second.lifecycle.unsubscriptions).toBe(0);
    setSurface("terminals");
    await setup.renderOnce();
    expect(setup.captureCharFrame()).toContain("CANONICAL-CELL");
    expect(second.lifecycle.subscriptions).toBe(1);
    expect(second.lifecycle.unsubscriptions).toBe(0);

    setSource(null);
    await setup.renderOnce();
    expect(second.lifecycle.unsubscriptions).toBe(1);
    expect(setup.captureCharFrame()).not.toContain("CANONICAL-CELL");
    setup.renderer.destroy();
  });

  it("shares grouped sidebar reads across rows and sizing while rendering catalog changes", async () => {
    const theme = createSemanticThemeSnapshot({ mode: "dark" });
    const canonical = semantic();
    let groupReads = 0;
    const [groupLabel, setGroupLabel] = createSignal("Before replacement");
    const legacyOpens: string[] = [];
    const surfaces: string[] = [];
    const setup = await renderForTest(
      () => (
        <ApplicationShellView
          dimensions={() => ({ width: 120, height: 40 })}
          surface={() => "terminals"}
          semantic={() => canonical}
          generationStatus={() => "live"}
          sessions={["main", "website"]}
          selectedSession={() => 0}
          bootstrapNote={() => null}
          paletteOpen={() => false}
          terminalRendererSource={() => null}
          layout={() => ({ current: null, windows: [] })}
          focusedPane={() => null}
          theme={theme}
          palette={createTerminalPaletteProjection(theme)}
          onOpenSurface={(name) => surfaces.push(name)}
          onOpenSession={(name) => legacyOpens.push(name)}
          onSetPaletteOpen={() => {}}
          onSelectPane={() => {}}
          onResizePreview={() => {}}
          onResizePane={() => {}}
          machineSidebar={{
            groups: () => {
              groupReads++;
              return [{ id: "remote", label: groupLabel(), state: "ready" as const, sessions: [] }];
            },
            activeMachineId: () => "remote",
            activeSessionName: () => null,
            onOpen: () => {},
            onSelectMachine: () => {},
          }}
        />
      ),
      { width: 120, height: 40 },
    );
    await setup.renderOnce();
    expect(setup.captureCharFrame()).toContain("Before replacement");
    expect(groupReads).toBe(1);
    setGroupLabel("After replacement");
    await setup.renderOnce();
    expect(setup.captureCharFrame()).toContain("After replacement");
    expect(setup.captureCharFrame()).not.toContain("Before replacement");
    expect(groupReads).toBe(2);
    setup.renderer.destroy();
  });

  it("never opens a stale flat session when grouped sidebar background receives a pointer", async () => {
    const theme = createSemanticThemeSnapshot({ mode: "dark" });
    const canonical = semantic();
    const legacyOpens: string[] = [];
    const surfaces: string[] = [];
    const projected = projectApplicationShell({
      width: 120,
      height: 40,
      preferredSidebarWidth: 28,
      shell: canonical,
      hoveredTabIndex: null,
      quitHint: "^q quit",
    });
    const setup = await renderForTest(
      () => (
        <ApplicationShellView
          dimensions={() => ({ width: 120, height: 40 })}
          surface={() => "terminals"}
          semantic={() => canonical}
          generationStatus={() => "live"}
          sessions={["main", "website"]}
          selectedSession={() => 0}
          bootstrapNote={() => null}
          paletteOpen={() => false}
          terminalRendererSource={() => null}
          layout={() => ({ current: null, windows: [] })}
          focusedPane={() => null}
          theme={theme}
          palette={createTerminalPaletteProjection(theme)}
          onOpenSurface={(name) => surfaces.push(name)}
          onOpenSession={(name) => legacyOpens.push(name)}
          onSetPaletteOpen={() => {}}
          onSelectPane={() => {}}
          onResizePreview={() => {}}
          onResizePane={() => {}}
          machineSidebar={{
            groups: () => [],
            activeMachineId: () => "remote",
            activeSessionName: () => null,
            onOpen: () => {},
            onSelectMachine: () => {},
          }}
        />
      ),
      { width: 120, height: 40 },
    );
    await setup.renderOnce();
    // A remote catalog may be empty/loading while the previous shell still has rows.
    // No NavigationRow handles these blank cells; the outer hit tester must not
    // reinterpret their coordinates as sessions belonging to the old machine.
    await setup.mockMouse.click(2, projected.layout.sidebar.y + 1, MouseButtons.LEFT);
    await setup.mockMouse.click(2, projected.layout.sidebar.y + 2, MouseButtons.LEFT);
    expect(legacyOpens).toEqual([]);
    const home = projected.tabs.find((tab) => tab.id === "home")!;
    await setup.mockMouse.click(home.span.start + 1, 0, MouseButtons.LEFT);
    expect(surfaces).toEqual(["home"]);
    setup.renderer.destroy();
  });

  it("routes tab, sidebar, and palette pointer selection through pure shell hit testing", async () => {
    const theme = createSemanticThemeSnapshot({ mode: "dark" });
    const palette = createTerminalPaletteProjection(theme);
    const canonical = semantic();
    const events: string[] = [];
    const projected = projectApplicationShell({
      width: 120,
      height: 40,
      preferredSidebarWidth: 28,
      shell: canonical,
      hoveredTabIndex: null,
      quitHint: "^q quit",
    });
    const setup = await renderForTest(
      () => (
        <ApplicationShellView
          dimensions={() => ({ width: 120, height: 40 })}
          surface={() => "terminals"}
          semantic={() => canonical}
          generationStatus={() => "live"}
          sessions={["main", "website"]}
          selectedSession={() => 0}
          bootstrapNote={() => null}
          paletteOpen={() => false}
          terminalRendererSource={() => null}
          layout={() => ({ current: null, windows: [] })}
          focusedPane={() => null}
          theme={theme}
          palette={palette}
          onOpenSurface={(surface, source) => events.push(`${source}:${surface}`)}
          onOpenSession={(session, source) => events.push(`${source}:session:${session}`)}
          onSetPaletteOpen={(open, source) => events.push(`${source}:palette:${open}`)}
          onSelectPane={() => undefined}
          onResizePreview={() => undefined}
          onResizePane={() => undefined}
        />
      ),
      { width: 120, height: 40 },
    );
    await setup.renderOnce();

    const home = projected.tabs.find((tab) => tab.id === "home")!;
    await setup.mockMouse.click(home.span.start + 1, 0, MouseButtons.LEFT);
    await setup.mockMouse.click(2, projected.layout.sidebar.y + 2, MouseButtons.LEFT);
    await setup.mockMouse.click(
      projected.layout.sidebar.x + projected.sidebarHint.buttonSpan.start,
      projected.layout.sidebar.y + projected.layout.sidebar.height - 1,
      MouseButtons.LEFT,
    );

    expect(events).toEqual(["mouse:home", "mouse:session:website", "mouse:palette:true"]);
    setup.renderer.destroy();
  });

  it.each([false, true, "global"] as const)(
    "opens an agent's exact pane from the sidebar (grouped: %s)",
    async (grouped) => {
      const theme = createSemanticThemeSnapshot({ mode: "dark" });
      const palette = createTerminalPaletteProjection(theme);
      const canonical = semantic();
      const opened: string[] = [];
      const projected = projectApplicationShell({
        width: 120,
        height: 40,
        preferredSidebarWidth: 28,
        shell: canonical,
        hoveredTabIndex: null,
        quitHint: "^q quit",
      });
      const setup = await renderForTest(
        () => (
          <ApplicationShellView
            machineSidebar={
              grouped
                ? {
                    groups: () => [
                      {
                        id: "remote",
                        label: "Remote",
                        state: "ready",
                        sessions: [{ id: "s", name: "main", paneCount: 1 }],
                        ...(grouped === "global"
                          ? {
                              agents: [
                                {
                                  id: "codex",
                                  name: "Codex",
                                  sessionName: "main",
                                  paneId: "pane.main",
                                  activity: "running" as const,
                                  attention: false,
                                },
                              ],
                            }
                          : {}),
                      },
                    ],
                    activeMachineId: () => "remote",
                    activeSessionName: () => "main",
                    onOpen: () => opened.push("wrong-session-route"),
                    onSelectMachine: () => {},
                    onBlur: () => opened.push("blur-machines"),
                    onOpenAgent: (machine, session, pane, source) => {
                      expect(machine).toBe("remote");
                      opened.push(`${source}:${session}:${pane}`);
                    },
                  }
                : undefined
            }
            dimensions={() => ({ width: 120, height: 40 })}
            surface={() => "terminals"}
            semantic={() => canonical}
            generationStatus={() => "live"}
            sessions={["main", "website"]}
            selectedSession={() => 0}
            bootstrapNote={() => null}
            paletteOpen={() => false}
            terminalRendererSource={() => null}
            layout={() => ({ current: null, windows: [] })}
            focusedPane={() => null}
            theme={theme}
            palette={palette}
            onOpenSurface={() => undefined}
            onOpenSession={() => undefined}
            onOpenAgent={(sessionName, paneId, source) =>
              opened.push(`${source}:${sessionName}:${paneId}`)
            }
            onSetPaletteOpen={() => undefined}
            onSelectPane={() => undefined}
            onResizePreview={() => undefined}
            onResizePane={() => undefined}
          />
        ),
        { width: 120, height: 40 },
      );
      await setup.renderOnce();

      const agentRow = setup
        .captureCharFrame()
        .split("\n")
        .findIndex((line) => line.includes("Codex"));
      expect(agentRow).toBeGreaterThan(0);
      expect(
        setup
          .captureCharFrame()
          .split("\n")
          .filter((line) => line.includes("Codex")),
      ).toHaveLength(1);
      expect(setup.captureCharFrame()).toContain("Agents");
      await setup.mockMouse.click(projected.layout.sidebar.x + 2, agentRow, MouseButtons.LEFT);

      expect(opened).toEqual(
        grouped ? ["blur-machines", "mouse:main:pane.main"] : ["mouse:main:pane.main"],
      );
      setup.renderer.destroy();
    },
  );

  it("routes focused session and agent rows through the same typed keyboard intents", async () => {
    const theme = createSemanticThemeSnapshot({ mode: "dark" });
    const palette = createTerminalPaletteProjection(theme);
    const base = semantic();
    const agentFocused = {
      ...base,
      focus: { ...base.focus, zone: "sidebar" as const, appFocusedPaneId: "pane.main" },
    };
    const sessionFocused = {
      ...base,
      focus: { ...base.focus, zone: "sidebar" as const, appFocusedPaneId: null },
    };
    let selectProjection!: (projection: typeof agentFocused) => void;
    const events: string[] = [];
    function Harness() {
      const [projection, setProjection] = createSignal(agentFocused);
      selectProjection = setProjection;
      return (
        <KeyboardRouteTestHost>
          <ApplicationShellView
            dimensions={() => ({ width: 120, height: 40 })}
            surface={() => "terminals"}
            semantic={projection}
            generationStatus={() => "live"}
            sessions={["main", "website"]}
            selectedSession={() => 0}
            bootstrapNote={() => null}
            paletteOpen={() => false}
            terminalRendererSource={() => null}
            layout={() => ({ current: null, windows: [] })}
            focusedPane={() => null}
            theme={theme}
            palette={palette}
            onOpenSurface={() => undefined}
            onOpenSession={(session, source) => events.push(`${source}:session:${session}`)}
            onOpenAgent={(session, pane, source) =>
              events.push(`${source}:agent:${session}:${pane}`)
            }
            onSetPaletteOpen={() => undefined}
            onSelectPane={() => undefined}
            onResizePreview={() => undefined}
            onResizePane={() => undefined}
          />
        </KeyboardRouteTestHost>
      );
    }
    const setup = await renderForTest(() => <Harness />, { width: 120, height: 40 });
    await setup.renderOnce();
    await setup.mockInput.pressEnter();
    selectProjection(sessionFocused);
    await setup.renderOnce();
    await setup.mockInput.pressEnter();
    expect(events).toEqual(["keyboard:agent:main:pane.main", "keyboard:session:main"]);
    setup.renderer.destroy();
  });

  it("activates the selected minimal palette destination by pointer", async () => {
    const theme = createSemanticThemeSnapshot({ mode: "dark" });
    const palette = createTerminalPaletteProjection(theme);
    const activated: string[] = [];
    const setup = await renderForTest(
      () => (
        <ApplicationShellView
          dimensions={() => ({ width: 120, height: 40 })}
          surface={() => "home"}
          semantic={() => semantic()}
          generationStatus={() => "live"}
          sessions={["main"]}
          selectedSession={() => 0}
          bootstrapNote={() => null}
          paletteOpen={() => true}
          paletteSelection={() => 1}
          terminalRendererSource={() => null}
          layout={() => ({ current: null, windows: [] })}
          focusedPane={() => null}
          theme={theme}
          palette={palette}
          onOpenSurface={() => undefined}
          onOpenSession={() => undefined}
          onSetPaletteOpen={() => undefined}
          onPaletteActivate={(surface, source) => activated.push(`${source}:${surface}`)}
          onSelectPane={() => undefined}
          onResizePreview={() => undefined}
          onResizePane={() => undefined}
        />
      ),
      { width: 120, height: 40 },
    );
    await setup.renderOnce();
    expect(setup.captureCharFrame()).toContain("  Terminals ");
    await setup.mockMouse.click(
      33,
      setup
        .captureCharFrame()
        .split("\n")
        .findIndex((line) => line.includes("  Terminals ")),
      MouseButtons.LEFT,
    );
    expect(activated).toEqual(["mouse:terminals"]);
    setup.renderer.destroy();
  });

  it("routes the palette agent row through the same exact semantic target as the sidebar", async () => {
    const theme = createSemanticThemeSnapshot({ mode: "dark" });
    const palette = createTerminalPaletteProjection(theme);
    const opened: string[] = [];
    const setup = await renderForTest(
      () => (
        <ApplicationShellView
          dimensions={() => ({ width: 120, height: 40 })}
          surface={() => "terminals"}
          semantic={() => semantic()}
          generationStatus={() => "live"}
          sessions={["main"]}
          selectedSession={() => 0}
          bootstrapNote={() => null}
          paletteOpen={() => true}
          paletteSelection={() =>
            applicationPaletteCommands(semantic()).findIndex(
              (command) => typeof command === "object" && command.kind === "jump-agent",
            )
          }
          terminalRendererSource={() => null}
          layout={() => ({ current: null, windows: [] })}
          focusedPane={() => null}
          theme={theme}
          palette={palette}
          onOpenSurface={() => undefined}
          onOpenSession={() => undefined}
          onSetPaletteOpen={() => undefined}
          onPaletteActivate={(command, source) => {
            if (typeof command === "object")
              opened.push(`${source}:${command.sessionName}:${command.paneId}`);
          }}
          onSelectPane={() => undefined}
          onResizePreview={() => undefined}
          onResizePane={() => undefined}
        />
      ),
      { width: 120, height: 40 },
    );
    await setup.renderOnce();

    expect(setup.captureCharFrame()).toContain("Jump to Codex · main");
    await setup.mockMouse.click(
      33,
      setup
        .captureCharFrame()
        .split("\n")
        .findIndex((line) => line.includes("Jump to Codex")),
      MouseButtons.LEFT,
    );
    expect(opened).toEqual(["mouse:main:pane.main"]);
    setup.renderer.destroy();
  });

  it("closes on an outside pointer without leaking through to terminal or shell chrome", async () => {
    registerPaneSurface();
    const theme = createSemanticThemeSnapshot({ mode: "dark" });
    const palette = createTerminalPaletteProjection(theme);
    const events: string[] = [];
    const selected: string[] = [];
    const terminalInputs: unknown[] = [];
    const setup = await renderForTest(
      () => (
        <ApplicationShellView
          dimensions={() => ({ width: 120, height: 40 })}
          surface={() => "terminals"}
          semantic={() => semantic()}
          generationStatus={() => "live"}
          sessions={["main"]}
          selectedSession={() => 0}
          bootstrapNote={() => null}
          paletteOpen={() => true}
          paletteSelection={() => 0}
          terminalRendererSource={() => ({ adapter: adapter(), rendererEpoch: 1 })}
          layout={terminalLayout}
          focusedPane={() => "pane.main"}
          theme={theme}
          palette={palette}
          onOpenSurface={(surface, source) => events.push(`${source}:${surface}`)}
          onOpenSession={() => undefined}
          onSetPaletteOpen={(open, source) => events.push(`${source}:palette:${open}`)}
          onPaletteActivate={(surface, source) => events.push(`${source}:activate:${surface}`)}
          onSelectPane={(paneId) => selected.push(paneId)}
          onResizePreview={() => undefined}
          onResizePane={() => undefined}
          onTerminalInput={(_paneId, input) => terminalInputs.push(input)}
        />
      ),
      { width: 120, height: 40 },
    );
    await setup.renderOnce();
    await setup.mockMouse.click(1, 10, MouseButtons.LEFT);
    expect(events).toEqual(["mouse:palette:false"]);
    expect(selected).toEqual([]);
    expect(terminalInputs).toEqual([]);
    setup.renderer.destroy();
  });

  it("reacts palette geometry through narrow live resizes", async () => {
    const theme = createSemanticThemeSnapshot({ mode: "dark" });
    const palette = createTerminalPaletteProjection(theme);
    let setDimensions!: (value: { width: number; height: number }) => void;
    const setup = await renderForTest(
      () => {
        const [dimensions, setDimensionsSignal] = createSignal({ width: 28, height: 9 });
        setDimensions = setDimensionsSignal;
        return (
          <ApplicationShellView
            dimensions={dimensions}
            surface={() => "home"}
            semantic={() => semantic("home")}
            generationStatus={() => "live"}
            sessions={["main"]}
            selectedSession={() => 0}
            bootstrapNote={() => null}
            paletteOpen={() => true}
            paletteSelection={() => 0}
            terminalRendererSource={() => null}
            layout={() => ({ current: null, windows: [] })}
            focusedPane={() => null}
            theme={theme}
            palette={palette}
            onOpenSurface={() => undefined}
            onOpenSession={() => undefined}
            onSetPaletteOpen={() => undefined}
            onSelectPane={() => undefined}
            onResizePreview={() => undefined}
            onResizePane={() => undefined}
          />
        );
      },
      { width: 28, height: 9 },
    );
    await setup.renderOnce();
    const initial = setup.captureCharFrame();
    expectFrameBounds(initial, 28, 9);
    expect(initial).toContain("Command palette");
    expect(trimFrameRight(initial)).toMatchSnapshot();

    setDimensions({ width: 20, height: 7 });
    setup.renderer.resize(20, 7);
    await setup.renderOnce();
    const resized = setup.captureCharFrame();
    expectFrameBounds(resized, 20, 7);
    expect(resized).toContain("Commands");
    // A 20x7 viewport has room for query + one result; selection scrolls that slot.
    expect(resized).toContain("Home");
    expect(trimFrameRight(resized)).toMatchSnapshot();
    setup.renderer.destroy();
  });

  it("maps the production chrome keyboard contract without consuming terminal keys", () => {
    expect(applicationShellKeyAction({ name: "f10", eventType: "press" }, false)).toBe(
      "sidebar-toggle",
    );
    expect(applicationShellKeyAction({ name: "f10", shift: true }, false)).toBeNull();
    expect(applicationShellKeyAction({ name: "f10", eventType: "release" }, false)).toBeNull();
    expect(applicationShellKeyAction({ name: "f1" }, false)).toBe("home");
    expect(applicationShellKeyAction({ name: "F2" }, false)).toBe("terminals");
    expect(applicationShellKeyAction({ name: "f5" }, false)).toBe("palette-open");
    expect(applicationShellKeyAction({ name: "escape" }, true)).toBe("palette-close");
    expect(applicationShellKeyAction({ name: "escape" }, false)).toBeNull();
    expect(applicationShellKeyAction({ name: "a" }, false)).toBeNull();
    expect(applicationPaletteKeyAction({ name: "down" }, true, 0)).toEqual({
      kind: "select",
      index: 1,
    });
    expect(applicationPaletteKeyAction({ name: "up" }, true, 1)).toEqual({
      kind: "select",
      index: 0,
    });
    expect(applicationPaletteKeyAction({ name: "up" }, true, 0)).toEqual({
      kind: "select",
      index: applicationPaletteCommands(null).length - 1,
    });
    expect(applicationPaletteKeyAction({ name: "enter" }, true, 1)).toEqual({
      kind: "activate",
      command: "terminals",
    });
    expect(applicationPaletteKeyAction({ name: "escape" }, true, 1)).toEqual({ kind: "close" });
    expect(applicationPaletteKeyAction({ name: "a" }, true, 1)).toBeNull();
  });

  it("keeps canonical agent status textual in narrow pane and window chrome", () => {
    expect(terminalAgentStatusLabel("running")).toBe("WORKING");
    expect(terminalAgentStatusLabel("waiting")).toBe("BLOCKED");
    expect(terminalAgentStatusLabel("complete")).toBe("DONE");
    expect(terminalAgentStatusLabel("failed")).toBe("FAILED");
    expect(terminalAgentStatusLabel("disconnected")).toBe("DISCONNECTED");
    expect(
      terminalPaneChromeLabel("pane.main", true, 22, {
        name: "Codex",
        activity: "running",
        attention: false,
      }),
    ).toBe("● Codex [WORKING]");
    expect(
      terminalPaneChromeLabel("pane.main", false, 9, {
        name: "Codex",
        activity: "disconnected",
        attention: false,
      }),
    ).toBe("○ DISCON…");
  });

  it("preserves canonical attention while prioritizing mixed window activity", async () => {
    registerPaneSurface();
    const theme = createSemanticThemeSnapshot({
      mode: "dark",
      accessibility: { reducedMotion: true },
    });
    const palette = createTerminalPaletteProjection(theme);
    const base = semantic();
    const mixed = {
      ...base,
      sidebar: {
        ...base.sidebar,
        agents: [
          {
            id: "agent.codex",
            name: "Codex",
            harness: "codex" as const,
            activity: "running" as const,
            paneId: "pane.main",
            attention: false,
          },
          {
            id: "agent.scout",
            name: "Scout",
            harness: "claude-code" as const,
            activity: "idle" as const,
            paneId: "pane.secondary",
            attention: true,
          },
        ],
      },
    };
    const setup = await renderForTest(
      () => (
        <ApplicationShellView
          dimensions={() => ({ width: 120, height: 40 })}
          surface={() => "terminals"}
          semantic={() => mixed}
          generationStatus={() => "live"}
          sessions={["main"]}
          selectedSession={() => 0}
          bootstrapNote={() => null}
          paletteOpen={() => false}
          terminalRendererSource={() => ({ adapter: adapter(), rendererEpoch: 1 })}
          layout={mixedAgentLayout}
          focusedPane={() => "pane.main"}
          theme={theme}
          palette={palette}
          onOpenSurface={() => undefined}
          onOpenSession={() => undefined}
          onSetPaletteOpen={() => undefined}
          onSelectPane={() => undefined}
          onResizePreview={() => undefined}
          onResizePane={() => undefined}
        />
      ),
      { width: 120, height: 40 },
    );
    await setup.renderOnce();
    const frame = setup.captureCharFrame();
    expect(frame.split("\n")[1]).toContain("main");
    expect(frame.split("\n")[1]).toContain("workin…");
    expect(frame.split("\n")[2]).toContain("Codex");
    expect(frame.split("\n")[2]).toContain("● Working");
    expect(frame).toContain("! Scout");
    expect(frame).toContain("[IDLE]");
    expect(frame).toContain("● Codex [WORKING]");
    expect(frame).toContain("! Scout ! [IDLE]");
    // The trusted live catalog, not an unrelated semantic display label, owns session routes.
    expect(frame).not.toContain("website");
    expect(shellChromeSnapshot(frame)).toMatchSnapshot();
    setup.renderer.destroy();
  });

  it("routes a production window-strip click to the exact canonical link selector", async () => {
    registerPaneSurface();
    const theme = createSemanticThemeSnapshot({ mode: "dark" });
    const palette = createTerminalPaletteProjection(theme);
    const canonical = semantic();
    const selected: unknown[] = [];
    let createdWindows = 0;
    const shell = projectApplicationShell({
      width: 120,
      height: 40,
      preferredSidebarWidth: 28,
      shell: canonical,
      hoveredTabIndex: null,
      quitHint: "^q quit",
    });
    const setup = await renderForTest(
      () => (
        <ApplicationShellView
          dimensions={() => ({ width: 120, height: 40 })}
          surface={() => "terminals"}
          semantic={() => canonical}
          generationStatus={() => "live"}
          sessions={["main"]}
          selectedSession={() => 0}
          bootstrapNote={() => null}
          paletteOpen={() => false}
          terminalRendererSource={() => ({ adapter: adapter(), rendererEpoch: 1 })}
          layout={twoWindowLayout}
          focusedPane={() => "pane.main"}
          theme={theme}
          palette={palette}
          onOpenSurface={() => undefined}
          onOpenSession={() => undefined}
          onSetPaletteOpen={() => undefined}
          onCreateWindow={() => {
            createdWindows += 1;
          }}
          onSelectPane={() => {
            throw new Error("window tabs must preserve native active pane");
          }}
          onSelectWindowLink={(target) => selected.push(target)}
          onResizePreview={() => undefined}
          onResizePane={() => undefined}
        />
      ),
      { width: 120, height: 40 },
    );
    await setup.renderOnce();

    const windowProjection = windowTabBarLayout(
      [
        {
          id: "window.main",
          windowIndex: 0,
          title: "main",
          agentStatus: "working",
        },
        { id: "window.logs", windowIndex: 1, title: "logs" },
      ],
      "window.main",
      shell.content.width,
      "+ New window",
    );
    await setup.mockMouse.click(shell.content.x + 1, shell.content.y, MouseButtons.LEFT);
    await setup.mockMouse.click(
      shell.content.x + windowProjection.visible[0]!.width + 1,
      shell.content.y,
      MouseButtons.LEFT,
    );
    await setup.mockMouse.click(
      shell.content.x + shell.content.width - 2,
      shell.content.y,
      MouseButtons.LEFT,
    );
    expect(selected).toEqual(
      twoWindowLayout().windowLinks.links.map((link) => ({
        linkId: link.linkId,
        liveSessionId: twoWindowLayout().windowLinks.liveSessionId,
        linkRevision: 1,
        expectedSemanticWindowId: link.semanticWindowId,
      })),
    );
    expect(createdWindows).toBe(1);
    setup.renderer.destroy();
  });
});

const unavailableHostPalette: ApplicationTerminalPaletteSnapshot = {
  availability: "unavailable",
  detectedMode: "dark",
  palette: [],
  defaultForeground: null,
  defaultBackground: null,
  cursorColor: null,
  mouseForeground: null,
  mouseBackground: null,
  tekForeground: null,
  tekBackground: null,
  highlightBackground: null,
  highlightForeground: null,
  capabilities: null,
  signature: "fixture-unavailable",
};

describe("production appearance picker", () => {
  for (const mode of ["dark", "light"] as const)
    for (const width of [80, 28]) {
      it(`${mode} ${width}: mouse preview, keyboard cancel, and modal focus`, async () => {
        let owner!: ReturnType<typeof createAppearanceOwner>;
        const restored: string[] = [];
        const leaked: string[] = [];
        const setup = await renderForTest(
          () => {
            owner = createAppearanceOwner(
              parseAppConfig({ theme: { mode } }),
              Object.assign(new EventEmitter(), { themeMode: "dark" as const }),
              {
                getSnapshot: () => unavailableHostPalette,
                subscribe: () => () => {},
                dispose: () => {},
                refresh: async () => {},
                ready: Promise.resolve(),
              },
            );
            owner.openPicker();
            onCleanup(owner.dispose);
            useKeyboard((event) => {
              if (!owner.handlePickerKey(event)) leaked.push(event.name);
            });
            usePaste(() => {
              if (!owner.pickerOpen()) leaked.push("paste");
            });
            return (
              <ApplicationShellOverlayStack
                width={width}
                height={18}
                focusedOwner="pane-a"
                isFocusMounted={() => true}
                restoreFocus={(id) => restored.push(id)}
                onIntent={owner.cancelPicker}
                layers={appearanceDialogLayer(owner, width, 18)}
              />
            );
          },
          { width, height: 18 },
        );
        await setup.renderOnce();
        expect(setup.captureCharFrame()).toContain("Themes");
        const contrastLines = setup.captureCharFrame().split("\n");
        const contrastY = contrastLines.findIndex((line) => line.includes("Contrast:"));
        await setup.mockMouse.click(
          contrastLines[contrastY]!.indexOf("Contrast:"),
          contrastY,
          MouseButtons.LEFT,
        );
        await setup.renderOnce();
        expect(owner.automaticContrast()).toBe(false);
        setup.renderer.keyInput.emit("keypress", {
          name: "a",
          ctrl: true,
          meta: false,
          shift: false,
        });
        await setup.renderOnce();
        expect(owner.automaticContrast()).toBe(true);
        expect(owner.pickerQuery()).toBe("");
        owner.toggleAutomaticContrast();
        const lines = setup.captureCharFrame().split("\n");
        const y = lines.findIndex((line) => line.includes("Light"));
        await setup.mockMouse.click(lines[y]!.indexOf("Light"), y, MouseButtons.LEFT);
        await setup.renderOnce();
        expect(owner.theme().setting).toBe("light");
        expect(setup.captureCharFrame()).toContain(mode === "dark" ? "● Dark" : "● Light");
        expect(restored).toEqual([]);
        setup.renderer.keyInput.emit("paste", { bytes: Buffer.from("DO_NOT_SEND") });
        setup.renderer.keyInput.emit("keypress", {
          name: "escape",
          ctrl: false,
          meta: false,
          shift: false,
        });
        await setup.renderOnce();
        expect(owner.theme().setting).toBe(mode);
        expect(owner.automaticContrast()).toBe(true);
        expect(owner.pickerOpen()).toBe(false);
        expect(restored).toEqual(["pane-a"]);
        expect(leaked).toEqual([]);
        setup.renderer.destroy();
      });
    }
});

describe("theme library viewport", () => {
  for (const height of [10, 18])
    it(`keeps every selected preset visible at height ${height}`, async () => {
      let owner!: ReturnType<typeof createAppearanceOwner>;
      const setup = await renderForTest(
        () => {
          owner = createAppearanceOwner(
            parseAppConfig({}),
            Object.assign(new EventEmitter(), { themeMode: "dark" as const }),
            {
              getSnapshot: () => unavailableHostPalette,
              subscribe: () => () => {},
              dispose: () => {},
              refresh: async () => {},
              ready: Promise.resolve(),
            },
          );
          owner.openPicker();
          onCleanup(owner.dispose);
          return (
            <ApplicationShellOverlayStack
              width={48}
              height={height}
              focusedOwner="pane-a"
              isFocusMounted={() => true}
              restoreFocus={() => {}}
              onIntent={owner.cancelPicker}
              layers={appearanceDialogLayer(owner, 48, height)}
            />
          );
        },
        { width: 48, height },
      );
      try {
        for (const option of owner.pickerOptions()) {
          owner.preview(option.id);
          await setup.renderOnce();
          expect(setup.captureCharFrame()).toContain(option.name);
          expectFrameBounds(setup.captureCharFrame(), 48, height);
        }
      } finally {
        setup.renderer.destroy();
      }
    });
});

it("hides machine navigation on attached Home and ignores its former session hit targets", async () => {
  const [surface, setSurface] = createSignal<"home" | "terminals">("home");
  const calls: string[] = [];
  const [sidebarVisible, setSidebarVisible] = createSignal(true);
  const theme = createSemanticThemeSnapshot({ mode: "dark" });
  const setup = await renderForTest(
    () => (
      <ApplicationShellView
        dimensions={() => ({ width: 120, height: 30 })}
        surface={surface}
        sidebarVisible={sidebarVisible()}
        semantic={() => semantic()}
        generationStatus={() => "live"}
        sessions={["main"]}
        selectedSession={() => 0}
        bootstrapNote={() => null}
        paletteOpen={() => false}
        terminalRendererSource={() => null}
        layout={terminalLayout}
        focusedPane={() => null}
        theme={theme}
        palette={createTerminalPaletteProjection(theme)}
        onOpenSurface={setSurface}
        onOpenSession={() => calls.push("session")}
        onSetPaletteOpen={() => {}}
        onSelectPane={() => {}}
        onResizePreview={() => {}}
        onResizePane={() => {}}
        machineSidebar={{
          groups: () => [
            {
              id: "local",
              label: "Home-hidden-machine",
              state: "ready",
              sessions: [{ id: "main", name: "main", paneCount: 1 }],
            },
          ],
          activeMachineId: () => "local",
          activeSessionName: () => "main",
          onOpen: () => calls.push("machine-session"),
          onSelectMachine: () => calls.push("machine"),
        }}
      />
    ),
    { width: 120, height: 30 },
  );
  try {
    await setup.renderOnce();
    expect(setup.captureCharFrame()).toContain("tmux-ide");
    expect(setup.captureCharFrame()).not.toContain("Home-hidden-machine");
    await setup.mockMouse.click(4, 3, MouseButtons.LEFT);
    expect(calls).toEqual([]);
    setSurface("terminals");
    await setup.renderOnce();
    expect(setup.captureCharFrame()).toContain("Home-hidden-machine");
    setSidebarVisible(false);
    await setup.renderOnce();
    expect(setup.captureCharFrame()).not.toContain("Home-hidden-machine");
    await setup.mockMouse.click(4, 3, MouseButtons.LEFT);
    expect(calls).toEqual([]);
    setSidebarVisible(true);
    await setup.renderOnce();
    expect(setup.captureCharFrame()).toContain("Home-hidden-machine");
    setSurface("home");
    await setup.renderOnce();
    expect(setup.captureCharFrame()).not.toContain("Home-hidden-machine");
    expectFrameBounds(setup.captureCharFrame(), 120, 30);
  } finally {
    setup.renderer.destroy();
  }
});

it("clears sidebar focus on Home, including focus restored by a dismissed machine dialog", async () => {
  const [surface, setSurface] = createSignal<"home" | "terminals">("home");
  const [focused, setFocused] = createSignal(true);
  const [sidebarVisible, setSidebarVisible] = createSignal(true);
  const setup = await renderForTest(
    () => {
      createHomeSidebarFocusGuard(surface, focused, () => setFocused(false), sidebarVisible);
      return <text>Home focus guard</text>;
    },
    { width: 24, height: 2 },
  );
  try {
    await setup.renderOnce();
    expect(focused()).toBe(false);
    setFocused(true);
    await setup.renderOnce();
    expect(focused()).toBe(false);
    setSurface("terminals");
    setFocused(true);
    await setup.renderOnce();
    expect(focused()).toBe(true);
    setSidebarVisible(false);
    await setup.renderOnce();
    expect(focused()).toBe(false);
    setSurface("home");
    await setup.renderOnce();
    expect(focused()).toBe(false);
  } finally {
    setup.renderer.destroy();
  }
});
