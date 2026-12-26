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

/// A form's field under its label: closer to it than to what comes next.
pub(in crate::tmux_snapshot) fn form_field(label: &'static str, field: impl IntoElement) -> Div {
    div()
        .w_full()
        .flex()
        .flex_col()
        .gap(px(crate::lattice::GAP))
        .child(label)
        .child(field)
}

/// A dialog's explanation, in the muted ink that still reads at 4.5:1.
pub(in crate::tmux_snapshot) fn dialog_note(theme: &Theme, words: impl Into<SharedString>) -> Div {
    bezel_ui::popover::dialog_body(&palette(theme), words).text_color(super::dialog_muted(theme))
}

/// Bezel's menu row, whose highlight is a fill alone, as in the sidebar; its
/// outline stays with Increase Contrast (#1028).
pub(in crate::tmux_snapshot) fn menu_row(
    bezel: &bezel_theme::Theme,
    lit: bool,
    contrast: crate::contrast::Contrast,
) -> Div {
    let row = bezel_ui::popover::menu_row(bezel, lit, None);
    match contrast {
        crate::contrast::Contrast::High => row,
        _ => row.shadow(Vec::new()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::contrast::Contrast;
    use core::prelude::v1::test;

    #[test]
    fn a_lit_menu_row_is_outlined_only_under_increase_contrast() {
        let bezel = palette(&Theme::default());
        let outline = |contrast| {
            let mut row = menu_row(&bezel, true, contrast);
            assert!(row.style().background.is_some());
            row.style().box_shadow.clone().unwrap_or_default().len()
        };
        assert_eq!(outline(Contrast::Standard), 0);
        assert!(outline(Contrast::High) > 0);
    }
}
