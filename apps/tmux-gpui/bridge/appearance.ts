// Resolve the shared tmux-ide catalog in the helper, never on the GPUI thread.
import {
  VISUAL_THEME_APP_COLORS,
  VISUAL_THEME_CARD_BORDERS,
  VISUAL_THEME_PRESETS,
  VISUAL_THEME_TERMINAL_COLORS,
  findVisualThemePreset,
  resolveVisualTheme,
  createVisualTerminalPalette,
  type RendererNeutralColor,
} from "@tmux-ide/contracts";
import {
  loadAppConfig,
  updateAppConfig,
  type AppConfig,
  type AppConfigPatch,
} from "../../../packages/daemon/src/lib/app-config.ts";

export const appearanceOptions = Object.freeze([
  { id: "system", name: "System · follow macOS" },
  { id: "dark", name: "Dark" },
  { id: "light", name: "Light" },
  ...[...VISUAL_THEME_PRESETS]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map(({ id, name }) => ({ id, name })),
]);
type SystemAppearance = "dark" | "light";
const packed = (c: RendererNeutralColor) => (c.red << 16) | (c.green << 8) | c.blue;

/** What System (the default) paints in each macOS appearance (#1076). */
export const SYSTEM_PRESETS = Object.freeze({ light: "neutral", dark: "neutral-dark" } as const);

const hex = (color: string) => parseInt(color.slice(1), 16);

export function resolveNativeAppearance(selected: string, system: SystemAppearance) {
  if (!appearanceOptions.some((option) => option.id === selected))
    throw new Error("Unknown native theme");
  const presetId = selected === "system" ? SYSTEM_PRESETS[system] : selected;
  const preset = findVisualThemePreset(presetId);
  const cardBorder = VISUAL_THEME_CARD_BORDERS[presetId];
  const app = VISUAL_THEME_APP_COLORS[presetId];
  const terminal = VISUAL_THEME_TERMINAL_COLORS[presetId];
  const { tokens: t } = resolveVisualTheme({
    appearance: selected === "system" ? system : selected === "light" ? "light" : "dark",
    userTheme: preset,
  });
  const colors = {
    foreground: packed(t.text.primary),
    background: packed(t.surfaces.terminal),
    danger: packed(t.statusTone.danger),
    success: packed(t.statusTone.success),
    warning: packed(t.statusTone.warning),
    link: packed(t.text.link),
    accent: packed(t.borders.focused),
    info: packed(t.statusTone.info),
    secondary: packed(t.text.secondary),
    muted: packed(t.text.muted),
    bright: packed(t.text.bright),
  };
  // Neutral native chrome for built-in modes; terminal colors and user presets
  // remain canonical. Reference palette is recorded in native polish evidence.
  const light = selected === "light" || (selected === "system" && system === "light");
  const chrome = preset
    ? {
        canvas: packed(t.surfaces.canvas),
        surface: packed(t.surfaces.panel),
        active: packed(t.selection.selection),
      }
    : light
      ? { canvas: 0xffffff, surface: 0xf9f9f9, active: 0xe8e8e8 }
      : { canvas: 0x181818, surface: 0x212121, active: 0x303030 };
  // A preset may take colours 1 to 15 from the built-in dark or light theme.
  // Typed here: the function calls itself, so its result can't be inferred.
  const palette: readonly number[] = terminal
    ? [colors.background, ...resolveNativeAppearance(terminal, terminal).theme.palette.slice(1)]
    : createVisualTerminalPalette(colors);
  return {
    selected,
    system,
    theme: {
      canvas: chrome.canvas,
      background: colors.background,
      foreground: colors.foreground,
      // No theme names a cursor colour, so it is the text's (#1028).
      cursor: colors.foreground,
      surface: chrome.surface,
      active: chrome.active,
      muted: colors.muted,
      accent: colors.accent,
      palette,
      // Only a preset that names its card border sends one (#746).
      ...(cardBorder ? { cardBorder: hex(cardBorder) } : {}),
      // Only a preset that names the app's own greys sends them (#1076).
      ...(app
        ? {
            app: {
              second: hex(app.second),
              hover: hex(app.hover),
              selected: hex(app.selected),
              button: hex(app.button),
              onButton: hex(app.onButton),
            },
          }
        : {}),
    },
    options: appearanceOptions,
  };
}

export function createAppearanceOwner(
  io: {
    read: () => AppConfig;
    write: (patch: AppConfigPatch) => AppConfig;
  } = { read: loadAppConfig, write: updateAppConfig },
) {
  const config = io.read();
  let selected = findVisualThemePreset(config.theme.preset)?.id ?? config.theme.mode;
  let system: SystemAppearance = "dark";
  let error: string | null = null;
  let resolved = resolveNativeAppearance(selected, system);
  return {
    publication: () => ({ ...resolved, error }),
    setSystem(next: SystemAppearance) {
      if (next === system) return;
      system = next;
      resolved = resolveNativeAppearance(selected, system);
    },
    select(id: string) {
      if (!appearanceOptions.some((option) => option.id === id)) {
        error = "Unknown theme — choose an available theme";
        return;
      }
      const preset = findVisualThemePreset(id);
      try {
        // Shared patch API retains unrelated config. A failed save never advertises
        // the new theme as applied; diagnostics cannot reveal paths or raw errors.
        io.write({ theme: { mode: preset?.appearance ?? id, preset: preset?.id ?? "" } });
        selected = id;
        error = null;
        resolved = resolveNativeAppearance(selected, system);
      } catch {
        error = "Could not save theme — try again";
      }
    },
  };
}
