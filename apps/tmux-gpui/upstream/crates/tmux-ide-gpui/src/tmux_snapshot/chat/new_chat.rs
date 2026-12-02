//! Starting a chat (#922): any entry (the new-pane picker first) asks for a
//! Claude Code chat at a pane, through the daemon's `workspace.chat.create`:
//! beside it, in a new window, or in the pane itself.
//!
//! - Offered only where the window's daemon runs agent chats ([`offered`]);
//!   elsewhere nothing is sent.
//! - One request at a time, under one operation id, never retried: an
//!   answer that never came says the chat may have started.
//! - The daemon answers with the chat's id. The pane whose chat badge names
//!   it is selected, and once its panel is open the composer gets the
//!   keyboard. A pane that shows up before its badge is left alone.
// No entry calls this until the new-pane picker lands (#922, step 2).
#![cfg_attr(not(test), allow(dead_code))]
use super::super::{SnapshotView, browser, browser_ui::Selection, pane_actions};
use gpui::*;
use herdr_client::tmux_daemon::{
    ChatCreate, ChatCreateError, ChatId, ChatPlacement, CreatedChat, RefusalCode,
};
use std::sync::{Arc, atomic::AtomicBool};

/// The window's New chat: the request out, and the chat to land on.
#[derive(Default)]
pub(in crate::tmux_snapshot) struct NewChat {
    busy: bool,
    landing: Option<ChatId>,
    /// The pane the landing asked to select, so it asks once.
    selecting: Option<String>,
    /// In a test, the requests the window would send, instead of sending.
    #[cfg(test)]
    pub(in crate::tmux_snapshot) sent: Option<Vec<ChatCreate>>,
}

#[cfg(test)]
impl NewChat {
    pub(in crate::tmux_snapshot) fn landing(&self) -> Option<&ChatId> {
        self.landing.as_ref()
    }
}

/// Whether this window offers New chat: a workspace on a daemon that runs
/// agent chats.
pub(in crate::tmux_snapshot) fn offered(state: &browser::State) -> bool {
    state.chat_workspace.is_some() && state.surface == browser::Surface::Workspace
}

const UNREACHED: &str = "Couldn't reach this machine's daemon. The chat did not start.";

/// What a refusal or a failure says in the window's toast.
pub(in crate::tmux_snapshot) fn toast(error: &ChatCreateError) -> String {
    match error {
        ChatCreateError::Refused {
            code: RefusalCode::HarnessUnavailable,
            message,
        } => format!("{message} Run tmux-ide doctor --agents."),
        ChatCreateError::Refused { message, .. } => message.clone(),
        ChatCreateError::Uncertain { .. } => {
            "The chat may have started. Check the session before you try again.".into()
        }
        ChatCreateError::NotSent(_) => UNREACHED.into(),
        ChatCreateError::Status(_) => {
            "This machine's daemon turned the request down. The chat did not start.".into()
        }
        ChatCreateError::Input => "This pane can't start a chat. The chat did not start.".into(),
    }
}

impl SnapshotView {
    pub(in crate::tmux_snapshot) fn new_chat_offered(&self) -> bool {
        offered(&self.browser_state)
    }

    /// Starts a chat at the captured pane, placed as asked. False when
    /// nothing was sent: not offered here, a chat already starting, or a
    /// stale target.
    pub(in crate::tmux_snapshot) fn start_new_chat(
        &mut self,
        target: &pane_actions::Target,
        placement: ChatPlacement,
        cx: &mut Context<Self>,
    ) -> bool {
        if !self.new_chat_offered()
            || self.chat.new_chat.busy
            || self.browser_request != target.origin().0
            || !target.current(&self.browser_state)
        {
            return false;
        }
        let Some(workspace_name) = self.browser_state.chat_workspace.clone() else {
            return false;
        };
        let request = ChatCreate {
            workspace_name,
            pane: target.pane_id().to_owned(),
            placement,
        };
        self.chat.new_chat.busy = true;
        self.chat.new_chat.landing = None;
        self.chat.new_chat.selecting = None;
        #[cfg(test)]
        if let Some(sent) = &mut self.chat.new_chat.sent {
            sent.push(request);
            return true;
        }
        let Some(source) = self.chat.source() else {
            self.chat.new_chat.busy = false;
            self.pane_move_toast(UNREACHED, false, cx);
            return false;
        };
        let operation = uuid::Uuid::new_v4();
        let cancelled = Arc::new(AtomicBool::new(false));
        let task = cx
            .background_executor()
            .spawn(async move { source.create_chat(operation, &request, &cancelled) });
        cx.spawn(async move |view, cx| {
            let result = task.await;
            let _ = view.update(cx, |view, cx| view.new_chat_answered(result, cx));
        })
        .detach();
        true
    }

    /// The daemon's answer: land on the chat, or say why there is none.
    pub(in crate::tmux_snapshot) fn new_chat_answered(
        &mut self,
        result: Result<CreatedChat, ChatCreateError>,
        cx: &mut Context<Self>,
    ) {
        self.chat.new_chat.busy = false;
        match result {
            Ok(created) => {
                self.chat.new_chat.landing = Some(created.chat_id);
                self.chat.new_chat.selecting = None;
                cx.notify();
            }
            Err(error) => self.pane_move_toast(toast(&error), false, cx),
        }
    }

    /// From the panels' pass: selects the new chat's pane once its badge is
    /// in the layout, then gives its composer the keyboard once the pane is
    /// ready and its panel is open.
    pub(in crate::tmux_snapshot) fn land_new_chat(
        &mut self,
        window: &Window,
        cx: &mut Context<Self>,
    ) {
        let Some(chat) = &self.chat.new_chat.landing else {
            return;
        };
        let Some(pane) = self
            .browser_state
            .chat_panes
            .iter()
            .find(|(_, badge)| &badge.chat_id == chat)
            .map(|(pane, _)| pane.clone())
        else {
            return;
        };
        if self.browser_state.selected_pane.as_deref() != Some(pane.as_str()) {
            if self.chat.new_chat.selecting.as_deref() != Some(pane.as_str()) {
                self.chat.new_chat.selecting = Some(pane.clone());
                let view = cx.entity().downgrade();
                window.defer(cx, move |window, cx| {
                    let _ = view.update(cx, |view, cx| {
                        view.select(Selection::Pane(pane), window, cx)
                    });
                });
            }
            return;
        }
        if !self.browser_state.input_ready {
            return;
        }
        let Some(focus) = self.panel_focus(&pane, cx) else {
            return;
        };
        self.chat.new_chat.landing = None;
        self.chat.new_chat.selecting = None;
        window.defer(cx, move |window, cx| window.focus(&focus, cx));
    }
}

impl super::Chats {
    /// The machine this window shows, where its chats run.
    fn source(&self) -> Option<herdr_client::tmux_daemon::CatalogSource> {
        let source = self
            .owner
            .as_ref()
            .and_then(|o| o.observation_source().ok());
        #[cfg(test)]
        let source = source.or_else(|| self.test_source.clone());
        source
    }
}
