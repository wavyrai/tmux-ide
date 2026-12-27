//! Native chrome primitives. Terminal geometry and routing stay with their owners.
use crate::config::Theme;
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

pub(super) const CONTROL_HEIGHT: f32 = 32.;
const CONTENT_GAP: f32 = 6.;

#[cfg(test)]
#[path = "controls_tests.rs"]
mod tests;

#[derive(Clone, Copy)]
pub(super) enum Icon {
    Copy,
    Sidebar,
    Plus,
    Trash,
    Close,
    Home,
    Terminal,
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
            Self::Trash => "icons/trash.svg",
            Self::Close => "icons/close.svg",
            Self::Sidebar => "icons/panel-left.svg",
            Self::Plus => "icons/plus.svg",
            Self::Home => "icons/tmux-home.svg",
            Self::Terminal => "icons/terminal.svg",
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
        ButtonStyle::Primary => bezel.icon_button(asset, BezelStyle::Prominent, None).id(id),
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
    base.control_size(ControlSize::Regular)
        .role(Role::Button)
        .border_1()
        .border_color(transparent_black())
        .accessibility_id(id)
        .aria_label(label.clone().unwrap_or_else(|| hint.clone()))
        .debug_selector(move || id.to_owned())
        .h(px(CONTROL_HEIGHT))
        .min_w(px(CONTROL_HEIGHT))
        .flex_shrink_0()
        .flex()
        .items_center()
        .justify_center()
        .gap(px(CONTENT_GAP))
        .map(|control| {
            if label.is_some() {
                control.w_auto().px(px(10.))
            } else {
                control.w(px(CONTROL_HEIGHT)).px_0()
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
        .tooltip(move |_, cx| super::glass_ink::tooltip(hint.clone(), None, cx))
}
