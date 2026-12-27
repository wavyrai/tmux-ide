use super::{AnchorResult, MAX_ROWS, Proof, Scope, Viewport, viewport::Shown, wire::uuid};
use std::collections::VecDeque;
/// How long the owner has to answer a resolve and publish its frame.
const RESOLVE_MS: u64 = 3000;
/// The least time between two resolves of one place.
const RESOLVE_AGAIN_MS: u64 = 100;
/// Published frames kept, for an answer that names one of them.
const FRAMES: usize = 4;
/// While a resolve is out: a pane that prints publishes many before the answer
/// is back over a slow link. They share their rows.
const FRAMES_ASKED: usize = 128;
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum HistoryState {
    Live,
    Historical,
    Restoring,
    Lost,
    Unavailable,
    Unsupported,
}
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Ticket {
    serial: u64,
    scope: Scope,
}
#[derive(Clone, Debug, serde::Serialize, serde::Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase", deny_unknown_fields)]
pub enum AnchorOperation {
    Capture {
        #[serde(rename = "historyIndex")]
        history_index: usize,
    },
    Resolve {
        token: String,
    },
}
#[derive(Clone, Debug)]
pub struct AnchorAction {
    pub ticket: Ticket,
    pub proof: Proof,
    pub operation: AnchorOperation,
}
struct Frame {
    proof: Proof,
    scope: Scope,
    cols: usize,
    rows: usize,
    alternate: bool,
    start: usize,
    history: Shown,
    /// Rows before `start` can still be loaded (capability 122) and shown.
    older: bool,
}
struct Pending {
    ticket: Ticket,
    resolve: bool,
    asked_ms: u64,
    deadline_ms: Option<u64>,
}
/// Opaque token persistence; all viewport identity is proved by canonical row Arcs.
pub struct Restoration {
    state: HistoryState,
    token: Option<String>,
    serial: u64,
    pending: Option<Pending>,
    resolved: Option<(Proof, usize)>,
    /// When a held place is given up, however often it is asked.
    limit_ms: Option<u64>,
    /// The held row was resolved, but the client has yet to load it.
    loading: bool,
    frames: VecDeque<Frame>,
}
impl Default for Restoration {
    fn default() -> Self {
        Self {
            state: HistoryState::Live,
            token: None,
            serial: 0,
            pending: None,
            resolved: None,
            limit_ms: None,
            loading: false,
            frames: VecDeque::new(),
        }
    }
}
impl Restoration {
    pub fn state(&self) -> HistoryState {
        self.state
    }
    pub fn token(&self) -> Option<&str> {
        self.token.as_deref()
    }
    pub fn pending(&self) -> bool {
        self.pending.is_some()
    }
    fn cancel(&mut self) {
        self.serial = self.serial.saturating_add(1);
        self.pending = None;
        self.resolved = None;
    }
    fn finish(&mut self, state: HistoryState) {
        self.cancel();
        self.limit_ms = None;
        self.loading = false;
        self.state = state;
    }
    pub fn live(&mut self) {
        self.token = None;
        self.finish(HistoryState::Live);
    }
    pub fn lost(&mut self) {
        self.token = None;
        self.finish(HistoryState::Lost);
    }
    pub fn unavailable(&mut self) {
        self.token = None;
        self.finish(HistoryState::Unavailable);
    }
    /// Retire on any selected-pane/connection lifetime change, even if pane labels match.
    pub fn retire(&mut self) {
        self.live();
        self.frames.clear();
    }
    pub fn observe(&mut self, proof: Proof, viewport: &mut Viewport, now_ms: u64) {
        self.tick(now_ms);
        let (Some(scope), Some(snapshot)) = (viewport.scope(), viewport.live()) else {
            self.frames.clear();
            return;
        };
        if snapshot.history.is_deferred() {
            self.retire();
            return;
        }
        if !proof.valid() || !matches_scope(&proof, scope) {
            self.unavailable();
            return;
        }
        if self.frames.back().is_some_and(|f| &f.scope != scope) {
            self.retire();
        }
        let history = Shown::of(snapshot);
        let loaded = snapshot.history.materialized().map_or(0, |rows| rows.len());
        let unloaded = snapshot.history.unloaded_rows();
        let frame = Frame {
            proof,
            scope: scope.clone(),
            cols: snapshot.cols,
            rows: snapshot.rows,
            alternate: snapshot.modes.alternate_screen,
            // Indexes count the whole history, unloaded rows first.
            start: unloaded + loaded.saturating_sub(history.len()),
            older: unloaded > 0 && history.len() == loaded && loaded < MAX_ROWS,
            history,
        };
        // While older rows come, the wait for them has not stalled. Fewer rows
        // left to load may also mean that a full history dropped its oldest.
        if self.loading
            && self
                .frames
                .back()
                .is_some_and(|f| frame.history.grew_before(&f.history))
            && let Some(pending) = &mut self.pending
        {
            let deadline = now_ms.saturating_add(RESOLVE_MS);
            pending.deadline_ms = Some(deadline);
            self.limit_ms = self.limit_ms.map(|_| deadline);
        }
        if let Some(known) = self.frames.iter_mut().find(|f| f.proof == frame.proof) {
            // Older rows load at the same revision.
            *known = frame;
        } else {
            self.frames.push_back(frame);
            // Frames share their snapshots' row lists, so together they hold
            // little more than the newest one.
            let kept = if self.pending.as_ref().is_some_and(|p| p.resolve) {
                FRAMES_ASKED
            } else {
                FRAMES
            };
            while self.frames.len() > kept {
                self.frames.pop_front();
            }
        }
        self.apply(viewport);
    }
    pub fn capture(&mut self, proof: Proof, viewport: &Viewport) -> Option<AnchorAction> {
        self.cancel();
        self.token = None;
        let Some(index) = viewport.capture_index() else {
            self.state = HistoryState::Live;
            return None;
        };
        self.state = HistoryState::Historical;
        self.action(
            proof,
            viewport,
            AnchorOperation::Capture {
                history_index: index,
            },
            0,
            None,
        )
    }
    pub fn restore(
        &mut self,
        proof: Proof,
        viewport: &Viewport,
        token: String,
        now_ms: u64,
    ) -> Option<AnchorAction> {
        self.limit_ms = None;
        self.loading = false;
        self.resolve(proof, viewport, token, now_ms)
    }
    /// `restore` for a place the viewport holds. It may be asked many times,
    /// and all of them together have the time of one.
    pub fn restore_held(
        &mut self,
        proof: Proof,
        viewport: &Viewport,
        token: String,
        now_ms: u64,
    ) -> Option<AnchorAction> {
        self.limit_ms
            .get_or_insert(now_ms.saturating_add(RESOLVE_MS));
        self.resolve(proof, viewport, token, now_ms)
    }
    fn resolve(
        &mut self,
        proof: Proof,
        viewport: &Viewport,
        token: String,
        now_ms: u64,
    ) -> Option<AnchorAction> {
        self.cancel();
        if !uuid(&token) {
            self.unavailable();
            return None;
        }
        self.token = Some(token.clone());
        self.state = HistoryState::Restoring;
        self.action(
            proof,
            viewport,
            AnchorOperation::Resolve { token },
            now_ms,
            self.limit_ms.or(Some(now_ms.saturating_add(RESOLVE_MS))),
        )
    }
    fn action(
        &mut self,
        proof: Proof,
        viewport: &Viewport,
        operation: AnchorOperation,
        asked_ms: u64,
        deadline_ms: Option<u64>,
    ) -> Option<AnchorAction> {
        let Some(scope) = viewport.scope() else {
            self.unavailable();
            return None;
        };
        if !proof.valid() || !matches_scope(&proof, scope) || self.serial == u64::MAX {
            self.unavailable();
            return None;
        }
        let ticket = Ticket {
            serial: self.serial,
            scope: scope.clone(),
        };
        self.pending = Some(Pending {
            ticket: ticket.clone(),
            resolve: matches!(operation, AnchorOperation::Resolve { .. }),
            asked_ms,
            deadline_ms,
        });
        Some(AnchorAction {
            ticket,
            proof,
            operation,
        })
    }
    /// A reader waits on this answer, so it may not take forever: a capture
    /// has no deadline of its own.
    pub fn bound(&mut self, now_ms: u64) {
        if let Some(pending) = &mut self.pending {
            pending
                .deadline_ms
                .get_or_insert(now_ms.saturating_add(RESOLVE_MS));
        }
    }
    /// The resolved row is one the client has not loaded yet.
    pub fn wants_older(&self) -> bool {
        self.loading
    }
    /// The frame the row was resolved in, if it can show the row or never will.
    fn answered(&self) -> Option<&Frame> {
        let (proof, index) = self.resolved.as_ref()?;
        self.frames
            .iter()
            .find(|f| &f.proof == proof && !(f.older && *index < f.start))
    }
    /// The owner resolved the row at a revision this client was never sent, or
    /// holds no longer, or without the row: under output it is asked again.
    pub fn missed(&self, now_ms: u64) -> bool {
        let Some((proof, _)) = &self.resolved else {
            return false;
        };
        let asked = self.pending.as_ref().map_or(0, |p| p.asked_ms);
        now_ms.saturating_sub(asked) >= RESOLVE_AGAIN_MS
            && self
                .frames
                .back()
                .is_some_and(|f| f.proof.revision > proof.revision)
            && self.answered().is_none()
    }
    pub fn tick(&mut self, now_ms: u64) {
        if self
            .pending
            .as_ref()
            .and_then(|p| p.deadline_ms)
            .is_some_and(|deadline| now_ms >= deadline)
        {
            self.finish(HistoryState::Unavailable);
        }
    }
    /// `None` means unsupported endpoint. Transport errors should call `failed` instead.
    pub fn complete(
        &mut self,
        ticket: &Ticket,
        result: Option<AnchorResult>,
        viewport: &mut Viewport,
        now_ms: u64,
    ) -> bool {
        self.tick(now_ms);
        let Some(pending) = &self.pending else {
            return false;
        };
        if &pending.ticket != ticket
            || viewport.scope() != Some(&ticket.scope)
            || self.resolved.is_some()
        {
            return false;
        }
        let resolve = pending.resolve;
        match result {
            None => self.finish(HistoryState::Unsupported),
            Some(AnchorResult::Captured { token }) if !resolve && uuid(&token) => {
                self.token = Some(token);
                self.finish(HistoryState::Historical);
            }
            Some(AnchorResult::Resolved {
                proof,
                history_index,
            }) if resolve && proof.valid() && matches_scope(&proof, &ticket.scope) => {
                self.resolved = Some((proof, history_index));
                self.apply(viewport);
            }
            Some(AnchorResult::Lost) => self.finish(HistoryState::Lost),
            _ => self.finish(HistoryState::Unavailable),
        }
        true
    }
    pub fn failed(&mut self, ticket: &Ticket) {
        if self.pending.as_ref().is_some_and(|p| &p.ticket == ticket) {
            self.finish(HistoryState::Unavailable);
        }
    }
    fn apply(&mut self, viewport: &mut Viewport) {
        let Some((proof, index)) = &self.resolved else {
            return;
        };
        let Some(frame) = self.answered() else {
            self.loading |= self.frames.iter().any(|f| &f.proof == proof);
            return;
        };
        let Some(current) = viewport.live() else {
            self.finish(HistoryState::Lost);
            return;
        };
        let valid = viewport.scope() == Some(&frame.scope)
            && current.cols == frame.cols
            && current.rows == frame.rows
            && current.modes.alternate_screen == frame.alternate;
        let row = index
            .checked_sub(frame.start)
            .and_then(|i| frame.history.get(i))
            .cloned();
        // Rows replaced once more since that frame: the place is asked again.
        let again = valid
            && row.is_some()
            && viewport.held()
            && self
                .frames
                .back()
                .is_some_and(|newest| &newest.proof != proof);
        let limit = self.limit_ms.filter(|_| again);
        self.finish(
            if valid && row.is_some_and(|row| viewport.restore_row(&row)) || again {
                HistoryState::Historical
            } else {
                HistoryState::Lost
            },
        );
        if viewport.held() {
            self.limit_ms = limit;
        }
    }
}
fn matches_scope(proof: &Proof, scope: &Scope) -> bool {
    proof.workspace_name == scope.workspace_name
        && proof.semantic_pane_id == scope.pane
        && proof.generation == scope.generation
        && proof.incarnation == scope.incarnation
}
