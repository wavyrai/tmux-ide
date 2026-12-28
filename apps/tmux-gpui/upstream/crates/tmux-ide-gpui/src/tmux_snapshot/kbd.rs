//! Keyboard hints share the existing Bezel component and native chrome palette.
use gpui::{prelude::*, *};

pub(super) const ZOOM: &str = "⌘⇧↵";
pub(super) const SPLIT_RIGHT: &str = "⌘D";
pub(super) const SPLIT_DOWN: &str = "⌘⇧D";
pub(super) const UNDO: &str = "⌘Z";
pub(super) const FOCUS: [(&str, &str); 4] = [
    ("Focus pane left", "⌘⌥←"),
    ("Focus pane right", "⌘⌥→"),
    ("Focus pane above", "⌘⌥↑"),
    ("Focus pane below", "⌘⌥↓"),
];
pub(super) fn badge(theme: &bezel_theme::Theme, label: impl Into<SharedString>) -> Div {
    crate::tmux_snapshot::design::key(theme, label)
        .text_color(theme.text_muted)
        .min_h(px(bezel_theme::Theme::CONTROL_HEIGHT_SMALL))
}
