//! Primary application navigation is distinct from daemon-owned tmux windows.
use super::{SnapshotView, browser, browser_ui::Selection, controls};
use crate::lattice;
use gpui::{prelude::*, *};

pub(super) const APPLICATION_TABS_HEIGHT: f32 = crate::titlebar::HEIGHT;

#[derive(Clone, Copy)]
pub(super) enum ApplicationTab {
    Home,
    Terminals,
}

impl SnapshotView {
    pub(super) fn dispatch_application_tab(
        &mut self,
        request: u64,
        tab: ApplicationTab,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if request != self.browser_request || self.browser_commands.is_none() {
            return;
        }
        match tab {
            ApplicationTab::Home => self.select(Selection::Home, window, cx),
            ApplicationTab::Terminals => {
                if self.browser_state.surface != browser::Surface::Workspace {
                    if let Some(id) = self.last_workspace_session.as_ref().filter(|id| {
                        self.browser_state.home_phase == browser::HomePhase::Live
                            && self
                                .browser_state
                                .sessions
                                .iter()
                                .any(|session| &session.id == *id)
                    }) {
                        self.select(Selection::Session(id.clone()), window, cx);
                    } else {
                        self.open_picker(window, cx);
                    }
                }
            }
        }
    }

    /// The top row (#746): the sidebar's own controls sit beside the traffic
    /// lights, over the sidebar: show/hide the sidebar, then search and New
    /// session at the sidebar's right edge. Home is the sidebar's first row;
    /// with the sidebar hidden it joins this row. New window is in the menu
    /// bar (Cmd-T). The rest of the row moves the window.
    pub(super) fn application_tabs(
        &mut self,
        notice: Option<AnyElement>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let theme = self.theme();
        let request = self.browser_request;
        let workspace = self.browser_state.surface == browser::Surface::Workspace;
        let sidebar = self.sidebar_shown(window);
        let fullscreen = window.is_fullscreen();
        let height = self.top_row_height(window);
        // The traffic lights take the band's left end, except in full screen.
        let leading = if fullscreen {
            super::shell::CONTENT_INSET
        } else {
            bezel_theme::Theme::TRAFFIC_LIGHT_INSET
        };
        let toggle = self
            .sidebar_focus_control(
                controls::button(
                    "sidebar-toggle",
                    None,
                    "Show / hide sidebar · F10",
                    controls::Icon::Sidebar,
                    &theme,
                ),
                4,
                &theme,
            )
            .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
            .on_click(cx.listener(move |view, _, _, cx| {
                if view.browser_request == request
                    && view.picker.is_none()
                    && view.new_session.is_none()
                    && view.pane_actions.is_none()
                    && view.marked.is_empty()
                {
                    view.toggle_sidebar(cx);
                }
            }));
        let home = (!sidebar && workspace).then(|| {
            controls::button(
                "application-home",
                None,
                "Home · F1",
                controls::Icon::Home,
                &theme,
            )
            .debug_selector(|| "application-home".into())
            .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
            .on_click(cx.listener(move |view, _, window, cx| {
                view.dispatch_application_tab(request, ApplicationTab::Home, window, cx);
            }))
        });
        let search = self
            .sidebar_focus_control(
                controls::button(
                    "application-search",
                    None,
                    "Browse sessions…",
                    controls::Icon::Search,
                    &theme,
                ),
                6,
                &theme,
            )
            .debug_selector(|| "application-search".into())
            .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
            .on_click(cx.listener(move |view, _, window, cx| {
                if view.browser_request == request
                    && view.picker.is_none()
                    && view.new_session.is_none()
                    && view.pane_actions.is_none()
                {
                    view.open_picker(window, cx);
                }
            }));
        let new_session = self
            .sidebar_focus_control(
                controls::action_button(
                    "application-new-session",
                    None,
                    "New session on this Mac",
                    controls::Icon::Plus,
                    if self.local_session_available() {
                        controls::ButtonStyle::Quiet
                    } else {
                        controls::ButtonStyle::Unavailable
                    },
                    &theme,
                ),
                7,
                &theme,
            )
            .debug_selector(|| "application-new-session".into())
            .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
            .on_click(cx.listener(move |view, _, window, cx| {
                view.open_local_session(request, window, cx);
            }));
        let cluster = div()
            .debug_selector(|| "sidebar-top-row".into())
            .flex_none()
            .h_full()
            .flex()
            .items_center()
            .gap(px(lattice::SNUG))
            // Over the sidebar, its controls end where the sidebar does.
            .when(sidebar, |row| {
                row.w(px(self.sidebar_width(window) - leading))
                    .pr(px(lattice::GAP))
            })
            .child(toggle)
            .children(home)
            .children(sidebar.then(|| div().flex_1()))
            .child(search)
            .child(new_session);
        div()
            .id("application-tabs")
            .when(fullscreen, |bar| bar.pl(px(super::shell::CONTENT_INSET)))
            .on_key_down(cx.listener(Self::picker_key))
            .flex_1()
            .min_w_0()
            .h(px(height))
            .pt(px(crate::titlebar::row_inset(height)))
            .pb(px(if height < crate::titlebar::HEIGHT {
                0.
            } else {
                lattice::NUDGE
            }))
            .flex_shrink_0()
            .flex()
            .items_center()
            .gap(px(lattice::SNUG))
            .pr(px(lattice::GAP))
            .child(cluster)
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .h_full()
                    .flex()
                    .items_center()
                    .justify_center()
                    .debug_selector(|| "application-drag-region".into())
                    .children(notice.map(|notice| {
                        div()
                            .max_w(px(200.))
                            .min_w_0()
                            .overflow_hidden()
                            .child(notice)
                    })),
            )
            .into_any_element()
    }
}

/// The strip stays unless the sidebar is shown and the system draws the
/// window's caption buttons (card 5).
pub(super) fn keeps_title_strip(sidebar_shown: bool, client_decorations: bool) -> bool {
    !sidebar_shown || client_decorations
}

impl SnapshotView {
    /// Whether the window keeps the full-width title bar strip. #746 v3
    /// (card 5) drops it beside the sidebar: the top row moves into the
    /// sidebar's column and the cards start 8 pt from the window's top. With
    /// the sidebar hidden the row has nowhere else to go, and a window that
    /// draws its own caption buttons keeps them in the strip.
    pub(super) fn title_strip(&self, window: &Window) -> bool {
        keeps_title_strip(self.sidebar_shown(window), crate::titlebar::client(window))
    }

    /// The top row's height: the band over the sidebar is the full strip's
    /// height; the strip itself is compact on macOS (strip_height).
    pub(super) fn top_row_height(&self, window: &Window) -> f32 {
        if self.title_strip(window) {
            crate::titlebar::strip_height(
                cfg!(target_os = "macos"),
                crate::titlebar::client(window),
            )
        } else {
            APPLICATION_TABS_HEIGHT
        }
    }

    /// The window's top row, and the sidebar as the body shows it (still a
    /// styled element, so it can be animated as one). Without the strip, a
    /// status notice floats on its own card at the foot of the sidebar's
    /// column, just over the footer: it never moves the list, and never
    /// covers Home or the rows at the top (#746 v3, #359 review).
    /// With the strip, the row goes to the frame as before; without it, the
    /// row heads the sidebar's column as its own drag band, and a status
    /// notice sits under it rather than beside the tabs.
    pub(super) fn top_chrome(
        &mut self,
        sidebar: Stateful<Div>,
        notice: Option<AnyElement>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> (Option<AnyElement>, Stateful<Div>) {
        if self.title_strip(window) {
            let tabs = self.application_tabs(notice, window, cx);
            return (Some(tabs), sidebar);
        }
        let tabs = self.application_tabs(None, window, cx);
        let band = crate::titlebar::render(Some(tabs), window)
            .debug_selector(|| "sidebar-titlebar".into())
            .w(px(self.sidebar_width(window)));
        let bezel = bezel_theme::Theme::of(cx).clone();
        let column = div()
            .id("sidebar-column")
            .debug_selector(|| "sidebar-column".into())
            .relative()
            .flex_none()
            .h_full()
            .min_h_0()
            .flex()
            .flex_col()
            .child(band)
            .child(div().flex_1().min_h_0().child(sidebar))
            .children(notice.map(|notice| {
                use bezel_ui::surface::Surfaced as _;
                let card = bezel_ui::popover::popover_card(&bezel)
                    .debug_selector(|| "sidebar-status-notice".into())
                    .px(px(super::shell::CONTENT_INSET))
                    .occlude()
                    .child(notice)
                    .surface(&bezel, bezel.popover_surface);
                // The probe measures this box, not the card from inside:
                // without glass the card has a border, which would be missed.
                div()
                    .absolute()
                    .bottom(px(super::browser_ui::sidebar::footer_height()))
                    .left(px(super::shell::CONTENT_INSET))
                    .w(px(
                        self.sidebar_width(window) - 2. * super::shell::CONTENT_INSET
                    ))
                    .child(card)
                    .child(self.sidebar_notice_probe(cx))
            }));
        (None, column)
    }

    /// The content inset's edges: 8 pt round the cards, none on the side
    /// the sidebar's own edge already gives (#746). Beside the sidebar its
    /// top 8 pt moves the window, in place of the strip. Under the strip it
    /// does not: the strip's controls are 32 pt hit boxes centred on the
    /// lights' line, and with the compact strip their lower part hangs into
    /// this gutter, where a grip would take their presses (#369 review).
    pub(super) fn inset_edges(
        &self,
        inset: Stateful<Div>,
        sidebar: bool,
        window: &Window,
    ) -> Stateful<Div> {
        let strip = self.title_strip(window);
        inset
            .relative()
            .p(px(super::shell::CONTENT_INSET))
            .when(sidebar, |inset| inset.pl_0())
            .when(!strip, |inset| {
                let grip = div()
                    .id("content-titlebar-grip")
                    .debug_selector(|| "content-titlebar-grip".into())
                    .absolute()
                    .top_0()
                    .left_0()
                    .right_0()
                    .h(px(super::shell::CONTENT_INSET))
                    .occlude();
                inset.child(crate::titlebar::movable(grip, window))
            })
    }
}

#[cfg(test)]
mod tests;
