//! Native chrome primitives. Terminal geometry and routing stay with their owners.
use crate::config::Theme;
use crate::typography::{self, Typeset as _};
use bezel_theme::{ControlSize, Sizing};
use bezel_ui::widgets::Buttons;
use gpui::{prelude::*, *};

/// Quiet structural boundaries are independent of selection and focus accents:
/// Bezel's faint hairline, its strong one under high contrast. The idle rails
/// and the drag preview both paint this one colour.
pub(super) fn separator(theme: &Theme) -> Hsla {
    let palette = super::design::palette(theme);
    if theme.contrast == crate::contrast::Contrast::High {
        palette.border_strong
    } else {
        palette.border_faint
    }
}

pub(super) const CONTROL_HEIGHT: f32 = crate::lattice::size::BUTTON;
const CONTENT_GAP: f32 = crate::lattice::SNUG;

#[cfg(test)]
#[path = "controls_tests.rs"]
mod tests;

#[derive(Clone, Copy)]
pub(super) enum Icon {
    Copy,
    Sidebar,
    Plus,
    Home,
    Sessions,
    Machines,
    Theme,
    Settings,
    Refresh,
    Check,
    Search,
}
impl Icon {
    fn path(self) -> &'static str {
        match self {
            Self::Copy => "icons/copy.svg",
            Self::Sidebar => "icons/panel-left.svg",
            Self::Plus => "icons/plus.svg",
            Self::Home => "icons/tmux-home.svg",
            Self::Sessions => "icons/sessions.svg",
            Self::Machines => "icons/devices.svg",
            Self::Theme => "icons/theme.svg",
            Self::Settings => "icons/settings.svg",
            Self::Refresh => "icons/refresh.svg",
            Self::Check => "icons/check.svg",
            Self::Search => "icons/search.svg",
        }
    }
}

/// Visual presentation is independent of command admission, which stays with callers.
#[derive(Clone, Copy)]
pub(super) enum ButtonStyle {
    Primary,
    Secondary,
    Destructive,
    Unavailable,
    Quiet,
}

pub(super) fn button(
    id: &'static str,
    label: Option<&'static str>,
    hint: &'static str,
    icon: Icon,
    theme: &Theme,
) -> Stateful<Div> {
    action_button(id, label, hint, icon, ButtonStyle::Quiet, theme)
}

/// [`button`] painted from `bezel`: a surface with its own inked palette
/// (Home) passes it, so the button's text and icon read on that surface.
pub(super) fn button_on(
    id: &'static str,
    label: Option<&'static str>,
    hint: &'static str,
    icon: Icon,
    bezel: &bezel_theme::Theme,
) -> Stateful<Div> {
    action_button_on(id, label, hint, icon, ButtonStyle::Quiet, bezel)
}

pub(super) fn action_button(
    id: &'static str,
    label: Option<&'static str>,
    hint: &'static str,
    icon: Icon,
    style: ButtonStyle,
    theme: &Theme,
) -> Stateful<Div> {
    action_button_on(id, label, hint, icon, style, &super::design::palette(theme))
}

/// [`action_button`] painted from `bezel`; see [`button_on`].
pub(super) fn action_button_on(
    id: &'static str,
    label: Option<&'static str>,
    hint: &'static str,
    icon: Icon,
    style: ButtonStyle,
    bezel: &bezel_theme::Theme,
) -> Stateful<Div> {
    worded_button(id, label.map(Into::into), hint.into(), icon, style, bezel)
}

/// [`action_button_on`] with words made at run time, such as a machine's name.
pub(super) fn worded_button(
    id: &'static str,
    label: Option<SharedString>,
    hint: SharedString,
    icon: Icon,
    style: ButtonStyle,
    bezel: &bezel_theme::Theme,
) -> Stateful<Div> {
    use bezel_ui::widgets::ButtonStyle as BezelStyle;
    let asset = bezel_ui::icons::Icon::asset(icon.path());
    let base = match style {
        ButtonStyle::Primary => {
            // Bezel fills its prominent button with the text's colour.
            let mut main = bezel.clone();
            main.text = bezel.solid;
            main.icon_button(asset, BezelStyle::Prominent, None).id(id)
        }
        ButtonStyle::Destructive => bezel
            .icon_button(asset, BezelStyle::Destructive, None)
            .id(id),
        ButtonStyle::Unavailable => bezel.icon_button(asset, BezelStyle::Ghost, None).id(id),
        ButtonStyle::Secondary | ButtonStyle::Quiet => bezel.ghost(id).child(
            // The wrapper carries the icon's colour too, so a test probe
            // can read what the glyph is painted in.
            div()
                .flex()
                .flex_shrink_0()
                .text_color(bezel.text_muted)
                .child(
                    bezel_ui::icons::icon(asset)
                        .size(px(bezel_ui::widgets::ICON_GLYPH))
                        .flex_shrink_0()
                        .text_color(bezel.text_muted),
                )
                .children(super::design::ink_probe(move || {
                    format!("control-icon-{id}")
                })),
        ),
    };
    framed(base, id, label, hint, style).children(super::design::text_probe(
        move || format!("control-glyph-{id}"),
        icon.path(),
    ))
}

/// [`worded_button`] after its click, until the answer: it says `waiting` in
/// the same place and at the same width, so nothing beside it moves.
pub(super) fn waiting_button(
    id: &'static str,
    label: SharedString,
    waiting: &'static str,
    icon: Icon,
    style: ButtonStyle,
    bezel: &bezel_theme::Theme,
) -> Stateful<Div> {
    let main = matches!(style, ButtonStyle::Primary);
    let size = worded_button(
        "waiting-size",
        Some(label),
        waiting.into(),
        icon,
        style,
        bezel,
    );
    div()
        .id(id)
        .relative()
        .flex_none()
        .role(Role::Button)
        .aria_label(waiting)
        .child(size.invisible())
        .child(
            div()
                .absolute()
                .inset_0()
                .flex()
                .items_center()
                .justify_center()
                .rounded(px(crate::lattice::size::PILL))
                .typeset(typography::LABEL.medium())
                .text_color(bezel.text_muted)
                .when(main, |over| over.bg(bezel.solid).text_color(bezel.on_solid))
                .child(waiting),
        )
}

/// A dialog's button: its words and no icon (#1028).
pub(super) fn text_button(
    id: &'static str,
    label: &'static str,
    hint: &'static str,
    style: ButtonStyle,
    theme: &Theme,
) -> Stateful<Div> {
    let bezel = super::design::palette(theme);
    // Bezel's own fills; its button would add the label a second time.
    let solid = |fill: Hsla, ink: Hsla| {
        div()
            .id(id)
            .bg(fill)
            .text_color(ink)
            .cursor_pointer()
            .hover(|s| s.opacity(0.9))
    };
    let base = match style {
        ButtonStyle::Primary => solid(bezel.solid, bezel.on_solid),
        ButtonStyle::Destructive => solid(bezel.danger_strong, white()),
        _ => bezel.ghost(id),
    };
    framed(base, id, Some(label.into()), hint.into(), style)
}

/// The size, corners, label and tooltip every button shares.
fn framed(
    base: Stateful<Div>,
    id: &'static str,
    label: Option<SharedString>,
    hint: SharedString,
    style: ButtonStyle,
) -> Stateful<Div> {
    let height = if label.is_some() {
        CONTROL_HEIGHT
    } else {
        crate::lattice::size::ICON_BUTTON
    };
    base.control_size(ControlSize::Regular)
        .typeset(typography::LABEL.medium())
        .role(Role::Button)
        .border_1()
        .border_color(transparent_black())
        .accessibility_id(id)
        .aria_label(label.clone().unwrap_or_else(|| hint.clone()))
        .debug_selector(move || id.to_owned())
        .h(px(height))
        .min_w(px(height))
        .rounded(px(crate::lattice::size::PILL))
        .flex_shrink_0()
        .flex()
        .items_center()
        .justify_center()
        .gap(px(CONTENT_GAP))
        .map(|control| {
            if label.is_some() {
                control.w_auto().px(px(crate::lattice::INSET))
            } else {
                control.w(px(height)).px_0()
            }
        })
        .when(matches!(style, ButtonStyle::Unavailable), |control| {
            control.opacity(0.5).cursor_default()
        })
        .children(label.map(|label| {
            div()
                .min_w_0()
                .truncate()
                .child(label)
                .children(super::design::ink_probe(move || format!("control-{id}")))
        }))
        .tooltip(move |_, cx| {
            let (words, key) = split_key(&hint);
            let (words, key) = (words.to_owned(), key.map(|key| key.to_owned().into()));
            super::glass_ink::tooltip(words, key, cx)
        })
}

/// "Home · F1" as a tooltip shows it, the key apart from the words. A screen
/// reader gets both as they are written.
fn split_key(hint: &str) -> (&str, Option<&str>) {
    match hint.rsplit_once(" · ") {
        Some((words, key))
            if key
                .strip_prefix('F')
                .is_some_and(|n| n.parse::<u8>().is_ok()) =>
        {
            (words, Some(key))
        }
        _ => (hint, None),
    }
}
