//! The kit's shared pieces: the palette it draws with, icons, chips and buttons.
//! Colours come from the window's Bezel palette (`design::palette`), so a chat
//! pane follows the tmux theme as the reader does.
use crate::tmux_snapshot::design::{self, ink_probe};
use crate::typography::{self, Typeset as _};
use bezel_theme::Theme;
use gpui::{prelude::*, *};

pub(crate) const MONO: &str = "Menlo";

/// The window's palette, and whether the pane outlines its surfaces. They are
/// fills alone; their outlines come back with Increase Contrast (#1028), which
/// the pane is told (`ChatPane::set_outlined`).
#[derive(Clone)]
pub(crate) struct Look {
    pub theme: Theme,
    pub high: bool,
}

impl std::ops::Deref for Look {
    type Target = Theme;
    fn deref(&self) -> &Theme {
        &self.theme
    }
}

impl Look {
    /// `surface`, outlined only under Increase Contrast.
    pub(crate) fn outlined<E: Styled>(&self, surface: E) -> E {
        match self.high {
            true => surface.border_1().border_color(self.theme.border_strong),
            false => surface,
        }
    }

    /// The same look for what is drawn on `fill`.
    pub(crate) fn on(&self, fill: Hsla) -> Self {
        Self {
            theme: design::inked_on(&self.theme, fill),
            high: self.high,
        }
    }
}

/// The palette installed for the window, or the default theme's.
pub(crate) fn theme(cx: &App) -> Look {
    let theme = match cx.try_global::<Theme>() {
        Some(theme) => theme.clone(),
        None => design::palette(&crate::config::Theme::default()),
    };
    Look { theme, high: false }
}

/// Installs the default theme's palette, as the app's window does before it
/// draws: the composer's field reads it. For the gallery and the tests.
#[cfg(any(test, feature = "visual-capture", feature = "chat-playground"))]
pub(crate) fn install_theme(cx: &mut App) {
    if !cx.has_global::<Theme>() {
        let theme = theme(cx).theme;
        cx.set_global(theme);
        typography::install(cx);
    }
}

pub(crate) fn icon(glyph: impl Into<bezel_ui::icons::Icon>, size: f32, ink: Hsla) -> Svg {
    bezel_ui::icons::icon(glyph).size(px(size)).text_color(ink)
}

/// A small rounded chip: agent, machine, login. Its icons take [`on_chip`]'s inks.
pub(crate) fn chip(theme: &Theme) -> Div {
    div()
        .h(px(20.))
        .px(px(crate::lattice::GAP))
        .flex()
        .flex_none()
        .items_center()
        .gap(px(crate::lattice::SNUG))
        .rounded(px(crate::lattice::size::PILL))
        .bg(design::chip(theme))
        .text_color(on_chip(theme).text_muted)
        .whitespace_nowrap()
}

/// `theme` with inks that read on a chip.
pub(crate) fn on_chip(theme: &Theme) -> Theme {
    design::inked_on(theme, design::chip(theme))
}

/// "Needs input": a dot and words with no fill, as a terminal pane's header
/// says it.
pub(crate) fn pill(label: impl Into<SharedString>, theme: &Theme) -> Div {
    div()
        .h(px(18.))
        .flex()
        .flex_none()
        .items_center()
        .gap(px(crate::lattice::TIGHT))
        .text_color(theme.warning)
        .typeset(typography::SMALL)
        .whitespace_nowrap()
        .child(div().size(px(5.)).rounded_full().bg(theme.warning))
        .child(label.into())
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum Button {
    Primary,
    Plain,
    Ghost,
}

pub(crate) fn button(
    id: impl Into<ElementId>,
    kind: Button,
    label: impl Into<SharedString>,
    theme: &Look,
) -> Stateful<Div> {
    frame(id, kind, theme).child(label.into())
}

/// A button with its glyph before the label.
pub(crate) fn icon_button(
    id: impl Into<ElementId>,
    kind: Button,
    glyph: impl Into<bezel_ui::icons::Icon>,
    label: impl Into<SharedString>,
    theme: &Look,
) -> Stateful<Div> {
    let ink = ink(kind, theme);
    frame(id, kind, theme)
        .child(icon(glyph, 13., ink))
        .child(label.into())
}

/// A button that keeps only its icon, with its label in a tooltip: what a
/// labelled button becomes where there is no room for the label (#929 C2).
pub(crate) fn icon_only(
    id: impl Into<ElementId>,
    kind: Button,
    mark: impl FnOnce(Hsla) -> AnyElement,
    label: &'static str,
    theme: &Look,
) -> Stateful<Div> {
    let ink = ink(kind, theme);
    frame(id, kind, theme)
        .w(px(crate::lattice::size::BUTTON))
        .px_0()
        .justify_center()
        .child(mark(ink))
        .tooltip(move |_, cx| tooltip(label, cx))
}

/// A plain tooltip with `text`.
pub(crate) fn tooltip(text: impl Into<SharedString>, cx: &mut App) -> AnyView {
    let text = text.into();
    cx.new(|_| Tip(text)).into()
}

/// A plain tooltip.
struct Tip(SharedString);
impl Render for Tip {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = theme(cx);
        let text = self.0.clone();
        div()
            .debug_selector(move || format!("chat-tooltip:{text}"))
            // A long one wraps instead of running off the screen.
            .max_w(px(420.))
            .px(px(crate::lattice::INSET))
            .py(px(crate::lattice::SNUG))
            .rounded(px(Theme::surface_radius()))
            .bg(theme.surface_overlay)
            .border_1()
            .border_color(theme.border_strong)
            .typeset(typography::SMALL)
            .text_color(theme.text)
            .child(self.0.clone())
    }
}

fn ink(kind: Button, theme: &Theme) -> Hsla {
    match kind {
        Button::Primary => theme.on_solid,
        Button::Plain => theme.text,
        Button::Ghost => theme.text_muted,
    }
}

fn frame(id: impl Into<ElementId>, kind: Button, theme: &Look) -> Stateful<Div> {
    let (bg, ink) = match kind {
        Button::Primary => (theme.solid, theme.on_solid),
        Button::Plain => (transparent_black(), theme.text),
        Button::Ghost => (transparent_black(), theme.text_muted),
    };
    div()
        .id(id)
        .h(px(crate::lattice::size::BUTTON))
        .px(px(crate::lattice::INSET))
        .flex()
        .flex_none()
        .items_center()
        .gap(px(crate::lattice::SNUG))
        .rounded(px(crate::lattice::size::PILL))
        .bg(bg)
        .when(kind == Button::Plain, |b| theme.outlined(b))
        .text_color(ink)
        .typeset(typography::LABEL.medium())
        .whitespace_nowrap()
        .cursor_pointer()
        .hover(|b| match kind {
            Button::Primary => b.opacity(0.9),
            Button::Plain | Button::Ghost => b.bg(theme.element_hover),
        })
}

/// A key hint inside a button: "⌘↩".
pub(crate) fn kbd(text: &'static str, ink: Hsla) -> Div {
    div()
        .typeset(typography::BADGE)
        .text_color(ink)
        .children(ink_probe(move || format!("chat-key-{text}")))
        .child(text)
}

/// A still spinner mark. The pane's own header uses the app's animated
/// spinner once S5 wires it; the kit draws the first frame.
pub(crate) fn spinner(theme: &Theme) -> Div {
    div()
        .font_family(MONO)
        .typeset(typography::CODE)
        .text_color(theme.busy)
        .children(ink_probe(|| "chat-spinner".into()))
        .child("⠋")
}
