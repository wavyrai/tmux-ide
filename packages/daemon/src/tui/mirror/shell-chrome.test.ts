import { describe, expect, it } from "vitest";
import {
  type ShellChromeView,
  contextStatusPresentation,
  contextStatusTone,
  shellChromeLayout,
  shellChromeVariant,
  shellNavigationPresentation,
  shellOverlayWidth,
  shellSidebarHint,
  shellStatusLine,
  shellSurfaceTabs,
  shellVisualPalette,
} from "./shell-chrome.ts";
import stringWidth from "string-width";
import {
  colorToThemeBytes,
  createSemanticThemeSnapshot,
  createSemanticThemeStore,
  type ResolvedThemeMode,
  type ThemeModeSource,
} from "./theme.ts";

function key(color: Parameters<typeof colorToThemeBytes>[0]): string {
  return colorToThemeBytes(color).join(",");
}

const views: readonly ShellChromeView[] = [
  { id: "home", title: "Home", glyph: "⌂", shortcut: { key: "f1", label: "F1" } },
  { id: "terminal", title: "Terminal", glyph: "❯", shortcut: { key: "f2", label: "F2" } },
  { id: "files", title: "Files", glyph: "▤", shortcut: { key: "f3", label: "F3" } },
  { id: "diff", title: "Diff", glyph: "±", shortcut: { key: "f4", label: "F4" } },
  { id: "missions", title: "Missions", glyph: "◆", shortcut: { key: "f6", label: "F6" } },
];

describe("shell chrome responsive projection", () => {
  it.each([
    ["wide", ["project", "session", "mode", "pane"], "Commands"],
    ["standard", ["session", "mode"], "Commands"],
    ["compact", ["session"], ""],
  ] as const)("prioritizes contextual status segments for %s", (variant, ids, hintLabel) => {
    const presentation = contextStatusPresentation({
      variant,
      project: "tmux-ide",
      session: "calm-lynx",
      mode: "Terminals",
      pane: "Claude Code",
      connectionState: "connected",
      notification: "ready",
    });
    expect(presentation.location.map((segment) => segment.id)).toEqual(ids);
    expect(presentation.location.find((segment) => segment.id === "session")?.essential).toBe(true);
    expect(presentation.activity).toEqual({ label: "Live", tone: "neutral", attention: false });
    expect(presentation.hints).toEqual([{ keys: "F5", label: hintLabel, command: "commands" }]);
  });

  it("suppresses discovery chatter and keeps connection failures ahead of success feedback", () => {
    const base = {
      variant: "wide",
      project: "web",
      session: "main",
      mode: "Terminals",
      connectionState: "connected",
    } as const;
    expect(
      contextStatusPresentation({ ...base, notification: "Live tmux session discovered" }).activity
        .label,
    ).toBe("Live");
    expect(
      contextStatusPresentation({
        ...base,
        connectionState: "disconnected",
        notification: "Connection unavailable",
        transient: "Copied",
      }).activity.label,
    ).toBe("Connection unavailable");
    expect(
      contextStatusPresentation({ ...base, notification: "Input unavailable", transient: "Copied" })
        .activity.label,
    ).toBe("Input unavailable");
  });

  it("gives bounded transient activity priority over persistent status", () => {
    expect(
      contextStatusPresentation({
        variant: "wide",
        project: "tmux-ide",
        session: "calm-lynx",
        mode: "Terminals",
        connectionState: "connected",
        notification: "Live tmux session discovered",
        transient: "split pane right",
      }).activity,
    ).toEqual({ label: "split pane right", tone: "done", attention: false });
  });

  it.each([
    ["connected", "Live", "neutral", false],
    ["reconnecting", "Reconnecting", "warning", false],
    ["connected", "daemon degraded", "blocked", true],
    ["connected", "agent needs attention", "warning", true],
    ["connected", "resizing pane", "accent", false],
    ["connected", "selection copied", "accent", false],
    ["connected", "close pane confirmation", "warning", true],
    ["connected", "window created", "done", false],
  ] as const)("maps %s / %s to a deliberate %s status tone", (state, message, tone, attention) => {
    expect(contextStatusTone(message, state)).toEqual({ tone, attention });
  });

  it.each([
    [80, 24, "compact", 20],
    [120, 40, "standard", 28],
    [200, 60, "wide", 28],
  ] as const)("projects %sx%s as %s", (width, height, variant, sidebarWidth) => {
    const layout = shellChromeLayout(width, height, 28);
    expect(layout.variant).toBe(variant);
    expect(layout.sidebar.width).toBe(sidebarWidth);
    expect(layout.main.x).toBe(layout.sidebar.width);
    expect(layout.main.width + layout.sidebar.width).toBe(width);
    expect(layout.paletteWidth).toBe(shellOverlayWidth(width, variant, "palette"));
    expect(layout.dialogWidth).toBe(shellOverlayWidth(width, variant, "dialog"));
  });

  it.each([0, 1, 12, 20, 32, 48])("keeps chrome inside a %s-column viewport", (width) => {
    const layout = shellChromeLayout(width, 24, 28);
    for (const rect of [layout.tabbar, layout.sidebar, layout.main, layout.status]) {
      expect(rect.x).toBeGreaterThanOrEqual(0);
      expect(rect.width).toBeGreaterThanOrEqual(0);
      expect(rect.x + rect.width).toBeLessThanOrEqual(width);
    }
    expect(layout.main.width).toBeGreaterThanOrEqual(Math.ceil((width * 2) / 3));
    expect(layout.paletteWidth).toBeLessThanOrEqual(width);
    expect(layout.dialogWidth).toBeLessThanOrEqual(width);
  });

  it("keeps surface tab labels and spans deterministic by variant", () => {
    const compact = shellSurfaceTabs(views, "files", "compact", 1);
    expect(compact.map((tab) => tab.label)).toEqual([" F1  ", " F2  ", " F3  ", " F4  ", " F6  "]);
    expect(compact[1]!.hovered).toBe(true);
    expect(compact[2]!.selected).toBe(true);
    expect(compact.map((tab) => tab.span.start)).toEqual([0, 5, 10, 15, 20]);

    const navigation = shellNavigationPresentation("wide", true);
    const wide = shellSurfaceTabs(views, "missions", "wide", null, new Set(), {
      startX: navigation.width,
      navigationFocused: true,
    });
    expect(wide[0]!.label).toContain("F1");
    expect(wide[4]!.label).toContain("F6");
    expect(wide[4]!.selected).toBe(true);
    expect(wide[4]!.focused).toBe(true);
    expect(wide[0]!.span.start).toBe(navigation.width);

    const canvasOwned = shellSurfaceTabs(views, "terminal", "wide", null);
    expect(canvasOwned[1]).toMatchObject({ selected: true, focused: false });
  });

  it("keeps attention inside fixed-width tab labels and spans", () => {
    const alerted = shellSurfaceTabs(views, "terminal", "standard", null, new Set(["terminal"]));
    const normal = shellSurfaceTabs(views, "terminal", "standard", null);
    expect(alerted[1]!.label).toBe(" F2 Terminal ! ");
    expect(alerted[1]!.span).toEqual(normal[1]!.span);
    expect(alerted[2]!.span).toEqual(normal[2]!.span);
    expect(alerted.map((tab) => tab.span.start)).toEqual(normal.map((tab) => tab.span.start));
  });

  it.each([
    ["compact", 16, "^q quit"],
    ["compact", 20, "^q detach"],
    ["standard", 28, "^q quit"],
    ["wide", 28, "^q detach"],
  ] as const)("projects width-aware %s sidebar hint spans", (variant, width, quitHint) => {
    const hint = shellSidebarHint(variant, quitHint, width);
    expect(stringWidth(hint.label)).toBeLessThanOrEqual(width);
    expect(hint.label).toContain("F5");
    expect(hint.label).toContain(quitHint.includes("detach") ? "^q detach" : "^q quit");
    expect(hint.pre + hint.btn + hint.post).toBe(hint.label);
    expect(hint.inset).toBe(2);
    expect(hint.buttonSpan.width).toBe(2);
    expect(
      `${" ".repeat(hint.inset)}${hint.label}`.slice(
        hint.buttonSpan.start,
        hint.buttonSpan.start + 2,
      ),
    ).toBe("F5");
    expect(hint.buttonSpan.start + hint.buttonSpan.width).toBeLessThanOrEqual(width);
  });

  it("keeps active view, keyboard focus, hover, attention, and terminal focus visually distinct", () => {
    const theme = createSemanticThemeSnapshot({ mode: "dark" });
    const selected = shellVisualPalette(theme, { selected: true, focused: true });
    const hovered = shellVisualPalette(theme, { hovered: true });
    const context = shellVisualPalette(theme, { context: true });
    const attention = shellVisualPalette(theme, { attention: true });
    const selectedAttention = shellVisualPalette(theme, {
      selected: true,
      focused: true,
      attention: true,
    });
    const terminal = shellVisualPalette(theme, { terminalFocus: true });

    expect(key(selected.bg)).toBe(key(theme.roles.selection.selection));
    expect(key(hovered.bg)).toBe(key(theme.roles.selection.hover));
    expect(key(context.bg)).not.toBe(key(theme.derived.attentionSurface));
    expect(key(context.fg)).toBe(key(theme.roles.text.link));
    expect(key(attention.bg)).toBe(key(theme.derived.attentionSurface));
    expect(key(attention.border)).toBe(key(theme.roles.statusTone.warning));
    expect(key(selectedAttention.bg)).toBe(key(theme.roles.selection.selection));
    expect(selectedAttention.marker).toBe("!");
    expect(key(selectedAttention.border)).toBe(key(theme.roles.statusTone.warning));
    expect(key(terminal.bg)).toBe(key(theme.roles.borders.focused));
    expect(
      new Set([selected.marker, hovered.marker, context.marker, attention.marker, terminal.marker])
        .size,
    ).toBe(5);
  });

  it("follows renderer theme_mode through the semantic theme store subscription", () => {
    class Source implements ThemeModeSource {
      themeMode: ResolvedThemeMode | null = "dark";
      listeners = new Set<(mode: ResolvedThemeMode) => void>();
      on(_event: "theme_mode", listener: (mode: ResolvedThemeMode) => void): void {
        this.listeners.add(listener);
      }
      off(_event: "theme_mode", listener: (mode: ResolvedThemeMode) => void): void {
        this.listeners.delete(listener);
      }
      emit(mode: ResolvedThemeMode): void {
        this.themeMode = mode;
        for (const listener of this.listeners) listener(mode);
      }
    }

    const source = new Source();
    const store = createSemanticThemeStore({ mode: "system" });
    let current = store.getSnapshot();
    const unsubscribe = store.subscribe(() => {
      current = store.getSnapshot();
    });
    const unfollow = store.followRendererThemeMode(source);

    expect(current.mode).toBe("dark");
    source.emit("light");
    expect(current.mode).toBe("light");
    store.setMode("dark");
    source.emit("dark");
    expect(current.mode).toBe("dark");
    store.setMode("system");
    source.emit("light");
    expect(current.mode).toBe("light");

    unfollow();
    unsubscribe();
    source.emit("dark");
    expect(current.mode).toBe("light");
  });

  it("clips status/help strip by responsive variant", () => {
    expect(shellChromeVariant(200, 60)).toBe("wide");
    const compact = shellStatusLine(
      "compact",
      {
        project: "project",
        mode: "Missions",
        inputMode: "MISSION",
        tool: "Changes",
        dockMode: "open",
        focus: "terminal",
        notification: "blocked agent",
        help: "F5 palette · ^q quit",
      },
      24,
    );
    expect(compact).toContain("MISSION");
    expect(compact).toContain("terminal");
    expect(compact.length).toBeLessThanOrEqual(24);

    const wide = shellStatusLine(
      "wide",
      {
        project: "project",
        mode: "Terminals",
        inputMode: "TERMINAL INPUT",
        tool: "Changes",
        dockMode: "open",
        focus: "changes",
        notification: "ready",
        help: "F5 palette",
      },
      160,
    );
    expect(wide).toContain("Terminals · TERMINAL INPUT");
    expect(wide).toContain("tool Changes/open");
    expect(wide).toContain("focus changes");
  });
});

it("uses bounded launch metadata for DEV chrome without interpreting terminal controls", async () => {
  const { developmentChromeLabel } = await import("./shell-chrome.ts");
  const env = {
    TMUX_IDE_RUNTIME_MODE: "development",
    TMUX_IDE_DEVELOPMENT_ID: "dev-123456789012345678901234",
    TMUX_IDE_DEVELOPMENT_NAME: "test\x1b]bad/name",
    TMUX_IDE_DEVELOPMENT_BUILD_DIRTY: "1",
  };
  expect(developmentChromeLabel(env)).toBe("DEV test__bad_na:123456*");
  expect(developmentChromeLabel({ ...env, TMUX_IDE_RUNTIME_MODE: "production" })).toBeNull();
  expect(developmentChromeLabel({ ...env, TMUX_IDE_DEVELOPMENT_ID: "bad" })).toBeNull();
});
