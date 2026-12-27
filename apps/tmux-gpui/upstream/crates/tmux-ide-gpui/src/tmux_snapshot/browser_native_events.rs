//! The terminal loop: one run, until its catalog or its window goes away.
use super::*;
use crate::tmux_snapshot::keys::Input;

/// One run of the terminal loop, until its catalog or its window goes away.
pub(super) fn run_events<F: FnMut(Command) -> Result<(), Error>>(
    run: Run<'_>,
    mut output: F,
) -> Ended {
    let Run {
        kitty,
        events: rx,
        commands: receiver,
        mailbox: incoming,
        hold_frames,
        seen,
    } = run;
    let mut hold = hold::Hold::new(hold_frames);
    {
        let mut active: Option<Active> = None;
        // #978: the one stream Home parked, until Back or its time is up.
        let mut parked: Option<park::Parked> = None;
        let history_cache: Cache = Default::default();
        let mut state = State::default();
        let mut stopped: Option<diagnostics::Stop> = None;
        let mut previews = super::super::super::browser_native_preview::Cache::default();
        let mut transition = transition::Transition::default();
        // #1022: the size the window last asked for, for the next window.
        let mut fit: Option<Input> = None;
        let mut releases = loss::Releases::default();
        let mut browser_read_at = 0;
        let mut presence = seen.presence;
        let mut pending = std::collections::VecDeque::new();
        let start = Instant::now();
        let ended = 'worker: loop {
            let now = u64::try_from(start.elapsed().as_millis()).unwrap_or(u64::MAX);
            let mut changed = false;
            loop {
                let event = match rx.try_recv() {
                    Ok(event) => event,
                    Err(mpsc::TryRecvError::Empty) => break,
                    Err(mpsc::TryRecvError::Disconnected) => break 'worker CLOSED,
                };
                match event {
                    Incoming::Closed => break 'worker CLOSED,
                    Incoming::NativeOwner(response) => {
                        if let Some(current) = active
                            .as_mut()
                            .filter(|a| a.id == response.id && a.request == response.request)
                        {
                            match current.owner.response_native(*response) {
                                Ok(Some(done)) => current.owner_completed(done),
                                Ok(None) => {}
                                Err(_) => {
                                    revoke_connection(&mut active, &mut state, &mut output);
                                    changed = true;
                                }
                            }
                        }
                    }
                    Incoming::Owner { id, request, bytes } => {
                        if let Some(current) = active
                            .as_mut()
                            .filter(|a| a.id == id && a.request == request)
                        {
                            match current.owner.response(&bytes) {
                                Ok(Some(done)) => current.owner_completed(done),
                                Ok(None) => {}
                                Err(_) => {
                                    revoke_connection(&mut active, &mut state, &mut output);
                                    changed = true;
                                }
                            }
                        }
                    }
                    Incoming::Editor(response) => {
                        if let Some(current) = active
                            .as_mut()
                            .filter(|a| a.id == response.id && a.request == response.request)
                        {
                            changed |= current.editor.receive(response);
                        }
                    }
                    Incoming::Split(response) => {
                        if let Some(current) = active
                            .as_mut()
                            .filter(|a| a.id == response.id && a.request == response.request)
                        {
                            if let Some(resource) = response.resource {
                                if current
                                    .divider
                                    .accept_resource(
                                        &mut current.controller,
                                        response.sequence,
                                        resource,
                                    )
                                    .is_err()
                                {
                                    revoke_connection(&mut active, &mut state, &mut output);
                                }
                            } else {
                                current.divider.read_failed(response.sequence);
                            }
                            changed = true;
                        }
                    }
                    Incoming::History(response) => {
                        if let Some(current) = active
                            .as_mut()
                            .filter(|a| a.id == response.id && a.request == response.request)
                        {
                            match current
                                .history
                                .response(&mut current.presentation, response, now)
                            {
                                Ok(dirty) => changed |= dirty,
                                Err(_) => {
                                    revoke_connection(&mut active, &mut state, &mut output);
                                    changed = true;
                                }
                            }
                        }
                    }
                    Incoming::Catalog(next) => {
                        if next.request < state.request
                            || active.as_ref().is_some_and(|a| next.request < a.request)
                        {
                            continue;
                        }
                        if active.as_ref().is_some_and(|a| next.request > a.request) {
                            revoke_connection(&mut active, &mut state, &mut output);
                        }
                        if let Some(current) = active.as_mut() {
                            current.presentation.invalidate_overlay();
                        }
                        transition::adopt(&mut state, *next);
                        diagnostics::Stop::apply(&mut stopped, &mut state);
                        changed = true;
                    }
                    Incoming::Handoff(Event::Close { id, request, .. }) => {
                        if active
                            .as_ref()
                            .is_some_and(|a| a.id == id && a.request == request)
                        {
                            revoke_connection(&mut active, &mut state, &mut output);
                            changed = true;
                        }
                        park::close(&mut parked, &id, request);
                    }
                    Incoming::Handoff(Event::Park { id, request }) => {
                        if active
                            .as_ref()
                            .is_some_and(|a| a.id == id && a.request == request)
                            && !park::park(&mut active, &mut parked, &mut state, &mut output, now)
                        {
                            revoke_connection(&mut active, &mut state, &mut output);
                        }
                        changed = true;
                    }
                    Incoming::Handoff(Event::Resume {
                        id,
                        request,
                        live_session_id,
                        generation,
                        pane,
                    }) => {
                        if request < state.request {
                            break 'worker STALE;
                        }
                        if active.is_some() {
                            revoke_connection(&mut active, &mut state, &mut output);
                        }
                        stopped = None;
                        match park::resume(&mut parked, &id, request, presence, now) {
                            Some(route) => active = Some(route),
                            None => {
                                let gone = park::gone(
                                    id,
                                    request,
                                    live_session_id,
                                    generation,
                                    pane,
                                    presence.1,
                                );
                                if output(gone).is_err() {
                                    break 'worker REFUSED;
                                }
                            }
                        }
                        changed = true;
                    }
                    Incoming::Handoff(Event::Open {
                        id,
                        request,
                        live_session_id: session,
                        capability,
                        ..
                    }) => {
                        if request < state.request {
                            break 'worker STALE;
                        }
                        // The catalog owns routes: one its close missed is retired here.
                        if active.is_some() {
                            revoke_connection(&mut active, &mut state, &mut output);
                        }
                        // Another open: the parked stream is not coming back.
                        park::retire(&mut parked);
                        stopped = None;
                        let issued = open::Issued {
                            id,
                            request,
                            session,
                            capability: *capability,
                        };
                        match open::open(issued, &kitty, &history_cache, presence, now) {
                            Ok(route) => active = Some(route),
                            Err(lost) => {
                                if output(*lost).is_err() {
                                    break 'worker REFUSED;
                                }
                            }
                        }
                        changed = true;
                    }
                }
            }
            // Observe blur before consuming ACKs: queued text must never be dispatched
            // by an ACK while the foreground revocation is waiting in the command pipe.
            loop {
                match receiver.try_recv() {
                    Ok(Command::Presence {
                        active: foreground,
                        revision,
                    }) => {
                        presence = (foreground, revision);
                        if !foreground {
                            loss::blur(&mut pending, active.as_mut(), &mut hold);
                            if let Some(current) = active.as_mut() {
                                if let Some(value) = current.editor.cancel()
                                    && output(Command::NativeEditorCancel { value }).is_err()
                                {
                                    break 'worker REFUSED;
                                }
                                current.input.focus_loss();
                                current.actions.focus_loss();
                                current.divider.focus_loss();
                                current.owner.cancel_waiting();
                            }
                        }
                        if let Some(current) = active.as_mut() {
                            loss::presence(current, foreground, revision, now);
                        }
                        if output(Command::Presence {
                            active: foreground,
                            revision,
                        })
                        .is_err()
                        {
                            break 'worker REFUSED;
                        }
                        changed = true;
                    }
                    Ok(command) => {
                        // Presence is drained ahead of dispatch. Refuse background
                        // input at admission so a later refocus in this same batch
                        // cannot revive stale text or geometry.
                        if !presence.0 && matches!(command, Command::Input { .. }) {
                            loss::refused(&command, active.as_ref(), &mut hold);
                            continue;
                        }
                        if !active::push(&mut pending, command, MAX_PENDING) {
                            // Refuse the newest command and say so; the connection stays.
                            state.status = PENDING_REFUSED.into();
                            changed = true;
                        }
                    }
                    Err(mpsc::TryRecvError::Disconnected) => break 'worker WINDOW,
                    Err(mpsc::TryRecvError::Empty) => break,
                }
            }
            park::poll(&mut parked, now);
            if let Some(current) = active.as_mut().filter(|a| !a.reissue) {
                let polled = loss::poll(current, &mut hold, &mut state, presence.0, now);
                match releases.stalled(polled, current, presence.0, now) {
                    Ok(dirty) => changed |= dirty,
                    Err(error) => {
                        eprintln!(
                            "tmux-preview: terminal poll interrupted: {}",
                            diagnostics::detail(&error)
                        );
                        // A submitted close/split can retire its stream before the receipt.
                        // Reconcile inventory once; never replay the mutation or queued input.
                        // So is a pane split in from another client (re-lease with its panes).
                        let structural = current.actions.interrupted().is_some_and(|c| c.reissue)
                            || releases.admit(&error, current.request, now);
                        // Reconnecting cannot help a daemon that lacks a required capability.
                        let stop = diagnostics::Stop::new(
                            &error,
                            current.request,
                            current.daemon_version.as_deref(),
                        );
                        if stop.is_some() {
                            revoke_connection(&mut active, &mut state, &mut output);
                        } else if current.owner.waiting_receipt() && current.owner_notice.is_none()
                        {
                            // The authorized HTTP operation may retire the stream
                            // before replying. Preserve correlation, not terminal IO.
                            current.stream_interrupted = true;
                            current.controller.retire();
                            loss::retired(current, &mut pending, &mut hold);
                            revoke(&mut None, &mut state);
                        } else if structural {
                            current.reissue = true;
                            loss::retired(current, &mut pending, &mut hold);
                            revoke(&mut None, &mut state);
                        } else {
                            // Keep the last frame on screen, read-only, while the
                            // catalog re-issues the stream (card #702).
                            let notice = loss::stream_lost(
                                current,
                                &mut pending,
                                &mut hold,
                                &state,
                                presence.1,
                                &error,
                            );
                            revoke_connection(&mut active, &mut state, &mut output);
                            if output(notice).is_err() {
                                break 'worker REFUSED;
                            }
                        }
                        state.status = stop.as_ref().map_or_else(
                            || "Terminal connection interrupted — recovering".into(),
                            |stop| stop.status.clone(),
                        );
                        stopped = stop;
                        // A held frame refuses input on its own and needs no
                        // reselection once the stream is back.
                        state.input_target_rejected = !hold.active();
                        changed = true;
                    }
                }
            }
            if let Some(command) = active.as_mut().and_then(|a| a.editor_notice.take())
                && output(command).is_err()
            {
                break 'worker REFUSED;
            }
            if let Some(command) = active.as_mut().and_then(|a| a.selection_notice.take()) {
                if output(command).is_err() {
                    break 'worker REFUSED;
                }
                changed = true;
            }
            if let Some(command) = active.as_mut().and_then(|a| a.split_notice.take())
                && output(command).is_err()
            {
                break 'worker REFUSED;
            }
            if let Some(command) = active.as_mut().and_then(|a| a.owner_notice.take())
                && output(command).is_err()
            {
                break 'worker REFUSED;
            }
            if let Some(command) = active.as_mut().and_then(|a| a.topology_notice.take())
                && output(command).is_err()
            {
                break 'worker REFUSED;
            }
            if let Some(command) = active.as_mut().and_then(|a| a.metadata_notice.take())
                && output(command).is_err()
            {
                break 'worker REFUSED;
            }
            if let Some(command) = active.as_mut().and_then(|a| a.history_notice.take())
                && output(command).is_err()
            {
                break 'worker REFUSED;
            }
            // The legacy broker admits refresh only in the foreground: wait for focus so
            // the request is not lost. The native catalog recovers an inactive window too.
            if (presence.0 || hold.enabled()) && active.as_ref().is_some_and(|a| a.reissue) {
                if let Some(current) = active.as_ref() {
                    transition.begin(&state, current.request, None, now);
                    let command = Command::NativeTerminalRefresh {
                        id: current.id.clone(),
                        request: current.request,
                        preferred_pane: current.preferred_pane.clone(),
                    };
                    if output(command).is_err() {
                        break 'worker REFUSED;
                    }
                }
                revoke_connection(&mut active, &mut state, &mut output);
                state.status = "Opening terminal".into();
                changed = true;
            }
            // Leave queued commands bounded while one scheduler admission waits for an ACK.
            let action_waiting = pending.front().is_some_and(|c| {
                matches!(
                    c,
                    Command::OpenEditor { .. }
                        | Command::PaneAction { .. }
                        | Command::ResizePane { .. }
                        | Command::SplitGesture { .. }
                )
            });
            let navigation_waiting = pending.front().is_some_and(navigates);
            let draining_history = active.as_mut().is_some_and(|a| {
                a.history
                    .drain(&mut a.presentation, now, navigation_waiting)
            });
            // A drag release/cancel closes the barrier even if newer input or a fit
            // is queued behind its Begin. Those terminal commands keep their FIFO order.
            let continuing_split = active.as_ref().is_some_and(|a| a.divider.busy());
            let split_command = continuing_split
                .then(|| {
                    pending.iter().position(|c| match c {
                        Command::SplitGesture {
                            request,
                            gesture,
                            update,
                        } => active.as_ref().is_some_and(|a| {
                            a.request == *request && a.divider.continuation(gesture, update)
                        }),
                        _ => false,
                    })
                })
                .flatten();
            active::merge_into_waiting(&mut pending, active.as_mut());
            let can_admit = !(navigation_waiting && draining_history)
                && active.as_ref().is_none_or(|a| {
                    !a.reissue
                        && !a.owner.busy()
                        && (!a.divider.busy() || split_command.is_some())
                        && !a.actions.busy()
                        && !(presence.0
                            && matches!(pending.front(), Some(Command::Input { .. }))
                            && !a.controller.input_ready())
                        && !a.input.waiting()
                        && (!action_waiting || !a.input.busy())
                });
            // A pane chosen while the choice before it is on its way goes after it.
            let choice_waits = matches!(pending.front(), Some(Command::Pane { id, .. })
                if active.as_ref().is_some_and(|a| a.controller.selectable_later(id)));
            let mut admitted = false;
            if can_admit
                && !choice_waits
                && let Some(command) =
                    active::admit_next(&mut pending, split_command, active.as_mut())
            {
                admitted = true;
                if matches!(
                    &command,
                    Command::PaneAction {
                        action: super::super::super::pane_actions::Action::NewWindow,
                        ..
                    }
                ) {
                    transition.begin(&state, state.request, None, now);
                }
                if navigates(&command)
                    && let Some(value) = active.as_mut().and_then(|a| a.editor.cancel())
                    && output(Command::NativeEditorCancel { value }).is_err()
                {
                    break 'worker REFUSED;
                }
                let failed_input = loss::key(&command, active.as_ref(), &mut hold, &mut changed);
                let result = match command {
                    Command::OpenEditor { request, id, token } => {
                        if let Some(current) = active
                            .as_mut()
                            .filter(|a| a.request == request && !a.catalog_only)
                            && let Some(value) = current.editor.submit(
                                &current.controller,
                                &current.presentation,
                                ReadContext {
                                    id: &current.id,
                                    request,
                                    pane: &id,
                                    token: &token,
                                    presence: presence.1,
                                },
                                now,
                            )
                        {
                            if output(Command::NativeEditorOpen { value }).is_err() {
                                break 'worker REFUSED;
                            }
                            current
                                .action_status
                                .set(Some("Opening selected pane folder in VS Code"));
                        }
                        Ok(())
                    }
                    Command::Input {
                        request,
                        id,
                        input_target,
                        input,
                    } => active
                        .as_mut()
                        .filter(|a| a.request == request)
                        .map_or(Ok(()), |a| {
                            if let Input::Resize { cols, rows, .. } = input {
                                transition.fitted(cols, rows);
                                fit = input.resize();
                            }
                            a.input(&id, input_target.as_deref(), input, now)
                        }),
                    Command::Pane { request, id }
                        if active.as_ref().is_some_and(|a| {
                            !a.catalog_only && a.controller.selectable(&id).is_some()
                        }) =>
                    {
                        if let Some(current) = active.as_mut() {
                            current.select(&id, request, now)
                        } else {
                            Ok(())
                        }
                    }
                    Command::PaneAction {
                        request,
                        id,
                        token,
                        action,
                    } => active
                        .as_mut()
                        .filter(|a| a.request == request)
                        .map_or(Ok(()), |a| a.action(&id, &token, action, now)),
                    Command::SplitGesture {
                        request,
                        gesture,
                        update,
                    } => active
                        .as_mut()
                        .filter(|a| a.request == request)
                        .map_or(Ok(()), |a| {
                            a.divider
                                .command(&mut a.controller, &gesture, update, now)
                                .map(|_| ())
                                .map_err(NativeError::from)
                        }),
                    Command::ResizePane {
                        request,
                        id,
                        token,
                        axis,
                        cells,
                    } => active
                        .as_mut()
                        .filter(|a| a.request == request)
                        .map_or(Ok(()), |a| {
                            a.actions
                                .resize(
                                    &mut a.controller,
                                    &a.presentation,
                                    browser_native_actions::ActionTarget {
                                        pane: &id,
                                        token: &token,
                                        operation: &uuid::Uuid::new_v4().to_string(),
                                    },
                                    axis,
                                    cells,
                                    now,
                                )
                                .map_err(NativeError::from)
                        }),
                    Command::KittyMissing { digests } => active.as_mut().map_or(Ok(()), |a| {
                        a.controller
                            .graphics_missing(digests)
                            .map_err(NativeError::from)
                    }),
                    Command::Presence {
                        active: foreground,
                        revision,
                    } => {
                        presence = (foreground, revision);
                        let result = active.as_mut().map_or(Ok(()), |a| {
                            if a.stream_interrupted {
                                return Ok(());
                            }
                            a.controller
                                .presence(foreground, revision, now)
                                .map_err(NativeError::from)
                        });
                        if output(Command::Presence {
                            active: foreground,
                            revision,
                        })
                        .is_err()
                        {
                            break 'worker REFUSED;
                        }
                        result
                    }
                    other => {
                        if navigates(&other) {
                            hold.clear();
                            if let Command::Pane { request, id } = &other {
                                transition.begin(&state, *request, Some(id), now);
                            } else {
                                transition.clear();
                            }
                            // #978: Home parks a 126 stream instead.
                            if !(matches!(other, Command::Home { .. })
                                && park::park(
                                    &mut active,
                                    &mut parked,
                                    &mut state,
                                    &mut output,
                                    now,
                                ))
                            {
                                revoke_connection(&mut active, &mut state, &mut output);
                            }
                            changed = true;
                        }
                        if output(other).is_err() {
                            break 'worker REFUSED;
                        }
                        Ok(())
                    }
                };
                let fatal = loss::fatal(&result, active.as_ref());
                if fatal {
                    // A key that cannot be sent means the stream is unusable. Recover
                    // it like a lost stream: keep the frame, report the keys, and ask
                    // the catalog to re-issue the route (card #702).
                    let notice = loss::command_failed(
                        active.as_ref(),
                        failed_input,
                        &mut pending,
                        &mut hold,
                        &state,
                        presence.1,
                    );
                    revoke_connection(&mut active, &mut state, &mut output);
                    if let Some(notice) = notice
                        && output(notice).is_err()
                    {
                        break 'worker REFUSED;
                    }
                    state.status = "Terminal connection interrupted — recovering".into();
                    state.input_target_rejected = !hold.active();
                    changed = true;
                }
            }
            if presence.0 && now >= browser_read_at {
                for pane in state
                    .panes
                    .iter()
                    .filter(|p| p.browser_icon.is_some() && state.browser_pane_visible(&p.id))
                    .take(24)
                {
                    if output(Command::BrowserControls {
                        request: state.request,
                        id: pane.id.clone(),
                        command: None,
                    })
                    .is_err()
                    {
                        break 'worker REFUSED;
                    }
                }
                browser_read_at = now.saturating_add(750);
            }
            if let Some(route) = state.native_frame_scope.as_ref() {
                previews.remember(route, &state);
            }
            let preview_before = state.retained_preview;
            let frame_before = state.frame.clone();
            if let Some(route) = state.native_retained_preview.clone() {
                previews.show(&route, &mut state, presence.0, now);
            } else {
                previews.clear_preview(&mut state);
            }
            changed |= preview_before != state.retained_preview
                || match (frame_before.as_ref(), state.frame.as_ref()) {
                    (Some(a), Some(b)) => !a.same(b),
                    (None, None) => false,
                    _ => true,
                };
            let expired = transition.expire(now);
            if changed || expired {
                let publication = transition.publication(&state, presence.0, now);
                if transition.wants_fit(&state)
                    && let Some(current) = active.as_mut()
                    && let Some(fit) = fit.as_ref().and_then(Input::resize)
                {
                    // The window asks for this too once it shows the frame.
                    // A stream that cannot send it says so on its next poll.
                    let pane = current.controller.selected().to_owned();
                    let _ = current.input(&pane, None, fit, now);
                }
                let shown = hold.publication(&publication);
                hold.observe(&shown);
                send_state(incoming, &shown);
                seen.observe(&shown, presence);
            }
            if !changed && !admitted {
                Active::idle(active.as_ref());
            }
        };
        eprintln!("tmux-preview: terminal loop ended: {ended}");
        revoke_connection(&mut active, &mut state, &mut output);
        park::retire(&mut parked);
        previews.clear(&mut state);
        seen.presence = presence;
        Ended {
            reason: ended,
            state,
        }
    }
}
