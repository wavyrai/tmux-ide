/**
 * Composable builders for tmux session configuration.
 * Each returns an array of tmux command arrays.
 */

import type { ExactTarget } from "@tmux-ide/tmux-bridge/session-target";
import type { ThemeConfig, TmuxCommand } from "../types.ts";
import { PANE_CHROME_BORDER_FORMAT } from "./pane-chrome.ts";

/** `target` is the session as tmux finds it, `session` the name its bar shows. */
export function buildSessionOptions(
  target: ExactTarget,
  session: string,
  { theme = {} }: { theme?: ThemeConfig } = {},
): TmuxCommand[] {
  return [
    ...themeOptions(target, theme),
    ...borderOptions(target, theme),
    ...behaviorOptions(target),
    ...statusBarOptions(target, session, theme),
    ...keyBindings(),
  ];
}

export function themeOptions(target: string, theme: ThemeConfig): TmuxCommand[] {
  const accent = theme.accent ?? "colour75";
  const border = theme.border ?? "colour238";
  const bg = theme.bg ?? "colour235";
  const fg = theme.fg ?? "colour248";

  return [
    ["set-option", "-t", target, "status-style", `bg=${bg},fg=${fg}`],
    ["set-option", "-t", target, "pane-border-style", `fg=${border}`],
    ["set-option", "-t", target, "pane-active-border-style", `fg=${accent}`],
  ];
}

export function borderOptions(target: string, theme: ThemeConfig): TmuxCommand[] {
  void theme;

  return [
    ["set-option", "-t", target, "pane-border-status", "top"],
    ["set-option", "-t", target, "pane-border-format", PANE_CHROME_BORDER_FORMAT],
  ];
}

export function behaviorOptions(target: string): TmuxCommand[] {
  return [
    ["set-option", "-t", target, "mouse", "on"],
    ["set-option", "-t", target, "escape-time", "0"],
    ["set-option", "-t", target, "status-interval", "1"],
  ];
}

export function statusBarOptions(
  target: string,
  session: string,
  theme: ThemeConfig,
): TmuxCommand[] {
  const accent = theme.accent ?? "colour75";
  const border = theme.border ?? "colour238";
  const fg = theme.fg ?? "colour248";

  // Pane tab components — each is a self-contained piece
  const agentIndicator = [
    `#{?#{==:#{@agent_busy},1},#[fg=${accent}]⏺ ,`,
    `#{?#{==:#{@agent_idle},1},#[fg=${border}]● ,}}`,
  ].join("");
  const portIndicator = `#{?#{==:#{@has_port},1},#[fg=green]⏺ ,}`;
  const paneStyle = `#{?pane_active,#[fg=${accent}],#[fg=${border}]}`;
  const paneTab = `${agentIndicator}${portIndicator}${paneStyle}#[range=pane|#{pane_id}] #T #[norange]#[default]`;
  const separator = `#{?loop_last_flag,,#[fg=${border}]│}`;

  return [
    [
      "set-option",
      "-t",
      target,
      "status-left",
      `#[fg=colour0,bg=${accent},bold]  ${session.toUpperCase()} IDE #[default] `,
    ],
    ["set-option", "-t", target, "status-left-length", "30"],
    [
      "set-option",
      "-t",
      target,
      "status-right",
      `#[fg=colour243]%H:%M #[fg=${accent}]│ #[fg=${fg}]%b %d `,
    ],
    ["set-option", "-t", target, "status-justify", "centre"],
    ["set-option", "-t", target, "window-status-current-format", `#[fg=${accent},bold]●`],
    ["set-option", "-t", target, "window-status-format", `#[fg=${border}]○`],
    ["set-option", "-t", target, "status", "2"],
    ["set-option", "-t", target, "status-format[1]", `  #{P:${paneTab}${separator}}`],
  ];
}

export function keyBindings(): TmuxCommand[] {
  return [["bind-key", "-n", "MouseDown1StatusDefault", "select-pane", "-t", "="]];
}
