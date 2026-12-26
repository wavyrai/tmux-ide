//! Herdr's reusable native chrome, without its daemon, settings or updater.
use crate::{config::Config, fonts::StyledFont};
use gpui::{prelude::*, *};
pub(super) fn bind_keys(cx: &mut App) {
    cx.bind_keys([KeyBinding::new(
        "ctrl-cmd-f",
        crate::RunCommand {
            command: crate::controls::Command::ToggleFullScreen,
        },
        None,
    )]);
}
pub(super) fn options() -> WindowOptions {
    WindowOptions {
        titlebar: Some(crate::titlebar::options(super::menu_bar::APP_NAME)),
        app_owns_titlebar_drag: cfg!(target_os = "macos"),
        // Opaque until the first render installs the palette; `Chrome::sync`
        // then moves it to Bezel's blurred background where the palette frosts.
        window_background_blur: bezel_theme::Theme::WINDOW_BLUR.into(),
        window_min_size: Some(size(px(640.), px(400.))),
        ..Default::default()
    }
}
#[cfg(test)]
pub(super) fn frame(body: impl IntoElement, window: &mut Window, cx: &mut App) -> AnyElement {
    super::design::prepare(&crate::config::Theme::default(), false, cx);
    themed_frame(body, window, cx, Some("Home".into_any_element()))
}
/// The window: Bezel's frame around the chrome material, the title bar band
/// (when `navigation` is given: #746 v3 drops it beside the sidebar) and
/// `body`. The chrome is the palette's sidebar fill, which is frost over
/// the blurred desktop where the palette is translucent; terminal panes paint
/// their own opaque fill over it.
pub(super) fn themed_frame(
    body: impl IntoElement,
    window: &mut Window,
    cx: &App,
    navigation: Option<AnyElement>,
) -> AnyElement {
    let font = Config::default().ui;
    let bezel = bezel_theme::Theme::of(cx);
    let header = navigation.map(|nav| crate::titlebar::navigation_header(window, nav, cx));
    let content = div()
        .on_action(|action: &crate::RunCommand, window, cx| {
            if action.command == crate::controls::Command::ToggleFullScreen {
                crate::window::run_window_command(action.command, window, cx);
            } else {
                cx.propagate();
            }
        })
        .size_full()
        .flex()
        .flex_col()
        .overflow_hidden()
        .text_font(&font)
        .text_size(px(font.size))
        .bg(bezel.sidebar_bg())
        .text_color(bezel.text)
        .children(super::design::ink_probe(|| "shell-root".into()))
        .children(header)
        .child(
            div()
                .debug_selector(|| "tmux-shell-body".into())
                .flex_1()
                .min_h_0()
                .min_w_0()
                .overflow_hidden()
                .child(body),
        );
    bezel_ui::window::frame(content, window, cx).into_any_element()
}
/// A pane with nothing to show: Bezel's empty state on the opaque terminal fill.
pub(super) fn empty_pane(
    bezel: &bezel_theme::Theme,
    title: &'static str,
    hint: &'static str,
) -> Div {
    use bezel_ui::widgets::Content as _;
    div()
        .debug_selector(|| "tmux-pane-empty".into())
        .size_full()
        .flex()
        .items_center()
        .bg(bezel.terminal_bg)
        .text_color(bezel.text)
        .children(super::design::ink_probe(|| "pane-empty".into()))
        .child(
            bezel
                .empty_state(
                    bezel_ui::icons::Icon::asset("icons/terminal.svg"),
                    title,
                    hint,
                )
                .debug_selector(|| "tmux-pane-empty-state".into()),
        )
}
#[cfg(test)]
#[path = "shell_tests.rs"]
mod tests;

/// The page Home and the panes are on (#1028): its own opaque shade, flush
/// with the window's edges, so no frost shows through a terminal cell.
/// Beside the sidebar its top-left corner is round.
pub(super) fn content_panel(canvas: u32, beside_sidebar: bool) -> Stateful<Div> {
    div()
        .id("workspace-content")
        .debug_selector(|| "tmux-workspace-content".into())
        .size_full()
        .min_w_0()
        .min_h_0()
        .bg(rgb(canvas))
        // The clip is as round as the fill, for the panes' own fills.
        .when(beside_sidebar, |panel| {
            panel.rounded_tl(px(crate::lattice::size::CONTENT_RADIUS))
        })
        .overflow_hidden()
        .flex()
        .flex_col()
}
/// The page's hairline, laid over it so it takes no room: towards the
/// sidebar and over the top. All round the page (`outline`) with Increase
/// Contrast on.
pub(super) fn content_line(line: Hsla, beside_sidebar: bool, outline: bool) -> Div {
    div()
        .debug_selector(|| "tmux-content-line".into())
        .absolute()
        .inset_0()
        .when(beside_sidebar, |edge| {
            edge.rounded_tl(px(crate::lattice::size::CONTENT_RADIUS))
                .border_l_1()
        })
        .border_t_1()
        .when(outline, |edge| edge.border_1())
        .border_color(line)
}
