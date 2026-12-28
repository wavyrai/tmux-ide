//! Typing that could not reach the pane the user chose (#1023).
//!
//! Keys typed after choosing a pane or a session are held for it
//! (`pending_input/window_switch.rs`). When they can't be delivered, every
//! one of them is dropped and typing is refused, because the rest of a
//! command must never run without its beginning. That refusal lifts by itself
//! once the chosen pane has taken input for [`QUIET`] with nothing typed: the
//! keys still coming from the same burst are refused with it, and each one
//! starts the wait again. A key still held down is refused however late it
//! repeats.
//!
//! A session of another machine shows Home while that machine's sessions load.
//! Home then hands typing over like the terminal would
//! ([`SnapshotView::home_takes_typing`]), so it is held or refused as usual,
//! and someone who typed nothing meanwhile types at once when the pane is up.
//! Keys typed there unseen could be followed by the end of their command.
//!
//! Only a pane or session the user chose is treated this way, and only until
//! the first key reaches its pane: nothing typed since the choice went
//! anywhere then. Any other cause (a gesture, a rejected target, a pane that
//! already took keys) still needs the terminal click.
use super::{
    SnapshotView,
    browser::{HomePhase, Surface},
};
use gpui::{Context, KeyDownEvent};
use std::time::{Duration, Instant};

/// Longer than the gaps inside typing, short enough to go unnoticed by
/// someone who reads the notice and types again.
pub(super) const QUIET: Duration = Duration::from_secs(1);
/// How long the notice stays after the last refused key.
const NOTICE: Duration = Duration::from_secs(3);
pub(super) const NOT_SENT: &str = "Not sent. Type again in a moment.";

#[derive(Default)]
pub(super) struct Burst {
    /// The request of the latest choice, until a key reached its pane.
    awaiting: Option<u64>,
    /// That choice opens a session, and nothing of it has shown yet. Once its
    /// workspace did, a Home for the same request means that it ended.
    opens_session: bool,
    /// The pane last chosen by name.
    chosen: Option<String>,
    /// When the last refused key came, while only such keys block typing.
    refused: Option<Instant>,
    /// The chosen pane was ready when last looked at.
    ready: bool,
    /// The refused key: its repeats are the same burst.
    held: Option<String>,
    /// Until when the notice shows.
    notice: Option<Instant>,
    /// A key was refused since typing was last possible.
    unsent: bool,
}
impl Burst {
    pub(super) fn due_at(&self) -> Option<Instant> {
        let over = self.refused.filter(|_| self.ready).map(|at| at + QUIET);
        over.into_iter().chain(self.notice).min()
    }
    pub(super) fn blocks(&self) -> bool {
        self.refused.is_some()
    }
    pub(super) fn notice(&self) -> bool {
        self.notice.is_some()
    }
    /// The latch is lifted, or now has a cause that needs the click.
    pub(super) fn end(&mut self) {
        self.refused = None;
    }
    /// `request` opens what the user chose.
    pub(super) fn awaits(&mut self, request: u64, opens_session: bool) {
        self.awaiting = Some(request);
        self.opens_session = opens_session;
        self.ready = false;
    }
    /// `request` opens something the user chose without naming its pane.
    pub(super) fn opens(&mut self, request: u64) {
        self.chosen = None;
        self.awaits(request, true);
    }
    /// `request` is the user's latest choice, and no key reached its pane yet.
    pub(super) fn awaits_pane(&self, request: u64) -> bool {
        self.awaiting == Some(request)
    }
    pub(super) fn key_unsent(&self) -> bool {
        self.unsent
    }
    pub(super) fn note_unsent_key(&mut self) {
        self.unsent = true;
    }
    /// Typed input went to the pane.
    pub(super) fn reached_pane(&mut self) {
        self.awaiting = None;
    }
    /// `event` did something else than type: its repeats don't either.
    pub(super) fn ignore_repeats(&mut self, event: &KeyDownEvent) {
        self.held = Some(event.keystroke.key.clone());
    }
    fn refuse(&mut self, now: Instant) {
        self.refused = Some(now);
        self.notice = Some(now + NOTICE);
    }
}
impl SnapshotView {
    /// The user chose `pane`, or something else that opens one. Their next
    /// keys are for that: a burst refused before it is over.
    pub(super) fn typing_starts_over(&mut self, pane: Option<&str>) {
        self.typing.chosen = pane.map(str::to_owned);
        self.typing.held = None;
        if self.typing.blocks() {
            self.clear_input_latch();
        }
    }
    /// The session the user chose opens on `pane`.
    pub(super) fn typing_goes_to(&mut self, pane: &str) {
        self.typing.chosen = Some(pane.to_owned());
    }
    pub(super) fn clear_input_latch(&mut self) {
        self.input_interrupted = false;
        self.typing.unsent = false;
        self.typing.end();
    }
    /// Whether Home shows only until the session the user chose opens: while
    /// that session's machine loads. Its page then takes typing for it.
    ///
    /// Any other Home is an answer: the load failed or was refused, the
    /// session has too many panes, or it is gone. The catalog opens the
    /// session straight from the load and never shows a loaded Home first.
    /// Nothing waits for the session then, and Home's keys are its own.
    pub(super) fn home_takes_typing(&self) -> bool {
        let state = &self.browser_state;
        state.surface == Surface::Home
            && state.home_phase == HomePhase::Loading
            && state.home_notice.is_none()
            && self.browser_commands.is_some()
            && self.typing.opens_session
            && self.typing.awaiting == Some(self.browser_request)
    }
    /// No key has reached the pane the user chose, and no gesture or rejected
    /// target stands in the way of typing. A panel or picker opened over the
    /// wait drops what was held, but the pane has still had none of it.
    fn choice_awaited(&self) -> bool {
        self.typing.awaiting == Some(self.browser_request)
            && !self.browser_state.input_target_rejected
            && self.divider.is_none()
            && !self.resize_gesture.busy()
    }
    /// Refuses typing: until the burst is over when it was for a pane that
    /// has not had a key yet, until the terminal click otherwise.
    pub(super) fn refuse_typing(&mut self, cx: &mut Context<Self>) {
        let burst = self.typing.blocks();
        let lifts = (self.choice_awaited()
            && (burst || !self.input_interrupted || self.connection.keys_refused))
            || (burst && self.browser_state.reconnect_attempt.is_some());
        self.interrupt_input(cx);
        if lifts {
            self.typing.refuse(cx.background_executor().now());
        }
    }
    /// One more key of a burst that is refused, though the pane is ready.
    pub(super) fn refuse_rest_of_burst(&mut self, cx: &mut Context<Self>) {
        if self.typing.blocks() {
            self.typing.refuse(cx.background_executor().now());
            cx.notify();
        }
    }
    /// Whether `event` only repeats a key refused when it was pressed.
    pub(super) fn repeats_refused_key(
        &mut self,
        event: &KeyDownEvent,
        cx: &mut Context<Self>,
    ) -> bool {
        if !event.is_held {
            self.typing.held = None;
        }
        let repeats = self.typing.held.as_ref() == Some(&event.keystroke.key);
        if repeats {
            self.refuse_rest_of_burst(cx);
        }
        repeats
    }
    pub(super) fn key_was_refused(&mut self, event: &KeyDownEvent) {
        if self.typing.blocks() {
            self.typing.held = Some(event.keystroke.key.clone());
        }
    }
    /// Lifts the refusal of a burst that is over once the chosen pane is
    /// ready, and takes the notice down.
    pub(super) fn observe_typing(&mut self, cx: &mut Context<Self>) {
        let now = cx.background_executor().now();
        let state = &self.browser_state;
        if state.surface == Surface::Workspace && state.request == self.browser_request {
            self.typing.opens_session = false;
        }
        let ready = state.request == self.browser_request
            && (self.typing.chosen.as_ref())
                .is_none_or(|pane| state.selected_pane.as_ref() == Some(pane))
            && state.reconnect_attempt.is_none()
            && self.pending_input.is_none()
            && self.terminal_input_ready();
        let was_ready = std::mem::replace(&mut self.typing.ready, ready);
        if let Some(at) = self.typing.refused
            && ready
        {
            if !was_ready {
                self.typing.refused = Some(now);
            } else if now.saturating_duration_since(at) >= QUIET {
                self.clear_input_latch();
                cx.notify();
            }
        }
        if self.typing.notice.is_some_and(|until| now >= until) {
            // Home has no place for the notice: it waits for the terminal.
            self.typing.notice = self.home_takes_typing().then(|| now + NOTICE);
            cx.notify();
        }
    }
}
