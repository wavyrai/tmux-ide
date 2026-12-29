//! Per-connection native state and ordered publication.
use super::*;

/// An action's outcome in the status line (#763): the editor's answer, a
/// pane action that wasn't applied, an unconfirmed pane creation. It stays
/// until the user's next command, so a reader that keeps only the latest
/// state still sees it.
#[derive(Default)]
pub(super) struct Outcome {
    current: Option<&'static str>,
    /// The outcome last written to the status line. A newer outcome replaces
    /// it there, just as it replaces "Connected".
    shown: Option<&'static str>,
}
impl Outcome {
    pub(super) fn set(&mut self, outcome: Option<&'static str>) {
        self.current = outcome;
    }
    /// Whether `outcome` is the one waiting to be shown or still shown.
    pub(super) fn is(&self, outcome: &str) -> bool {
        self.current == Some(outcome)
    }

    /// Writes the outcome over the idle line or the outcome last shown (this
    /// one or an earlier one). A connection state (connecting, an inactive
    /// window, restoring history) comes first, and the outcome returns once
    /// it clears.
    pub(super) fn publish(&mut self, status: &mut String) {
        if let Some(outcome) = self.current
            && (status == "Connected" || self.shown.is_some_and(|shown| status == shown))
        {
            *status = outcome.into();
            self.shown = Some(outcome);
        }
    }
}

/// Whether `command` is the user's next command, which ends an outcome. The
/// app's own traffic is not: a fit, a missing image, the system's appearance,
/// window focus, observation, and the transport's own notices.
fn ends_outcome(command: &Command) -> bool {
    !matches!(
        command,
        Command::Input {
            input: crate::tmux_snapshot::keys::Input::Resize { .. },
            ..
        } | Command::KittyMissing { .. }
            | Command::Appearance { .. }
            | Command::Presence { .. }
            | Command::PaletteObserve { .. }
            | Command::AttentionObserve { .. }
            | Command::NativeEditorOpen { .. }
            | Command::NativeEditorCancel { .. }
            | Command::NativeSplitLayout { .. }
            | Command::NativeOwnerAction { .. }
            | Command::NativeTerminalInterrupted { .. }
            | Command::NativeTerminalReady { .. }
            | Command::NativeTerminalCatalog { .. }
            | Command::NativeTerminalRefresh { .. }
            | Command::NativeHistory { .. }
            | Command::NativePaneSelected { .. }
    )
}

/// Queues `command`, or refuses it (false) when that would grow the queue past
/// `max`. Queued text joins (see `merge_text`). A wheel step merges into the wheel step queued just before it when
/// only their lines differ: a trackpad sends one per frame, and each
/// dispatched step is a barrier that waits for its ACK (a round trip to a
/// remote daemon), so unmerged steps fall further behind the finger.
pub(super) fn push(
    pending: &mut std::collections::VecDeque<Command>,
    command: Command,
    max: usize,
) -> bool {
    if let Some(queued) = pending.back_mut()
        && (merge_wheel(queued, &command) || merge_text(queued, &command))
    {
        return true;
    }
    if pending.len() >= max {
        return false;
    }
    pending.push_back(command);
    true
}

/// [`push`] with the terminal loop's own limit.
#[cfg(test)]
pub(in crate::tmux_snapshot) fn admit(
    pending: &mut std::collections::VecDeque<Command>,
    command: Command,
) -> bool {
    push(pending, command, MAX_PENDING)
}

/// Text typed while earlier text waits in the queue joins it: one input,
/// one ACK, one echo. The first key of a burst is never held for this; it is
/// queued alone and goes on the next turn. Bounded like one input (1024
/// UTF-16 units, 4096 bytes).
/// Folds wheel ticks at the front of the queue into the wheel step waiting in
/// the input scheduler (see `InputOwner::merge_waiting_wheel`). Only the
/// front, for this request's pane, with no input target: nothing queued
/// before a tick is ever overtaken.
pub(super) fn merge_into_waiting(
    pending: &mut std::collections::VecDeque<Command>,
    active: Option<&mut Active>,
) {
    if let Some(active) = active {
        fold_into_waiting(pending, &mut active.input, active.request);
    }
}

fn fold_into_waiting(
    pending: &mut std::collections::VecDeque<Command>,
    input: &mut InputOwner,
    current: u64,
) {
    while let Some(Command::Input {
        input_target: None,
        request,
        id,
        input: tick,
    }) = pending.front()
        && *request == current
        && input.merge_waiting_wheel(id, tick)
    {
        pending.pop_front();
    }
}

fn merge_text(queued: &mut Command, next: &Command) -> bool {
    use crate::tmux_snapshot::keys::Input::Text;
    let (
        Command::Input {
            input_target,
            request,
            id,
            input: Text(text),
        },
        Command::Input {
            input_target: next_target,
            request: next_request,
            id: next_id,
            input: Text(next_text),
        },
    ) = (queued, next)
    else {
        return false;
    };
    if (&*input_target, *request, &*id) != (next_target, *next_request, next_id)
        || text.len() + next_text.len() > 4096
        || text.encode_utf16().count() + next_text.encode_utf16().count() > 1024
    {
        return false;
    }
    text.push_str(next_text);
    true
}

fn merge_wheel(queued: &mut Command, next: &Command) -> bool {
    use crate::tmux_snapshot::keys::Input::Wheel;
    let (
        Command::Input {
            input_target,
            request,
            id,
            input:
                Wheel {
                    lines,
                    row,
                    col,
                    shift,
                    alt,
                    control,
                },
        },
        Command::Input {
            input_target: next_target,
            request: next_request,
            id: next_id,
            input:
                Wheel {
                    lines: next_lines,
                    row: next_row,
                    col: next_col,
                    shift: next_shift,
                    alt: next_alt,
                    control: next_control,
                },
        },
    ) = (queued, next)
    else {
        return false;
    };
    if (
        &*input_target,
        *request,
        &*id,
        *row,
        *col,
        *shift,
        *alt,
        *control,
    ) != (
        next_target,
        *next_request,
        next_id,
        *next_row,
        *next_col,
        *next_shift,
        *next_alt,
        *next_control,
    ) || lines.signum() != next_lines.signum()
    {
        return false;
    }
    match lines.checked_add(*next_lines) {
        Some(sum) if sum.abs() <= 128 => {
            *lines = sum;
            true
        }
        _ => false,
    }
}

/// The transport's admission: takes the next command (the split gesture's
/// continuation at `split` first) and lets it end the last outcome.
pub(super) fn admit_next(
    pending: &mut std::collections::VecDeque<Command>,
    split: Option<usize>,
    active: Option<&mut Active>,
) -> Option<Command> {
    let command = split
        .and_then(|index| pending.remove(index))
        .or_else(|| pending.pop_front())?;
    if let Some(active) = active
        && ends_outcome(&command)
    {
        active.action_status.set(None);
    }
    Some(command)
}

/// How long a pane choice waits for the one before it. A choice itself is given
/// up only after 12 s (`tmux_control/intent.rs`); a stream that does not answer
/// must not keep the user from leaving by choosing another pane.
const CHOICE_WAIT_MS: u64 = 2_000;

/// The pane choice held back while the one before it is on its way.
#[derive(Default)]
pub(super) struct ChoiceWait {
    since: Option<u64>,
}
impl ChoiceWait {
    /// Whether `next` waits. Past the limit it goes on, and replaces the stream.
    pub(super) fn holds(
        &mut self,
        next: Option<&Command>,
        active: Option<&Active>,
        now: u64,
    ) -> bool {
        let waits = matches!(next, Some(Command::Pane { id, .. })
            if active.is_some_and(|a| a.controller.selectable_later(id)));
        self.since = waits.then(|| self.since.unwrap_or(now));
        self.since
            .is_some_and(|since| now < since.saturating_add(CHOICE_WAIT_MS))
    }
}

/// One stderr line per stream: how long from its start until the window took
/// input, and the delivery bytes each pane received until then (card 0 of the
/// reconnect plan). Pane ids are tmux's own `%N`; nothing else is logged.
pub(super) fn input_report_line(report: &herdr_client::tmux_controller::InputReport) -> String {
    let total: u64 = report.received.values().sum();
    let panes: Vec<String> = report
        .received
        .iter()
        .map(|(pane, bytes)| format!("{pane}={bytes}"))
        .collect();
    format!(
        "tmux-preview: stream input ready after {} ms, {total} bytes over {} panes [{}]",
        report.elapsed.as_millis(),
        report.received.len(),
        panes.join(" ")
    )
}
impl Active {
    /// The terminal loop's wait when it has nothing to do. A frame wakes it at
    /// once; the 5 ms bound still serves commands from the window and the
    /// loop's own timers. Polling alone found each frame 2.5 ms late on
    /// average, 5 ms at most (conn-app-o, 17 Nov: 5.1-5.3 ms p50 from commit to
    /// the loop seeing it, under three busy neighbour panes over SSH).
    pub(super) fn idle(active: Option<&Self>) {
        let bound = Duration::from_millis(5);
        match active {
            Some(active) => {
                let _ = active.controller.updated().recv_timeout(bound);
            }
            None => std::thread::sleep(bound),
        }
    }

    pub(super) fn owner_completed(&mut self, completion: browser_native_owner::Completion) {
        self.action_status.set(match completion.outcome {
            herdr_client::tmux_controller::OwnerOutcome::Applied => None,
            herdr_client::tmux_controller::OwnerOutcome::TimedOut => {
                Some("Pane creation outcome unknown — refreshing")
            }
            _ => Some("Pane creation was not confirmed"),
        });
        self.reissue |= completion.reissue;
        self.preferred_pane = completion.target_pane;
    }
    pub(super) fn action(
        &mut self,
        pane: &str,
        token: &str,
        action: crate::tmux_snapshot::pane_actions::Action,
        now: u64,
    ) -> Result<(), NativeError> {
        use crate::tmux_snapshot::pane_actions::{Action, Harness};
        let owner_action = match action {
            Action::NewWindow => browser_native_owner::Action::NewWindow,
            Action::NewAgent { name, harness } => browser_native_owner::Action::NewAgent {
                name,
                harness: match harness {
                    Harness::Claude => browser_native_owner::Harness::Claude,
                    Harness::Codex => browser_native_owner::Harness::Codex,
                },
            },
            other => {
                self.actions.submit(
                    &mut self.controller,
                    &self.presentation,
                    browser_native_actions::ActionTarget {
                        pane,
                        token,
                        operation: &uuid::Uuid::new_v4().to_string(),
                    },
                    other,
                    now,
                )?;
                self.presentation.consume_action()?;
                return Ok(());
            }
        };
        self.owner.submit(
            &self.controller,
            &self.presentation,
            pane,
            Some(token),
            owner_action,
            now,
        )?;
        self.presentation.consume_action()?;
        Ok(())
    }
    pub(super) fn input(
        &mut self,
        pane: &str,
        token: Option<&str>,
        input: crate::tmux_snapshot::keys::Input,
        now: u64,
    ) -> Result<(), NativeError> {
        self.input.input(
            &mut self.controller,
            &mut self.presentation,
            browser_native_input::InputRequest {
                epoch: self.input_epoch,
                pane,
                token,
                input,
            },
            now,
        )?;
        Ok(())
    }
    pub(super) fn select(&mut self, pane: &str, request: u64, now: u64) -> Result<(), NativeError> {
        if request <= self.request {
            return Ok(());
        }
        self.input.select(
            &mut self.controller,
            &mut self.presentation,
            browser_native_input::SelectionRequest {
                epoch: self.input_epoch,
                pane,
                operation: uuid::Uuid::new_v4().to_string(),
                request,
            },
            now,
        )?;
        Ok(())
    }
    pub(super) fn poll(
        &mut self,
        state: &mut State,
        foreground: bool,
        now: u64,
    ) -> Result<bool, NativeError> {
        if self.stream_interrupted {
            if let Some(done) = self.owner.poll_interrupted(now) {
                self.owner_completed(done);
                return Ok(true);
            }
            return Ok(false);
        }
        let prior_actions = state.pane_actions.clone();
        let prior_status = state.status.clone();
        let update = self.controller.poll(now)?;
        if let Some(report) = self.controller.input_report() {
            eprintln!("{}", input_report_line(&report));
        }
        state.unavailable_panes = update.unavailable.iter().cloned().collect();
        state.faulted_panes = (update.faulted.iter())
            .map(|(pane, fault)| {
                (
                    pane.clone(),
                    crate::tmux_snapshot::pane_chrome::fault_note(fault),
                )
            })
            .collect();
        let prior_split = state.split_layout.clone();
        let prior_gesture = state.split_gesture.clone();
        if let Some(event) = self.owner.poll(&mut self.controller, now)? {
            match event {
                browser_native_owner::Event::Request(request) => {
                    self.owner_notice = Some(Command::NativeOwnerAction { request })
                }
                browser_native_owner::Event::Completed(completion) => {
                    self.owner_completed(completion)
                }
            }
        }
        if let Some(completion) = self.actions.poll(&mut self.controller, &update, now)? {
            self.reissue |= completion.reissue;
            if completion.outcome != herdr_client::tmux_controller::ActionOutcome::Applied {
                self.action_status.set(Some("Pane action was not applied"));
            }
            if completion.split {
                // tmux splits without moving focus (`split-window -d`): the
                // re-issued stream opens on the new pane, and keys held since
                // the click may go only there (#361).
                if let Some(created) = &completion.created {
                    self.preferred_pane = Some(created.clone());
                }
                state.pane_split = Some(PaneSplit {
                    nonce: uuid::Uuid::new_v4(),
                    created: completion.created,
                });
            }
        }
        let mut selection_rejected = false;
        if let Some(notice) =
            self.input
                .complete(&mut self.controller, &mut self.presentation, &update, now)?
            && notice.request > self.request
        {
            let from_request = self.request;
            self.owner.update_request(notice.request)?;
            self.request = notice.request;
            if notice.selected {
                self.input_epoch = notice.request;
            }
            self.divider.rebind_request()?;
            let pane = self.controller.selected().to_owned();
            if notice.selected && notice.pane != pane {
                return Err(Error::Invalid("native selection acknowledgement mismatch").into());
            }
            state.request = notice.request;
            state.selected_pane = Some(pane.clone());
            selection_rejected = !notice.selected;
            state.input_target_rejected = selection_rejected;
            self.selection_notice = Some(Command::NativePaneSelected {
                id: self.id.clone(),
                from_request,
                request: notice.request,
                pane,
            });
        }
        if !self.catalog_only {
            self.divider.poll(&mut self.controller, &update, now)?;
            if let Some(read) = self.divider.take_read() {
                self.split_notice = Some(Command::NativeSplitLayout {
                    version: 1,
                    id: self.id.clone(),
                    request: self.request,
                    sequence: read.sequence,
                    window: read.window,
                });
            }
        }
        let graphics_changed = self
            .graphics
            .accept(update.graphics, update.graphics_placements)?;
        if state.request != self.request || state.selected_session.as_deref() != Some(&self.session)
        {
            return Ok(false);
        }
        let metadata_key = (
            self.request,
            update.presence_revision.unwrap_or(state.presence_revision),
            self.controller.selected().to_owned(),
        );
        let topology = self.controller.topology();
        if let Some(epoch) = topology.epoch()
            && !topology.awaiting_authority()
            && self.topology_sent.changed(
                metadata_key.0,
                metadata_key.1,
                &metadata_key.2,
                epoch,
                topology.layouts(),
            )
        {
            self.topology_notice = Some(Command::NativeTerminalCatalog {
                version: 1,
                id: self.id.clone(),
                request: self.request,
                pane: self.controller.selected().into(),
                live_session_id: self.session.clone(),
                generation: self.generation.clone(),
                presence_revision: metadata_key.1,
                layouts: topology.layouts().values().cloned().collect(),
                issued: self.controller.panes_in_place(),
            });
        }
        if self.catalog_only {
            return Ok(false);
        }
        let history_changed = self.presentation.tick_history(now);
        let prior = state.frame.clone();
        let ready = state.input_ready;
        let presence = state.presence_revision;
        #[cfg(target_os = "macos")]
        let surfaces_changed;
        #[cfg(not(target_os = "macos"))]
        let surfaces_changed = false;
        if let Some(window) = update.window {
            self.history
                .before_pane(&window.paint.selected_pane, &self.presentation);
            let mut applied = self.presentation.apply(
                state,
                &window,
                self.controller.input_ready(),
                foreground,
                update.presence_revision.unwrap_or(presence),
                now,
            )?;
            if self.history.after_pane(&mut self.presentation, now) {
                applied |= self.presentation.apply(
                    state,
                    &window,
                    self.controller.input_ready(),
                    foreground,
                    update.presence_revision.unwrap_or(presence),
                    now,
                )?;
            }
            publish_pane_actions(
                state,
                &window.paint.selected_pane,
                window.paint.zoomed,
                self.presentation.action_revision(),
                self.actions.busy() || self.owner.busy() || self.divider.busy(),
            );
            if applied || graphics_changed {
                state.graphics = self
                    .graphics
                    .placements(&window, self.presentation.history_offset())?;
                state.images_lost = self.graphics.images_lost(&window);
            }
            #[cfg(target_os = "macos")]
            {
                surfaces_changed =
                    self.surfaces
                        .apply(state, &window, self.presentation.history_offset())?;
            }
        } else {
            #[cfg(target_os = "macos")]
            {
                surfaces_changed = self.surfaces.clear(state);
            }
            self.presentation.invalidate_overlay();
            revoke(&mut None, state);
        }
        if let Some(value) = self.editor.poll(
            &self.controller,
            &self.presentation,
            self.request,
            update.presence_revision.unwrap_or(state.presence_revision),
            now,
        ) {
            self.editor_notice = Some(Command::NativeEditorCancel { value });
        } else if let Some(status) = self.editor.finish_response() {
            self.action_status.set(Some(status));
        }
        if selection_rejected {
            state.input_target_rejected = true;
        }
        // Attachment acceptance concerns coherent live authority. Restored
        // scrollback intentionally disables UI typing, but must not prevent
        // session navigation/history from acknowledging the live attachment.
        // An inactive window never gets input authority, so there a live frame
        // alone says the stream is back (it ends a reconnect, not a visit).
        let input_ready = self.controller.input_ready();
        let others_before = state.open_elsewhere;
        state.open_elsewhere =
            crate::tmux_snapshot::session_let_go::others(self.controller.clients());
        let reveal_before = state.reveal_hold;
        state.reveal_hold = self.controller.reveal_hold();
        let probe_before = state.link_probe;
        state.link_probe = self.controller.link_probing();
        let attachment_ready =
            (input_ready || !foreground) && state.frame.is_some() && !state.retained_preview;
        if attachment_ready && self.metadata_sent.as_ref() != Some(&metadata_key) {
            self.metadata_notice = Some(Command::NativeTerminalReady {
                version: 1,
                id: self.id.clone(),
                request: self.request,
                pane: self.controller.selected().into(),
                live_session_id: self.session.clone(),
                generation: self.generation.clone(),
                presence_revision: metadata_key.1,
                input_ready,
                coherent: true,
            });
            self.metadata_sent = Some(metadata_key);
        }
        state.diagnostics = if state.input_ready && !state.retained_preview {
            state.native_diagnostics.as_ref().and_then(|d| {
                d.versions(
                    &self.id,
                    self.request,
                    self.controller.selected(),
                    &self.generation,
                    state.presence_revision,
                )
            })
        } else {
            None
        };
        if state.input_ready {
            self.divider.publish(state);
        }
        self.action_status.publish(&mut state.status);
        if self.presentation.needs_materialization() {
            let pane = self.controller.selected().to_owned();
            self.controller.materialize_history(&pane)?;
        }
        if self.presentation.history_wanted() {
            let pane = self.controller.selected().to_owned();
            self.controller.request_history(&pane, Instant::now())?;
        }
        self.history_notice = self.history.request(
            &mut self.presentation,
            &self.id,
            self.request,
            &self.session,
            now,
        )?;
        Ok(prior_split != state.split_layout
            || prior_gesture != state.split_gesture
            || prior_actions != state.pane_actions
            || prior_status != state.status
            || history_changed
            || graphics_changed
            || surfaces_changed
            || ready != state.input_ready
            || others_before != state.open_elsewhere
            || reveal_before != state.reveal_hold
            || probe_before != state.link_probe
            || presence != state.presence_revision
            || match (prior.as_ref(), state.frame.as_ref()) {
                (Some(a), Some(b)) => !a.same(b),
                (None, None) => false,
                _ => true,
            })
    }
}
impl Drop for Active {
    fn drop(&mut self) {
        self.history.save(&self.presentation);
    }
}

fn publish_pane_actions(
    state: &mut State,
    selected: &str,
    zoomed: bool,
    action_revision: u64,
    busy: bool,
) {
    state.pane_actions = if busy {
        None
    } else {
        state
            .input_targets
            .iter()
            .find(|t| t.id == selected)
            .map(|t| PaneActions {
                id: t.id.clone(),
                token: crate::tmux_snapshot::browser_direct::action_token(
                    &t.token,
                    state.presence_revision,
                    action_revision,
                ),
                zoomed,
            })
    };
}
#[cfg(test)]
#[path = "browser_native_active_tests.rs"]
mod idle_tests;
#[cfg(test)]
#[path = "browser_native_swap_tests.rs"]
mod swap_tests;
