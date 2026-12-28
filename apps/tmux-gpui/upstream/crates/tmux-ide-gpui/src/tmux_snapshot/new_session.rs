//! A new session with one click (#1156): it starts and opens at once, with a
//! name of its own. A person can rename it where its name stands.
use super::{SnapshotView, browser, browser_ui::Selection, controls};
use crate::tmux_snapshot::design::Notes as _;
use browser::NewSessionFrom;
use gpui::{prelude::*, *};

mod remote;

/// The button's words, everywhere.
pub(super) const NEW_SESSION: &str = "New session";
const CREATING: &str = "Creating session…";

/// A click on the offer of a machine's first session, until the terminal loop
/// says how it went.
pub(super) struct Queued {
    request: u64,
    /// The offer that it used, on this Mac or another machine.
    offer: String,
}
impl Queued {
    /// An offer is used up once Home is done without it, with a list or with
    /// a failure, or once a session is open.
    fn settled(&self, state: &browser::State) -> bool {
        use browser::remote_session::Next;
        let action = &self.offer;
        state.surface != browser::Surface::Home
            || (state.home_phase != browser::HomePhase::Loading
                && state
                    .local_session_create
                    .as_ref()
                    .is_none_or(|c| &c.action != action)
                && state.remote_session.as_ref().is_none_or(|remote| {
                    !matches!(&remote.next, Some(Next::New { action: now } | Next::Again { action: now }) if now == action)
                }))
    }
}
impl SnapshotView {
    /// A click on Home may start a session now.
    fn can_create_session(&self) -> bool {
        self.browser_commands.is_some()
            && self.presence.ready()
            && self.browser_state.surface == browser::Surface::Home
            && self.browser_state.home_phase == browser::HomePhase::Live
            && self.browser_state.request == self.browser_request
            && !self.creating_session()
            && self.session_edit.is_none()
    }
    /// A new session was asked for and there is no answer yet: the second
    /// half of a double click starts nothing and presses nothing.
    pub(super) fn creating_session(&self) -> bool {
        self.new_session_queued.is_some()
            || (self.browser_state.create_session.as_ref())
                .is_some_and(|state| state.phase == browser::CreatePhase::Pending)
            || (self.browser_state.remote_session.as_ref()).is_some_and(|remote| remote.busy)
    }
    /// This Mac runs no tmux server, and its service offers a first session.
    fn first_local_session(&self) -> Option<&str> {
        let offer = self.browser_state.local_session_create.as_ref()?;
        self.can_create_session().then_some(offer.action.as_str())
    }
    pub(super) fn refresh_new_session(&mut self) {
        if self.new_session_queued.as_ref().is_some_and(|queued| {
            queued.request != self.browser_request || queued.settled(&self.browser_state)
        }) {
            self.new_session_queued = None;
        }
    }
    /// Starts a session on a server that runs, and opens it.
    fn start_session(&mut self, from: NewSessionFrom, window: &mut Window, cx: &mut Context<Self>) {
        // Home shows how it goes, and the welcome takes Home's place.
        if self.welcome.open {
            self.close_welcome(cx);
        }
        self.select(Selection::NewSession(from), window, cx);
    }
    /// Takes the offer of a first session.
    fn take_offer(&mut self, offer: String, command: browser::Command, cx: &mut Context<Self>) {
        if self.welcome.open {
            self.close_welcome(cx);
        }
        if (self.browser_commands.as_ref()).is_some_and(|sender| sender.try_send(command).is_ok()) {
            self.new_session_queued = Some(Queued {
                request: self.browser_request,
                offer,
            });
        }
        cx.notify();
    }
    fn start_first_local_session(&mut self, cx: &mut Context<Self>) {
        if let Some(action) = self.first_local_session().map(str::to_owned) {
            let command = browser::Command::CreateLocalSession {
                request: self.browser_request,
                action: action.clone(),
            };
            self.take_offer(action, command, cx);
        }
    }
    /// The published token of the server on this Mac that takes a new session.
    fn local_session_server(&self) -> Option<String> {
        if self.browser_commands.is_none()
            || !self.presence.ready()
            || self.browser_request != self.browser_state.request
            || self.creating_session()
            || self.session_edit.is_some()
        {
            return None;
        }
        let fleet = self.browser_state.fleet.as_ref()?;
        let group = fleet.groups.iter().find(|group| {
            group.id == "local" && group.state == browser::fleet::Phase::Ready && !group.conflict
        })?;
        let chosen = |server: &&browser::fleet::Server| {
            (self.browser_state.selected_server.as_ref()).is_some_and(|selected| {
                selected.machine_id == group.id && selected.server_id == server.id
            })
        };
        let eligible = |server: &&browser::fleet::Server| {
            server.state == browser::fleet::ServerPhase::Online
                && server.selection.is_some()
                && server.generation.is_some()
        };
        let servers = || group.servers.iter().filter(eligible);
        servers()
            .find(chosen)
            .or_else(|| servers().next())?
            .selection
            .clone()
    }
    /// "New session": one on this Mac, started and opened.
    pub(super) fn open_local_session(
        &mut self,
        request: u64,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if request != self.browser_request
            || self.picker.is_some()
            || self.pane_actions.is_some()
            || !self.marked.is_empty()
        {
            return;
        }
        match self.local_session_server() {
            Some(token) => self.start_session(NewSessionFrom::Server(token), window, cx),
            None => self.start_first_local_session(cx),
        }
    }
    pub(super) fn local_session_available(&self) -> bool {
        self.local_session_server().is_some() || self.first_local_session().is_some()
    }
    pub(super) fn local_session_action(
        &self,
        words: bool,
        cx: &mut Context<Self>,
    ) -> Stateful<Div> {
        let request = self.browser_request;
        let available = self.local_session_available();
        let palette = self.home_palette();
        controls::action_button_on(
            "home-new-local-session",
            words.then_some(NEW_SESSION),
            "Create a session on this Mac",
            controls::Icon::Plus,
            if available {
                controls::ButtonStyle::Primary
            } else {
                controls::ButtonStyle::Unavailable
            },
            &palette,
        )
        .debug_selector(|| "home-new-local-session".into())
        .when(available, |button| {
            button.on_click(cx.listener(move |view, _, window, cx| {
                view.open_local_session(request, window, cx);
            }))
        })
        .when(!available, |button| {
            button.aria_description(if self.creating_session() {
                "A session is being created."
            } else {
                "Connect to a local tmux server from Your fleet, then create a session."
            })
        })
    }
    /// Whether tmux may have to be started in Terminal. Not while this Mac is
    /// selected and its service answers: without a tmux server it offers a
    /// first session. The selected machine's group is the first.
    pub(super) fn local_needs_terminal(&self) -> bool {
        let answers = self.browser_state.fleet.as_ref().is_some_and(|fleet| {
            fleet.groups.first().is_some_and(|group| {
                group.id == "local"
                    && group.state == browser::fleet::Phase::Ready
                    && !group.conflict
            })
        });
        !answers
            && !self.local_session_available()
            && !self.creating_session()
            && self.browser_state.home_phase != browser::HomePhase::Loading
    }
    /// The last one failed: once more, on a machine without a tmux server by
    /// its offer.
    fn try_session_again(&mut self, request: u64, window: &mut Window, cx: &mut Context<Self>) {
        if request != self.browser_request || !self.can_try_again() {
            return;
        }
        if self.browser_state.local_session_create.is_some() {
            self.start_first_local_session(cx);
        } else {
            self.start_session(NewSessionFrom::Again, window, cx);
        }
    }
    fn can_try_again(&self) -> bool {
        let state = &self.browser_state;
        let online = state.fleet.as_ref().is_some_and(|fleet| {
            (fleet.groups.iter().take(1))
                .flat_map(|group| &group.servers)
                .any(|server| server.state == browser::fleet::ServerPhase::Online)
        });
        self.can_create_session()
            && (state.create_session.as_ref())
                .is_some_and(|state| state.phase == browser::CreatePhase::Failed)
            && (online || state.local_session_create.is_some())
    }
    /// What the last click did, and the button for the machine Home shows.
    pub(super) fn new_session_controls(&self, cx: &mut Context<Self>) -> Option<AnyElement> {
        let state = &self.browser_state;
        let target = (state.selected_server.as_ref()).filter(|_| state.fleet.is_none());
        if target.is_none()
            && state.create_session.is_none()
            && state.remote_session.is_none()
            && self.new_session_queued.is_none()
        {
            return None;
        }
        let request = self.browser_request;
        let palette = super::design::palette(&self.theme());
        let mut body = div()
            .id("new-session-controls")
            .debug_selector(|| "new-session-controls".into())
            .flex()
            .flex_col()
            .items_start()
            .gap(px(crate::lattice::GAP));
        // With a fleet, Home's table marks the default server itself.
        if let Some(server) = target {
            body = body.child(
                div()
                    .debug_selector(|| "new-session-target".into())
                    .min_w_0()
                    .truncate()
                    .text_color(rgb(self.theme().muted))
                    .child(format!(
                        "New sessions on {} · {}",
                        server.machine_label, server.label
                    )),
            );
        }
        if let Some(controls) = self.remote_session_controls(cx) {
            return Some(body.child(controls).into_any_element());
        }
        let creating = div()
            .debug_selector(|| "new-session-creating".into())
            .child(CREATING);
        Some(
            match state.create_session.as_ref().map(|state| &state.phase) {
                _ if self.creating_session() => body.child(creating),
                Some(browser::CreatePhase::Pending) | None => body,
                Some(browser::CreatePhase::Failed) => {
                    let why = (state.create_session.as_ref())
                        .and_then(|state| state.error.as_deref())
                        .unwrap_or("Couldn't create the session.");
                    let ready = self.can_try_again();
                    body.child(
                        div()
                            .flex()
                            .items_center()
                            .gap(px(crate::lattice::GAP))
                            .child(
                                palette
                                    .error_note(crate::notifications::safe_text(why, 256))
                                    .debug_selector(|| "new-session-failed".into())
                                    .mt_0()
                                    .px(px(crate::lattice::GAP))
                                    .py(px(crate::lattice::TIGHT))
                                    .min_w_0()
                                    .flex_1(),
                            )
                            .child(
                                controls::action_button(
                                    "new-session-again",
                                    Some("Try again"),
                                    "Try again to create the session",
                                    controls::Icon::Refresh,
                                    if ready {
                                        controls::ButtonStyle::Primary
                                    } else {
                                        controls::ButtonStyle::Unavailable
                                    },
                                    &self.theme(),
                                )
                                .debug_selector(|| "new-session-again".into())
                                .flex_none()
                                .when(ready, |button| {
                                    button.on_click(cx.listener(move |view, _, window, cx| {
                                        view.try_session_again(request, window, cx);
                                    }))
                                }),
                            ),
                    )
                }
                Some(browser::CreatePhase::Idle) => {
                    let ready = self.can_create_session();
                    body.child(
                        controls::action_button(
                            "home-new-session",
                            Some(NEW_SESSION),
                            "Create on selected server",
                            controls::Icon::Plus,
                            if ready {
                                controls::ButtonStyle::Quiet
                            } else {
                                controls::ButtonStyle::Unavailable
                            },
                            &self.theme(),
                        )
                        .debug_selector(|| "home-new-session".into())
                        .self_start()
                        .when(ready, |button| {
                            button.on_click(cx.listener(move |view, _, window, cx| {
                                if request == view.browser_request && view.can_create_session() {
                                    view.start_session(NewSessionFrom::Selected, window, cx);
                                }
                            }))
                        }),
                    )
                }
            }
            .into_any_element(),
        )
    }
}
#[cfg(test)]
mod tests;
