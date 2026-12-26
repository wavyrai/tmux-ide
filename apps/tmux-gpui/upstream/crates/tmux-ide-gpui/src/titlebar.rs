//! Native window chrome on Bezel: the title bar band, its window controls off
//! macOS, and the window frame. The band paints nothing of its own; it sits on
//! the chrome material the window root paints.
use crate::lattice;
use bezel_ui::titlebar::{self, CaptionSide};
use gpui::{prelude::*, *};

/// Native chrome the window draws above its body; popups must clear it.
pub(super) const HEIGHT: f32 = lattice::size::TOP_ROW;
/// The strip's height with the sidebar hidden on macOS: the traffic lights'
/// row and no more, so the cards start just under them.
pub(crate) const COMPACT_HEIGHT: f32 = 28.;
/// The traffic lights' centre line, and the controls' beside them, whether
/// the sidebar shows or not. It is as low as the compact strip allows: its
/// buttons then end where the cards start. That is 1 pt above the full
/// strip's middle.
pub(crate) const CENTRE: f32 = COMPACT_HEIGHT + lattice::GAP - lattice::size::ICON_BUTTON / 2.;
/// The traffic lights' own height, as AppKit places them.
const LIGHTS: f32 = 16.;

/// How tall the strip is: compact where the system draws the frame and the
/// window keeps only its traffic lights there (macOS, not client-decorated);
/// full where it also holds the window's own caption buttons, or where a
/// server-drawn frame sits above it anyway.
pub(crate) fn strip_height(macos: bool, client_decorations: bool) -> f32 {
    if macos && !client_decorations {
        COMPACT_HEIGHT
    } else {
        HEIGHT
    }
}

/// The top padding that keeps a compact row of `height` centred on
/// [`CENTRE`]; the full strip's row is padded below instead. The controls
/// overhang a compact row into the gutter, never into the cards.
pub(crate) fn row_inset(height: f32) -> f32 {
    (2. * CENTRE - height).max(0.)
}

/// The band, with `leading` right after the traffic lights.
pub(crate) fn render(leading: Option<AnyElement>, window: &Window) -> Stateful<Div> {
    let bar = titlebar::titlebar("titlebar", cfg!(target_os = "macos"), window)
        .debug_selector(|| "titlebar".into())
        .h(px(HEIGHT))
        .flex_none()
        .children(leading);
    movable(bar, window)
}

/// Whether the window draws its own frame and buttons (a compositor without
/// server-side decorations).
pub(crate) fn client(window: &Window) -> bool {
    matches!(window.window_decorations(), Decorations::Client { .. })
}

/// Makes `area` do a title bar's job: pressing it moves the window, and a
/// double-click acts as the platform's does. Its controls stop their own
/// presses so they never start a move.
///
/// macOS windows own titlebar dragging (`app_owns_titlebar_drag`), so AppKit
/// never moves the window from under a tab, and a client-decorated window has
/// nothing else to move it. A server-drawn frame moves the window from its own
/// title bar, so there `area` is left alone.
pub(crate) fn movable<E: InteractiveElement>(area: E, window: &Window) -> E {
    let client = client(window);
    if !cfg!(target_os = "macos") && !client {
        return area;
    }
    // The move starts on the press: pointer motion during a press is claimed
    // by window-level drag handlers (selection, splits) before it bubbles up.
    let supported = window.window_controls();
    let area = area.on_mouse_down(MouseButton::Left, move |event, window, _| {
        perform(press(event.click_count, client, supported.maximize), window);
    });
    if client && supported.window_menu {
        area.on_mouse_down(MouseButton::Right, |event, window, _| {
            window.show_window_menu(event.position);
        })
    } else {
        area
    }
}

/// What a press on a title bar area does.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Press {
    /// Start moving the window.
    Move,
    /// The platform's double-click action (zoom or minimise, per the system).
    DoubleClick,
    /// Zoom, where the window draws its own frame.
    Zoom,
}

fn press(clicks: usize, client: bool, maximize: bool) -> Press {
    match clicks {
        2 if !client => Press::DoubleClick,
        2 if maximize => Press::Zoom,
        _ => Press::Move,
    }
}

#[cfg(test)]
thread_local! {
    /// The presses tests make, in place of moving a window the test
    /// platform can't move.
    pub(crate) static PRESSES: std::cell::RefCell<Vec<Press>> = Default::default();
}

fn perform(press: Press, window: &mut Window) {
    #[cfg(test)]
    {
        let _ = window;
        PRESSES.with(|p| p.borrow_mut().push(press));
    }
    #[cfg(not(test))]
    match press {
        Press::Move => window.start_window_move(),
        Press::DoubleClick => window.titlebar_double_click(),
        Press::Zoom => window.zoom_window(),
    }
}

/// Application navigation shares the native drag band; server-decorated
/// platforms keep the same navigation immediately below their system frame.
pub(crate) fn navigation_header(window: &Window, navigation: AnyElement, cx: &App) -> AnyElement {
    if cfg!(target_os = "macos") || client(window) {
        let height = strip_height(cfg!(target_os = "macos"), client(window));
        render(Some(navigation), window)
            .h(px(height))
            .when(client(window), |bar| {
                bar.child(titlebar::controls(CaptionSide::Right, window, cx))
            })
            .into_any_element()
    } else {
        titlebar::titlebar("navigation", false, window)
            .flex_none()
            .child(navigation)
            .into_any_element()
    }
}

/// Puts the macOS traffic lights on [`CENTRE`], in line with the sidebar's
/// icons.
pub(super) fn options(title: &str) -> TitlebarOptions {
    TitlebarOptions {
        title: Some(title.to_owned().into()),
        appears_transparent: cfg!(target_os = "macos"),
        traffic_light_position: cfg!(target_os = "macos")
            .then(|| point(px(lattice::BLOCK), px(CENTRE - LIGHTS / 2.))),
    }
}
