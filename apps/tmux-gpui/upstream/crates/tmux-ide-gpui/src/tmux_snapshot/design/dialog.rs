//! What every modal dialog is made of.
use super::palette;
use crate::config::Theme;
use gpui::{prelude::*, *};

/// The overlay every modal dialog sits in: Bezel's scrim over the whole
/// shell body, the card centred, occluding and swallowing presses and wheel
/// events so nothing under it reacts. One recipe instead of four
/// hand-written ones (audit 04 finding 4).
pub(in crate::tmux_snapshot) fn dialog_overlay(id: &'static str, theme: &Theme) -> Stateful<Div> {
    div()
        .id(id)
        .debug_selector(move || id.into())
        .absolute()
        .inset_0()
        .size_full()
        .flex()
        .items_center()
        .justify_center()
        .bg(palette(theme).scrim())
        .occlude()
        .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
        .on_scroll_wheel(|_, _, cx| cx.stop_propagation())
}

/// Bezel's dialog card with the approved room inside it (#1028).
pub(in crate::tmux_snapshot) fn dialog_card(bezel: &bezel_theme::Theme) -> Div {
    bezel_ui::popover::dialog_card(bezel).p(px(crate::lattice::MARGIN))
}

/// One of Bezel's warning or error strips as a line of a dialog, which
/// already keeps its lines apart.
pub(in crate::tmux_snapshot) fn dialog_strip(strip: Div) -> Div {
    strip
        .mt_0()
        .px(px(crate::lattice::INSET))
        .py(px(crate::lattice::GAP))
        .min_w_0()
        .w_full()
}
