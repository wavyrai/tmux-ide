//! Keys typed after choosing a pane or a session wait for the chosen pane.
//!
//! Choosing a pane of another window re-issues the stream for that window
//! (#806), and choosing a session opens one, so for a moment nothing can take
//! input. Meanwhile the old window stays painted and takes none (the open's
//! retained preview), or no pane shows at all. Keys typed from the choice on
//! are held, never sent to the old window, and go to the chosen pane once its
//! stream takes input. A session names no pane: its hold waits for the pane
//! the session opens on (`session_open.rs`).
//!
//! Anything else drops them all and refuses the rest of what is typed
//! (`typing_burst.rs`): the switch took longer than its limit, the stream
//! came back on another pane, session or request, or the pane has no input
//! target there.
use super::*;

/// From the first key to the new window's stream taking input. A window's first
/// pane commits in under 0.8 s even with 3000 lines of history per pane
/// (conn-daemon-o, 17 Nov, p50 under load), well inside this.
pub(super) const SWITCH_LIMIT: Duration = Duration::from_secs(3);
/// The same when the pane left is scrolled up: the switch first waits until its
/// place is saved, at most 3 s (`browser_native_history.rs`), and only then has
/// [`SWITCH_LIMIT`]. One limit from the first key for both.
pub(in crate::tmux_snapshot) const LEAVE_LIMIT: Duration = Duration::from_secs(6);
/// The same for a session: its catalog is read before its stream is opened,
/// each over SSH for another machine (0.7 s in all on 22 Dec 2026).
pub(super) const OPEN_LIMIT: Duration = Duration::from_secs(5);

pub(in crate::tmux_snapshot) struct Hold {
    /// Begun by choosing a session.
    session: bool,
    /// The pane left was scrolled up.
    leaves_place: bool,
    /// The new stream takes input for the pane: `Pending::token` is its token.
    bound: bool,
    /// A stream took input on another pane first, or the chosen one is up but
    /// scrolled up: the keys have nowhere to go.
    stray: bool,
    /// The first held key was sent: the rest go too, whatever the clock says.
    pub(super) delivering: bool,
}
impl Hold {
    pub(super) fn waiting(&self) -> bool {
        !self.bound
    }
    /// Another machine's sessions load on Home before one of them opens.
    pub(super) fn waits_on_home(&self, view: &SnapshotView) -> bool {
        self.waiting() && view.home_takes_typing()
    }
    pub(super) fn failed(&self) -> bool {
        self.stray
    }
    pub(super) fn limit(&self) -> Duration {
        if self.session {
            OPEN_LIMIT
        } else if self.leaves_place {
            LEAVE_LIMIT
        } else {
            SWITCH_LIMIT
        }
    }
}
impl Pending {
    /// A hold for `id`, a pane of another window chosen with `request`.
    pub(in crate::tmux_snapshot) fn capture_switch(
        view: &SnapshotView,
        request: u64,
        id: &str,
    ) -> Option<Self> {
        let state = &view.browser_state;
        if !state.panes.iter().any(|pane| pane.id == id) {
            return None;
        }
        let session = state.selected_session.clone()?;
        Self::waiting_for(view, request, id.into(), session, false)
    }
    /// A hold for the pane `session`, chosen with `request`, opens on.
    pub(in crate::tmux_snapshot) fn capture_open(
        view: &SnapshotView,
        request: u64,
        session: &str,
    ) -> Option<Self> {
        Self::waiting_for(view, request, String::new(), session.into(), true)
    }
    /// The pane on screen need not be ready: nothing goes to it.
    fn waiting_for(
        view: &SnapshotView,
        request: u64,
        id: String,
        session: String,
        opens_session: bool,
    ) -> Option<Self> {
        if view.input_interrupted {
            return None;
        }
        Some(Self {
            kind: Kind::Switch(Hold {
                session: opens_session,
                leaves_place: view.browser_state.history_offset > 0,
                bound: false,
                stray: false,
                delivering: false,
            }),
            request,
            id,
            token: String::new(),
            session,
            presence: view.presence.queued_active_revision()?,
            started: Instant::now(),
            inputs: Vec::new(),
            bytes: 0,
        })
    }
    /// Whether the state still is about the session this hold waits for. A
    /// session just chosen is in it only once its first publication is.
    pub(super) fn switch_session(&self, hold: &Hold, view: &SnapshotView) -> bool {
        let state = &view.browser_state;
        state.selected_session.as_ref() == Some(&self.session)
            || (hold.session
                && hold.waiting()
                && (state.request != self.request || state.selected_session.is_none()))
    }
    /// Nothing was typed yet and the pane is not up: the limit counts from the
    /// first key, however long the pane takes. A hold that ran out before
    /// would leave the first keys refused.
    pub(in crate::tmux_snapshot) fn waits_unused(&self, view: &SnapshotView) -> bool {
        matches!(&self.kind, Kind::Switch(hold) if hold.waiting())
            && self.inputs.is_empty()
            && !view.terminal_input_ready()
    }
    /// The first held key was sent: the rest follow, all of them.
    pub(super) fn switch_delivering(&mut self) {
        if let Kind::Switch(hold) = &mut self.kind {
            hold.delivering = true;
        }
    }
}
impl SnapshotView {
    /// A switch or open hold whose pane does not take input yet.
    pub(in crate::tmux_snapshot) fn switch_hold_waiting(&self) -> bool {
        self.pending_input
            .as_ref()
            .is_some_and(|p| matches!(&p.kind, Kind::Switch(hold) if hold.waiting()))
    }
    /// Takes the hold of the session being opened, to go on with the pane it
    /// opens on ([`Self::continue_open_hold`]).
    pub(in crate::tmux_snapshot) fn take_open_hold(&mut self) -> Option<Pending> {
        self.pending_input
            .take_if(|p| matches!(&p.kind, Kind::Switch(hold) if hold.session && hold.waiting()))
    }
    /// The session opens on a pane: the keys held since it was chosen wait
    /// for that pane, by the clock they started. `marked`: part of what was
    /// typed was still being composed and is gone.
    pub(in crate::tmux_snapshot) fn continue_open_hold(
        &mut self,
        held: Pending,
        marked: bool,
        cx: &mut Context<Self>,
    ) {
        if !marked
            && let Some(pending) = self.pending_input.as_mut()
            && matches!(pending.kind, Kind::Switch(_))
            && pending.session == held.session
        {
            *pending = Pending {
                request: pending.request,
                id: std::mem::take(&mut pending.id),
                presence: pending.presence,
                ..held
            };
        } else if marked || !held.inputs.is_empty() {
            self.refuse_typing(cx);
        }
    }
    /// Binds the hold to the chosen pane once the stream of its request takes
    /// input for it.
    pub(super) fn observe_switch_hold(&mut self) {
        let state = &self.browser_state;
        let request = state.request;
        let ready = self.terminal_input_ready();
        let scrolled_up = state.history_offset > 0 && !state.retained_preview;
        let selected = state.selected_pane.clone();
        let targets = state.input_targets.clone();
        let Some(pending) = self.pending_input.as_mut() else {
            return;
        };
        let Kind::Switch(hold) = &mut pending.kind else {
            return;
        };
        if hold.bound || request != pending.request {
            return;
        }
        if scrolled_up && selected.as_ref() == Some(&pending.id) {
            hold.stray = true;
            return;
        }
        if !ready {
            return;
        }
        let Some(selected) = selected else {
            return;
        };
        // A session just chosen opened without a pane being named.
        if pending.id.is_empty() {
            pending.id = selected;
        } else if selected != pending.id {
            hold.stray = true;
            return;
        }
        let Some(target) = targets.into_iter().find(|t| t.id == pending.id) else {
            return;
        };
        hold.bound = true;
        pending.token = target.token;
    }
}
