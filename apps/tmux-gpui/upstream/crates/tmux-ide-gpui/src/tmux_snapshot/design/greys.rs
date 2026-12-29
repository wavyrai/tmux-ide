//! The app's own greys (#1076): rows, the main button, the outline of the
//! control that has the keyboard. A preset that names them (Neutral) gets
//! exactly those; every other theme's come from its own colours.
use super::{pack, stock, washed};
use crate::config::Theme;
use bezel_theme::flatten;
use gpui::{Hsla, black, rgb, white};

/// The outline's grey before inking, on dark and on light.
const OUTLINE: (u32, u32) = (0x686869, 0x898988);
/// The words on the main button, on a light and on a dark fill.
const ON_LIGHT: u32 = 0x161616;
const ON_DARK: u32 = 0xfafaf9;

/// The main button, the keyboard's outline and the four status colours in the
/// app's palette, in place of Bezel's own (#1076).
pub(super) fn paint(result: &mut bezel_theme::Theme, theme: &Theme) {
    use crate::tmux_snapshot::status::Status;
    let color = |value: u32| -> Hsla { rgb(value).into() };
    let (button, on_button) = main_button(theme);
    result.solid = color(button);
    result.on_solid = color(on_button);
    result.ring = color(outline(theme));
    if theme.app.is_some() {
        result.element_hover = control_hover(theme);
    }
    let status = |status: Status| color(status.ink(theme));
    result.busy = status(Status::Working);
    result.warning = status(Status::NeedsInput);
    result.success = status(Status::Done);
    result.danger = status(Status::Failed);
    result.warning_muted = result.warning;
    result.success_muted = result.success;
    result.danger_muted = result.danger;
    result.diff_add = result.success;
    result.diff_del = result.danger;
}

fn dark(theme: &Theme) -> bool {
    crate::contrast::luminance(theme.background) < 0.5
}

/// The white or black wash that turns `plate` into the grey `to`.
fn wash(plate: u32, to: u32, dark: bool) -> Hsla {
    let green = |color: u32| ((color >> 8) & 0xff) as f32;
    let (plate, to) = (green(plate), green(to));
    match dark {
        true => white().opacity(((to - plate) / (255. - plate)).clamp(0., 1.)),
        false => black().opacity((1. - to / plate.max(1.)).clamp(0., 1.)),
    }
}

/// A sidebar row's fill under the pointer. A wash: see [`selected_fill`].
pub(crate) fn row_hover(theme: &Theme) -> Hsla {
    match theme.app {
        Some(app) => wash(theme.surface, app.hover, dark(theme)),
        None => stock(theme).element_hover,
    }
}

/// The selected row's fill (#1028), with no ring and no shadow. A wash, not
/// an opaque colour: the frosted plate moves with the desktop, and an opaque
/// fill can land on the very shade it has there.
pub(crate) fn selected_fill(theme: &Theme) -> Hsla {
    match theme.app {
        Some(app) => wash(theme.surface, app.selected, dark(theme)),
        None => stock(theme).card_selected_bg(),
    }
}

/// The same two on a pane or Home, which are opaque: hovered and selected.
pub(crate) fn pane_rows(theme: &Theme) -> (Hsla, Hsla) {
    match theme.app {
        Some(app) => (rgb(app.hover).into(), rgb(app.selected).into()),
        None => {
            let stock = stock(theme);
            (stock.element_hover, stock.card_selected_bg())
        }
    }
}

/// The hover wash of every other control, which lies on the window, on panes
/// and on cards: the row's own on dark, Bezel's on light, where the row's is
/// too thin to show on a white pane.
pub(super) fn control_hover(theme: &Theme) -> Hsla {
    match theme.app {
        Some(_) if dark(theme) => row_hover(theme),
        _ => stock(theme).element_hover,
    }
}

/// The window and a pane, each bare, hovered and selected, without frost.
pub(crate) fn solid_plates(theme: &Theme) -> [u32; 6] {
    let (hover, selected) = pane_rows(theme);
    [
        theme.background,
        washed(hover, theme.background),
        washed(selected, theme.background),
        theme.surface,
        washed(row_hover(theme), theme.surface),
        washed(selected_fill(theme), theme.surface),
    ]
}

/// The outline of the control that has the keyboard: grey, at the contrast
/// setting's mark ratio on every plate.
fn outline(theme: &Theme) -> u32 {
    let grey = if dark(theme) { OUTLINE.0 } else { OUTLINE.1 };
    crate::contrast::ink(
        grey,
        &solid_plates(theme),
        theme.contrast.mark_ratio() + 0.05,
    )
}

/// The main button's fill and the words on it: near-white on dark and
/// near-black on light, or the theme's own text colour.
fn main_button(theme: &Theme) -> (u32, u32) {
    if let Some(app) = theme.app {
        return (app.button, app.on_button);
    }
    let fill = theme.foreground;
    let on = |label| crate::contrast::ratio(label, fill);
    let label = if on(ON_LIGHT) >= on(ON_DARK) {
        ON_LIGHT
    } else {
        ON_DARK
    };
    (
        fill,
        crate::contrast::ink(label, &[fill], crate::tmux_snapshot::ink::TARGET),
    )
}

/// How far a message's bubble stands off its pane (#1076).
const BUBBLE_STEP: f32 = 1.25;
/// How far a chip in the chat's header does: quieter than the bubble, and as
/// far in dark as in light.
const CHIP_STEP: f32 = 1.17;
/// How much of the needs-input colour the permission card has.
const PERMISSION: f32 = 0.08;

/// The bubble a person's words sit in: the pane, with just enough of the
/// text's colour mixed in to stand out.
pub(crate) fn bubble(bezel: &bezel_theme::Theme) -> Hsla {
    off_the_pane(bezel, BUBBLE_STEP)
}

/// A chip in the chat's header: the agent, the machine, the login.
pub(crate) fn chip(bezel: &bezel_theme::Theme) -> Hsla {
    off_the_pane(bezel, CHIP_STEP)
}

/// The pane with the least of the text's colour that is `step` from it.
fn off_the_pane(bezel: &bezel_theme::Theme, step: f32) -> Hsla {
    let pane = bezel.terminal_bg;
    let text = flatten(bezel.text, pane);
    (1..=100)
        .map(|n| flatten(text.opacity(n as f32 / 100.), pane))
        .find(|fill| crate::contrast::ratio(pack(*fill), pack(pane)) >= step)
        .unwrap_or(text)
}

/// The permission card: a little of the needs-input colour over the pane.
pub(crate) fn permission_card(bezel: &bezel_theme::Theme) -> Hsla {
    flatten(bezel.warning.opacity(PERMISSION), bezel.terminal_bg)
}

/// `bezel` with its text and status colours moved, where they must, to read
/// on `fill`, also under the pointer.
pub(crate) fn inked_on(bezel: &bezel_theme::Theme, fill: Hsla) -> bezel_theme::Theme {
    let ink = |color: Hsla| -> Hsla {
        rgb(crate::contrast::ink(
            pack(flatten(color, fill)),
            &[pack(fill), pack(flatten(bezel.element_hover, fill))],
            crate::tmux_snapshot::ink::TARGET,
        ))
        .into()
    };
    let mut on = bezel.clone();
    on.text = ink(bezel.text);
    on.text_muted = ink(bezel.text_muted);
    on.warning = ink(bezel.warning);
    on
}

#[cfg(test)]
#[path = "greys_tests.rs"]
mod tests;
