//! Apply one already-decoded browser mailbox publication on the UI thread.
use super::{SnapshotView, browser};
use gpui::Context;
const LOST: &str = "Connection lost. Reopen Tmux IDE to reconnect.";
impl SnapshotView {
    /// The terminal loop was given up on after its restarts (#878): the
    /// message says why.
    pub(super) fn connection_stopped(&mut self, reason: Option<&str>) {
        if let Some(reason) = reason {
            self.browser_state.status = format!("{LOST} The terminal stopped: {reason}.");
        }
    }
    pub(super) fn apply_browser_state(
        &mut self,
        state: Option<browser::State>,
        cx: &mut Context<Self>,
    ) {
        if let Some(state) = &state {
            self.accept_session_tabs_state(state, cx);
            self.accept_workspace_fleet_agent_state(state, cx);
            self.accept_session_history_state(state, cx);
            self.accept_attention_state(state);
            self.accept_palette_state(state);
        }
        match state {
            Some(state) if state.request == self.browser_request => {
                self.resize_gesture.observe(&state);
                if self
                    .divider
                    .as_ref()
                    .is_some_and(|drag| !drag.compatible(&state))
                {
                    self.divider = None;
                }
                self.presence.acknowledge(state.presence_revision);

                if self
                    .selection
                    .as_ref()
                    .is_some_and(|selection| !selection.compatible(&state))
                {
                    self.selection = None;
                }
                self.frame = self
                    .selection
                    .as_ref()
                    .map(|selection| selection.frame.clone())
                    .or_else(|| state.frame.clone());
                let pending = self
                    .browser_state
                    .browser_pending
                    .take()
                    .and_then(|p| p.carried(&state));
                let new_panes = std::mem::take(&mut self.browser_state.new_panes);
                self.browser_state = state;
                self.browser_state.browser_pending = pending;
                self.browser_state.new_panes = new_panes;
                self.observe_new_pane_split();
                self.settle_new_panes();
                // #366: the last-known mark is for the drop that showed it; a
                // re-read clears it here, drawn or not.
                if !self.browser_state.agents_last_known {
                    self.connection.agents_marked.set(false);
                }
                if self.browser_state.input_target_rejected {
                    self.interrupt_input(cx);
                }
                self.release_refused_keys();
                self.expire_pending_input(cx);
                if !self.browser_state.input_ready && !self.pending_input_ready() {
                    self.discard_composition(cx);
                }
                self.flush_pending_input(cx);
                // After the hold was settled: whether keys are held counts.
                self.observe_typing(cx);
                self.observe_pointer();
            }
            None => {
                self.cancel_pending_input(cx);
                self.browser_state.browser_pending = None;
                self.session_tabs.selections = Default::default();
                self.workspace_fleet_agents.pending = None;
                self.session_history.pending = None;
                self.session_tabs.pending = None;
                self.attention.pending = None;
                self.palette.pending = None;
                self.cancel_palette();
                self.cancel_attention();
                self.pending_session_open = None;
                self.discard_composition(cx);
                self.selection = None;
                self.divider = None;
                self.frame = None;
                self.browser_state.diagnostics = None;
                self.browser_state.retained_preview = false;
                self.browser_state.status = LOST.into();
                self.browser_commands = None;
            }
            _ => {}
        }
        self.observe_connection(cx);
        self.refresh_picker(cx);
        self.refresh_pane_actions(cx);
        self.refresh_pane_close(cx);
        self.refresh_new_session();
        self.refresh_session_edit(cx);
        cx.notify();
    }
}
#[cfg(test)]
mod tests;
