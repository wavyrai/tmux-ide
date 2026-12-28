//! Home-only creation editor reusing Herdr SearchInput and pane rename semantics.
use super::{SnapshotView, browser, browser_ui::Selection, controls};
use crate::search_input::SearchInput;
use bezel_ui::widgets::Status;
use gpui::{prelude::*, *};

mod remote;

enum Target {
    CurrentScoped,
    LocalServer(browser::fleet::SelectedServer),
    LocalDaemon(String),
    /// The first session on the machine Home shows, by its offer.
    Remote(String),
}
pub(super) struct Dialog {
    request: u64,
    local_target: Target,
    input: Entity<SearchInput>,
    error: Option<&'static str>,
}
/// A submitted form, until the terminal loop says how it went.
pub(super) struct Queued {
    request: u64,
    /// The creation state's revision when it was sent.
    revision: u64,
    /// The first session's offer that it used, on this Mac or another machine.
    offer: Option<String>,
}
impl Queued {
    /// An offer is used up once Home is done without it, with a list or with
    /// a failure, or once a session is open.
    fn settled(&self, state: &browser::State) -> bool {
        match &self.offer {
            Some(action) => {
                state.surface != browser::Surface::Home
                    || (state.home_phase != browser::HomePhase::Loading
                        && state
                            .local_session_create
                            .as_ref()
                            .is_none_or(|c| &c.action != action)
                        && state.remote_session.as_ref().is_none_or(|remote| {
                            use browser::remote_session::Next;
                            !matches!(&remote.next, Some(Next::New { action: now } | Next::Again { action: now }) if now == action)
                        }))
            }
            None => state.create_session.as_ref().is_some_and(|state| {
                state.revision > self.revision && state.phase != browser::CreatePhase::Pending
            }),
        }
    }
}
fn name(value: &str) -> Option<String> {
    // Match ECMAScript String.trim used by the canonical Zod display-name schema.
    // Rust whitespace additionally includes U+0085 (a forbidden control) and omits FEFF.
    let value = value.trim_matches(|c| {
        matches!(c,
        '\u{0009}'..='\u{000D}' | '\u{0020}' | '\u{00A0}' | '\u{1680}' |
        '\u{2000}'..='\u{200A}' | '\u{2028}' | '\u{2029}' | '\u{202F}' |
        '\u{205F}' | '\u{3000}' | '\u{FEFF}')
    });
    (!value.is_empty()
        && value.encode_utf16().count() <= 100
        && !value.starts_with('-')
        && !value.chars().any(char::is_control))
    .then(|| value.to_owned())
}
impl SnapshotView {
    fn can_create_session(&self) -> bool {
        self.browser_commands.is_some()
            && self.presence.ready()
            && self.browser_state.surface == browser::Surface::Home
            && self.browser_state.home_phase == browser::HomePhase::Live
            && self.browser_state.request == self.browser_request
            && self.new_session_queued.is_none()
            // Only a selected server has a creation state. The offer of a first
            // local session, with no server at all, says by itself that one
            // may be created: it ends when a creation starts.
            && self.browser_state.create_session.as_ref().map_or(
                self.browser_state.local_session_create.is_some(),
                |state| state.phase == browser::CreatePhase::Idle,
            )
    }
    pub(super) fn open_new_session(
        &mut self,
        request: u64,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if request != self.browser_request || !self.can_create_session() {
            return;
        }
        let target = self
            .browser_state
            .local_session_create
            .as_ref()
            .map_or(Target::CurrentScoped, |c| {
                Target::LocalDaemon(c.action.clone())
            });
        self.begin_session_dialog(request, target, window, cx);
    }
    /// A new session was asked for and there is no answer yet. The form is
    /// gone and what was below it moved up, so the second half of a double
    /// click must not press what is there now.
    pub(super) fn creating_session(&self) -> bool {
        self.new_session_queued.is_some()
            || (self.browser_state.remote_session.as_ref()).is_some_and(|remote| remote.busy)
    }
    fn begin_session_dialog(
        &mut self,
        request: u64,
        local_target: Target,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        // The dialog is part of Home, which the welcome takes the place of:
        // starting a session leaves the welcome, as its own Start new does.
        if self.welcome.open {
            self.close_welcome(cx);
        }
        self.pending_session_open = None;
        self.cancel_attention();
        self.picker = None;
        self.pane_actions = None;
        self.divider = None;
        self.clear_selection(cx);
        self.discard_composition(cx);
        let theme = self.theme();
        let input = cx.new(|cx| {
            let mut input = SearchInput::new(cx).with_max_bytes(400);
            input.set_placeholder("Session name", cx);
            input.set_appearance(crate::config::Config::default().ui, theme, cx);
            input
        });
        input.read(cx).focus.clone().focus(window, cx);
        self.new_session = Some(Dialog {
            request,
            local_target,
            input,
            error: None,
        });
        cx.notify();
    }
    pub(super) fn refresh_new_session(&mut self, cx: &mut Context<Self>) {
        if self.new_session_queued.as_ref().is_some_and(|queued| {
            queued.request != self.browser_request || queued.settled(&self.browser_state)
        }) {
            self.new_session_queued = None;
        }
        if self.new_session.as_ref().is_some_and(|dialog| {
            dialog.request != self.browser_request
                || (matches!(dialog.local_target, Target::CurrentScoped)
                    && !self.can_create_session())
                || (matches!(dialog.local_target, Target::LocalDaemon(_))
                    && (!self.can_create_session() || !self.local_dialog_ready(dialog)))
                || (matches!(dialog.local_target, Target::Remote(_))
                    && !self.local_dialog_ready(dialog))
        }) {
            self.new_session = None;
            cx.notify();
        }
    }
    fn close_new_session(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.new_session = None;
        self.discard_composition(cx);
        self.terminal_focus.focus(window, cx);
        cx.notify();
    }
    fn submit_new_session(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.refresh_new_session(cx);
        let Some(dialog) = &self.new_session else {
            return;
        };
        if dialog.input.read(cx).is_composing() {
            return;
        }
        let remote = matches!(dialog.local_target, Target::Remote(_));
        if (!remote && !self.can_create_session()) || !self.local_dialog_ready(dialog) {
            if let Some(dialog) = &mut self.new_session {
                dialog.error =
                    Some("Local server is not ready — wait for connection or cancel and retry.");
            }
            cx.notify();
            return;
        }
        let Some(name) = name(dialog.input.read(cx).text()) else {
            if let Some(dialog) = &mut self.new_session {
                dialog.error = Some("Use 1–100 characters, without controls or a leading hyphen.");
            }
            cx.notify();
            return;
        };
        let request = dialog.request;
        let revision = self
            .browser_state
            .create_session
            .as_ref()
            .map_or(0, |state| state.revision);
        let offer = match &dialog.local_target {
            Target::LocalDaemon(action) | Target::Remote(action) => Some(action.clone()),
            _ => None,
        };
        let command = match &dialog.local_target {
            Target::LocalDaemon(action) => browser::Command::CreateLocalSession {
                request,
                action: action.clone(),
                name,
            },
            Target::Remote(action) => browser::Command::CreateRemoteSession {
                request,
                action: action.clone(),
                name: Some(name),
            },
            _ => browser::Command::CreateSession { request, name },
        };
        if self
            .browser_commands
            .as_ref()
            .is_some_and(|sender| sender.try_send(command).is_ok())
        {
            self.new_session_queued = Some(Queued {
                request,
                revision,
                offer,
            });
            self.close_new_session(window, cx);
        } else {
            if let Some(dialog) = &mut self.new_session {
                dialog.error = Some("Creation queue unavailable — cancel and refresh.");
            }
            cx.notify();
        }
    }
    pub(super) fn new_session_key(
        &mut self,
        event: &KeyDownEvent,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(dialog) = &self.new_session else {
            return;
        };
        if dialog.input.read(cx).is_composing() {
            return;
        }
        match event.keystroke.key.as_str() {
            "escape" => self.close_new_session(window, cx),
            "enter" => self.submit_new_session(window, cx),
            _ => return,
        }
        cx.stop_propagation();
        window.prevent_default();
    }
    fn local_session_target(&self) -> Option<(String, browser::fleet::SelectedServer)> {
        if self.browser_commands.is_none()
            || !self.presence.ready()
            || self.browser_request != self.browser_state.request
            || self.new_session_queued.is_some()
        {
            return None;
        }
        let fleet = self.browser_state.fleet.as_ref()?;
        let group = fleet.groups.iter().find(|group| {
            group.id == "local" && group.state == browser::fleet::Phase::Ready && !group.conflict
        })?;
        let eligible = |server: &&browser::fleet::Server| {
            server.state == browser::fleet::ServerPhase::Online
                && server.selection.is_some()
                && server.generation.is_some()
        };
        let server = group
            .servers
            .iter()
            .filter(eligible)
            .find(|server| {
                self.browser_state
                    .selected_server
                    .as_ref()
                    .is_some_and(|selected| {
                        selected.machine_id == group.id && selected.server_id == server.id
                    })
            })
            .or_else(|| group.servers.iter().find(eligible))?;
        Some((
            server.selection.clone()?,
            browser::fleet::SelectedServer {
                machine_id: group.id.clone(),
                machine_label: group.label.clone(),
                server_id: server.id.clone(),
                generation: server.generation.clone()?,
                label: server.label.clone(),
            },
        ))
    }
    fn local_dialog_ready(&self, dialog: &Dialog) -> bool {
        match &dialog.local_target {
            Target::CurrentScoped => true,
            Target::Remote(action) => self.remote_offered(action),
            Target::LocalDaemon(action) => self
                .browser_state
                .local_session_create
                .as_ref()
                .is_some_and(|c| &c.action == action),
            Target::LocalServer(target) => {
                self.browser_state
                    .selected_server
                    .as_ref()
                    .is_some_and(|selected| {
                        selected.machine_id == target.machine_id
                            && selected.server_id == target.server_id
                            && selected.generation == target.generation
                    })
            }
        }
    }

    pub(super) fn open_local_session(
        &mut self,
        request: u64,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if request != self.browser_request
            || self.new_session.is_some()
            || self.picker.is_some()
            || self.pane_actions.is_some()
            || !self.marked.is_empty()
        {
            return;
        }
        let Some((token, target)) = self.local_session_target() else {
            if self.can_create_session() && self.browser_state.local_session_create.is_some() {
                self.open_new_session(request, window, cx);
            }
            return;
        };
        self.select(Selection::FleetServer(token), window, cx);
        if self.browser_commands.is_some() {
            self.begin_session_dialog(
                self.browser_request,
                Target::LocalServer(target),
                window,
                cx,
            );
        }
    }
    pub(super) fn local_session_action(
        &self,
        words: bool,
        cx: &mut Context<Self>,
    ) -> Stateful<Div> {
        let request = self.browser_request;
        let available = (self.local_session_target().is_some()
            || (self.can_create_session() && self.browser_state.local_session_create.is_some()))
            && self.new_session.is_none();
        // On Home's inked palette, like Home's other buttons, but filled with
        // the theme's one accent (#746).
        let mut palette = self.home_palette();
        if available {
            let theme = self.theme();
            let accent = theme.primary();
            palette.text = rgb(accent).into();
            palette.on_solid = rgb(on_accent(accent, theme.background)).into();
        }
        controls::action_button_on(
            "home-new-local-session",
            words.then_some("New session…"),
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
            button.aria_description(
                "Connect to a local tmux server from Your fleet, then create a session.",
            )
        })
    }
    pub(super) fn local_session_available(&self) -> bool {
        (self.local_session_target().is_some()
            || (self.can_create_session() && self.browser_state.local_session_create.is_some()))
            && self.new_session.is_none()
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
            && self.new_session.is_none()
            && self.new_session_queued.is_none()
            && self.browser_state.home_phase != browser::HomePhase::Loading
    }
    pub(super) fn new_session_controls(&self, cx: &mut Context<Self>) -> Option<AnyElement> {
        let target = (self.browser_state.selected_server.as_ref())
            .filter(|_| self.browser_state.fleet.is_none());
        if target.is_none()
            && self.new_session.is_none()
            && self.browser_state.create_session.is_none()
            && self.browser_state.remote_session.is_none()
            && self.new_session_queued.is_none()
        {
            return None;
        }
        let request = self.browser_request;
        let mut body = (if self.new_session.is_some() {
            bezel_ui::popover::dialog_card(&super::design::palette(&self.theme())).w_full()
        } else {
            div()
        })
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
        if let Some(dialog) = &self.new_session {
            body =
                body.p(px(crate::lattice::INSET))
                    .w_full()
                    .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                    .child(match &dialog.local_target {
                        Target::CurrentScoped => SharedString::from("New session"),
                        Target::Remote(_) => {
                            remote::title(self.remote_machine().unwrap_or_default()).into()
                        }
                        _ => "New local session".into(),
                    })
                    .children(match &dialog.local_target {
                        Target::CurrentScoped | Target::Remote(_) => None,
                        Target::LocalDaemon(_) => Some(
                            div()
                                .text_color(rgb(self.theme().muted))
                                .child("This Mac — first local session"),
                        ),
                        Target::LocalServer(target) => {
                            Some(div().text_color(rgb(self.theme().muted)).child(format!(
                                "{} · {}{}",
                                target.machine_label,
                                target.label,
                                if self.can_create_session() && self.local_dialog_ready(dialog) {
                                    ""
                                } else {
                                    " — waiting for server"
                                }
                            )))
                        }
                    })
                    .child(dialog.input.clone())
                    .children(dialog.error.map(|error| {
                        super::design::palette(&self.theme())
                            .error_strip(error)
                            .mt_0()
                            .px(px(crate::lattice::GAP))
                            .py(px(crate::lattice::TIGHT))
                            .min_w_0()
                            .w_full()
                    }))
                    .child(
                        div()
                            .w_full()
                            .flex()
                            .justify_end()
                            .gap(px(crate::lattice::GAP))
                            .child(
                                controls::text_button(
                                    "new-session-cancel",
                                    "Cancel",
                                    "Cancel session creation",
                                    controls::ButtonStyle::Quiet,
                                    &self.theme(),
                                )
                                .on_click(cx.listener(
                                    |view, _, window, cx| view.close_new_session(window, cx),
                                )),
                            )
                            .child(
                                controls::text_button(
                                    "new-session-submit",
                                    "Create",
                                    "Create session",
                                    controls::ButtonStyle::Primary,
                                    &self.theme(),
                                )
                                .on_click(cx.listener(
                                    |view, _, window, cx| view.submit_new_session(window, cx),
                                )),
                            ),
                    );
        } else if let Some(controls) = self.remote_session_controls(cx) {
            body = body.child(controls);
        } else if self.can_create_session() && self.browser_state.create_session.is_some() {
            body = body.child(
                controls::action_button(
                    "home-new-session",
                    Some("New session…"),
                    "Create on selected server",
                    controls::Icon::Plus,
                    controls::ButtonStyle::Quiet,
                    &self.theme(),
                )
                .self_start()
                .on_click(cx.listener(move |view, _, window, cx| {
                    view.open_new_session(request, window, cx)
                })),
            );
        } else if self.browser_state.create_session.is_none() && self.new_session_queued.is_some() {
            body = body.child("Creating session…");
        } else if let Some(state) = &self.browser_state.create_session {
            let message = match state.phase {
                browser::CreatePhase::Failed => state
                    .error
                    .as_deref()
                    .unwrap_or("Creation unavailable — refresh sessions."),
                browser::CreatePhase::Pending => "Creating session…",
                browser::CreatePhase::Idle if self.new_session_queued.is_some() => {
                    "Creation submitted — refresh sessions before trying again."
                }
                browser::CreatePhase::Idle => "New session unavailable",
            };
            let message = crate::notifications::safe_text(message, 256);
            body = body.child(match state.phase {
                browser::CreatePhase::Failed => super::design::palette(&self.theme())
                    .error_strip(message)
                    .mt_0()
                    .px(px(crate::lattice::GAP))
                    .py(px(crate::lattice::TIGHT))
                    .min_w_0()
                    .w_full(),
                browser::CreatePhase::Idle if self.new_session_queued.is_some() => {
                    super::design::palette(&self.theme())
                        .warning_strip(message)
                        .mt_0()
                        .px(px(crate::lattice::GAP))
                        .py(px(crate::lattice::TIGHT))
                        .min_w_0()
                        .w_full()
                }
                _ => div().child(message),
            });
        }
        Some(if self.new_session.is_some() {
            // The form enters as a dialog does (#761).
            bezel_motion::dialog_in("new-session-in", body).into_any_element()
        } else {
            body.into_any_element()
        })
    }
}
#[cfg(test)]
mod tests;

/// Text on the accent: white or the theme's background, whichever reads
/// better on it.
pub(super) fn on_accent(accent: u32, background: u32) -> u32 {
    let white = 0xffffff;
    if crate::contrast::ratio(white, accent) >= crate::contrast::ratio(background, accent) {
        white
    } else {
        background
    }
}
