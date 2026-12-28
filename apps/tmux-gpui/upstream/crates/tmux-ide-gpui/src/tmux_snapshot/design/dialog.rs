//! What every modal dialog is made of.
use super::palette;
use crate::{
    config::{Config, Theme},
    typography::{self, Typeset as _},
};
use bezel_ui::widgets::Status;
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
    bezel_ui::popover::dialog_card(bezel)
        .p(px(crate::lattice::MARGIN))
        .typeset(typography::TEXT)
}

pub(in crate::tmux_snapshot) fn dialog_title(
    bezel: &bezel_theme::Theme,
    title: impl Into<SharedString>,
) -> Div {
    bezel_ui::popover::dialog_title(bezel, title).typeset(typography::HEADING)
}

pub(in crate::tmux_snapshot) fn dialog_body(
    bezel: &bezel_theme::Theme,
    words: impl Into<SharedString>,
) -> Div {
    bezel_ui::popover::dialog_body(bezel, words).typeset(typography::TEXT)
}

pub(in crate::tmux_snapshot) fn error_row(
    bezel: &bezel_theme::Theme,
    words: impl Into<SharedString>,
) -> Div {
    bezel_ui::popover::error_row(bezel, words).typeset(typography::SMALL)
}

/// A shortcut in Bezel's key cap, in the interface's own family: its Command
/// and Shift signs are the Mac's.
pub(in crate::tmux_snapshot) fn key(
    bezel: &bezel_theme::Theme,
    keys: impl Into<SharedString>,
) -> Div {
    bezel_ui::popover::kbd_hint(bezel, keys)
        .flex()
        .items_center()
        .font_family(Config::default().ui.family)
        .typeset(typography::BADGE)
}

/// What a list says when it has nothing to show: Bezel's, in the app's text.
pub(in crate::tmux_snapshot) fn empty_state(
    bezel: &bezel_theme::Theme,
    icon: &'static str,
    title: impl Into<SharedString>,
    hint: impl Into<SharedString>,
) -> Div {
    div()
        .w_full()
        .flex()
        .flex_col()
        .items_center()
        .justify_center()
        .gap(px(crate::lattice::SNUG))
        // As tall as Bezel's, whose air is not a step of our spacing.
        .min_h(px(150.))
        .child(
            bezel_ui::icons::icon(bezel_ui::icons::Icon::asset(icon))
                .size(px(24.))
                .text_color(bezel.text_faint),
        )
        .child(
            div()
                .typeset(typography::LABEL.medium())
                .text_color(bezel.text)
                .child(title.into()),
        )
        .child(
            div()
                .typeset(typography::SMALL)
                .text_color(bezel.text_muted)
                .child(hint.into()),
        )
}

/// Bezel's warning and error strips in the app's text.
pub(in crate::tmux_snapshot) trait Notes: Status {
    fn warning_note(&self, words: impl Into<SharedString>) -> Div {
        self.warning_strip(words).typeset(typography::SMALL)
    }

    fn error_note(&self, words: impl Into<SharedString>) -> Div {
        self.error_strip(words).typeset(typography::SMALL)
    }
}

impl Notes for bezel_theme::Theme {}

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
        .child(div().typeset(typography::LABEL.medium()).child(label))
        .child(field)
}

/// A dialog's explanation, in the muted ink that still reads at 4.5:1.
pub(in crate::tmux_snapshot) fn dialog_note(theme: &Theme, words: impl Into<SharedString>) -> Div {
    dialog_body(&palette(theme), words).text_color(super::dialog_muted(theme))
}

/// Bezel's menu row, whose highlight is a fill alone, as in the sidebar; its
/// outline stays with Increase Contrast (#1028), `SnapshotView::outlines`.
pub(in crate::tmux_snapshot) fn menu_row(
    bezel: &bezel_theme::Theme,
    lit: bool,
    outlined: bool,
) -> Div {
    let row = bezel_ui::popover::menu_row(bezel, lit, None).typeset(typography::LABEL);
    match outlined {
        true => row,
        false => row.shadow(Vec::new()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;

    #[test]
    fn a_lit_menu_row_is_outlined_only_under_increase_contrast() {
        let bezel = palette(&Theme::default());
        let outline = |outlined| {
            let mut row = menu_row(&bezel, true, outlined);
            assert!(row.style().background.is_some());
            row.style().box_shadow.clone().unwrap_or_default().len()
        };
        assert_eq!(outline(false), 0);
        assert!(outline(true) > 0);
    }
}
