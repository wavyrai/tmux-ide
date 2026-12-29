#[path = "tmux_controller_history.rs"]
mod history;
#[path = "tmux_controller_pixels.rs"]
mod pixels;
#[path = "tmux_controller_projection.rs"]
mod projection;
#[path = "tmux_controller_resume.rs"]
pub(crate) mod resume;
pub use pixels::CellPixels;
#[path = "tmux_controller_selection.rs"]
mod selection;
pub use selection::SelectionCompletion;
// Native connection ownership: ordered controls and committed lifetimes precede UI actions.
// Call `poll` before admitting each UI command. All returned updates belong to this connection.
use crate::{
    tmux_control::{self, Authority, Input, InputCompletion, Lifetime, Policy},
    tmux_handoff::Handoff,
    tmux_native_session::{self, CommittedPane, NativeSession, PaneUpdate, Status},
    tmux_stream,
    tmux_topology::{self, Presentation, PresentedWindow, Topology},
};
use serde::Deserialize;
use serde_json::{json, value::RawValue};
use std::{collections::BTreeMap, sync::Arc};

#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("native connection is retired")]
    Retired,
    #[error("native connection metadata is invalid")]
    Invalid,
    #[error("native control failed")]
    Control(#[from] tmux_control::Error),
    #[error("native session failed")]
    Session(#[from] tmux_native_session::Error),
    #[error("native session stopped")]
    Stopped(#[source] Arc<tmux_native_session::Error>),
    #[error("native topology failed")]
    Topology(#[from] tmux_topology::Error),
    #[error("native control encoding failed")]
    Json(#[from] serde_json::Error),
    #[error("native command rejected")]
    Transport(#[from] tmux_stream::Error),
}
pub struct Update {
    pub panes: BTreeMap<String, PaneUpdate>,
    pub window: Option<PresentedWindow>,
    pub inputs: Vec<InputCompletion>,
    pub controls: Vec<Box<RawValue>>,
    pub intents: Vec<tmux_control::IntentCompletion>,
    pub viewports: Vec<(u32, tmux_control::ViewportOutcome)>,
    pub geometry_timeouts: Vec<u32>,
    pub intent_timeouts: Vec<String>,
    pub presence_revision: Option<u64>,
    pub selection: Option<SelectionCompletion>,
    pub graphics: Vec<tmux_native_session::GraphicsEvent>,
    pub graphics_placements: BTreeMap<String, Arc<tmux_native_session::PaneGraphics>>,
    pub cell_pixels: bool,
    pub precise_cell_pixels: bool,
    /// Panes whose source the daemon closed: their last frame stays, read-only.
    pub unavailable: std::collections::BTreeSet<String>,
    /// Capability 126: faulted panes, each until the daemon opens it again.
    pub faulted: BTreeMap<String, tmux_stream::PaneFault>,
}
pub struct Controller {
    session: NativeSession,
    policy: Policy,
    topology: Topology,
    presentation: Presentation,
    cached_window: Option<PresentedWindow>,
    current: BTreeMap<String, Arc<CommittedPane>>,
    selected: String,
    pending_selection: Option<selection::PendingSelection>,
    actionable: bool,
    ready: bool,
    retired: bool,
    /// Retiring the stream cut a paste short: its rest was never sent.
    paste_cut: bool,
    desired_presence: Option<(bool, u64)>,
    last_presence: Option<(bool, u64)>,
    viewport: Option<(u16, u16, String, u64)>,
    geometry_requested: bool,
    inflight_viewport: Option<(u16, u16, String)>,
    cell_pixels: Option<CellPixels>,
    sent_cell_pixels: Option<CellPixels>,
    materializing: BTreeMap<String, (String, String)>,
    /// Capability 122: the last history request per pane, by its incarnation
    /// and unloaded rows, so one is in flight per pane.
    history_requests: BTreeMap<String, history::Asked>,
    /// From the stream's start until input is first ready: what a (re)connect
    /// costs. Reported once (`input_report`).
    opened: std::time::Instant,
    received: BTreeMap<String, u64>,
    reported: bool,
    /// Capability 119: what following a pane change in place needs.
    in_place: in_place::InPlace,
    /// What the daemon was told about each pane's visibility (`visibility`).
    visibility: visibility::Visibility,
    /// #978: the stream's daemon generation and workspace, which key what a
    /// dropped 126 stream leaves for the next (`resume`).
    stream: (String, String),
    /// #978: the viewport last asked for, held when the stream drops.
    asked_viewport: Option<(u16, u16)>,
    /// #978: the viewport a dropped stream had asked for. Once a pane's
    /// ready frame says the daemon resumed it, the daemon has confirmed the
    /// same state, and this size and its cell pixels count as sent.
    held_viewport: Option<resume::Viewport>,
    /// #978: a pane's delivery was resumed from a held base.
    resume_confirmed: bool,
}
/// What one stream cost until its window could take input.
pub struct InputReport {
    pub elapsed: std::time::Duration,
    /// Delivery bytes per pane.
    pub received: BTreeMap<String, u64>,
}
impl Controller {
    pub fn spawn(handoff: Handoff) -> Result<Self, Error> {
        Self::spawn_configured(handoff, None)
    }
    /// The broker must have negotiated a native provider on this same-host
    /// handoff. Preserve its other offered encodings and fallback transports.
    pub fn spawn_with_surfaces(
        handoff: Handoff,
        driver: Box<dyn tmux_native_session::surfaces::Driver>,
    ) -> Result<Self, Error> {
        Self::spawn_configured(handoff, Some(driver))
    }
    fn spawn_configured(
        handoff: Handoff,
        driver: Option<Box<dyn tmux_native_session::surfaces::Driver>>,
    ) -> Result<Self, Error> {
        let graphics = handoff.graphics;
        let many_pane = handoff.many_pane;
        let binary_cells = handoff.binary_cells;
        let alternate_screen_projection = handoff.alternate_screen_projection;
        let local_images = handoff.local_images.clone();
        let (options, workspace, selected) = handoff.into_connection();
        let policy = Policy::new(
            options.descriptor.daemon_instance_id.clone(),
            workspace.clone(),
            options.host_client_id.clone(),
            options.descriptor.panes.clone(),
            options.descriptor.effective_viewer_mode == tmux_stream::ViewerMode::Interactive,
        )?;
        let topology = Topology::new(
            options.descriptor.daemon_instance_id.clone(),
            options.descriptor.panes.clone(),
        )?;
        let presentation = Presentation::new(selected.clone())?;
        let stream = (
            options.descriptor.daemon_instance_id.clone(),
            workspace.clone(),
        );
        let held = resume::at_spawn(many_pane, &stream.0, &stream.1);
        Ok(Self {
            session: NativeSession::spawn_configured(
                options,
                workspace,
                graphics,
                local_images,
                binary_cells,
                alternate_screen_projection,
                driver,
            )?,
            policy,
            topology,
            presentation,
            cached_window: None,
            current: BTreeMap::new(),
            selected,
            pending_selection: None,
            actionable: false,
            ready: false,
            retired: false,
            paste_cut: false,
            desired_presence: None,
            last_presence: None,
            viewport: None,
            geometry_requested: false,
            inflight_viewport: None,
            cell_pixels: None,
            sent_cell_pixels: None,
            materializing: BTreeMap::new(),
            history_requests: BTreeMap::new(),
            opened: std::time::Instant::now(),
            received: BTreeMap::new(),
            reported: false,
            in_place: Default::default(),
            visibility: visibility::Visibility::new(many_pane),
            stream,
            asked_viewport: None,
            held_viewport: held,
            resume_confirmed: false,
        })
    }
    pub fn retire(&mut self) {
        if !self.retired {
            self.hold_for_resume();
        }
        self.paste_cut |= self.policy.paste_unsent();
        self.retired = true;
        self.actionable = false;
        self.pending_selection = None;
        self.policy.retire();
        self.topology.retire();
        self.presentation.reset();
        self.cached_window = None;
        self.current.clear();
        self.materializing.clear();
        self.history_requests.clear();
        self.viewport = None;
        self.inflight_viewport = None;
        self.cell_pixels = None;
        self.sent_cell_pixels = None;
        self.geometry_requested = false;
        self.session.cancel();
    }
    pub fn owns(&self, authority: Authority) -> bool {
        !self.retired
            && self.pending_selection.is_none()
            && self.desired_presence.is_none()
            && self.policy.owns(authority)
    }
    pub fn input_ready(&self) -> bool {
        self.actionable && self.owns(Authority::Input)
    }
    /// The daemon's names of everything that has this session open.
    pub fn clients(&self) -> impl Iterator<Item = &str> {
        (self.policy.snapshot().into_iter())
            .flat_map(|snapshot| &snapshot.clients)
            .map(|client| client.client_id.as_str())
    }
    /// Once, when input is first ready: the time since the stream started and
    /// the bytes each pane received until then.
    pub fn input_report(&mut self) -> Option<InputReport> {
        if self.reported || !self.input_ready() {
            return None;
        }
        self.reported = true;
        Some(InputReport {
            elapsed: self.opened.elapsed(),
            received: std::mem::take(&mut self.received),
        })
    }
    pub fn topology(&self) -> &Topology {
        &self.topology
    }
    pub fn graphics_missing(&self, digests: Vec<String>) -> Result<(), Error> {
        self.session
            .graphics_missing(digests)
            .map_err(Error::Session)
    }
    pub fn committed(&self, pane: &str) -> Option<&Arc<CommittedPane>> {
        self.current.get(pane)
    }
    /// Focus loss blocks new input immediately. Its wire release may wait for accepted input ACKs.
    pub fn presence(&mut self, active: bool, revision: u64, now: u64) -> Result<(), Error> {
        if self.retired {
            return Err(Error::Retired);
        }
        let prior = self.desired_presence.or(self.last_presence);
        if prior.is_some_and(|(state, rev)| revision < rev || (revision == rev && state != active))
        {
            return Err(Error::Invalid);
        }
        if prior == Some((active, revision)) {
            return Ok(());
        }
        if !active {
            self.viewport = None;
            self.geometry_requested = false;
        }
        self.desired_presence = Some((active, revision));
        self.flush_presence(now)?;
        Ok(())
    }
    fn send(&mut self, command: tmux_control::Command) -> Result<(), Error> {
        let result = tmux_stream::Command::from_json(command.into_json())
            .map_err(Error::Transport)
            .and_then(|command| self.session.try_send(command).map_err(Error::Session));
        if result.is_err() {
            self.retire();
        }
        result
    }
    fn flush_presence(&mut self, now: u64) -> Result<Option<u64>, Error> {
        let Some((active, revision)) = self.desired_presence else {
            return Ok(None);
        };
        if !self.ready {
            return Ok(None);
        }
        let input = uuid::Uuid::new_v4().to_string();
        let geometry = uuid::Uuid::new_v4().to_string();
        let commands = match self.policy.presence(active, &input, &geometry, now) {
            Ok(commands) => commands,
            Err(tmux_control::Error::Busy) => return Ok(None),
            Err(error) => return Err(error.into()),
        };
        for command in commands {
            self.send(command)?;
        }
        self.desired_presence = None;
        self.last_presence = Some((active, revision));
        Ok(Some(revision))
    }
    /// This is enqueue success only. Input completions arrive in subsequent ordered updates.
    pub fn input(
        &mut self,
        pane: &str,
        lifetime: &Lifetime,
        input: Input,
        now: u64,
    ) -> Result<u32, Error> {
        if !self.actionable || pane != self.selected || !self.owns(Authority::Input) {
            return Err(tmux_control::Error::Authority.into());
        }
        let (sequence, command) = self.policy.input_submission(pane, lifetime, input, now)?;
        self.send(command)?;
        self.visibility.input_sent(pane, sequence, now);
        Ok(sequence)
    }
    /// The caller owns an exclusive scheduler barrier until every paste ACK settles.
    pub fn begin_paste(
        &mut self,
        pane: &str,
        lifetime: &Lifetime,
        text: &str,
        bracketed: bool,
        now: u64,
    ) -> Result<Option<u32>, Error> {
        if !self.actionable || pane != self.selected || !self.owns(Authority::Input) {
            return Err(tmux_control::Error::Authority.into());
        }
        let (sequence, command) = self
            .policy
            .begin_paste_submission(pane, lifetime, text, bracketed, now)?;
        self.send(command)?;
        Ok(Some(sequence))
    }
    /// Whether the paste under way has chunks not yet sent, or had them when
    /// the stream was retired. A focus loss or a retire drops them.
    pub fn paste_unsent(&self) -> bool {
        self.paste_cut || self.policy.paste_unsent()
    }
    pub fn next_paste(&mut self, now: u64) -> Result<Option<u32>, Error> {
        if !self.actionable || !self.owns(Authority::Input) {
            self.policy.cancel_paste();
            return Err(tmux_control::Error::Authority.into());
        }
        let Some((sequence, command)) = self.policy.next_paste_submission(now)? else {
            return Ok(None);
        };
        self.send(command)?;
        Ok(Some(sequence))
    }
    /// Geometry is requested only for an actual viewport change, never for focus alone.
    pub fn viewport(&mut self, cols: u16, rows: u16, now: u64) -> Result<(), Error> {
        if self.retired {
            return Err(Error::Retired);
        }
        if !(2..=4096).contains(&cols) || !(2..=4096).contains(&rows) {
            return Err(Error::Invalid);
        }
        let Some(window) = self.topology.layouts().values().find(|layout| {
            layout
                .panes
                .iter()
                .any(|pane| pane.pane.as_deref() == Some(&self.selected))
        }) else {
            return Ok(());
        };
        let Some(id) = window.semantic_window_id.clone() else {
            return Err(Error::Invalid);
        };
        self.asked_viewport = Some((cols, rows));
        if window.cols == usize::from(cols)
            && window.rows == usize::from(rows)
            && self.inflight_viewport.is_none()
        {
            self.viewport = None;
            return Ok(());
        }
        if self.inflight_viewport.as_ref() == Some(&(cols, rows, id.clone())) {
            self.viewport = None;
            return Ok(());
        }
        // #978: the size the dropped stream asked for was already sent, once
        // the daemon confirmed it resumed this state.
        if self.resume_confirmed
            && (self.held_viewport.as_ref())
                .is_some_and(|held| (held.cols, held.rows) == (cols, rows))
        {
            return Ok(());
        }
        self.held_viewport = None;
        if self
            .viewport
            .as_ref()
            .is_some_and(|(c, r, w, _)| *c == cols && *r == rows && *w == id)
        {
            return Ok(());
        }
        self.viewport = Some((cols, rows, id, now.saturating_add(2000)));
        self.flush_viewport(now)
    }
    fn flush_viewport(&mut self, now: u64) -> Result<(), Error> {
        let Some((cols, rows, window, deadline)) = self.viewport.clone() else {
            return Ok(());
        };
        if now >= deadline {
            self.viewport = None;
            self.geometry_requested = false;
            return Ok(());
        }
        if self.pending_selection.is_some()
            || self.inflight_viewport.is_some()
            || !self.owns(Authority::Input)
            || !self.policy.barrier_ready()
        {
            return Ok(());
        }
        if !self.owns(Authority::Geometry) {
            if !self.geometry_requested {
                let id = uuid::Uuid::new_v4().to_string();
                let command = match self.policy.request_authority(Authority::Geometry, &id, now) {
                    Ok(command) => command,
                    Err(tmux_control::Error::Busy) => return Ok(()),
                    Err(error) => return Err(error.into()),
                };
                self.send(command)?;
                self.geometry_requested = true;
            }
            return Ok(());
        }
        let command = self.policy.viewport(cols, rows, Some(&window), now)?;
        self.send(command)?;
        self.viewport = None;
        self.geometry_requested = false;
        self.inflight_viewport = Some((cols, rows, window));
        Ok(())
    }
    /// Ready when the session has something new for `poll`; wait on it
    /// instead of polling on a timer (it may also be ready with nothing new).
    pub fn updated(&self) -> &crossbeam_channel::Receiver<()> {
        self.session.updated()
    }

    pub fn poll(&mut self, now: u64) -> Result<Update, Error> {
        let result = self.poll_inner(now);
        if result.is_err() {
            self.retire();
        }
        result
    }
    fn poll_inner(&mut self, now: u64) -> Result<Update, Error> {
        if self.retired {
            return Err(Error::Retired);
        }
        let mut updates = self.session.drain()?;
        self.visibility.negotiated = std::mem::take(&mut updates.negotiated);
        let resumed = self.take_resumed(&mut updates.panes);
        if !resumed.is_empty() {
            self.confirm_resume();
        }
        if !self.reported {
            for (pane, bytes) in std::mem::take(&mut updates.received) {
                *self.received.entry(pane).or_default() += bytes;
            }
        }
        self.flush_cell_pixels(updates.cell_pixels, updates.precise_cell_pixels)?;
        let mut presentation_changed = !updates.panes.is_empty();
        match updates.status {
            Status::Connecting => {}
            Status::Ready(ready) if !self.ready => {
                self.policy.ready_with_input_bytes(
                    ready.connection_client_id.as_deref(),
                    ready.input_lifetime == Some(true),
                    ready.input_bytes == Some(true),
                )?;
                self.ready = true;
                self.in_place.enabled = ready.topology_in_place == Some(true);
                presentation_changed = true;
                if let Some(authority) = &ready.authority {
                    self.policy.accept_json(&serde_json::to_vec(
                        &json!({"type":"authority-snapshot","snapshot":authority}),
                    )?)?;
                }
            }
            Status::Ready(_) => {}
            Status::Failed(error) => return Err(Error::Stopped(error)),
            Status::Cancelled => return Err(Error::Retired),
        }
        let mut inputs = Vec::new();
        let mut controls = Vec::new();
        let mut intents = Vec::new();
        let mut viewports = Vec::new();
        for control in updates.controls {
            #[derive(Deserialize)]
            struct Kind<'a> {
                #[serde(rename = "type", borrow)]
                kind: &'a str,
            }
            let kind: Kind<'_> = serde_json::from_str(control.get())?;
            if matches!(
                kind.kind,
                "authority-snapshot"
                    | "authority-receipt"
                    | "input-ack"
                    | "viewport-ack"
                    | "semantic-intent-ack"
                    | "error"
            ) {
                let outcome = self.policy.accept_json(control.get().as_bytes())?;
                self.visibility.inputs_answered(&outcome.inputs, now);
                inputs.extend(outcome.inputs);
                intents.extend(outcome.intent);
                if outcome.viewport.is_some() {
                    self.inflight_viewport = None;
                }
                viewports.extend(outcome.viewport);
            } else if kind.kind == "topology" {
                inputs.extend(self.follow_topology(control.get(), now)?);
                presentation_changed = true;
            } else if self.topology.apply_control(&control)? {
                presentation_changed = true;
            } else {
                controls.push(control);
            }
        }
        for (pane, update) in &updates.panes {
            if update
                .snapshot
                .as_ref()
                .is_none_or(|s| !s.history.is_deferred())
            {
                self.materializing.remove(pane);
            }

            let lifetime = update.snapshot.as_ref().map(|_| Lifetime {
                generation: update.identity.generation.clone(),
                incarnation: update.identity.incarnation.clone(),
            });
            inputs.extend(self.policy.bind_lifetime(pane, lifetime)?);
            if let Some(committed) = self.session.committed(pane)? {
                self.current.insert(pane.clone(), committed);
            }
        }
        self.current
            .extend((resumed.into_iter()).filter_map(|(pane, committed)| Some((pane, committed?))));
        self.await_removal(&updates.unavailable, now)?;
        // While a pane change is followed, look again on each poll: what is
        // owed ends by the clock too.
        presentation_changed |= self.settle()? || self.changing();
        let expired = if self.ready {
            self.policy.expire(now)?
        } else {
            Default::default()
        };
        if !expired.viewports.is_empty() {
            self.inflight_viewport = None;
        }
        // An input request the daemon did not answer is sent again (bounded).
        let again = uuid::Uuid::new_v4().to_string();
        if let Some(command) = (self.policy)
            .retry_input(&expired.authorities, &again, now)
            .map_err(Error::Control)?
        {
            self.send(command)?;
        }
        // So is one the daemon took back or refused with no other owner.
        if self.ready {
            let again = uuid::Uuid::new_v4().to_string();
            let command = (self.policy).reclaim_input(&again, now);
            if let Some(command) = command.map_err(Error::Control)? {
                self.send(command)?;
            }
        }
        inputs.extend(expired.inputs);
        let selection = self.finish_selection(&intents, &expired.intents)?;
        // Before the window is presented: a window shown again is revealed
        // first, and held until its fresh state is in (`revealing`).
        self.follow_visibility(now)?;
        let revealed = self.reveal_settled(now);
        let presence_revision = self
            .flush_presence(now)?
            .or(self.last_presence.map(|(_, rev)| rev));
        if (presentation_changed
            || revealed
            || selection
                .as_ref()
                .is_some_and(|selection| selection.selected))
            && !self.settling(now)?
        {
            let presented = self
                .presentation
                .update(&self.topology, &self.current, true)?;
            // The window after a pane change may need a seed or a resize;
            // until then the window as it was stays up, without input. So
            // does the window being left while the one shown again still
            // has a hidden pane's old state (bounded).
            let up = self.cached_window.is_some();
            if up && self.revealing(now) {
                if let Some(held) = &mut self.cached_window {
                    held.coherent = false;
                }
            } else if !self.hold(presented.is_some(), up, now)? {
                self.cached_window = presented;
            } else if let Some(held) = &mut self.cached_window {
                held.coherent = false;
            }
        }
        let window = self.cached_window.as_ref().map(|window| PresentedWindow {
            paint: window.paint.clone(),
            coherent: window.coherent,
        });
        let faulted = updates.faulted.keys().cloned().collect();
        self.actionable = selected_live(
            [
                &updates.materializing,
                &updates.reseeding,
                &updates.unavailable,
                &faulted,
            ],
            &self.selected,
        ) && self.pending_selection.is_none()
            && !self.changing()
            && window.as_ref().is_some_and(|window| window.coherent);
        self.flush_viewport(now)?;
        Ok(Update {
            panes: updates.panes,
            window,
            inputs,
            controls,
            intents,
            viewports,
            geometry_timeouts: expired.viewports,
            intent_timeouts: expired.intents,
            presence_revision,
            selection,
            graphics: updates.graphics,
            graphics_placements: updates.graphics_placements,
            cell_pixels: updates.cell_pixels,
            precise_cell_pixels: updates.precise_cell_pixels,
            unavailable: updates.unavailable,
            faulted: updates.faulted,
        })
    }
}
/// Input goes only to a pane whose last commit is current: not one materializing
/// history, waiting for a reseed after a NACK, or closed by the daemon.
/// The sets are the session's materializing, reseeding, unavailable and faulted panes.
fn selected_live<const N: usize>(
    sets: [&std::collections::BTreeSet<String>; N],
    selected: &str,
) -> bool {
    sets.iter().all(|set| !set.contains(selected))
}
#[cfg(test)]
#[path = "tmux_controller_tests.rs"]
mod tests;

#[path = "tmux_controller_in_place.rs"]
mod in_place;

#[path = "tmux_controller_actions.rs"]
mod actions;
pub use actions::{ActionCompletion, ActionOutcome, ActionState, PaneAction};

#[path = "tmux_controller_owner.rs"]
mod owner;
pub use owner::{OwnerAuthorization, OwnerCompletion, OwnerEvent, OwnerOutcome, OwnerState};

#[path = "tmux_controller_divider.rs"]
mod divider;

#[path = "tmux_controller_visibility.rs"]
mod visibility;
pub use divider::{DividerState, SplitPhase, SplitPublication, SplitRead};
