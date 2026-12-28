//! The sidebar's footer: two pairs of round icon buttons (#1028).
use super::*;
use crate::tmux_snapshot::{SnapshotView, controls};

/// Between a pair's buttons, and beside them.
const PAIR_PAD: f32 = lattice::NUDGE;

/// The footer's height: its buttons and its 8 pt margins.
pub(in crate::tmux_snapshot) fn height() -> f32 {
    lattice::size::ICON_BUTTON + 2. * lattice::GAP
}

impl SnapshotView {
    pub(in crate::tmux_snapshot) fn sidebar_footer(&self, cx: &mut Context<Self>) -> AnyElement {
        let theme = self.theme();
        let request = self.browser_request;
        let sessions = self
            .sidebar_focus_control(
                controls::button(
                    "open-picker",
                    None,
                    "Switch session",
                    controls::Icon::Sessions,
                    &theme,
                ),
                0,
                &theme,
            )
            .on_click(cx.listener(move |view, _, window, cx| {
                if view.sidebar_footer_current(request) {
                    view.open_picker(window, cx);
                }
            }));
        let machines = self
            .sidebar_focus_control(
                controls::button(
                    "open-machines",
                    None,
                    "Switch machine",
                    controls::Icon::Machines,
                    &theme,
                ),
                1,
                &theme,
            )
            .on_click(cx.listener(move |view, _, window, cx| {
                if view.sidebar_footer_current(request) {
                    view.open_saved_machines(window, cx);
                }
            }));
        let appearance = self.browser_state.appearance.is_some();
        let theme_button = self
            .sidebar_focus_control(
                controls::action_button(
                    "open-theme-picker",
                    None,
                    "Choose theme",
                    controls::Icon::Theme,
                    if appearance {
                        controls::ButtonStyle::Quiet
                    } else {
                        controls::ButtonStyle::Unavailable
                    },
                    &theme,
                ),
                2,
                &theme,
            )
            .when(!appearance, |control| {
                control.aria_description("Appearance settings are not available yet")
            })
            .when(appearance, |control| {
                control.on_click(cx.listener(move |view, _, window, cx| {
                    if view.sidebar_footer_current(request) {
                        view.open_theme_picker(window, cx);
                    }
                }))
            });
        let settings = self
            .sidebar_focus_control(
                controls::button(
                    "open-commands",
                    None,
                    "Settings and commands",
                    controls::Icon::Settings,
                    &theme,
                ),
                3,
                &theme,
            )
            .on_click(cx.listener(move |view, _, window, cx| {
                if view.sidebar_footer_current(request) {
                    view.open_commands(window, cx);
                }
            }));
        div()
            .debug_selector(|| "tmux-sidebar-footer".into())
            .flex_none()
            .m(px(lattice::GAP))
            .flex()
            .items_center()
            .justify_between()
            .child(pair("tmux-sidebar-footer-left", [sessions, machines]))
            .child(self.connection_slot(cx))
            .child(pair("tmux-sidebar-footer-right", [theme_button, settings]))
            .into_any_element()
    }
}

/// A pair of round icon buttons with nothing round them (#1028), their icons
/// under the rows' own.
fn pair(selector: &'static str, buttons: [Stateful<Div>; 2]) -> Div {
    let side = px(lattice::size::ICON_BUTTON);
    div()
        .debug_selector(move || selector.into())
        .flex_none()
        .flex()
        .items_center()
        .gap(px(PAIR_PAD))
        .px(px(PAIR_PAD))
        .children(buttons.map(|button| {
            button
                .flex_none()
                .size(side)
                .min_w(side)
                .max_w(side)
                .justify_center()
                .px_0()
                .rounded_full()
        }))
}
