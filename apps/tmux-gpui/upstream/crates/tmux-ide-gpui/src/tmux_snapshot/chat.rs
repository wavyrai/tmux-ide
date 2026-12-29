//! The chat pane (#895, S5): a daemon chat (#892) drawn over its placeholder
//! tmux pane with the chat kit (#910), as the second panel kind on #865's
//! seam (`pane_panel.rs`).
//!
//! - The daemon marks a chat pane in its layout (capability 125); the worker
//!   publishes the mark as `browser::State::chat_panes`, and [`Kind`]
//!   claims those panes. An older daemon sends no mark, so its chat panes
//!   show as terminals.
//! - Each window keeps one lane (S4) to the machine it shows while it shows
//!   a chat ([`conn`]). A store change reaches the panel's pane from the
//!   window's UI task, never through a render of the window.
//! - Keys typed in the composer stay in it: the host gives a panel's own
//!   field its keys, and nothing reaches the placeholder program below.
use super::{SnapshotView, agent_indicator, browser, pane_panel};
use crate::{
    chat_kit::{
        keys::PermissionKey,
        model::{Machine, ViewModel},
        pane::{ChatPane, Event},
    },
    config::Theme,
};
use gpui::{prelude::*, *};
use herdr_client::tmux_daemon::ChatId;
use pane_panel::{Claim, Host, Panel, PanelKind};
use std::{cell::RefCell, rc::Rc, sync::Arc};

#[cfg(feature = "visual-capture")]
pub(super) mod capture;
pub(super) mod conn;
mod diff;
pub(super) mod new_chat;
mod project;

/// The chat panel kind, registered in `pane_panel::KINDS`.
pub(super) struct Kind;

impl PanelKind for Kind {
    fn name(&self) -> &'static str {
        "chat"
    }

    fn claim(&self, pane: &str, state: &browser::State) -> Option<Claim> {
        state
            .chat_panes
            .contains_key(pane)
            .then_some(Claim::Painted)
    }

    fn icon(&self, pane: &str, state: &browser::State) -> &'static str {
        let harness = state.chat_panes.get(pane).map(|badge| badge.harness);
        let agent = harness.map(project::agent);
        crate::icons::AgentIcon::from_identity(agent.as_ref().and_then(|a| a.harness())).path()
    }

    fn open(&self, pane: &str, host: WeakEntity<SnapshotView>, cx: &mut App) -> Box<dyn Panel> {
        let conn = conn::Hub::conn(&host, cx);
        let body = cx.new(|cx| {
            let mut pane = ChatPane::new(opening(), cx);
            // The pane's header shows the title and state (#929 C1).
            pane.set_title_outside(true);
            pane
        });
        Box::new(ChatPanel {
            pane: pane.to_owned(),
            chat: None,
            body,
            conn,
            theme: None,
            _events: None,
        })
    }
}

/// A chat badge's agent as the roster names a harness, for its mark in the
/// sidebar before the daemon lists the chat's agent (#896).
pub(super) fn harness(harness: herdr_client::tmux_daemon::ChatHarness) -> &'static str {
    match harness {
        herdr_client::tmux_daemon::ChatHarness::ClaudeCode => "claude-code",
        herdr_client::tmux_daemon::ChatHarness::Custom
        | herdr_client::tmux_daemon::ChatHarness::Unknown => "custom",
    }
}

/// A chat badge's agent's name, as the kit shows it ("Claude Code").
pub(super) fn agent_name(harness: herdr_client::tmux_daemon::ChatHarness) -> String {
    project::agent(harness).name
}

/// What a pane shows before its chat's store has anything.
fn opening() -> ViewModel {
    use crate::chat_kit::model::{Agent, Install, Link, Turn};
    ViewModel {
        agent: Agent::claude_code(),
        title: None,
        machine: Machine::this_mac(),
        machines_connected: 1,
        login: None,
        usage: None,
        mode: None,
        unsaved: None,
        link: Link::Opening,
        turn: Turn::Idle,
        items: Vec::new(),
        permission: None,
        install: Install::Found,
    }
}

/// One chat pane's panel: the kit's pane, following its chat.
pub(super) struct ChatPanel {
    pane: String,
    /// The chat the pane's badge names, once synced.
    chat: Option<ChatId>,
    body: Entity<ChatPane>,
    conn: Rc<RefCell<conn::Conn>>,
    theme: Option<Theme>,
    _events: Option<Subscription>,
}

impl ChatPanel {
    #[cfg(test)]
    pub(super) fn body_entity(&self) -> &Entity<ChatPane> {
        &self.body
    }
}

impl Drop for ChatPanel {
    fn drop(&mut self) {
        if let Ok(mut conn) = self.conn.try_borrow_mut() {
            conn.unfollow(self.body.entity_id());
        }
    }
}

impl Panel for ChatPanel {
    fn kind(&self) -> &'static str {
        "chat"
    }

    fn sync(&mut self, state: &browser::State, theme: &Theme, cx: &mut App) -> bool {
        if let Some(badge) = state.chat_panes.get(&self.pane)
            && self.chat.as_ref() != Some(&badge.chat_id)
        {
            let chat = badge.chat_id.clone();
            let mut conn = self.conn.borrow_mut();
            conn.unfollow(self.body.entity_id());
            conn.follow(chat.clone(), badge.harness, &self.body);
            drop(conn);
            let (sender, events) = (self.conn.clone(), chat.clone());
            self._events = Some(cx.subscribe(&self.body, move |pane, event: &Event, cx| {
                let unsent = sender.borrow_mut().handle(&events, event);
                if let Some(text) = unsent {
                    pane.update(cx, |pane, cx| pane.restore_draft(&text, cx));
                }
            }));
            self.chat = Some(chat);
        }
        // The pane's background is the page's (#925).
        let fill = pane_panel::card_fill(theme);
        let refilled = self.body.update(cx, |pane, _| pane.set_fill(fill));
        if self.theme.as_ref() == Some(theme) {
            return refilled;
        }
        self.theme = Some(theme.clone());
        true
    }

    fn outline(&mut self, on: bool, cx: &mut App) -> bool {
        self.body.update(cx, |pane, cx| pane.set_outlined(on, cx))
    }

    fn cover(&mut self, covered: bool, cx: &mut App) -> bool {
        self.body.update(cx, |pane, _| pane.set_covered(covered))
    }

    fn body(&self) -> AnyView {
        self.body.clone().into()
    }

    fn header(&self, host: &Host, cx: &mut App) -> Option<AnyElement> {
        // The title, then what the chat is doing. The login is in the meta
        // row under it: here it only squeezed the title (#929 C1). The title
        // shortens first; the state is a word or two.
        let vm = self.body.read(cx).view_model();
        let ink = super::pane_chrome::header_ink(host.theme);
        let title = vm.title();
        let state = vm.state_label();
        let (waits, away) = (state == Some("Needs input"), vm.away());
        let mark = |words: String| {
            let plate = agent_indicator::Plate::Header;
            agent_indicator::attention_words(host.theme, plate, words).into_any_element()
        };
        Some(
            div()
                .debug_selector(|| "chat-header".into())
                .flex()
                .items_center()
                .gap(px(crate::lattice::GAP))
                .flex_1()
                .min_w_0()
                .overflow_hidden()
                .child({
                    let shown = title.clone();
                    div()
                        .debug_selector(move || format!("chat-header-title:{shown}"))
                        .min_w_0()
                        .truncate()
                        .text_color(ink.text)
                        .child(title)
                })
                .children(state.map(|state| {
                    div()
                        .debug_selector(move || format!("chat-header-state:{state}"))
                        .flex_none()
                        .text_color(ink.muted)
                        // Waiting looks as it does on a terminal's header.
                        .child(match (waits, away) {
                            (true, true) => mark(agent_indicator::last_known_words()),
                            (true, false) => mark(state.to_owned()),
                            (false, _) => format!("· {state}").into_any_element(),
                        })
                }))
                .into_any_element(),
        )
    }

    /// Keys while the terminal's focus holds the keyboard: the permission
    /// keys and Esc work as in the composer, and typing moves into it.
    fn key(&mut self, event: &KeyDownEvent, _: &Host, window: &mut Window, cx: &mut App) -> bool {
        let keystroke = &event.keystroke;
        let m = keystroke.modifiers;
        self.body.update(cx, |pane, cx| {
            if m.platform && keystroke.key == "enter" {
                return pane.permission_key(PermissionKey::Allow, event.is_held, cx);
            }
            if m.platform && keystroke.key == "backspace" {
                return pane.permission_key(PermissionKey::Deny, event.is_held, cx);
            }
            if m.platform || m.control || m.function {
                return false;
            }
            if keystroke.key == "escape" {
                if pane.primary(cx) == crate::chat_kit::model::Primary::Stop {
                    cx.emit(Event::Stop);
                }
                return true;
            }
            let field = pane.field().clone();
            window.focus(&field.focus_handle(cx), cx);
            if let Some(text) = keystroke.key_char.as_ref().filter(|t| !t.is_empty()) {
                field.update(cx, |field, cx| {
                    field.replace_text_in_range(None, text, window, cx);
                });
            }
            true
        })
    }

    fn focus(&self, cx: &App) -> Option<FocusHandle> {
        Some(self.body.read(cx).field().focus_handle(cx))
    }

    #[cfg(any(test, feature = "visual-capture"))]
    fn as_any(&self) -> &dyn std::any::Any {
        self
    }
}

/// The window's side of its chats: which machine it shows, and its lane.
#[derive(Default)]
pub(super) struct Chats {
    owner: Option<browser::NativeOwner>,
    pub(super) new_chat: new_chat::NewChat,
    /// The machine a test or capture window shows, with no owner.
    #[cfg(any(test, feature = "visual-capture"))]
    pub(super) test_source: Option<herdr_client::tmux_daemon::CatalogSource>,
}

impl Chats {
    pub(super) fn new(owner: Option<browser::NativeOwner>) -> Self {
        Self {
            owner,
            new_chat: Default::default(),
            #[cfg(any(test, feature = "visual-capture"))]
            test_source: None,
        }
    }
}

impl SnapshotView {
    /// Runs on the UI task: keeps the window's lane while it shows a chat,
    /// and brings each chat pane up to date with its store.
    pub(super) fn tick_chat(&mut self, cx: &mut Context<Self>) {
        let showing = self.browsing
            && self.browser_state.surface == browser::Surface::Workspace
            && !self.browser_state.chat_panes.is_empty();
        let host = cx.entity().downgrade();
        let conn = conn::Hub::conn(&host, cx);
        let source = showing
            .then(|| self.chat.owner.as_ref()?.observation_source().ok())
            .flatten();
        #[cfg(any(test, feature = "visual-capture"))]
        let source = source.or_else(|| showing.then(|| self.chat.test_source.clone()).flatten());
        let name = self.browser_state.remote_copy.machine.trim();
        let machine = match &source {
            Some(herdr_client::tmux_daemon::CatalogSource::Local(_)) | None => Machine::this_mac(),
            Some(_) => Machine {
                name: if name.is_empty() { "the machine" } else { name }.to_owned(),
                local: false,
            },
        };
        let wake = self.idle_tick.waker();
        let wake: Arc<dyn Fn() + Send + Sync> = Arc::new(move || {
            if let Some(wake) = &wake {
                wake.nudge();
            }
        });
        let mut conn = conn.borrow_mut();
        conn.sync(source, machine, wake);
        // A new title or state reaches the pane's header without a notify
        // here: a pane that takes a new view model notifies itself, which
        // draws the window's views above it again (#929 review item 1).
        conn.pump(cx);
    }
}

#[cfg(test)]
#[path = "chat/tests.rs"]
pub(super) mod tests;

#[cfg(test)]
#[path = "chat/lane_tests.rs"]
mod lane_tests;
