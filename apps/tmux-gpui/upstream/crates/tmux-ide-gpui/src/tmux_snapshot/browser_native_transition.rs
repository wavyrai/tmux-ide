//! One short-lived, non-interactive presentation during explicit window navigation.
//! Never install historical pixels in the transport's authoritative state.
use crate::terminal_painter::NativeFrame;
use crate::tmux_snapshot::{
    browser::{State, Surface, still},
    display_frame::DisplayFrame,
};
use std::sync::Arc;

struct Pending {
    presentation: State,
    request: u64,
    /// The chosen pane, when the navigation names one.
    target: Option<String>,
    deadline: u64,
    showing: bool,
    /// #1022: the grid the old window had, when that is the size this app
    /// fits a window to. The new window stays hidden until it has it too.
    fit: Option<(u16, u16)>,
    /// Since when the new window is there at another size, and which it is.
    unfitted: Option<(u64, Option<String>)>,
    /// The new window was asked for the size.
    asked: bool,
}
/// How long the old window may stay up.
const RETAIN_MS: u64 = 2000;
/// How long of that a new window at another size may stay hidden. tmux sizes
/// a window it had not shown within some round trips.
const FIT_MS: u64 = 600;

#[derive(Default)]
pub(super) struct Transition(Option<Pending>, Fit);
/// The size this app last fitted a window to, and the windows that did not
/// take it in time (another client or a tmux option holds them): those are
/// shown at once.
#[derive(Default)]
struct Fit {
    size: Option<(u16, u16)>,
    held: std::collections::BTreeSet<String>,
}
fn window_of(state: &State) -> Option<&str> {
    let selected = state.selected_pane.as_ref()?;
    let pane = state.panes.iter().find(|pane| &pane.id == selected)?;
    pane.window_id.as_deref()
}
/// The size of the live window in `state`.
fn size(state: &State) -> Option<(u16, u16)> {
    match &state.frame {
        Some(DisplayFrame::Native(frame)) if !state.retained_preview => {
            Some((frame.width, frame.height))
        }
        _ => None,
    }
}
impl Pending {
    /// Whether `state` has the new window, but not at its final size yet.
    fn waits_for_size(&mut self, state: &State, fit: &Fit, now: u64) -> bool {
        let Some(size) = size(state).filter(|_| state.request == self.request) else {
            return false;
        };
        // A chat or a reader takes the keys itself: none may be held for the
        // program under it, so its window is not kept back.
        let panel = (state.selected_pane.as_ref()).is_some_and(|pane| {
            state.chat_panes.contains_key(pane) || state.reader_panes.contains_key(pane)
        });
        let window = window_of(state);
        if panel
            || self.fit.is_none_or(|fit| fit == size)
            || window.is_some_and(|window| fit.held.contains(window))
        {
            return false;
        }
        (self.unfitted).get_or_insert_with(|| (now, window.map(str::to_owned)));
        true
    }
}
impl Transition {
    /// This app fits its windows to `cols` by `rows`.
    pub fn fitted(&mut self, cols: u16, rows: u16) {
        if self.1.size != Some((cols, rows)) {
            self.1 = Fit {
                size: Some((cols, rows)),
                ..Fit::default()
            };
        }
    }
    /// Whether the hidden new window can be asked for its size now: once, and
    /// only when it takes input, as the view asks once it shows a window.
    pub fn wants_fit(&mut self, state: &State) -> bool {
        self.0.as_mut().is_some_and(|pending| {
            pending.unfitted.is_some()
                && state.input_ready
                && state.request == pending.request
                && !std::mem::replace(&mut pending.asked, true)
        })
    }
    pub fn clear(&mut self) {
        self.0 = None;
    }
    pub fn begin(&mut self, state: &State, request: u64, target: Option<&str>, now: u64) {
        self.expire(now);
        // A new window still hidden for its size was never up either.
        if let Some(pending) = &mut self.0
            && (state.frame.is_none() || pending.unfitted.is_some())
        {
            if pending.request == request {
                return;
            }
            // Another pane is chosen before the last one's window is up: the
            // old window stays, for the last choice.
            if target.is_some()
                && state.surface == Surface::Workspace
                && state.selected_session == pending.presentation.selected_session
            {
                pending.request = request;
                pending.target = target.map(str::to_owned);
                pending.deadline = now.saturating_add(RETAIN_MS);
                pending.unfitted = None;
                pending.asked = false;
                return;
            }
        }
        self.clear();
        let Some(DisplayFrame::Native(frame)) = &state.frame else {
            return;
        };
        if state.retained_preview || state.surface != Surface::Workspace {
            return;
        }
        // Keep one coherent presentation, with no commands, tokens or capabilities.
        let retained_frame = DisplayFrame::Native(Arc::new(NativeFrame {
            rows: frame.rows.clone(),
            width: frame.width,
            height: frame.height,
            cursor: None,
            resting: Vec::new(),
        }));
        let presentation = State {
            surface: Surface::Workspace,
            selected_session: state.selected_session.clone(),
            selected_pane: state.selected_pane.clone(),
            panes: state.panes.clone(),
            regions: state.regions.clone(),
            native_content_regions: state.native_content_regions.clone(),
            graphics: state.graphics.clone(),
            #[cfg(target_os = "macos")]
            native_surfaces: state
                .native_surfaces
                .as_ref()
                .map(|(_, surfaces)| (retained_frame.clone(), surfaces.clone())),
            frame: Some(retained_frame),
            presence_revision: state.presence_revision,
            retained_preview: true,
            ..State::default()
        };
        self.0 = Some(Pending {
            presentation,
            request,
            target: target.map(str::to_owned),
            deadline: now.saturating_add(RETAIN_MS),
            showing: false,
            fit: (self.1.size)
                .filter(|fit| target.is_some() && *fit == (frame.width, frame.height)),
            unfitted: None,
            asked: false,
        });
    }
    pub fn expire(&mut self, now: u64) -> bool {
        let Some(pending) = &self.0 else {
            return false;
        };
        let overdue =
            (pending.unfitted.as_ref()).filter(|(since, _)| now.saturating_sub(*since) >= FIT_MS);
        if overdue.is_none() && now < pending.deadline {
            return false;
        }
        if let Some((_, Some(window))) = overdue {
            self.1.held.insert(window.clone());
        }
        self.clear();
        true
    }
    pub fn publication(&mut self, state: &State, foreground: bool, now: u64) -> State {
        self.expire(now);
        let Some(pending) = &mut self.0 else {
            return state.clone();
        };
        let unfitted = pending.waits_for_size(state, &self.1, now);
        if !foreground
            // A stream that is still connecting reports an older revision (0):
            // only a newer one means the window's focus changed.
            || state.presence_revision > pending.presentation.presence_revision
            || state.request > pending.request
            || state.surface != Surface::Workspace
            || state.selected_session != pending.presentation.selected_session
            || (pending.showing
                && state.frame.is_some()
                && state.input_ready
                && state.request == pending.request
                && !unfitted)
        {
            self.clear();
            return state.clone();
        }
        // Failures are displayed immediately. Only the known open/issue stages may
        // carry a historical presentation; this is not a reconnect/error fallback.
        if unfitted
            || state.frame.is_none()
                && (state.request < pending.request
                    || matches!(
                        state.status.as_str(),
                        "Opening terminal" | "Connecting terminal"
                    ))
        {
            pending.showing = true;
            let mut result = pending.presentation.clone();
            result.request = pending.request;
            result.switching_to = pending.target.clone();
            result.fitting =
                (state.selected_pane.clone()).filter(|_| unfitted && state.input_ready);
            result.sessions = state.sessions.clone();
            // The sidebar goes on as `state` has it; only the choice moves.
            result.still = Some(still::Still::of(state));
            result.agents_last_known = state.agents_last_known;
            result.fleet = state.fleet.clone();
            result.selected_server = state.selected_server.clone();
            result.appearance = state.appearance.clone();
            result.status = "Switching window…".into();
            // A split's outcome is published while its stream is re-issued,
            // which is exactly when this preview shows; the catalog's next
            // state replaces it, so this is the view's one chance (#361).
            result.pane_split = state.pane_split.clone();
            return result;
        }
        // A failure was shown: a retry does not bring the old window back.
        if state.frame.is_none() {
            self.clear();
        }
        state.clone()
    }
}
/// The worker adopts the catalog's state. A split's outcome stays when the
/// state is for the same request: the view may not have read the publication
/// that carried it yet (the mailbox keeps only the latest), and it must see
/// it once (#361). For any other request it is dropped, so it never reaches
/// an unrelated request.
pub(super) fn adopt(state: &mut State, next: State) {
    let split = state
        .pane_split
        .take()
        .filter(|_| next.request == state.request);
    *state = next;
    if state.pane_split.is_none() {
        state.pane_split = split;
    }
}
impl super::SnapshotView {
    pub(super) fn retain_window_transition(
        &mut self,
        request: u64,
        target: &str,
        cx: &mut gpui::Context<Self>,
    ) -> bool {
        let mut transition = Transition::default();
        transition.begin(&self.browser_state, request, Some(target), 0);
        if transition.0.is_none() {
            return false;
        }
        let mut opening = self.browser_state.clone();
        opening.frame = None;
        opening.status = "Opening terminal".into();
        let retained = transition.publication(&opening, true, 0);
        let frame = retained.frame.clone();
        self.frame = frame.clone();
        self.browser_state = retained;
        cx.spawn(async move |view, cx| {
            cx.background_executor()
                .timer(std::time::Duration::from_secs(2))
                .await;
            let _ = view.update(cx, |view, cx| {
                if view.browser_request == request
                    && view.browser_state.retained_preview
                    && view
                        .frame
                        .as_ref()
                        .zip(frame.as_ref())
                        .is_some_and(|(a, b)| a.same(b))
                {
                    view.frame = None;
                    view.browser_state.frame = None;
                    view.browser_state.retained_preview = false;
                    cx.notify();
                }
            });
        })
        .detach();
        true
    }
}
#[cfg(test)]
#[path = "browser_native_transition_tests.rs"]
mod tests;
