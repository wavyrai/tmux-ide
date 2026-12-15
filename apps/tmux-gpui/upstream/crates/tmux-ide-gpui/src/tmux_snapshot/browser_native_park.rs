//! #978: Home parks a capability 126 stream for [`PARK_MS`] instead of
//! retiring it. Its panes are told `hidden` and input is given up, on the
//! same socket; the loop keeps polling it (ACKs, pings, layout). Back to the
//! same session shows it again with no request and no upgrade. Its time
//! running out, a failure, or any other open retires it, as a revoke does.
use super::*;

/// How long a parked stream waits for Back.
pub(super) const PARK_MS: u64 = 60_000;

/// The one parked stream.
pub(super) struct Parked {
    active: Active,
    until: u64,
    /// What a parked poll writes: the window shows Home, not this stream.
    scratch: State,
}

/// Parks the route when Home leaves it and it may be parked: a 126 stream in
/// good order. Any stream parked before it is retired. Returns whether it was
/// parked; otherwise the caller revokes it as before.
pub(super) fn park(
    active: &mut Option<Active>,
    parked: &mut Option<Parked>,
    state: &mut State,
    output: &mut impl FnMut(Command) -> Result<(), Error>,
    now: u64,
) -> bool {
    if !active
        .as_ref()
        .is_some_and(|a| a.controller.many_pane() && !a.reissue && !a.stream_interrupted)
    {
        return false;
    }
    if let Some(value) = active.as_mut().and_then(|a| a.editor.cancel()) {
        let _ = output(Command::NativeEditorCancel { value });
    }
    let Some(mut current) = active.take() else {
        return false;
    };
    // The window shows Home: nothing of this stream stays on it.
    revoke(&mut None, state);
    retire(parked);
    current.input.focus_loss();
    current.actions.focus_loss();
    current.divider.focus_loss();
    current.owner.cancel_waiting();
    if current.controller.park(now).is_err() {
        current.controller.retire();
        return true;
    }
    *parked = Some(Parked {
        active: current,
        until: now.saturating_add(PARK_MS),
        scratch: State::default(),
    });
    true
}

/// Retires the parked stream, if any.
pub(super) fn retire(parked: &mut Option<Parked>) {
    if let Some(mut old) = parked.take() {
        old.active.controller.retire();
    }
}

/// The catalog closed route `id` as `request`: retired when it is parked.
pub(super) fn close(parked: &mut Option<Parked>, id: &str, request: u64) {
    if parked
        .as_ref()
        .is_some_and(|p| p.active.id == id && p.active.request == request)
    {
        retire(parked);
    }
}

/// One turn for the parked stream: it is polled, and retired when its time
/// is up or the poll fails.
pub(super) fn poll(parked: &mut Option<Parked>, now: u64) {
    let Some(current) = parked.as_mut() else {
        return;
    };
    let ended = now >= current.until
        || current
            .active
            .poll(&mut current.scratch, false, now)
            .is_err();
    if ended {
        retire(parked);
    }
}

/// Back to route `id` as `request`: the parked stream, shown again with the
/// window's focus as it is now. `None` when it is not parked (any more) or
/// cannot be shown again; it is then retired.
pub(super) fn resume(
    parked: &mut Option<Parked>,
    id: &str,
    request: u64,
    presence: (bool, u64),
    now: u64,
) -> Option<Active> {
    let mut active = parked.take_if(|p| p.active.id == id)?.active;
    let shown = (|| -> Result<(), NativeError> {
        if request > active.request {
            active.owner.update_request(request)?;
        }
        active.request = request;
        active.input_epoch = request;
        active.divider.rebind_request()?;
        active.controller.unpark(presence.0, presence.1, now)?;
        Ok(())
    })();
    match shown {
        Ok(()) => Some(active),
        Err(_) => {
            active.controller.retire();
            None
        }
    }
}

/// The notice that asks the catalog to re-issue route `id` when Back finds
/// no parked stream: it ran out or failed meanwhile.
pub(super) fn gone(
    id: String,
    request: u64,
    live_session_id: String,
    generation: String,
    pane: String,
    presence_revision: u64,
) -> Command {
    Command::NativeTerminalInterrupted {
        version: 1,
        id,
        request,
        pane,
        live_session_id,
        generation,
        presence_revision,
        cause: Cause::Lost,
    }
}

/// The terminal loop on a scripted daemon stream, for the tests below. The
/// loss tests own it privately; this is a second copy of the same file.
#[cfg(test)]
#[allow(dead_code, clippy::duplicate_mod)]
#[path = "browser_native_loop_harness.rs"]
mod harness;
#[cfg(test)]
#[path = "browser_native_park_tests.rs"]
mod tests;
