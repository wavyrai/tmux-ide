//! A new name that was sent (#1156), and what a person must know about a
//! session afterwards.
//!
//! The field closes when the name goes out, and the keyboard is the pane's
//! again. The window lets go of a session while it is renamed and then comes
//! back to it: keys typed meanwhile wait for the pane, as in a reconnect
//! (`pending_input/reconnect.rs`).
use super::{SnapshotView, browser};
use browser::RenamePhase;
use gpui::{Context, SharedString, Task};
use std::time::Duration;

/// How long a notice stays, unless a person goes on to something else.
const NOTICE: Duration = Duration::from_secs(12);

#[derive(Default)]
pub(super) struct Renaming {
    /// The session's key in the fleet, and the name without an answer.
    sent: Option<(String, String)>,
    said: Option<(SharedString, Task<()>)>,
    /// The request whose notice was shown.
    seen: u64,
}
impl SnapshotView {
    pub(super) fn name_sent(&mut self, id: String, name: String) {
        self.renaming.said = None;
        self.renaming.sent = Some((id, name));
    }
    pub(super) fn renaming_any(&self) -> bool {
        self.renaming.sent.is_some()
    }
    /// The name that session `id` is being given.
    pub(super) fn renaming_to(&self, id: &str) -> Option<&str> {
        let (sent, name) = self.renaming.sent.as_ref()?;
        (sent == id).then_some(name)
    }
    /// What the rows show of it, for their cache keys.
    pub(super) fn renaming_key(&self) -> Option<&(String, String)> {
        self.renaming.sent.as_ref()
    }
    /// The session in the window is being renamed: its stream is about to
    /// end, or has.
    pub(super) fn renaming_open_session(&self) -> bool {
        let state = &self.browser_state;
        state.surface == browser::Surface::Workspace
            && self.renaming.sent.as_ref().is_some_and(|(id, _)| {
                let live = (self.fleet_session(id)).and_then(|(_, s)| s.session_id.as_ref());
                live.is_some() && live == state.selected_session.as_ref()
            })
    }
    /// The stream may be gone already: its link is being probed, or its
    /// session renamed.
    pub(super) fn stream_in_doubt(&self) -> bool {
        self.browser_state.link_probe || self.renaming_open_session()
    }
    /// A notice in the window, wherever a person is by now.
    pub(super) fn say_of_session(&mut self, text: String, cx: &mut Context<Self>) {
        let over = cx.spawn(async move |this, cx| {
            cx.background_executor().timer(NOTICE).await;
            let _ = this.update(cx, |view, cx| {
                view.renaming.said = None;
                cx.notify();
            });
        });
        self.renaming.said = Some((text.into(), over));
        cx.notify();
    }
    pub(super) fn said_of_session(&self) -> Option<SharedString> {
        self.renaming.said.as_ref().map(|(text, _)| text.clone())
    }
    pub(super) fn end_session_notice(&mut self) {
        self.renaming.said = None;
    }
    /// The name was not taken: the old one stays, and the notice says of
    /// which session.
    pub(super) fn say_not_renamed(&mut self, id: &str, why: &str, cx: &mut Context<Self>) {
        let old = self.fleet_session(id).map(|(_, s)| s.name.clone());
        let old = old.map_or("The session".into(), |name| format!("“{name}”"));
        self.say_of_session(format!("{old} wasn't renamed. {why}"), cx);
    }
    /// Takes the answer to a name that was sent, and a notice about the
    /// session that opens.
    pub(super) fn refresh_renaming(&mut self, cx: &mut Context<Self>) {
        if let Some(notice) = self.browser_state.session_notice.clone()
            && notice.request == self.browser_request
            && self.renaming.seen != notice.request
        {
            self.renaming.seen = notice.request;
            self.say_of_session(notice.text, cx);
        }
        let Some((id, name)) = &self.renaming.sent else {
            return;
        };
        if self.browser_commands.is_none() {
            self.renaming.sent = None;
            return;
        }
        let Some(answer) = (self.browser_state.session_rename.as_ref())
            .filter(|answer| answer.id == *id && answer.name == *name)
            .cloned()
        else {
            return;
        };
        match answer.phase {
            RenamePhase::Pending => return,
            RenamePhase::Done => {}
            RenamePhase::Failed(why) => self.say_not_renamed(&answer.id, &why, cx),
        }
        self.renaming.sent = None;
        cx.notify();
    }
}
#[cfg(test)]
#[path = "session_renaming_tests.rs"]
mod tests;
